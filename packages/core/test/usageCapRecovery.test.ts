import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ORCHESTRATOR_POLICY, ProviderQuotaSnapshotSchema, WebviewToHostMessageSchema } from '@drommedhar/shared';
import type {
  ModelDescriptor,
  ProviderId,
  ProviderQuotaSnapshot,
  UsageCapPolicy,
} from '@drommedhar/shared';
import {
  AccountPool,
  accountEnvironment,
  readProviderAccounts,
  updateProviderAccounts,
  accountQuotaForAgent,
  buildOrchestratorReserveWarning,
  formatPolicyForPrompt,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  extractLatestStepLine,
  isRateLimitErrorMessage,
  type LiveRunHandle,
  type ProviderAdapter,
  type StartRunOptions,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function makeModel(
  provider: ProviderId,
  id: string,
  displayName: string,
  isAvailable: boolean,
): ModelDescriptor {
  return {
    provider,
    id,
    displayName,
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    bucketId: `${provider}-shared`,
    isAvailable,
    unavailableReason: isAvailable ? undefined : '5h quota exhausted',
  };
}

function makeQuota(
  provider: ProviderId,
  availability: ProviderQuotaSnapshot['availability'],
  remaining5h: number,
): ProviderQuotaSnapshot {
  return {
    provider,
    availability,
    unavailableReason: availability === 'rate_limited' ? '5h usage limit reached' : undefined,
    buckets: [
      {
        id: `${provider}-shared`,
        label: 'All Models',
        provider,
        scope: 'shared',
        matchedModelIds: '*',
        status: remaining5h <= 0 ? 'exhausted' : 'ok',
        window5h: {
          windowMins: 300,
          usedPercent: 100 - remaining5h,
          remainingPercent: remaining5h,
          resetsAt: new Date(Date.now() + 300_000).toISOString(),
        },
      },
    ],
    fetchedAt: new Date().toISOString(),
    source: 'live',
    isStale: false,
  };
}

function makeFakeHandle(outputText: string, sessionId = 'sess-1'): LiveRunHandle {
  return {
    async sendLiveUpdate() {
      return 'injected_mid_turn';
    },
    async cancel() {},
    async waitForCompletion() {
      return { outputText, sessionId };
    },
  };
}

describe('Usage-cap recovery & live step extraction', () => {
  it('extracts newest meaningful step line and detects rate-limit messages', () => {
    expect(isRateLimitErrorMessage('Error 429: Too Many Requests - 5-hour limit reached')).toBe(true);
    expect(isRateLimitErrorMessage('SyntaxError: unexpected token')).toBe(false);

    const step = extractLatestStepLine('### Heading\n```ts\nconst x = 1;\n```\n- **Checking** `auth.ts` tokens');
    expect(step).toBe('Checking auth.ts tokens');
  });

  it('pre-flight auto-fallbacks to another available provider when capped', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-cap-preflight-'));
    tempDirs.push(tmpRoot);

    const startedOn: Array<{ provider: ProviderId; model: string }> = [];

    const makeAdapter = (
      provider: ProviderId,
      availability: ProviderQuotaSnapshot['availability'],
      remaining: number,
      modelId: string,
    ): ProviderAdapter => ({
      provider,
      async discover() {
        return {
          snapshot: makeQuota(provider, availability, remaining),
          models: [makeModel(provider, modelId, modelId, availability === 'available')],
        };
      },
      async startRun(opts: StartRunOptions) {
        startedOn.push({ provider, model: opts.model });
        opts.onEvent({ type: 'thought_delta', text: 'Planning next action' });
        opts.onEvent({ type: 'text_delta', text: 'Done via fallback.' });
        return makeFakeHandle('Done via fallback.');
      },
      async dispose() {},
    });

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: makeAdapter('codex', 'rate_limited', 0, 'gpt-6-luna'),
      claude: makeAdapter('claude', 'available', 85, 'sonnet'),
      antigravity: makeAdapter('antigravity', 'available', 40, 'gemini-4-neon'),
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();

    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(tmpRoot, 'memory'),
      enableGlobalMemory: false,
    });
    const capPolicy: UsageCapPolicy = {
      behavior: 'fallback_model',
      maxWaitMinutes: 30,
      fallbackOrder: [],
    };
    const notices: string[] = [];

    const mgr = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: tmpRoot,
      getUsageCapPolicy: () => capPolicy,
      onNotice: (m) => notices.push(m),
    });

    const run = await mgr.spawnSubagent({
      role: 'Implementer',
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'high',
      prompt: 'Fix the bug',
    });

    const res = await mgr.waitForSubagents([run.id], 5);
    expect(startedOn).toEqual([{ provider: 'claude', model: 'sonnet' }]);
    expect(res.runs[0]?.status).toBe('completed');
    expect(res.runs[0]?.provider).toBe('claude');
    expect(mgr.getRun(run.id)?.fallbackNotice).toContain('Auto-switched');
    expect(notices.length).toBe(1);
  });

  it.each([false, true])('recovers mid-run with a spare account present = %s', async (spare) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-cap-midrun-'));
    tempDirs.push(tmpRoot);

    let receivedFallbackPrompt = '';

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: {
        provider: 'codex',
        async discover() {
          return {
            snapshot: makeQuota('codex', 'available', 10),
            models: [makeModel('codex', 'gpt-6-luna', 'GPT-6-Luna', true)],
          };
        },
        async startRun(opts) {
          opts.onEvent({ type: 'text_delta', text: 'Partial step 1 complete.' });
          return {
            async sendLiveUpdate() {
              return 'injected_mid_turn';
            },
            async cancel() {},
            async waitForCompletion() {
              throw new Error('429 Too Many Requests: usage limit reached');
            },
          };
        },
        async dispose() {},
      },
      claude: {
        provider: 'claude',
        async discover() {
          return {
            snapshot: makeQuota('claude', 'available', 90),
            models: [makeModel('claude', 'sonnet', 'Sonnet 5.5', true)],
          };
        },
        async startRun(opts) {
          receivedFallbackPrompt = opts.prompt;
          opts.onEvent({ type: 'text_delta', text: '\nFinished step 2 on Claude.' });
          return makeFakeHandle('Finished step 2 on Claude.');
        },
        async dispose() {},
      },
      antigravity: {
        provider: 'antigravity',
        async discover() {
          return {
            snapshot: makeQuota('antigravity', 'rate_limited', 0),
            models: [makeModel('antigravity', 'gemini-4-neon', 'Gemini 4 Neon', false)],
          };
        },
        async startRun() {
          throw new Error('should not run');
        },
        async dispose() {},
      },
    };

    if (spare) {
      const first = adapters.codex;
      adapters.codex = new AccountPool('codex', ['default', 'work'], (name) =>
        name === 'default' ? first : {
          ...first,
          async startRun(opts) {
            receivedFallbackPrompt = opts.prompt;
            return makeFakeHandle('Finished on work.');
          },
        }, () => {});
    }

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();

    const mgr = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager: new SharedMemoryManager({
        workspaceMemoryDir: path.join(tmpRoot, 'memory'),
        enableGlobalMemory: false,
      }),
      worktreeManager: new WorktreeManager(),
      defaultCwd: tmpRoot,
      getUsageCapPolicy: () => ({
        behavior: 'fallback_model',
        maxWaitMinutes: 30,
        fallbackOrder: [{ provider: 'claude', model: 'sonnet' }],
      }),
    });

    const run = await mgr.spawnSubagent({
      role: 'Researcher',
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'medium',
      prompt: 'Analyze the module',
    });

    const res = await mgr.waitForSubagents([run.id], 5);
    expect(res.runs[0]?.status).toBe('completed');
    expect(res.runs[0]?.provider).toBe(spare ? 'codex' : 'claude');
    if (spare) expect(mgr.getRun(run.id)?.sessionId).toBe('vexil:work:sess-1');
    expect(receivedFallbackPrompt).toContain('HANDOFF AFTER USAGE CAP');
    expect(receivedFallbackPrompt).toContain('Partial step 1 complete.');
  });

  it('waits in waiting_for_quota and resumes automatically when wait_for_reset is selected', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-cap-wait-'));
    tempDirs.push(tmpRoot);

    let discoverCalls = 0;
    const observedStatuses: string[] = [];

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: {
        provider: 'codex',
        async discover() {
          discoverCalls += 1;
          // Exhausted on initial discovery, restored on second poll!
          const ready = discoverCalls >= 2;
          return {
            snapshot: makeQuota('codex', ready ? 'available' : 'rate_limited', ready ? 100 : 0),
            models: [makeModel('codex', 'gpt-6-luna', 'GPT-6-Luna', ready)],
          };
        },
        async startRun(opts) {
          opts.onEvent({ type: 'text_delta', text: 'Resumed after quota reset!' });
          return makeFakeHandle('Resumed after quota reset!');
        },
        async dispose() {},
      },
      claude: {
        provider: 'claude',
        async discover() {
          return {
            snapshot: makeQuota('claude', 'available', 90),
            models: [makeModel('claude', 'sonnet', 'Sonnet 5.5', true)],
          };
        },
        async startRun() {
          throw new Error('should not switch to claude when wait_for_reset is set');
        },
        async dispose() {},
      },
      antigravity: {
        provider: 'antigravity',
        async discover() {
          return {
            snapshot: makeQuota('antigravity', 'available', 90),
            models: [makeModel('antigravity', 'gemini-4-neon', 'Gemini 4 Neon', true)],
          };
        },
        async startRun() {
          throw new Error('should not switch to antigravity when wait_for_reset is set');
        },
        async dispose() {},
      },
    };

    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();

    const mgr = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager: new SharedMemoryManager({
        workspaceMemoryDir: path.join(tmpRoot, 'memory'),
        enableGlobalMemory: false,
      }),
      worktreeManager: new WorktreeManager(),
      defaultCwd: tmpRoot,
      quotaPollIntervalMs: 40,
      getUsageCapPolicy: () => ({
        behavior: 'wait_for_reset',
        maxWaitMinutes: 5,
        fallbackOrder: [],
      }),
    });

    mgr.onChange(() => {
      const r = mgr.getRuns()[0];
      if (r) observedStatuses.push(r.status);
    });

    const run = await mgr.spawnSubagent({
      role: 'Coder',
      provider: 'codex',
      model: 'gpt-6-luna',
      effort: 'high',
      prompt: 'Wait for codex and run',
    });

    expect(run.status).toBe('waiting_for_quota');
    const res = await mgr.waitForSubagents([run.id], 5);
    expect(observedStatuses).toContain('waiting_for_quota');
    expect(res.runs[0]?.status).toBe('completed');
    expect(res.runs[0]?.provider).toBe('codex');
    expect(res.runs[0]?.outputText).toBe('Resumed after quota reset!');
  });
});

describe('Provider account routing', () => {
  it('reads named profiles and rejects duplicates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-accounts-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'accounts.json');
    expect(readProviderAccounts(file)).toEqual({});
    await fs.writeFile(file, '{"claude":["default","work"]}');
    expect(readProviderAccounts(file).claude).toEqual(['default', 'work']);
    await fs.writeFile(file, '{"codex":["work","work"]}');
    expect(() => readProviderAccounts(file)).toThrow('Invalid provider accounts');
    expect(accountEnvironment('codex', 'default')).toBeUndefined();
    expect(accountEnvironment('codex', 'work')?.CODEX_HOME)
      .toBe(path.join(os.homedir(), '.vexil', 'accounts', 'codex', 'work'));
    expect(accountEnvironment('claude', 'work')?.CLAUDE_CONFIG_DIR)
      .toBe(path.join(os.homedir(), '.vexil', 'accounts', 'claude', 'work'));
  });

  it('persists validated Settings actions across providers and protects the last profile', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-ui-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'accounts.json');
    const add = { type: 'provider_account', action: 'add', provider: 'claude', name: 'work' } as const;
    expect(WebviewToHostMessageSchema.parse(add)).toEqual(add);
    expect(WebviewToHostMessageSchema.safeParse({ ...add, name: '../work' }).success).toBe(false);
    await Promise.all([updateProviderAccounts(add, file), updateProviderAccounts({ ...add, provider: 'codex' }, file)]);
    await expect(updateProviderAccounts(add, file)).rejects.toThrow('already exists');
    await updateProviderAccounts({ ...add, action: 'remove' }, file);
    await expect(updateProviderAccounts({ ...add, action: 'remove', name: 'default' }, file)).rejects.toThrow('at least one');
    expect(readProviderAccounts(file)).toEqual({ claude: ['default'], codex: ['default', 'work'] });
  });

  it('reloads profiles, reports independent quotas and checks the active profile reserve', async () => {
    let names = ['default'];
    const disposed: string[] = [];
    const pool = new AccountPool('claude', names, (name) => ({
      provider: 'claude',
      async discover() {
        return {
          snapshot: { ...makeQuota('claude', 'available', name === 'work' ? 8 : 80), accountLabel: 'private@example.test' },
          models: [makeModel('claude', 'sonnet', 'Sonnet', true)],
        };
      },
      async startRun() { throw new Error('unexpected run'); },
      async dispose() { disposed.push(name); },
    }), () => {}, () => names);
    expect((await pool.discover()).snapshot.accounts).toBeUndefined();
    names = ['default', 'work'];
    const { snapshot, models } = await pool.discover();
    const accounts = ProviderQuotaSnapshotSchema.parse(snapshot).accounts!.map(accountQuotaForAgent);
    expect(accounts.map((a) => a.buckets[0]?.remaining5hPercent)).toEqual([80, 8]);
    expect(accounts.map((a) => a.nextForModels)).toEqual([['sonnet'], []]);
    expect(JSON.stringify(accounts)).not.toContain('private@example.test');
    const quotas = {
      claude: snapshot, codex: makeQuota('codex', 'disabled', 0),
      antigravity: makeQuota('antigravity', 'disabled', 0), lmstudio: makeQuota('lmstudio', 'disabled', 0),
    };
    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY, orchestratorReserveQuotaPercent: 10 };
    const state = { quotas, models };
    const prompt = formatPolicyForPrompt(policy, state, [], 'claude', [], 'sonnet');
    expect(prompt).toContain('claude/work');
    expect(prompt).toContain('5h 8% remaining');
    expect(prompt).not.toContain('private@example.test');
    expect(buildOrchestratorReserveWarning(policy, state, 'claude', 'sonnet', 'work').triggered).toBe(true);
    expect(buildOrchestratorReserveWarning(policy, state, 'claude', 'sonnet', 'default').triggered).toBe(false);
    names = ['default'];
    expect((await pool.discover()).snapshot.accounts).toBeUndefined();
    expect(disposed).toEqual(['work']);
  });

  it('rotates eligible profiles, routes native session IDs and applies live limits', async () => {
    const calls: [string, string | undefined][] = [];
    const sessions: string[] = [];
    const updates = new Map<string, (snapshot: ProviderQuotaSnapshot) => void>();
    const pool = new AccountPool('claude', ['default', 'broken', 'work'], (name, _, update) => {
      updates.set(name, update);
      return {
        provider: 'claude',
        async discover() {
          if (name === 'broken') throw new Error('offline');
          return {
            snapshot: makeQuota('claude', 'available', 90),
            models: [makeModel('claude', 'sonnet', 'Sonnet', true)],
          };
        },
        async startRun(opts) {
          calls.push([name, opts.resumeSessionId]);
          opts.onEvent({ type: 'session_init', sessionId: 'native' });
          return { ...makeFakeHandle('ok', 'native'), getSessionId: () => 'native' };
        },
        async dispose() {},
      };
    }, () => {});
    const { models, snapshot } = await pool.discover();
    expect(models).toHaveLength(1);
    expect(snapshot.buckets.map((b) => b.id)).toEqual(['default:claude-shared', 'work:claude-shared']);
    const start = (resumeSessionId?: string) => pool.startRun({
      runId: 'run', model: 'sonnet', effort: 'default', prompt: 'test',
      cwd: '.', permissionMode: 'read-only', resumeSessionId,
      onEvent(event) {
        if (event.type === 'session_init') sessions.push(event.sessionId);
      },
    });
    const [, second] = await Promise.all([start(), start()]);
    expect(sessions).toEqual(['native', 'vexil:work:native']);
    expect(second.getSessionId()).toBe(sessions[1]);
    await start((await second.waitForCompletion()).sessionId);
    updates.get('default')!(makeQuota('claude', 'rate_limited', 0));
    expect(pool.sessionReady('native', 'sonnet')).toBe(false);
    expect(pool.sessionReady('vexil:work:native', 'sonnet')).toBe(true);
    expect(pool.nextAccount('sonnet', new Set(), () => false)).toBeUndefined();
    await expect(start('native')).rejects.toThrow('Quota exhausted');
    await start();
    expect(calls).toEqual([
      ['default', undefined], ['work', undefined], ['work', 'native'], ['work', undefined],
    ]);
    await expect(start('vexil:removed:native')).rejects.toThrow('missing');
  });
});
