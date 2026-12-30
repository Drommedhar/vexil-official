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
import { workspaceHash, type HelperEvent } from '../src/transport.js';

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

type Session = InstanceType<typeof HarnessSession>;
const managerOf = (session: Session) => (session as unknown as { subagentManager: SubagentManager }).subagentManager;

function mockAdapters() {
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
    return { startedRuns, resolvers };
}

function sessionOptions(root: string, storageDir = path.join(root, 'storage')) {
  return {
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
}

describe('Hot-Update Session Handoff and Resume', () => {
  it.each(['running', 'unavailable', 'absent'])('restores a session with worker %s', async (workerState) => {
    const hasWorker = workerState !== 'absent';
    const failWorker = workerState === 'unavailable';
    const { startedRuns, resolvers } = mockAdapters();
    const root = await makeTempDir('vexil-handoff-');
    const storageDir = path.join(root, 'storage');
    const baseOpts = sessionOptions(root);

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

      if (hasWorker) {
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
      }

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
      expect(summary.activeSubagents).toBe(hasWorker ? 1 : 0);
      expect(summary.orchestratorBusy).toBe(true);
      expect(summary.queuedMessages).toBe(1);

      await turn1;
    } finally {
      session1.dispose();
    }

    const events2: HelperEvent[] = [];
    const session2 = new HarnessSession(baseOpts, (ev) => events2.push(ev));
    if (failWorker) {
      const manager = (session2 as unknown as { subagentManager: SubagentManager }).subagentManager;
      vi.spyOn(manager, 'spawnSubagent').mockRejectedValueOnce(new Error('Worker unavailable'));
    }
    await session2.initialize();

    try {
      const expectedRuns = 2 + Number(hasWorker) + Number(workerState === 'running');
      await waitFor(() => startedRuns.length === expectedRuns);
      const resumedOrch = startedRuns[expectedRuns - 1]!;
      expect(resumedOrch.provider).toBe('claude');
      expect(resumedOrch.opts.resumeSessionId).toBe(origOrchSessionId);
      expect(resumedOrch.opts.prompt).toContain('[VEXIL HOT-UPDATE RESUME]');
      // A new helper cannot know what the old session still holds, so it restates the full rules.
      expect(resumedOrch.opts.prompt).toContain(`<orchestrator_policy>\n`);
      if (hasWorker) expect(resumedOrch.opts.prompt).toContain('Backend Worker');

      if (failWorker) {
        expect(resumedOrch.opts.prompt).toContain('Implement streaming parser');
        const files = await fs.readdir(path.join(storageDir, 'helpers'), { recursive: true });
        expect(files.some(file => file.includes('handoff-resume.json.recovery-'))).toBe(true);
      } else if (hasWorker) {
        const resumedWorker = startedRuns[2]!;
        expect(resumedWorker.provider).toBe('codex');
        expect(resumedWorker.opts.resumeSessionId).toBe(origWorkerSessionId);
        expect(resumedWorker.opts.prompt).toContain('[VEXIL HOT-UPDATE RESUME]');
        expect(resumedWorker.opts.prompt).toContain('Handle reconnects');
      }

      // Queued message should still be preserved in the new session!
      const lastSnap = [...events2].reverse().find((e) => e.type === 'state_snapshot');
      expect(lastSnap?.type).toBe('state_snapshot');
      if (lastSnap?.type === 'state_snapshot') {
        expect(lastSnap.state.queuedMessages.some((q) => q.text === 'Follow-up after update')).toBe(
          true,
        );
      }

      resolvers.get(resumedOrch.opts.runId)?.({ outputText: 'All resumed cleanly.' });
    } finally {
      session2.dispose();
    }
  });

  const worker = (manager: SubagentManager, role: string) => manager.spawnSubagent({
    role, provider: 'codex', model: 'codex-m', effort: 'high', prompt: `Task of ${role}`,
    permissionMode: 'accept-edits', workspaceMode: 'shared', targetHost: 'local',
  });

  it('keeps ids, finished subagents and unseen results across an update', async () => {
    const { startedRuns, resolvers } = mockAdapters();
    const opts = sessionOptions(await makeTempDir('vexil-handoff-'));
    const session1 = new HarnessSession(opts, () => {});
    await session1.initialize();
    const first = managerOf(session1);
    const [busy, seen, unseen] = [await worker(first, 'Busy'), await worker(first, 'Seen'), await worker(first, 'Unseen')];
    await waitFor(() => startedRuns.length === 3);
    resolvers.get(seen.id)!({ outputText: 'seen result' });
    await first.waitForCompletion(seen.id);
    first.markRunReported(seen.id);
    resolvers.get(unseen.id)!({ outputText: 'unseen result' });
    await first.waitForCompletion(unseen.id);
    await session1.prepareForHotUpdateHandoff();
    session1.dispose();

    const session2 = new HarnessSession(opts, () => {});
    await session2.initialize();
    try {
      const second = managerOf(session2);
      const roles = second.getRuns().filter((r) => r.role !== 'Orchestrator');
      expect(roles.map((r) => r.id).sort()).toEqual([busy.id, seen.id, unseen.id].sort());
      expect(second.getRun(busy.id)).toMatchObject({ status: 'running', prompt: 'Task of Busy', sessionId: 'sess-codex-1' });
      expect(second.getRun(seen.id)).toMatchObject({ status: 'completed', outputText: 'seen result' });

      // Only the unseen result wakes the orchestrator.
      await waitFor(() => startedRuns.length === 5);
      expect(startedRuns[4]).toMatchObject({ provider: 'claude', opts: { model: 'claude-m' } });
      const wake = startedRuns[4]!.opts.prompt;
      expect(wake).toContain('unseen result');
      expect(wake).not.toContain(seen.id);

      const before = startedRuns.length;
      await second.updateSubagent({ runId: seen.id, message: 'follow-up', mode: 'steer', source: 'orchestrator' });
      expect(startedRuns[before]!.opts).toMatchObject({ runId: seen.id, resumeSessionId: 'sess-codex-2' });
    } finally {
      session2.dispose();
    }
  });

  it('continues subagents after the helper was killed without a handoff', async () => {
    const { startedRuns } = mockAdapters();
    const root = await makeTempDir('vexil-killed-');
    const session1 = new HarnessSession(sessionOptions(root), () => {});
    await session1.initialize();
    const run = await worker(managerOf(session1), 'Busy');
    const copy = path.join(root, 'storage-after-kill');
    try {
      const saved = async () => (await fs.readdir(path.join(root, 'storage'), { recursive: true }).catch(() => [] as string[])).some((f) => f.endsWith(`${run.id}.json`));
      const deadline = Date.now() + 8000;
      while (!(await saved())) {
        if (Date.now() > deadline) throw new Error('Run was not saved');
        await new Promise((r) => setTimeout(r, 100));
      }
      await fs.cp(path.join(root, 'storage'), copy, { recursive: true });
    } finally {
      session1.dispose();
    }

    const session2 = new HarnessSession(sessionOptions(root, copy), () => {});
    await session2.initialize();
    try {
      expect(managerOf(session2).getRun(run.id)).toMatchObject({ status: 'running' });
      expect(startedRuns.at(-1)!.opts).toMatchObject({ runId: run.id, resumeSessionId: 'sess-codex-1' });
    } finally {
      session2.dispose();
    }
  }, 20_000);

  it('continues subagents from a checkpoint of version 0.1.38', async () => {
    const { startedRuns } = mockAdapters();
    const root = await makeTempDir('vexil-old-');
    const opts = sessionOptions(root);
    const dir = path.join(opts.storageDir, 'helpers', workspaceHash(root));
    await fs.mkdir(dir, { recursive: true });
    const saved = {
      role: 'Old', provider: 'codex', model: 'codex-m', effort: 'high', permissionMode: 'read-only',
      workspaceMode: 'shared', cwd: root, sessionId: 'old-session', prompt: 'Old task', todos: [], outputTail: 'progress',
    };
    await fs.writeFile(path.join(dir, 'handoff-resume.json'), JSON.stringify({
      version: 1, createdAt: new Date().toISOString(), workspaceRoot: root, conversationId: 'conv-x',
      orchestrator: { wasBusy: false }, queuedMessages: [], waitingForQuotaRecovery: false,
      activeSubagents: [
        { previousRunId: 'run-old', ...saved },
        // Belongs to a coordinator on another PC, which continues it itself.
        { previousRunId: 'run-foreign', ...saved, conversationId: 'conv-of-other-pc' },
      ],
    }));
    const session = new HarnessSession(opts, () => {});
    await session.initialize();
    try {
      expect(startedRuns).toHaveLength(1);
      expect(startedRuns[0]!.opts).toMatchObject({ runId: 'run-old', resumeSessionId: 'old-session' });
      expect(managerOf(session).getRun('run-old')).toMatchObject({ prompt: 'Old task', outputText: 'progress' });
    } finally {
      session.dispose();
    }
  });
});
