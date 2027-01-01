import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAdapter, ClaudeAdapter, CodexAdapter, type StartRunOptions } from '@drommedhar/core';
import type { HarnessStateSnapshot, ProviderQuotaSnapshot } from '@drommedhar/shared';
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
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  );
});

describe('HarnessSession steering status & live orchestrator quota reserve', () => {
  it('marks accepted steers as accepted and rejected steers with the rejection reason', async () => {
    const events: HelperEvent[] = [];
    let finishTurn!: (out: { outputText: string; sessionId?: string }) => void;
    let shouldRejectNextSteer = false;
    const receivedSteers: string[] = [];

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
              window5h: { usedPercent: 20, remainingPercent: 80, windowMins: 300 },
              status: 'ok',
            },
          ],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [
          {
            provider,
            id: `${provider}-model`,
            displayName: `${provider} Model`,
            supportedEfforts: ['medium', 'high'],
            defaultEffort: 'high',
            isAvailable: true,
          },
        ],
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          finishTurn = resolve;
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async ({ message }) => {
            if (shouldRejectNextSteer) {
              throw new Error('CLI stdin stream closed before steer arrived');
            }
            receivedSteers.push(message);
            return 'injected_mid_turn';
          },
          cancel: async () => finishTurn({ outputText: '' }),
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-steer-');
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
            model: 'claude-model',
            effort: 'high',
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      const turnPromise = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Start working',
        provider: 'claude',
        model: 'claude-model',
        effort: 'high',
        permissionMode: 'accept-edits',
      });

      await waitFor(() => Boolean(latestSnapshot(events)?.activeOrchestratorRun));

      // 1. Accepted steer
      await session.handleWebviewMessage({
        type: 'steer_orchestrator',
        text: 'Also include unit tests',
      });
      const acceptedMsg = latestSnapshot(events)?.messages.find(
        (m) => m.isSteer && m.content === 'Also include unit tests',
      );
      expect(acceptedMsg?.steerStatus).toBe('accepted');
      expect(acceptedMsg?.steerDelivery).toBe('injected_mid_turn');
      expect(acceptedMsg?.steerError).toBeUndefined();
      expect(receivedSteers).toContain('Also include unit tests');

      // 2. Rejected steer
      shouldRejectNextSteer = true;
      await session.handleWebviewMessage({
        type: 'steer_orchestrator',
        text: 'Second steer that fails',
      });
      const rejectedMsg = latestSnapshot(events)?.messages.find(
        (m) => m.isSteer && m.content === 'Second steer that fails',
      );
      expect(rejectedMsg?.steerStatus).toBe('rejected');
      expect(rejectedMsg?.steerError).toBe('CLI stdin stream closed before steer arrived');

      finishTurn({ outputText: 'All done.' });
      await turnPromise;
    } finally {
      await session.dispose();
    }
  });

  it('steers the running orchestrator once to persist state when live quota drops into the reserve band', async () => {
    const events: HelperEvent[] = [];
    let finishTurn!: (out: { outputText: string; sessionId?: string }) => void;
    const receivedSteers: string[] = [];
    let claudeRemaining = 40;

    for (const [Cls, provider] of [
      [CodexAdapter, 'codex'],
      [ClaudeAdapter, 'claude'],
      [AntigravityAdapter, 'antigravity'],
    ] as const) {
      vi.spyOn(Cls.prototype, 'discover').mockImplementation(async () => {
        const remaining = provider === 'claude' ? claudeRemaining : 80;
        const snapshot: ProviderQuotaSnapshot = {
          provider,
          availability: 'available',
          buckets: [
            {
              id: `${provider}-main`,
              label: provider,
              provider,
              scope: 'shared',
              matchedModelIds: '*',
              window5h: {
                usedPercent: 100 - remaining,
                remainingPercent: remaining,
                windowMins: 300,
              },
              status: remaining <= 15 ? 'warning' : 'ok',
            },
          ],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        };
        return {
          snapshot,
          models: [
            {
              provider,
              id: `${provider}-model`,
              displayName: `${provider} Model`,
              supportedEfforts: ['high'],
              defaultEffort: 'high',
              isAvailable: true,
            },
          ],
        };
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          finishTurn = resolve;
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async ({ message }) => {
            receivedSteers.push(message);
            return 'injected_mid_turn';
          },
          cancel: async () => finishTurn({ outputText: '' }),
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-reserve-live-');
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
            model: 'claude-model',
            effort: 'high',
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      const turnPromise = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Long running task',
        provider: 'claude',
        model: 'claude-model',
        effort: 'high',
        permissionMode: 'accept-edits',
      });

      await waitFor(() => Boolean(latestSnapshot(events)?.activeOrchestratorRun));
      expect(receivedSteers).toHaveLength(0);

      // Quota drops to 8% (within default 10% orchestrator reserve)
      claudeRemaining = 8;
      await session.handleWebviewMessage({ type: 'refresh_usage', provider: 'claude' });
      await waitFor(() => receivedSteers.length === 1);
      expect(receivedSteers[0]).toContain('<orchestrator_quota_reserve_warning>');
      expect(receivedSteers[0]).toContain('memory_write');

      // Second refresh still at 6% must NOT spam duplicate reserve steers for the same run
      claudeRemaining = 6;
      await session.handleWebviewMessage({ type: 'refresh_usage', provider: 'claude' });
      await new Promise((r) => setTimeout(r, 40));
      expect(receivedSteers).toHaveLength(1);

      finishTurn({ outputText: 'State persisted.' });
      await turnPromise;
    } finally {
      await session.dispose();
    }
  });

  it('closes orchestrator messages while waiting on subagents or user input and starts a new message segment with updated turnMessageId', async () => {
    const events: HelperEvent[] = [];
    let releaseWave1Child!: () => void;
    let wave1MsgClosedWhileWaiting = false;
    let wave2MsgClosedWhileAskingUser = false;

    const callRpc = async (
      env: Record<string, string>,
      tool: string,
      args: Record<string, unknown>,
    ) => {
      const res = await fetch(`${env.DROMMEDHAR_CONTROL_URL}/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.DROMMEDHAR_CONTROL_TOKEN}`,
        },
        body: JSON.stringify({
          tool,
          args,
          caller: {
            runId: env.DROMMEDHAR_RUN_ID,
            provider: env.DROMMEDHAR_PROVIDER,
            model: env.DROMMEDHAR_MODEL,
          },
        }),
      });
      return (await res.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
    };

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
        models: [
          {
            provider,
            id: `${provider}-model`,
            displayName: `${provider} Model`,
            supportedEfforts: ['high'],
            defaultEffort: 'high',
            isAvailable: true,
          },
        ],
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        const env = opts.mcpServerEnv!;
        const isOrch = env.DROMMEDHAR_IS_ORCHESTRATOR === '1';

        const done = (async () => {
          if (!isOrch) {
            if (opts.prompt.includes('Wave 1 task')) {
              await new Promise<void>((r) => {
                releaseWave1Child = r;
              });
            }
            return { outputText: `Done: ${opts.prompt}`, sessionId: `sess-${opts.runId}` };
          }

          // Segment 1: emit message, spawn Wave 1 subagent, wait for it
          opts.onEvent({ type: 'text_delta', text: 'Spawning wave 1 worker.' });
          const sub1 = await callRpc(env, 'spawn_subagent', {
            role: 'Wave 1 Worker',
            provider: 'codex',
            model: 'codex-model',
            effort: 'high',
            prompt: 'Wave 1 task',
          });
          const sub1Id = String(sub1.result!.runId);

          const waitPromise = callRpc(env, 'wait_for_subagents', { runIds: [sub1Id], timeoutSec: 10 });
          await waitFor(() => {
            const snap = latestSnapshot(events);
            const firstOrch = snap?.messages.find((m) => m.role === 'assistant');
            return Boolean(firstOrch && firstOrch.isStreaming === false);
          });
          wave1MsgClosedWhileWaiting = true;
          releaseWave1Child();
          await waitPromise;

          // Segment 2: spawn Wave 2 subagent BEFORE emitting text, then emit text & ask user
          const sub2 = await callRpc(env, 'spawn_subagent', {
            role: 'Wave 2 Worker',
            provider: 'codex',
            model: 'codex-model',
            effort: 'high',
            prompt: 'Wave 2 task',
          });
          expect(sub2.ok).toBe(true);
          opts.onEvent({ type: 'text_delta', text: '\n\nWave 1 complete. Need your preference.' });

          const askPromise = callRpc(env, 'ask_user', {
            questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }] }],
          });
          await waitFor(() => {
            const snap = latestSnapshot(events);
            const assistantMsgs = snap?.messages.filter((m) => m.role === 'assistant') ?? [];
            return assistantMsgs.length === 2 && assistantMsgs[1]?.isStreaming === false;
          });
          wave2MsgClosedWhileAskingUser = true;
          await askPromise;

          // Segment 3: final response after user answers
          opts.onEvent({ type: 'text_delta', text: '\n\nProceeding with final summary.' });
          return {
            outputText:
              'Spawning wave 1 worker.\n\nWave 1 complete. Need your preference.\n\nProceeding with final summary.',
            sessionId: `sess-${opts.runId}`,
          };
        })();

        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => {},
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-orch-segments-');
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
            model: 'claude-model',
            effort: 'high',
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      const turnPromise = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Run two waves',
        provider: 'claude',
        model: 'claude-model',
        effort: 'high',
        permissionMode: 'accept-edits',
      });

      // Wait for ask_user QuestionCard and answer it
      await waitFor(() => (latestSnapshot(events)?.pendingQuestions.length ?? 0) === 1);
      const q = latestSnapshot(events)!.pendingQuestions[0]!;
      await session.handleWebviewMessage({
        type: 'answer_user_question',
        questionId: q.id,
        answers: [{ itemId: 'q1', selectedOptions: ['Yes'] }],
      });

      await turnPromise;

      expect(wave1MsgClosedWhileWaiting).toBe(true);
      expect(wave2MsgClosedWhileAskingUser).toBe(true);

      const finalSnap = latestSnapshot(events)!;
      const assistantMsgs = finalSnap.messages.filter((m) => m.role === 'assistant');
      expect(assistantMsgs.map((m) => m.content)).toEqual([
        'Spawning wave 1 worker.',
        'Wave 1 complete. Need your preference.',
        'Proceeding with final summary.',
      ]);
      expect(assistantMsgs.every((m) => m.isStreaming === false)).toBe(true);

      const wave1Sub = finalSnap.subagents.find((s) => s.role === 'Wave 1 Worker');
      const wave2Sub = finalSnap.subagents.find((s) => s.role === 'Wave 2 Worker');
      expect(wave1Sub?.turnMessageId).toBe(assistantMsgs[0]!.id);
      expect(wave2Sub?.turnMessageId).toBe(assistantMsgs[1]!.id);
      expect(wave1Sub?.turnMessageId).not.toBe(assistantMsgs[2]!.id);
      expect(wave2Sub?.turnMessageId).not.toBe(assistantMsgs[2]!.id);
    } finally {
      await session.dispose();
    }
  });
});
