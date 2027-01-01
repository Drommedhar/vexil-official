import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  ControlBridgeServer,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  type StartRunOptions,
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
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('Event-driven waits, direct peer messaging, and subagent todo lists', () => {
  it('supports direct peer Q&A, todo lists, and event-driven wait_for_subagents without polling', async () => {
    const dir = await makeTempDir('vexil-peer-todo-');
    const steersByRun = new Map<string, string[]>();
    const streams = new Map<string, StartRunOptions['onEvent']>();
    const resolvers = new Map<string, (out: { outputText: string; sessionId?: string }) => void>();

    const makeAdapter = (provider: ProviderId) => ({
      provider,
      discover: async () => ({
        snapshot: {
          provider,
          availability: 'available' as const,
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live' as const,
          isStale: false,
        },
        models: [
          {
            provider,
            id: `${provider}-m`,
            displayName: `${provider} Model`,
            supportedEfforts: ['medium' as const, 'high' as const],
            defaultEffort: 'high' as const,
            isAvailable: true,
          },
        ],
      }),
      startRun: async (opts: StartRunOptions) => {
        streams.set(opts.runId, opts.onEvent);
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          resolvers.set(opts.runId, resolve);
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async ({ message }: { message: string }) => {
            const list = steersByRun.get(opts.runId) ?? [];
            list.push(message);
            steersByRun.set(opts.runId, list);
            return 'injected_mid_turn' as const;
          },
          cancel: async () => resolvers.get(opts.runId)?.({ outputText: '' }),
          waitForCompletion: () => done,
        };
      },
      dispose: async () => {},
    });

    const adapters = {
      codex: makeAdapter('codex'),
      claude: makeAdapter('claude'),
      antigravity: makeAdapter('antigravity'),
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(dir, '.vexil/memory'),
      enableGlobalMemory: false,
    });
    await memoryManager.ensureInitialized();

    const manager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: dir,
    });
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager: manager,
      memoryManager,
    });
    const { url, token } = await bridge.start();

    const callRpc = async (tool: string, args: Record<string, unknown>, callerRunId?: string) => {
      const res = await fetch(`${url}/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tool, args, caller: callerRunId ? { runId: callerRunId } : undefined }),
      });
      return (await res.json()) as { ok: boolean; result?: any; error?: string };
    };

    try {
      // Spawn two sibling subagents, one with initial todos from Orchestrator
      const uiRun = await manager.spawnSubagent({
        role: 'UI Agent',
        provider: 'codex',
        model: 'codex-m',
        effort: 'medium',
        prompt: 'Own gameui.py and fullscreen UI menu',
        permissionMode: 'accept-edits',
        workspaceMode: 'shared',
        todos: [
          { id: 't1', text: 'Redesign settings menu', status: 'in_progress' },
          { id: 't2', text: 'Verify borderless fullscreen', status: 'pending' },
        ],
      });
      const tierRun = await manager.spawnSubagent({
        role: 'TIER Agent',
        provider: 'claude',
        model: 'claude-m',
        effort: 'medium',
        prompt: 'Run Lighthouse PresentMon capture',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      });

      expect(uiRun.todos).toHaveLength(2);

      // Subagent updates its own todo list via MCP RPC
      const todoRes = await callRpc(
        'update_todo_list',
        {
          todos: [
            { text: 'Check install state', status: 'completed' },
            { text: 'Coordinate UI ownership', status: 'in_progress' },
            { text: 'Run PresentMon trace', status: 'pending' },
          ],
        },
        tierRun.id,
      );
      expect(todoRes.ok).toBe(true);
      expect(todoRes.result.completed).toBe(1);
      expect(todoRes.result.total).toBe(3);
      expect(manager.getRun(tierRun.id)?.latestStep).toContain('[1/3] Coordinate UI ownership');
      const advance = await callRpc('update_todo_list', { completedThrough: 2 }, tierRun.id);
      expect(advance.result).toEqual({ completed: 2, total: 3, inProgress: 'Run PresentMon trace' });
      expect((await callRpc('update_todo_list', { completedThrough: 4 }, tierRun.id)).ok).toBe(false);
      const emit = streams.get(tierRun.id)!;
      emit({ type: 'plan_updated', todos: [{ id: 'native', text: 'Measure', status: 'in_progress' }] });
      expect(tierRun.todos[0]?.text).toBe('Measure');
      for (let i = 0; i < 12; i++) {
        emit({ type: 'tool_start', toolCall: {
          id: String(i), name: 'shell', argsPreview: '', status: 'running', startedAt: new Date().toISOString(),
        } });
      }
      expect(await callRpc('list_peers', {}, tierRun.id)).toHaveProperty('reminder');
      expect(await callRpc('list_peers', {}, tierRun.id)).not.toHaveProperty('reminder');
      expect(steersByRun.size).toBe(0);

      // Peer discovery sees sibling + its todo progress
      const peersRes = await callRpc('list_peers', {}, tierRun.id);
      expect(peersRes.ok).toBe(true);
      expect(peersRes.result.peers).toHaveLength(1);
      expect(peersRes.result.peers[0]).toMatchObject({
        runId: uiRun.id,
        role: 'UI Agent',
        todoProgress: '0/2',
        currentTodo: 'Redesign settings menu',
      });

      // Direct peer Q&A (expectReply: true) bypasses Orchestrator completely!
      const askPromise = callRpc(
        'message_peer',
        {
          targetRole: 'UI Agent',
          message: 'Do you own gameui.py visible execution?',
          expectReply: true,
          timeoutSec: 30,
        },
        tierRun.id,
      );

      await waitFor(() => (steersByRun.get(uiRun.id)?.length ?? 0) === 1);
      const deliveredText = steersByRun.get(uiRun.id)![0]!;
      const reqIdMatch = /requestId=(peer-[a-z0-9-]+)/i.exec(deliveredText);
      expect(reqIdMatch?.[1]).toBeTruthy();

      const replyRes = await callRpc(
        'reply_to_peer',
        { requestId: reqIdMatch![1], reply: 'Yes, UI owns gameui.py — skip it in your branch.' },
        uiRun.id,
      );
      expect(replyRes.ok).toBe(true);

      const askOutcome = await askPromise;
      expect(askOutcome.ok).toBe(true);
      expect(askOutcome.result.answered).toBe(true);
      expect(askOutcome.result.reply).toBe('Yes, UI owns gameui.py — skip it in your branch.');

      // Event-driven wait_for_subagents with waitMode: 'any' & timeoutSec: 0 wakes on first completion
      const waitAnyPromise = manager.waitForSubagents([uiRun.id, tierRun.id], 0, {
        waitMode: 'any',
      });
      resolvers.get(tierRun.id)?.({ outputText: 'TIER done' });
      const waitAnyRes = await waitAnyPromise;
      expect(waitAnyRes.wakeReason).toBe('any_finished');
      expect(waitAnyRes.runs.find((r) => r.runId === tierRun.id)?.status).toBe('completed');
      expect(waitAnyRes.runs.find((r) => r.runId === uiRun.id)?.status).toBe('running');

      resolvers.get(uiRun.id)?.({ outputText: 'UI done' });
      await manager.waitForCompletion(uiRun.id);
    } finally {
      await bridge.stop();
      await manager.disposeAll();
    }
  });

  it('pings an idle Orchestrator whenever any subagent stops (including empty output or cancel while siblings still run)', async () => {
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
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          resolvers.set(opts.runId, resolve);
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => resolvers.get(opts.runId)?.({ outputText: '' }),
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-auto-wake-');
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
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      // 1. Orchestrator starts, spawns 2 subagents, then YIELDS its turn cleanly
      const initialTurn = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Spawn two workers and yield.',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'accept-edits',
      });
      await waitFor(() => startedRuns.length === 1);
      const orchRunId = startedRuns[0]!.opts.runId;

      const mgr = (session as unknown as { subagentManager: SubagentManager }).subagentManager;
      const w1 = await mgr.spawnSubagent({
        role: 'Worker A',
        provider: 'codex',
        model: 'codex-m',
        effort: 'high',
        prompt: 'Task A',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
        parentRunId: orchRunId,
      });
      const w2 = await mgr.spawnSubagent({
        role: 'Worker B',
        provider: 'codex',
        model: 'codex-m',
        effort: 'high',
        prompt: 'Task B',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
        parentRunId: orchRunId,
      });

      // Orchestrator yields cleanly without holding wait_for_subagents open
      resolvers.get(orchRunId)?.({ outputText: 'Spawned Worker A and Worker B; yielding.' });
      await initialTurn;
      expect(startedRuns).toHaveLength(3);

      // 2. Worker A stops with EMPTY output while Worker B is STILL running -> Orchestrator MUST be pinged immediately!
      resolvers.get(w1.id)?.({ outputText: '' });
      await waitFor(() => startedRuns.length === 4);

      const firstPing = startedRuns[3]!;
      expect(firstPing.provider).toBe('claude');
      expect(firstPing.opts.prompt).toContain('[SUBAGENT STOPPED EVENT]');
      expect(firstPing.opts.prompt).toContain('Worker A');
      expect(firstPing.opts.prompt).toContain('without producing text output');
      expect(firstPing.opts.prompt).toContain('Still running:');
      expect(firstPing.opts.prompt).toContain('Worker B');

      // Orchestrator checks Worker A and yields again
      resolvers.get(firstPing.opts.runId)?.({ outputText: 'Noted Worker A empty exit; waiting on Worker B.' });
      await waitFor(() => {
        const last = [...events].reverse().find((e) => e.type === 'state_snapshot');
        return last?.type === 'state_snapshot' && !last.state.isOrchestratorBusy;
      });

      // 3. Worker B is cancelled -> Orchestrator MUST be pinged again so it can decide whether to act!
      await mgr.cancelSubagent(w2.id);
      await waitFor(() => startedRuns.length === 5);

      const secondPing = startedRuns[4]!;
      expect(secondPing.provider).toBe('claude');
      expect(secondPing.opts.prompt).toContain('[SUBAGENT STOPPED EVENT]');
      expect(secondPing.opts.prompt).toContain('Worker B');
      expect(secondPing.opts.prompt).toContain('status=cancelled');

      resolvers.get(secondPing.opts.runId)?.({ outputText: 'Handled Worker B cancellation.' });
    } finally {
      await session.dispose();
    }
  });

  it('cleanly stops all subagents with handoffs first, then triggers final Orchestrator handoff', async () => {
    const events: HelperEvent[] = [];
    const startedRuns: Array<{ provider: ProviderId; opts: StartRunOptions }> = [];
    const steersByRun = new Map<string, string[]>();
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
        const done = new Promise<{ outputText: string; sessionId?: string }>((resolve) => {
          resolvers.set(opts.runId, resolve);
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async ({ message }: { message: string }) => {
            const list = steersByRun.get(opts.runId) ?? [];
            list.push(message);
            steersByRun.set(opts.runId, list);
            return 'injected_mid_turn' as const;
          },
          cancel: async () => resolvers.get(opts.runId)?.({ outputText: '' }),
          waitForCompletion: () => done,
        };
      });
    }

    const root = await makeTempDir('vexil-clean-stop-');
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
            permissionMode: 'accept-edits',
          },
        },
      },
      (ev) => events.push(ev),
    );
    await session.initialize();

    try {
      const orchTurn = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Coordinate worker.',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'accept-edits',
      });
      await waitFor(() => startedRuns.length === 1);
      const orchRunId = startedRuns[0]!.opts.runId;

      const mgr = (session as unknown as { subagentManager: SubagentManager }).subagentManager;
      const worker = await mgr.spawnSubagent({
        role: 'Renderer Worker',
        provider: 'codex',
        model: 'codex-m',
        effort: 'high',
        prompt: 'Audit renderer',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
        parentRunId: orchRunId,
      });
      await waitFor(() => startedRuns.length === 2);

      // Trigger one-click Clean Stop
      await session.handleWebviewMessage({
        type: 'clean_stop_session',
        note: 'Pausing for the night',
      });

      // Phase 1: Subagent receives clean-stop handoff steer first
      await waitFor(() => (steersByRun.get(worker.id)?.length ?? 0) === 1);
      expect(steersByRun.get(worker.id)![0]).toContain('[CLEAN STOP REQUESTED BY USER]');
      expect(steersByRun.get(worker.id)![0]).toContain('Pausing for the night');

      // Subagent saves handoff and finishes cleanly
      resolvers.get(worker.id)?.({ outputText: 'Saved handoff to .vexil/memory/handoffs/renderer.md' });

      // Phase 2: Orchestrator then receives final handoff steer with the stopped subagent summary
      await waitFor(() =>
        (steersByRun.get(orchRunId) ?? []).some((s) =>
          s.includes('[CLEAN STOP — FINAL ORCHESTRATOR HANDOFF]'),
        ),
      );
      const finalOrchSteer = (steersByRun.get(orchRunId) ?? []).find((s) =>
        s.includes('[CLEAN STOP — FINAL ORCHESTRATOR HANDOFF]'),
      );
      expect(finalOrchSteer).toContain('Renderer Worker');

      resolvers.get(orchRunId)?.({ outputText: 'Master handoff written. Stopping cleanly.' });
      await orchTurn;

      await waitFor(() => {
        const last = [...events].reverse().find((e) => e.type === 'state_snapshot');
        return last?.type === 'state_snapshot' && !last.state.cleanStopState;
      });
    } finally {
      await session.dispose();
    }
  });
});
