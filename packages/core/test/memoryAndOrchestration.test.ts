import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ORCHESTRATOR_POLICY, type ProviderId, type ProviderQuotaSnapshot } from '@drommedhar/shared';
import {
  buildOrchestratorReserveWarning,
  delegationOptions,
  formatPolicyForPrompt,
} from '../src/orchestration/delegation.js';
import { mapClaudePermissionMode } from '../src/providers/claude/claudeAdapter.js';
import {
  ControlBridgeServer,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  type LiveRunHandle,
  type ProviderAdapter,
  type StartRunOptions,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('SharedMemoryManager', () => {
  it('writes atomically from multiple providers, updates INDEX.md, and searches cleanly', async () => {
    const root = await makeTempDir('drommedhar-mem-');
    const mgr = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'workspace-mem'),
      globalMemoryDir: path.join(root, 'global-mem'),
      enableGlobalMemory: true,
    });

    await Promise.all([
      mgr.writeEntry({
        title: 'API Architecture',
        category: 'project',
        content: 'Backend exposes JSON-RPC over localhost.',
        tags: ['architecture', 'rpc'],
        scope: 'workspace',
        authorProvider: 'codex',
        authorModel: 'gpt-5.2-codex',
      }),
      mgr.writeEntry({
        title: 'Auth Decision',
        category: 'decisions',
        content: 'Use official CLI sessions instead of scraping tokens.',
        tags: ['security', 'auth'],
        scope: 'workspace',
        authorProvider: 'claude',
        authorModel: 'opus',
      }),
      mgr.writeEntry({
        title: 'Gemini Handoff',
        category: 'handoffs',
        content: 'Quota split detected between Gemini and 3P models.',
        tags: ['quota'],
        scope: 'workspace',
        authorProvider: 'antigravity',
        authorModel: 'gemini-4-neon',
      }),
    ]);

    const all = await mgr.listEntries({ scope: 'workspace' });
    expect(all).toHaveLength(3);

    const searchRes = await mgr.listEntries({ query: 'localhost' });
    expect(searchRes).toHaveLength(1);
    expect(searchRes[0]?.authorProvider).toBe('codex');

    const indexMd = await fs.readFile(path.join(root, 'workspace-mem', 'INDEX.md'), 'utf8');
    expect(indexMd).toContain('API Architecture');
    expect(indexMd).toContain('Auth Decision');
    expect(indexMd).toContain('Gemini Handoff');

    const briefing = await mgr.buildContextBriefing();
    expect(briefing).toContain('<shared_memory>');
    expect(briefing).toContain('API Architecture');

    await expect(mgr.readEntry('../../etc/passwd')).rejects.toThrow(/escapes/);
  });
});

function createMockAdapter(
  provider: ProviderId,
  availability: ProviderQuotaSnapshot['availability'] = 'available',
): {
  adapter: ProviderAdapter;
  receivedUpdates: Array<{ runId: string; message: string; mode: string }>;
  finishRun: (runId: string, output: string) => void;
} {
  const receivedUpdates: Array<{ runId: string; message: string; mode: string }> = [];
  const resolvers = new Map<string, (res: { outputText: string; sessionId?: string }) => void>();

  const adapter: ProviderAdapter = {
    provider,
    async discover() {
      return {
        snapshot: {
          provider,
          availability,
          unavailableReason: availability === 'rate_limited' ? '5h limit reached' : undefined,
          buckets: [
            {
              id: `${provider}-main`,
              label: `${provider} main`,
              provider,
              scope: 'shared',
              matchedModelIds: '*',
              window5h: { usedPercent: availability === 'rate_limited' ? 100 : 20, remainingPercent: availability === 'rate_limited' ? 0 : 80, windowMins: 300 },
              windowWeekly: { usedPercent: 15, remainingPercent: 85, windowMins: 10080 },
              status: availability === 'rate_limited' ? 'exhausted' : 'ok',
            },
          ],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [
          {
            provider,
            id: `${provider}-default`,
            displayName: `${provider} Default`,
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
            isAvailable: availability === 'available',
          },
        ],
      };
    },
    async startRun(opts: StartRunOptions): Promise<LiveRunHandle> {
      opts.onEvent({ type: 'session_init', sessionId: `sess-${opts.runId}` });
      let resolveDone!: (res: { outputText: string; sessionId?: string }) => void;
      const done = new Promise<{ outputText: string; sessionId?: string }>((r) => {
        resolveDone = r;
      });
      resolvers.set(opts.runId, resolveDone);

      return {
        provider,
        runId: opts.runId,
        getSessionId: () => `sess-${opts.runId}`,
        isTurnActive: () => resolvers.has(opts.runId),
        async sendLiveUpdate({ message, mode }) {
          receivedUpdates.push({ runId: opts.runId, message, mode });
          return mode === 'interrupt_now'
            ? 'interrupted_and_resumed'
            : mode === 'queue'
              ? 'delivered_next_turn'
              : 'injected_mid_turn';
        },
        async cancel() {
          resolvers.get(opts.runId)?.({ outputText: '', sessionId: `sess-${opts.runId}` });
          resolvers.delete(opts.runId);
        },
        waitForCompletion: () => done,
      };
    },
    async dispose() {},
  };

  return {
    adapter,
    receivedUpdates,
    finishRun: (runId, output) => {
      resolvers.get(runId)?.({ outputText: output, sessionId: `sess-${runId}` });
      resolvers.delete(runId);
    },
  };
}

describe('SubagentManager live updates & ControlBridgeServer', () => {
  it('encourages cross-provider work on new and resumed tasks and honors disabling delegation', async () => {
    const root = await makeTempDir('vexil-delegation-');
    const codex = createMockAdapter('codex');
    const adapters = {
      codex: codex.adapter,
      claude: createMockAdapter('claude').adapter,
      antigravity: createMockAdapter('antigravity', 'rate_limited').adapter,
    };
    const start = vi.spyOn(codex.adapter, 'startRun');
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY };
    const manager = new SubagentManager({
      adapters, quotaAggregator, defaultCwd: root, getPolicy: () => policy,
      worktreeManager: new WorktreeManager(),
      memoryManager: new SharedMemoryManager({ workspaceMemoryDir: root, enableGlobalMemory: false }),
    });
    const turn = async (resumeSessionId?: string) => {
      const run = await manager.spawnSubagent({
        role: 'Orchestrator', provider: 'codex', model: 'codex-default', effort: 'medium',
        prompt: 'Build and verify a dashboard', permissionMode: 'read-only', workspaceMode: 'shared',
      }, { isOrchestrator: true, resumeSessionId });
      codex.finishRun(run.id, 'done');
      await manager.waitForCompletion(run.id);
      return start.mock.calls.at(-1)![0];
    };
    const fresh = await turn();
    const resumed = await turn('previous');
    for (const prompt of [fresh.systemPrompt, resumed.prompt]) {
      expect(prompt).toContain('MUST be delegated to subagents');
      expect(prompt).toContain('Prefer a different provider');
      expect(prompt).toContain('claude/claude-default');
      expect(prompt).not.toContain('antigravity/antigravity-default');
    }
    expect(resumed.prompt).toContain('[USER MESSAGE]\nBuild and verify a dashboard');
    policy.allowSubagents = false;
    const disabled = await turn('previous');
    expect(disabled.prompt).toContain('Do not delegate');
    expect(disabled.prompt).not.toContain('spawn_subagent');
  });

  it('repeats the full policy on resume only when changed, compacted, failed or stale', async () => {
    const root = await makeTempDir('vexil-policy-');
    const adapters = {
      codex: createMockAdapter('codex').adapter,
      claude: createMockAdapter('claude').adapter,
      antigravity: createMockAdapter('antigravity').adapter,
    };
    let compact = false;
    let fail = false;
    const start = vi.spyOn(adapters.codex, 'startRun').mockImplementation(async (opts) => {
      opts.onEvent({ type: 'session_init', sessionId: 's1' });
      if (compact) opts.onEvent({ type: 'context_compacted' });
      return {
        provider: 'codex',
        runId: opts.runId,
        getSessionId: () => 's1',
        isTurnActive: () => false,
        sendLiveUpdate: async () => 'injected_mid_turn',
        cancel: async () => {},
        waitForCompletion: async () => {
          if (fail) throw new Error('boom');
          return { outputText: 'ok', sessionId: 's1' };
        },
      };
    });
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY };
    const manager = new SubagentManager({
      adapters, quotaAggregator, defaultCwd: root, getPolicy: () => policy,
      worktreeManager: new WorktreeManager(),
      memoryManager: new SharedMemoryManager({ workspaceMemoryDir: root, enableGlobalMemory: false }),
    });
    const turn = async (resumeSessionId?: string) => {
      const run = await manager.spawnSubagent({
        role: 'Orchestrator', provider: 'codex', model: 'codex-default', effort: 'medium',
        prompt: 'go', permissionMode: 'read-only', workspaceMode: 'shared',
      }, { isOrchestrator: true, resumeSessionId });
      await manager.waitForCompletion(run.id).catch(() => undefined);
      return start.mock.calls.at(-1)![0].prompt;
    };
    const isFull = (prompt: string) => prompt.includes('<orchestrator_policy>\n');

    await turn();
    // The system prompt is not re-applied on resume, so the first resumed turn needs the full block.
    const full = await turn('s1');
    expect(isFull(full)).toBe(true);
    const status = await turn('s1');
    expect(isFull(status)).toBe(false);
    expect(status).toContain('claude/claude-default');
    expect(status).toContain('[USER MESSAGE]\ngo');
    expect(status.length).toBeLessThan(full.length / 5);

    policy.maxConcurrentSubagents += 1;
    expect(isFull(await turn('s1'))).toBe(true);
    compact = true;
    expect(isFull(await turn('s1'))).toBe(false);
    compact = false;
    expect(isFull(await turn('s1'))).toBe(true);
    fail = true;
    expect(isFull(await turn('s1'))).toBe(false);
    fail = false;
    expect(isFull(await turn('s1'))).toBe(true);
    for (let i = 0; i < 9; i++) expect(isFull(await turn('s1'))).toBe(false);
    expect(isFull(await turn('s1'))).toBe(true);
  });

  it('lists only live peers unless finished ones are requested, and caps those', async () => {
    const root = await makeTempDir('vexil-peers-');
    const codex = createMockAdapter('codex');
    const adapters = {
      codex: codex.adapter,
      claude: createMockAdapter('claude').adapter,
      antigravity: createMockAdapter('antigravity').adapter,
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const manager = new SubagentManager({
      adapters, quotaAggregator, defaultCwd: root,
      worktreeManager: new WorktreeManager(),
      memoryManager: new SharedMemoryManager({ workspaceMemoryDir: root, enableGlobalMemory: false }),
    });
    const spawn = (role: string) => manager.spawnSubagent({
      role, provider: 'codex', model: 'codex-default', effort: 'medium',
      prompt: 'work', permissionMode: 'read-only', workspaceMode: 'shared',
    });
    for (let i = 0; i < 12; i++) {
      const run = await spawn(`Done ${i}`);
      codex.finishRun(run.id, 'done');
      await manager.waitForCompletion(run.id);
    }
    const live = await spawn('Live');
    const caller = await spawn('Caller');
    expect(manager.listPeers(caller.id).map((p) => p.runId)).toEqual([live.id]);
    expect(manager.listPeers(caller.id, true)).toHaveLength(11);
    codex.finishRun(live.id, 'done');
    codex.finishRun(caller.id, 'done');
    await Promise.all([live, caller].map((r) => manager.waitForCompletion(r.id)));
  });

  it('keeps recommendations within the model, preset, effort, permission and quota policy', async () => {
    const state = await new QuotaAggregator({
      codex: createMockAdapter('codex').adapter,
      claude: createMockAdapter('claude').adapter,
      antigravity: createMockAdapter('antigravity').adapter,
    }).refreshAll();
    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY, onlyAllowPresets: true, maxEffort: 'medium' as const };
    const candidates = () => delegationOptions(policy, state, [{
      id: 'review', name: 'Review', role: 'Reviewer', provider: 'claude', model: 'claude-default',
      effort: 'medium', permissionMode: 'read-only', workspaceMode: 'shared',
    }], 'codex', []).candidates;
    expect(candidates()).toMatchObject([{
      provider: 'claude', roles: [{ role: 'Reviewer' }], permissions: ['read-only'], efforts: ['low', 'medium'],
    }]);
    policy.minRemainingQuotaPercent = 90;
    expect(candidates()).toEqual([]);
    policy.minRemainingQuotaPercent = 0;
    policy.blockedModelKeys = ['claude:claude-default'];
    expect(candidates()).toEqual([]);
    policy.onlyAllowPresets = false;
    policy.allowedProviders = ['codex'];
    expect(candidates().map(m => m.provider)).toEqual(['codex']);
  });

  it('supports mid-run steer, interrupt_now, broadcast_update, unavailability blocks, and MCP bridge RPC', async () => {
    const root = await makeTempDir('drommedhar-orch-');
    const codexMock = createMockAdapter('codex', 'available');
    const claudeMock = createMockAdapter('claude', 'rate_limited');
    const agyMock = createMockAdapter('antigravity', 'available');

    const adapters = {
      codex: codexMock.adapter,
      claude: claudeMock.adapter,
      antigravity: agyMock.adapter,
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();

    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'mem'),
      enableGlobalMemory: false,
    });
    const worktreeManager = new WorktreeManager();
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager,
      defaultCwd: root,
      getUsageCapPolicy: () => ({ behavior: 'fail', maxWaitMinutes: 60, fallbackOrder: [] }),
    });

    // Unavailable provider should be rejected cleanly
    await expect(
      subagentManager.spawnSubagent({
        role: 'Blocked',
        provider: 'claude',
        model: 'claude-default',
        effort: 'high',
        prompt: 'hello',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      }),
    ).rejects.toThrow(/unavailable/i);

    const run1 = await subagentManager.spawnSubagent({
      role: 'Codex Coder',
      provider: 'codex',
      model: 'codex-default',
      effort: 'high',
      prompt: 'Build feature X',
      permissionMode: 'read-only',
      workspaceMode: 'shared',
    });

    const run2 = await subagentManager.spawnSubagent({
      role: 'Agy Researcher',
      provider: 'antigravity',
      model: 'antigravity-default',
      effort: 'medium',
      prompt: 'Research docs Y',
      permissionMode: 'read-only',
      workspaceMode: 'shared',
    });

    const steerRec = await subagentManager.updateSubagent({
      runId: run1.id,
      message: 'Actually target API v2',
      mode: 'steer',
      source: 'user',
    });
    expect(steerRec.status).toBe('injected_mid_turn');

    const broadcast = await subagentManager.broadcastUpdate({
      runIds: 'all_running',
      message: 'Deadline changed: skip migrations',
      mode: 'interrupt_now',
      source: 'broadcast',
    });
    expect(broadcast).toHaveLength(2);
    expect(broadcast.every((r) => r.status === 'interrupted_and_resumed')).toBe(true);

    // Verify MCP ControlBridgeServer over localhost HTTP
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
    });
    const { url, token } = await bridge.start();
    try {
      const models = await fetch(`${url}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool: 'list_available_models', args: {}, caller: { provider: 'codex' } }),
      });
      expect(await models.json()).toMatchObject({
        ok: true, result: { delegation: {
          slots: 2, coordinator: 'codex',
          candidates: [{ provider: 'antigravity', activeWorkers: 1 }, { provider: 'codex', activeWorkers: 1 }],
        } },
      });
      const memWriteRes = await fetch(`${url}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tool: 'memory_write',
          args: { title: 'Bridge Note', content: 'Written via MCP bridge', tags: ['mcp'] },
          caller: { provider: 'codex', model: 'codex-default', runId: run1.id },
        }),
      });
      const memJson = (await memWriteRes.json()) as { ok: boolean; result: { title: string } };
      expect(memJson.ok).toBe(true);
      expect(memJson.result.title).toBe('Bridge Note');

      codexMock.finishRun(run1.id, 'Codex done');
      agyMock.finishRun(run2.id, 'Agy done');

      const waited = await subagentManager.waitForSubagents([run1.id, run2.id], 5);
      expect(waited.runs.map((w) => w.outputText).sort()).toEqual(['Agy done', 'Codex done']);
    } finally {
      await bridge.stop();
    }
  });

  it('supports interactive ask_user and subagent ask_coordinator escalation with wake-up and relay', async () => {
    const root = await makeTempDir('drommedhar-q-');
    const codexMock = createMockAdapter('codex', 'available');
    const claudeMock = createMockAdapter('claude', 'available');
    const agyMock = createMockAdapter('antigravity', 'available');

    const adapters = {
      codex: codexMock.adapter,
      claude: claudeMock.adapter,
      antigravity: agyMock.adapter,
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'mem'),
      enableGlobalMemory: false,
    });
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: root,
    });

    const orch = await subagentManager.spawnSubagent(
      {
        role: 'Orchestrator',
        provider: 'codex',
        model: 'codex-default',
        effort: 'medium',
        prompt: 'Coordinate task',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      },
      { isOrchestrator: true },
    );

    const child = await subagentManager.spawnSubagent({
      role: 'API Worker',
      provider: 'claude',
      model: 'claude-default',
      effort: 'high',
      prompt: 'Design endpoint',
      permissionMode: 'read-only',
      workspaceMode: 'shared',
      parentRunId: orch.id,
    });

    // Orchestrator starts waiting for child
    const waitPromise = subagentManager.waitForSubagents([child.id], 10, {
      wakeOnSubagentQuestion: true,
    });

    // Child asks coordinator a question
    const childAskPromise = subagentManager.askCoordinator({
      runId: child.id,
      question: 'Should we use REST or GraphQL?',
      options: [{ label: 'REST' }, { label: 'GraphQL' }],
    });

    // Coordinator wakes up immediately with the pending subagent question!
    const wakeResult = await waitPromise;
    expect(wakeResult.wokeForSubagentQuestions).toBe(true);
    expect(wakeResult.pendingSubagentQuestions).toHaveLength(1);
    const sqId = wakeResult.pendingSubagentQuestions[0]!.id;

    // Coordinator escalates to user with relayToSubagentQuestionId
    const askUserPromise = subagentManager.askUser({
      runId: orch.id,
      title: 'API Protocol Choice',
      relayToSubagentQuestionId: sqId,
      questions: [
        {
          id: 'proto',
          question: 'Which API protocol?',
          options: [{ label: 'REST', recommended: true }, { label: 'GraphQL' }],
        },
      ],
    });

    const pendingForUi = subagentManager.getPendingUserQuestions();
    expect(pendingForUi).toHaveLength(1);
    expect(pendingForUi[0]?.forwardedFromSubagent?.role).toBe('API Worker');
    await expect(subagentManager.askUser({
      runId: orch.id, questions: [{ id: 'later', question: 'Another choice?', options: [] }],
    })).rejects.toThrow('Wait for the current');
    expect(subagentManager.answerUserQuestion(pendingForUi[0]!.id, [])).toBe(false);
    expect(subagentManager.getPendingUserQuestions()).toHaveLength(1);

    // User picks REST + adds custom answer
    subagentManager.answerUserQuestion(pendingForUi[0]!.id, [
      { itemId: 'proto', selectedOptions: ['REST'], customAnswer: 'Use /v2 prefix' },
    ]);

    const userRes = await askUserPromise;
    expect(userRes.answers[0]?.summary).toBe('REST | Use /v2 prefix');

    // Waiting child automatically receives the relayed user answer!
    const childAnswer = await childAskPromise;
    expect(childAnswer.answeredBy).toBe('user');
    expect(childAnswer.answer).toBe('REST | Use /v2 prefix');

    const grouped = subagentManager.askUser({
      runId: orch.id,
      questions: [
        { id: 'target', question: 'Where?', options: [] },
        { id: 'version', question: 'Which version?', options: [] },
      ],
    });
    const card = subagentManager.getPendingUserQuestions()[0]!;
    const target = { itemId: 'target', selectedOptions: [], customAnswer: 'Local' };
    expect(subagentManager.answerUserQuestion(card.id, [target])).toBe(false);
    expect(subagentManager.answerUserQuestion(card.id, [
      target, { itemId: 'version', selectedOptions: [], customAnswer: '2' },
    ])).toBe(true);
    expect((await grouped).answers.map(a => a.summary)).toEqual(['Local', '2']);

    codexMock.finishRun(orch.id, 'done');
    claudeMock.finishRun(child.id, 'done');
  });

  it('routes manually spawned subagent questions to coordinator queue instead of asking user directly and blocks direct ask_user from subagents', async () => {
    const root = await makeTempDir('drommedhar-route-');
    const codexMock = createMockAdapter('codex', 'available');
    const claudeMock = createMockAdapter('claude', 'available');
    const agyMock = createMockAdapter('antigravity', 'available');

    const adapters = {
      codex: codexMock.adapter,
      claude: claudeMock.adapter,
      antigravity: agyMock.adapter,
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'mem'),
      enableGlobalMemory: false,
    });
    const routedQuestions: string[] = [];
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: root,
      onSubagentQuestion: (q) => routedQuestions.push(q.id),
    });

    const manualChild = await subagentManager.spawnSubagent({
      role: 'Manual Worker',
      provider: 'claude',
      model: 'claude-default',
      effort: 'medium',
      prompt: 'Inspect API',
      permissionMode: 'read-only',
      workspaceMode: 'shared',
    });

    const askPromise = subagentManager.askCoordinator({
      runId: manualChild.id,
      question: 'Which config file should I update?',
    });

    // Must NOT bypass orchestrator by creating a user question directly
    expect(subagentManager.getPendingUserQuestions()).toHaveLength(0);
    expect(subagentManager.getPendingSubagentQuestions()).toHaveLength(1);
    expect(routedQuestions).toHaveLength(1);

    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
    });
    const { url, token } = await bridge.start();
    try {
      // Subagents must not be allowed to call ask_user directly via MCP bridge
      const directUserResp = await fetch(`${url}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tool: 'ask_user',
          args: { questions: [{ question: 'Bypass orchestrator?' }] },
          caller: { runId: manualChild.id, provider: 'claude', model: 'claude-default' },
        }),
      });
      const directUserJson = (await directUserResp.json()) as { ok: boolean; error?: string };
      expect(directUserJson.ok).toBe(false);
      expect(directUserJson.error).toMatch(/ask_coordinator/i);

      // Orchestrator answers the routed question directly
      expect(subagentManager.answerSubagentQuestion(routedQuestions[0]!, 'Update config.prod.json', 'coordinator')).toBe(true);
      const answer = await askPromise;
      expect(answer).toEqual({ answeredBy: 'coordinator', answer: 'Update config.prod.json' });

      // Cancelling a subagent with a pending question rejects and cleans up the question
      const secondAsk = subagentManager.askCoordinator({
        runId: manualChild.id,
        question: 'Another question before cancel?',
      });
      expect(subagentManager.getPendingSubagentQuestions()).toHaveLength(1);
      await subagentManager.cancelSubagent(manualChild.id);
      await expect(secondAsk).rejects.toThrow(/cancelled/i);
      expect(subagentManager.getPendingSubagentQuestions()).toHaveLength(0);
    } finally {
      await bridge.stop();
    }
  });

  it('keeps healthy buckets on partially_available multi-bucket providers eligible and exposes reserve warnings', async () => {
    const root = await makeTempDir('vexil-partial-agy-');
    const now = new Date().toISOString();

    const makeAdapter = (
      provider: ProviderId,
      snapshot: ProviderQuotaSnapshot,
      models: Array<{ id: string; displayName: string }>,
    ): ProviderAdapter => ({
      provider,
      async discover() {
        return {
          snapshot,
          models: models.map((m) => ({
            provider,
            id: m.id,
            displayName: m.displayName,
            supportedEfforts: ['medium', 'high'],
            defaultEffort: 'high',
            isAvailable: true,
          })),
        };
      },
      async startRun() {
        throw new Error('not needed');
      },
      async dispose() {},
    });

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: makeAdapter(
        'codex',
        {
          provider: 'codex',
          availability: 'available',
          buckets: [
            {
              id: 'codex-main',
              label: 'Codex',
              provider: 'codex',
              scope: 'shared',
              matchedModelIds: '*',
              window5h: { usedPercent: 65, remainingPercent: 35, windowMins: 300 },
              status: 'ok',
            },
          ],
          fetchedAt: now,
          source: 'live',
          isStale: false,
        },
        [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }],
      ),
      claude: makeAdapter(
        'claude',
        {
          provider: 'claude',
          availability: 'available',
          buckets: [
            {
              id: 'claude-shared',
              label: 'Claude',
              provider: 'claude',
              scope: 'shared',
              matchedModelIds: '*',
              window5h: { usedPercent: 92, remainingPercent: 8, windowMins: 300 },
              status: 'warning',
            },
          ],
          fetchedAt: now,
          source: 'live',
          isStale: false,
        },
        [{ id: 'opus', displayName: 'Opus' }],
      ),
      antigravity: makeAdapter(
        'antigravity',
        {
          provider: 'antigravity',
          availability: 'partially_available',
          unavailableReason: 'Claude and GPT models unavailable (5h limit reached)',
          buckets: [
            {
              id: 'agy-gemini',
              label: 'Gemini Models',
              provider: 'antigravity',
              scope: 'model_group',
              matchedModelIds: ['gemini-4-neon'],
              window5h: { usedPercent: 6, remainingPercent: 94, windowMins: 300 },
              windowWeekly: { usedPercent: 4, remainingPercent: 96, windowMins: 10080 },
              status: 'ok',
            },
            {
              id: 'agy-3p',
              label: 'Claude and GPT models',
              provider: 'antigravity',
              scope: 'model_group',
              matchedModelIds: ['claude-opus-5-5'],
              window5h: { usedPercent: 100, remainingPercent: 0, windowMins: 300 },
              windowWeekly: { usedPercent: 50, remainingPercent: 50, windowMins: 10080 },
              status: 'exhausted',
              unavailableReason: '5h limit reached',
            },
          ],
          fetchedAt: now,
          source: 'live',
          isStale: false,
        },
        [
          { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
          { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        ],
      ),
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    const state = await quotaAggregator.refreshAll();
    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY, orchestratorReserveQuotaPercent: 10 };

    // Coordinator on claude/opus (8% remaining <= 10% reserve):
    // 1. antigravity/gemini-4-neon (94% remaining) ranks FIRST even though antigravity is partially_available!
    // 2. antigravity/claude-opus-5-5 (exhausted bucket) is excluded.
    // 3. claude/opus is excluded from subagent candidates because it is within the 10% Orchestrator reserve.
    const opts = delegationOptions(policy, state, [], 'claude', [], 'opus');
    expect(opts.candidates.map((c) => `${c.provider}/${c.model}`)).toEqual([
      'antigravity/gemini-4-neon',
      'codex/gpt-5-codex',
    ]);
    expect(opts.candidates[0]?.remaining5hPercent).toBe(94);
    expect(opts.candidates[0]?.bucketLabel).toBe('Gemini Models');

    // Reserve warning triggers for claude/opus at 8% <= 10%
    const reserveWarn = buildOrchestratorReserveWarning(policy, state, 'claude', 'opus');
    expect(reserveWarn.triggered).toBe(true);
    expect(reserveWarn.text).toContain('<orchestrator_quota_reserve_warning>');
    expect(reserveWarn.text).toContain('memory_write');

    // Prompt mentions partially_available guidance and reserve warning
    const prompt = formatPolicyForPrompt(policy, state, [], 'claude', [], 'opus');
    expect(prompt).toContain('NEVER ignore a `partially_available` provider');
    expect(prompt).toContain('antigravity/gemini-4-neon');
    expect(prompt).toContain('<orchestrator_quota_reserve_warning>');

    // ControlBridgeServer list_available_models clarifies partially_available buckets
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'mem'),
      enableGlobalMemory: false,
    });
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: root,
      getPolicy: () => policy,
    });
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
      getPolicy: () => policy,
    });
    const { url, token } = await bridge.start();
    try {
      const resp = await fetch(`${url}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          tool: 'list_available_models',
          args: {},
          caller: { provider: 'claude', model: 'opus' },
        }),
      });
      const json = (await resp.json()) as {
        ok: boolean;
        result: {
          providers: Array<{
            provider: string;
            availability: string;
            unavailableReason?: string;
            availabilityNote?: string;
            availableBuckets: string[];
            exhaustedBuckets: string[];
          }>;
          models: Array<{
            provider: string;
            id: string;
            allowedForOrchestrator: boolean;
            remaining5hPercent?: number;
          }>;
        };
      };
      expect(json.ok).toBe(true);
      const agyProv = json.result.providers.find((p) => p.provider === 'antigravity');
      expect(agyProv?.availability).toBe('partially_available');
      expect(agyProv?.unavailableReason).toBeUndefined();
      expect(agyProv?.availableBuckets).toEqual(['Gemini Models']);
      expect(agyProv?.exhaustedBuckets).toEqual(['Claude and GPT models']);
      expect(agyProv?.availabilityNote).toContain('Gemini Models');

      const neon = json.result.models.find((m) => m.id === 'gemini-4-neon');
      const agyClaude = json.result.models.find((m) => m.id === 'claude-opus-5-5');
      expect(neon?.allowedForOrchestrator).toBe(true);
      expect(neon?.remaining5hPercent).toBe(94);
      expect(agyClaude?.allowedForOrchestrator).toBe(false);
    } finally {
      await bridge.stop();
    }
  });

  it('enforces Strict Orchestrator Mode in policy prompt, Claude tools, and SubagentManager', async () => {
    const root = await makeTempDir('vexil-strict-orch-');
    const capturedCalls: Array<{
      role: string;
      permissionMode: string;
      restrictToCoordination?: boolean;
      systemPrompt?: string;
    }> = [];

    const makeCapturingAdapter = (provider: ProviderId): ProviderAdapter => ({
      provider,
      async discover() {
        return {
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
              id: `${provider}-model`,
              displayName: `${provider} Model`,
              supportedEfforts: ['medium', 'high'],
              defaultEffort: 'high',
              isAvailable: true,
            },
          ],
        };
      },
      async startRun(opts) {
        capturedCalls.push({
          role: opts.systemPrompt?.includes('Main Orchestrator') ? 'Orchestrator' : 'Worker',
          permissionMode: opts.permissionMode,
          restrictToCoordination: opts.restrictToCoordination,
          systemPrompt: opts.systemPrompt,
        });
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => false,
          sendLiveUpdate: async () => 'delivered_next_turn',
          cancel: async () => {},
          waitForCompletion: async () => ({ outputText: 'ok', sessionId: `sess-${opts.runId}` }),
        };
      },
      async dispose() {},
    });

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: makeCapturingAdapter('codex'),
      claude: makeCapturingAdapter('claude'),
      antigravity: makeCapturingAdapter('antigravity'),
      lmstudio: makeCapturingAdapter('lmstudio'),
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    const state = await quotaAggregator.refreshAll();

    // 1. Prompt rules forbid direct execution and remove the "simple task" loophole
    const strictPrompt = formatPolicyForPrompt(
      DEFAULT_ORCHESTRATOR_POLICY,
      state,
      [],
      'claude',
      [],
      'claude-model',
    );
    expect(strictPrompt).toContain('orchestratorDelegationOnly: true');
    expect(strictPrompt).toContain('ORCHESTRATE ONLY, NEVER DO WORK YOURSELF');
    expect(strictPrompt).not.toContain('Handle simple or tightly coupled tasks directly');

    // When all concurrent slots are full, prompt still tells Orchestrator NOT to do work itself
    const busyRun = {
      id: 'run-busy-1',
      role: 'Worker',
      provider: 'codex' as const,
      model: 'codex-model',
      effort: 'high' as const,
      permissionMode: 'accept-edits' as const,
      workspaceMode: 'shared' as const,
      cwd: root,
      status: 'running' as const,
      prompt: 'work',
      startedAt: new Date().toISOString(),
      outputText: '',
      thoughtsText: '',
      toolCalls: [],
      updates: [],
      todos: [],
    };
    const fullSlotsPrompt = formatPolicyForPrompt(
      { ...DEFAULT_ORCHESTRATOR_POLICY, maxConcurrentSubagents: 1 },
      state,
      [],
      'claude',
      [busyRun],
      'claude-model',
    );
    expect(fullSlotsPrompt).toContain('All concurrent worker slots are currently occupied');
    expect(fullSlotsPrompt).toContain('Do NOT start doing the work yourself');

    // 2. Claude permission mapper strips Bash/Edit/Write/Agent/Task when restrictToCoordination=true
    const claudeStrict = mapClaudePermissionMode('full-auto', true);
    expect(claudeStrict.permissionMode).toBe('default');
    expect(claudeStrict.extraArgs).toContain('--disallowedTools');
    const disallowedIdx = claudeStrict.extraArgs.indexOf('--disallowedTools');
    expect(claudeStrict.extraArgs[disallowedIdx + 1]).toContain('Bash');
    expect(claudeStrict.extraArgs[disallowedIdx + 1]).toContain('Edit');
    expect(claudeStrict.extraArgs[disallowedIdx + 1]).toContain('Write');
    expect(claudeStrict.extraArgs[disallowedIdx + 1]).toContain('Agent');

    // 3. SubagentManager forces Orchestrator to read-only + restrictToCoordination=true,
    // while leaving regular workers unrestricted to their requested permissionMode.
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, 'mem'),
      enableGlobalMemory: false,
    });
    const manager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: root,
      getPolicy: () => DEFAULT_ORCHESTRATOR_POLICY,
    });

    const orchRun = await manager.spawnSubagent(
      {
        role: 'Orchestrator',
        provider: 'claude',
        model: 'claude-model',
        effort: 'high',
        prompt: 'Coordinate the refactor',
        permissionMode: 'full-auto',
        workspaceMode: 'shared',
      },
      { isOrchestrator: true },
    );
    await manager.waitForCompletion(orchRun.id);

    const workerRun = await manager.spawnSubagent({
      role: 'Implementer',
      provider: 'codex',
      model: 'codex-model',
      effort: 'high',
      prompt: 'Apply edits',
      permissionMode: 'accept-edits',
      workspaceMode: 'shared',
    });
    await manager.waitForCompletion(workerRun.id);

    expect(orchRun.permissionMode).toBe('read-only');
    expect(capturedCalls[0]?.role).toBe('Orchestrator');
    expect(capturedCalls[0]?.permissionMode).toBe('read-only');
    expect(capturedCalls[0]?.restrictToCoordination).toBe(true);
    expect(capturedCalls[0]?.systemPrompt).toContain('STRICT ORCHESTRATOR RULE');

    expect(workerRun.permissionMode).toBe('accept-edits');
    expect(capturedCalls[1]?.role).toBe('Worker');
    expect(capturedCalls[1]?.permissionMode).toBe('accept-edits');
    expect(capturedCalls[1]?.restrictToCoordination).toBe(false);
  });
});
