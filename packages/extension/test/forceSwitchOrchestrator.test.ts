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
import type { HarnessStateSnapshot, ProviderId } from '@drommedhar/shared';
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

function latestSnapshot(events: readonly HelperEvent[]): HarnessStateSnapshot | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'state_snapshot') return ev.state;
  }
  return undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('Forced orchestrator switch & cross-provider subagent switching', () => {
  it('immediately switches a running orchestrator across providers without stopping live subagents', async () => {
    const events: HelperEvent[] = [];
    const startedRuns: Array<{ provider: ProviderId; opts: StartRunOptions }> = [];
    const resolvers = new Map<string, (out: { outputText: string; sessionId?: string }) => void>();

    for (const [Cls, provider] of [
      [CodexAdapter, 'codex'],
      [ClaudeAdapter, 'claude'],
      [AntigravityAdapter, 'antigravity'],
    ] as const) {
      vi.spyOn(Cls.prototype, 'discover').mockResolvedValue({
        snapshot: {
          provider,
          availability: 'available',
          buckets: [
            {
              id: `${provider}-main`,
              label: provider,
              provider,
              scope: 'shared',
              matchedModelIds: '*',
              window5h: { usedPercent: 10, remainingPercent: 90, windowMins: 300 },
              status: 'ok',
            },
          ],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models:
          provider === 'antigravity'
            ? [
                {
                  provider: 'antigravity',
                  id: 'gemini-pro-orchestrator-neon',
                  displayName: 'Orchestrator (Neon)',
                  supportedEfforts: ['default'],
                  defaultEffort: 'default',
                  isAvailable: true,
                },
              ]
            : [
                {
                  provider,
                  id: provider === 'codex' ? 'gpt-6.3-astra' : 'opus',
                  displayName: provider === 'codex' ? 'GPT 6.3 Astra' : 'Opus',
                  supportedEfforts: ['low', 'medium', 'high'],
                  defaultEffort: 'high',
                  isAvailable: true,
                },
              ],
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        startedRuns.push({ provider, opts });
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          resolvers.set(opts.runId, resolve);
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${provider}-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => {
            resolvers.get(opts.runId)?.({ outputText: '' });
          },
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-force-switch-');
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
            model: 'opus',
            effort: 'high',
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      // Spawn an active worker subagent on Claude first
      await session.handleWebviewMessage({
        type: 'spawn_subagent',
        request: {
          role: 'Engine Worker',
          provider: 'claude',
          model: 'opus',
          effort: 'high',
          prompt: 'Run engine verification',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
      });
      await waitFor(() => startedRuns.length === 1);
      const workerRunId = startedRuns[0]!.opts.runId;

      // Start an orchestrator turn on Claude Opus
      const firstTurnPromise = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Coordinate the engine worker.',
        provider: 'claude',
        model: 'opus',
        effort: 'high',
        permissionMode: 'accept-edits',
      });
      await waitFor(() => startedRuns.length === 2);
      const claudeOrchRun = startedRuns[1]!;
      expect(claudeOrchRun.provider).toBe('claude');

      // Force-switch the running orchestrator directly to Codex gpt-6.3-astra (medium)
      await session.handleWebviewMessage({
        type: 'force_switch_orchestrator',
        provider: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'medium',
        note: 'Take over slot coordination before 18:17.',
      });

      await waitFor(() => startedRuns.length === 3);
      const codexOrchRun = startedRuns[2]!;
      expect(codexOrchRun.provider).toBe('codex');
      expect(codexOrchRun.opts.model).toBe('gpt-6.3-astra');
      expect(codexOrchRun.opts.effort).toBe('medium');
      expect(codexOrchRun.opts.prompt).toContain('[MANUAL ORCHESTRATOR SWITCH]');
      expect(codexOrchRun.opts.prompt).toContain(workerRunId);
      expect(codexOrchRun.opts.prompt).toContain('Take over slot coordination before 18:17.');

      // Worker subagent must still be running!
      const midSnap = latestSnapshot(events);
      const worker = midSnap?.subagents.find((s) => s.id === workerRunId);
      expect(worker?.status).toBe('running');
      expect(midSnap?.activeOrchestratorRun?.provider).toBe('codex');
      expect(midSnap?.activeOrchestratorRun?.model).toBe('gpt-6.3-astra');

      // Now also test moving the running Claude worker subagent to Codex via update_subagent (auto-inferred provider)
      await session.handleWebviewMessage({
        type: 'update_subagent',
        runId: workerRunId,
        message: 'Continue on Codex.',
        mode: 'interrupt_now',
        newModel: 'gpt-6.3-astra',
        newEffort: 'medium',
      });
      await waitFor(() => startedRuns.length === 4);
      expect(startedRuns[3]!.provider).toBe('codex');
      expect(startedRuns[3]!.opts.runId).toBe(workerRunId);
      expect(startedRuns[3]!.opts.model).toBe('gpt-6.3-astra');

      // Force-switch to Antigravity orchestrator model with effort 'high' -> must normalize to 'default'!
      await session.handleWebviewMessage({
        type: 'force_switch_orchestrator',
        provider: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        effort: 'high',
      });
      await waitFor(() => startedRuns.length === 5);
      expect(startedRuns[4]!.provider).toBe('antigravity');
      expect(startedRuns[4]!.opts.model).toBe('gemini-pro-orchestrator-neon');
      expect(startedRuns[4]!.opts.effort).toBe('default');

      // Complete all runs cleanly
      for (const [, resolve] of resolvers.entries()) {
        resolve({ outputText: 'done' });
      }
      await firstTurnPromise;
    } finally {
      session.dispose();
    }
  });
});
