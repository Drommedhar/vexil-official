import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  type StartRunOptions,
  type SubagentManager,
} from '@drommedhar/core';
import type { ProviderId } from '@drommedhar/shared';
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
    tempDirs.splice(0).map((dir) => fs.rm(dir, {
      recursive: true, force: true, maxRetries: 5, retryDelay: 50,
    })),
  );
});

describe('Hot-Update Session Handoff and Resume', () => {
  it('checkpoints running orchestrator, active subagent, todos, and queue, then seamlessly hands them over to a restarted HarnessSession', async () => {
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
          buckets: [],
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
            isAvailable: true,
          },
        ],
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        startedRuns.push({ provider, opts });
        const fixedSessionId = opts.resumeSessionId ?? `sess-${provider}-${startedRuns.length}`;
        opts.onEvent({ type: 'session_init', sessionId: fixedSessionId });
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          resolvers.set(opts.runId, resolve);
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => fixedSessionId,
          isTurnActive: () => true,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => resolvers.get(opts.runId)?.({ outputText: '', sessionId: fixedSessionId }),
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-handoff-');
    const storageDir = path.join(root, 'storage');
    const baseOpts = {
      workspaceRoot: root,
      storageDir,
      memoryDir: '.vexil/memory',
      enableGlobalMemory: false,
      usageDisplayMode: 'remaining' as const,
      usagePollIntervalSeconds: 3600,
      cliPaths: {},
      preferences: {
        orchestratorConfig: {
          provider: 'claude' as const,
          model: 'claude-m',
          effort: 'high' as const,
          permissionMode: 'accept-edits' as const,
        },
      },
    };

    const events1: HelperEvent[] = [];
    const session1 = new HarnessSession(baseOpts, (ev) => events1.push(ev));
    await session1.initialize();

    let origOrchSessionId = '';
    let origWorkerSessionId = '';

    try {
      // 1. Start Orchestrator turn + spawn an active subagent with checklist + queue a follow-up user message
      const turn1 = session1.handleWebviewMessage({
        type: 'send_chat',
        text: 'Coordinate hot-update test.',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'accept-edits',
      });
      await waitFor(() => startedRuns.length === 1);
      const orchRunId = startedRuns[0]!.opts.runId;

      const mgr1 = (session1 as unknown as { subagentManager: SubagentManager }).subagentManager;
      origOrchSessionId = mgr1.getRun(orchRunId)!.sessionId!;

      const worker = await mgr1.spawnSubagent({
        role: 'Backend Worker',
        provider: 'codex',
        model: 'codex-m',
        effort: 'high',
        prompt: 'Implement streaming parser',
        permissionMode: 'accept-edits',
        workspaceMode: 'shared',
        parentRunId: orchRunId,
        todos: [
          { id: 't1', text: 'Parse headers', status: 'completed' },
          { id: 't2', text: 'Handle reconnects', status: 'in_progress' },
        ],
      });
      await waitFor(() => startedRuns.length === 2);
      origWorkerSessionId = mgr1.getRun(worker.id)!.sessionId!;

      // Queue a follow-up message while busy
      await session1.handleWebviewMessage({
        type: 'send_chat',
        text: 'Follow-up after update',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'accept-edits',
        busyMode: 'queue',
      });

      // 2. Installer requests live hot-update handoff
      const summary = await session1.prepareForHotUpdateHandoff();
      expect(summary.activeSubagents).toBe(1);
      expect(summary.orchestratorBusy).toBe(true);
      expect(summary.queuedMessages).toBe(1);

      await turn1;
    } finally {
      session1.dispose();
    }

    // 3. New version starts a fresh HarnessSession -> must automatically resume BOTH subagent & orchestrator!
    const events2: HelperEvent[] = [];
    const session2 = new HarnessSession(baseOpts, (ev) => events2.push(ev));
    await session2.initialize();

    try {
      await waitFor(() => startedRuns.length === 4);

      const resumedWorker = startedRuns[2]!;
      expect(resumedWorker.provider).toBe('codex');
      expect(resumedWorker.opts.resumeSessionId).toBe(origWorkerSessionId);
      expect(resumedWorker.opts.prompt).toContain('[VEXIL HOT-UPDATE RESUME]');
      expect(resumedWorker.opts.prompt).toContain('Handle reconnects');

      const resumedOrch = startedRuns[3]!;
      expect(resumedOrch.provider).toBe('claude');
      expect(resumedOrch.opts.resumeSessionId).toBe(origOrchSessionId);
      expect(resumedOrch.opts.prompt).toContain('[VEXIL HOT-UPDATE RESUME]');
      expect(resumedOrch.opts.prompt).toContain('Backend Worker');

      // Queued message should still be preserved in the new session!
      const lastSnap = [...events2].reverse().find((e) => e.type === 'state_snapshot');
      expect(lastSnap?.type).toBe('state_snapshot');
      if (lastSnap?.type === 'state_snapshot') {
        expect(lastSnap.state.queuedMessages.some((q) => q.text === 'Follow-up after update')).toBe(
          true,
        );
      }

      resolvers.get(resumedWorker.opts.runId)?.({ outputText: 'Finished after hot update!' });
      resolvers.get(resumedOrch.opts.runId)?.({ outputText: 'All resumed cleanly.' });
    } finally {
      session2.dispose();
    }
  });
});
