import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  type StartRunOptions,
} from '@drommedhar/core';
import type { ProviderId, ProviderQuotaSnapshot } from '@drommedhar/shared';
import { HarnessSession } from '../src/harnessSession.js';
import type { HelperEvent } from '../src/transport.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('Automatic Orchestrator Wakeup on Quota Reset', () => {
  it('arms quota-recovery watcher when all subagent models are exhausted and wakes the Orchestrator as soon as quota resets', async () => {
    const events: HelperEvent[] = [];
    const startedPrompts: Array<{ provider: ProviderId; model: string; prompt: string }> = [];
    let codexExhausted = true;
    let claudeExhausted = true;
    let agyExhausted = true;

    const makeSnapshot = (provider: ProviderId, exhausted: boolean): ProviderQuotaSnapshot => ({
      provider,
      availability: exhausted ? 'rate_limited' : 'available',
      unavailableReason: exhausted ? '5-hour limit reached' : undefined,
      buckets: [
        {
          id: `${provider}-shared`,
          label: `${provider} shared`,
          provider,
          scope: 'shared',
          matchedModelIds: '*',
          status: exhausted ? 'exhausted' : 'ok',
          window5h: {
            usedPercent: exhausted ? 100 : 0,
            remainingPercent: exhausted ? 0 : 100,
            windowMins: 300,
            resetsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
        },
      ],
      fetchedAt: new Date().toISOString(),
      source: 'live',
      isStale: false,
    });

    const isExhausted = (p: ProviderId) =>
      p === 'codex' ? codexExhausted : p === 'claude' ? claudeExhausted : agyExhausted;

    for (const [Cls, provider] of [
      [CodexAdapter, 'codex'],
      [ClaudeAdapter, 'claude'],
      [AntigravityAdapter, 'antigravity'],
    ] as const) {
      vi.spyOn(Cls.prototype, 'discover').mockImplementation(async () => ({
        snapshot: makeSnapshot(provider, isExhausted(provider)),
        models: [
          {
            provider,
            id: `${provider}-m`,
            displayName: `${provider} Model`,
            supportedEfforts: ['high'],
            defaultEffort: 'high',
            bucketId: `${provider}-shared`,
            isAvailable: !isExhausted(provider),
            unavailableReason: isExhausted(provider) ? '5-hour limit reached' : undefined,
          },
        ],
      }));

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        startedPrompts.push({ provider, model: opts.model, prompt: opts.prompt });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => false,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => {},
          waitForCompletion: async () => ({
            outputText: `Reply from ${provider}/${opts.model}`,
            sessionId: `sess-${opts.runId}`,
          }),
        };
      });
    }

    // Orchestrator on Claude still has a tiny reserve (available), while subagent providers (codex/agy)
    // are exhausted and Claude itself is within orchestrator reserve (8% <= 10%) so 0 subagent models are eligible!
    claudeExhausted = false;
    vi.spyOn(ClaudeAdapter.prototype, 'discover').mockImplementation(async () => ({
      snapshot: {
        provider: 'claude',
        availability: 'available',
        buckets: [
          {
            id: 'claude-shared',
            label: 'claude shared',
            provider: 'claude',
            scope: 'shared',
            matchedModelIds: '*',
            status: 'ok',
            window5h: {
              usedPercent: 92,
              remainingPercent: 8,
              windowMins: 300,
              resetsAt: new Date(Date.now() + 20 * 60_000).toISOString(),
            },
          },
        ],
        fetchedAt: new Date().toISOString(),
        source: 'live',
        isStale: false,
      },
      models: [
        {
          provider: 'claude',
          id: 'claude-m',
          displayName: 'Claude Model',
          supportedEfforts: ['high'],
          defaultEffort: 'high',
          bucketId: 'claude-shared',
          isAvailable: true,
        },
      ],
    }));

    const root = await makeTempDir('vexil-quota-wake-');
    const session = new HarnessSession(
      {
        workspaceRoot: root,
        storageDir: path.join(root, 'storage'),
        memoryDir: '.vexil/memory',
        enableGlobalMemory: false,
        usageDisplayMode: 'remaining',
        usagePollIntervalSeconds: 3600,
        cliPaths: {},
        preferences: {
          orchestratorConfig: {
            provider: 'claude',
            model: 'claude-m',
            effort: 'high',
            permissionMode: 'read-only',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      // 1. User starts a job while all subagent models are unavailable (codex/agy exhausted, claude in reserve)
      await session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Delegate the full test audit across subagents.',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'read-only',
      });

      expect(startedPrompts).toHaveLength(1);
      // Policy prompt should inform orchestrator that Vexil will auto-wake on reset
      expect(session.isWaitingForQuotaRecovery()).toBe(true);

      const waitingSnap = [...events].reverse().find((e) => e.type === 'state_snapshot');
      expect(waitingSnap?.type).toBe('state_snapshot');
      if (waitingSnap?.type === 'state_snapshot') {
        expect(waitingSnap.state.orchestratorActivity.phase).toBe('waiting_for_quota');
      }

      // 2. Codex quota resets and Vexil refreshes usage -> Orchestrator must automatically wake up!
      codexExhausted = false;
      await session.handleWebviewMessage({ type: 'refresh_usage', provider: 'codex' });

      await waitFor(() => startedPrompts.length === 2);
      expect(session.isWaitingForQuotaRecovery()).toBe(false);
      expect(startedPrompts[1]!.prompt).toContain('[QUOTA RESET / SUBAGENT MODELS AVAILABLE EVENT]');
      expect(startedPrompts[1]!.prompt).toContain('codex/codex-m');
      expect(startedPrompts[1]!.prompt).toContain('5h: 100%');
    } finally {
      session.dispose();
    }
  });

  it('does not auto-wake after quota reset if the user explicitly clicked Stop', async () => {
    const events: HelperEvent[] = [];
    const startedPrompts: string[] = [];
    let allExhausted = true;

    for (const [Cls, provider] of [
      [CodexAdapter, 'codex'],
      [ClaudeAdapter, 'claude'],
      [AntigravityAdapter, 'antigravity'],
    ] as const) {
      vi.spyOn(Cls.prototype, 'discover').mockImplementation(async () => ({
        snapshot: {
          provider,
          availability: allExhausted ? 'rate_limited' : 'available',
          unavailableReason: allExhausted ? '5-hour limit reached' : undefined,
          buckets: [
            {
              id: `${provider}-shared`,
              label: `${provider} shared`,
              provider,
              scope: 'shared',
              matchedModelIds: '*',
              status: allExhausted ? 'exhausted' : 'ok',
              window5h: { usedPercent: allExhausted ? 100 : 0, remainingPercent: allExhausted ? 0 : 100, windowMins: 300 },
            },
          ],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [
          {
            provider,
            id: `${provider}-m`,
            displayName: `${provider} Model`,
            supportedEfforts: ['high'],
            defaultEffort: 'high',
            bucketId: `${provider}-shared`,
            isAvailable: !allExhausted,
          },
        ],
      }));

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        startedPrompts.push(opts.prompt);
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => false,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => {},
          waitForCompletion: async () => ({ outputText: 'ok', sessionId: `sess-${opts.runId}` }),
        };
      });
    }

    const root = await makeTempDir('vexil-quota-stop-');
    const session = new HarnessSession(
      {
        workspaceRoot: root,
        storageDir: path.join(root, 'storage'),
        memoryDir: '.vexil/memory',
        enableGlobalMemory: false,
        usageDisplayMode: 'remaining',
        usagePollIntervalSeconds: 3600,
        cliPaths: {},
        preferences: {
          usageCapPolicy: { behavior: 'fail', fallbackOrder: [], maxWaitMinutes: 60 },
          orchestratorConfig: {
            provider: 'claude',
            model: 'claude-m',
            effort: 'high',
            permissionMode: 'read-only',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      // Orchestrator fails immediately due to usage cap -> arms quota recovery
      await session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Start work',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'read-only',
      });
      expect(session.isWaitingForQuotaRecovery()).toBe(true);

      // User explicitly clicks Stop
      await session.handleWebviewMessage({ type: 'stop_orchestrator' });
      expect(session.isWaitingForQuotaRecovery()).toBe(false);

      // Quota resets -> should NOT wake because user explicitly stopped
      allExhausted = false;
      await session.handleWebviewMessage({ type: 'refresh_usage' });
      await new Promise((r) => setTimeout(r, 100));
      expect(startedPrompts).toHaveLength(0);
    } finally {
      session.dispose();
    }
  });
});
