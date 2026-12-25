import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ModelDescriptor,
  ProviderId,
  ProviderQuotaSnapshot,
  SpawnSubagentRequest,
  SubagentRun,
} from '@drommedhar/shared';
import {
  ControlBridgeServer,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  type LiveRunHandle,
  type ProviderAdapter,
  type RunStartOptions,
} from '@drommedhar/core';
import { ClusterManager } from '../src/clusterManager.js';
import { NetworkStore } from '../src/networkConfig.js';
import { pairWithHost } from '../src/remoteClient.js';
import { RemoteGateway, type RemoteWorkspaceHandle } from '../src/remoteGateway.js';

function createMockAdapter(provider: ProviderId, delayMs = 20): ProviderAdapter {
  const models: ModelDescriptor[] = [
    {
      id: `${provider}-default`,
      provider,
      displayName: `${provider} Default`,
      supportedEfforts: ['default', 'low', 'medium', 'high'],
      defaultEffort: 'high',
      isAvailable: true,
      isDefault: true,
      isHidden: false,
    },
  ];
  const quota: ProviderQuotaSnapshot = {
    provider,
    availability: 'available',
    buckets: [],
    fetchedAt: new Date().toISOString(),
  };

  return {
    provider,
    async checkAvailability() {
      return quota;
    },
    async listModels() {
      return models;
    },
    async startRun(opts: RunStartOptions): Promise<LiveRunHandle> {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const timer = setTimeout(() => {
        opts.onEvent({ type: 'text_delta', text: `[local:${provider}] ${opts.prompt}` });
        resolveDone();
      }, delayMs);

      return {
        runId: opts.runId,
        async sendLiveUpdate() {
          return 'injected_mid_turn';
        },
        async cancel() {
          clearTimeout(timer);
          resolveDone();
        },
        async waitForCompletion() {
          await done;
          return { sessionId: `sess-${opts.runId}`, finalText: `[local:${provider}] ${opts.prompt}` };
        },
      };
    },
    async dispose() {},
  };
}

describe('Multi-PC Cluster Parallel Execution under One Main Coordinator', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('pairs a remote worker PC, spreads parallel subagents across local + remote PC, forwards live steers, and pulls remote diffs locally', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-cluster-test-'));
    const workerStorage = path.join(tmpRoot, 'worker-storage');
    const coordStorage = path.join(tmpRoot, 'coord-storage');
    const coordWorkspace = path.join(tmpRoot, 'my-project');
    const workerWorkspace = path.join(tmpRoot, 'worker-clone', 'my-project');
    await fs.mkdir(coordWorkspace, { recursive: true });
    await fs.mkdir(workerWorkspace, { recursive: true });
    cleanups.push(async () => {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const spawnedOnWorker: Array<{ req: SpawnSubagentRequest; updates: string[]; appliedRemote: boolean }> = [];
    const workerRuns = new Map<string, SubagentRun>();

    const mockWorkerHandle: RemoteWorkspaceHandle = {
      id: 'worker-ws-1',
      workspaceRoot: workerWorkspace,
      name: 'my-project',
      health: () => ({
        type: 'health',
        workspace: workerWorkspace,
        pid: process.pid,
        agents: [],
        pending: 0,
        queued: 0,
        busy: false,
      }),
      dispatch: () => {},
      attachRemote: () => ({ setSubscribed: () => {}, detach: () => {} }),
      shutdown: () => true,
      cluster: {
        getCapabilities: () => ({
          providers: [
            {
              provider: 'codex',
              availability: 'available',
              availableModels: ['codex-default'],
              minRemainingPercent: 92,
            },
            {
              provider: 'claude',
              availability: 'available',
              availableModels: ['claude-default'],
              minRemainingPercent: 88,
            },
          ],
          activeSubagents: 0,
          maxConcurrentSubagents: 4,
        }),
        getGitRemoteUrl: async () => undefined,
        spawnWorkerSubagent: async (req, _inline, onEvent) => {
          const remoteRunId = `remote-run-${spawnedOnWorker.length + 1}`;
          const rec = { req, updates: [] as string[], appliedRemote: false };
          spawnedOnWorker.push(rec);

          const run: SubagentRun = {
            id: remoteRunId,
            role: req.role,
            provider: req.provider,
            model: req.model,
            effort: req.effort ?? 'default',
            permissionMode: req.permissionMode ?? 'read-only',
            workspaceMode: req.workspaceMode ?? 'shared',
            cwd: workerWorkspace,
            worktreePath: req.workspaceMode === 'worktree' ? path.join(workerWorkspace, '.wt') : undefined,
            status: 'running',
            prompt: req.prompt,
            startedAt: new Date().toISOString(),
            outputText: '',
            thoughtsText: '',
            toolCalls: [],
            updates: [],
            todos: [],
          };
          workerRuns.set(remoteRunId, run);

          setTimeout(() => {
            onEvent({ eventKind: 'delta', kind: 'text', delta: `Remote worker handled: ${req.prompt}`, latestStep: 'Writing answer…' });
          }, 30);

          setTimeout(() => {
            run.status = 'completed';
            run.outputText = `Remote worker handled: ${req.prompt}`;
            run.changedFiles = ['remote-output.txt'];
            run.finishedAt = new Date().toISOString();
            onEvent({ eventKind: 'terminal', run });
          }, 120);

          return { run, detach: () => {} };
        },
        updateWorkerSubagent: async (params) => {
          const entry = spawnedOnWorker[spawnedOnWorker.length - 1];
          if (entry) entry.updates.push(params.message);
          return 'injected_mid_turn';
        },
        cancelWorkerSubagent: async () => {},
        respondWorkerApproval: async () => {},
        answerWorkerQuestion: () => true,
        getWorkerDiff: async () => 'diff --git a/remote-output.txt b/remote-output.txt\n+hello from remote pc\n',
        exportWorkerPatchBundle: async () => ({
          diff: '',
          changedFiles: ['remote-output.txt'],
          untrackedFiles: [
            {
              relativePath: 'remote-output.txt',
              contentBase64: Buffer.from('hello from worker pc\n', 'utf8').toString('base64'),
            },
          ],
        }),
        applyWorkerWorktree: async () => {
          const entry = spawnedOnWorker[spawnedOnWorker.length - 1];
          if (entry) entry.appliedRemote = true;
          return { appliedFiles: ['remote-output.txt'] };
        },
      },
    };

    const gateway = new RemoteGateway(
      workerStorage,
      {
        version: '0.1.25-test',
        listWorkspaces: async () => [
          {
            id: mockWorkerHandle.id,
            workspaceRoot: workerWorkspace,
            name: 'my-project',
            running: true,
            busy: false,
            activeAgents: 0,
            pending: 0,
            queued: 0,
          },
        ],
        listRunningWorkspaces: () => [
          {
            id: mockWorkerHandle.id,
            workspaceRoot: workerWorkspace,
            name: 'my-project',
            running: true,
            busy: false,
            activeAgents: 0,
            pending: 0,
            queued: 0,
          },
        ],
        getWorkspace: () => mockWorkerHandle,
        openWorkspace: async () => mockWorkerHandle,
        stopWorkspace: async () => ({ stopped: true }),
        resolveClusterWorkspace: async () => mockWorkerHandle,
        getClusterCapabilities: async () => ({
          providers: mockWorkerHandle.cluster!.getCapabilities().providers,
          activeSubagents: 0,
        }),
      },
      { enabled: true, port: 0 },
    );

    const prevDisableNet = process.env.VEXIL_DISABLE_NETWORK;
    delete process.env.VEXIL_DISABLE_NETWORK;
    cleanups.push(async () => {
      if (prevDisableNet !== undefined) process.env.VEXIL_DISABLE_NETWORK = prevDisableNet;
      await gateway.close();
    });

    await gateway.start();
    const workerStatus = await gateway.getStatus();
    expect(gateway.port).toBeGreaterThan(0);

    // Pair coordinator with worker PC using real X25519 + pairing code
    const paired = await pairWithHost('127.0.0.1', gateway.port, workerStatus.pairingCode, 'Coordinator-PC');
    const coordNetStore = new NetworkStore(coordStorage);
    await coordNetStore.upsertTrustedHost({
      hostId: paired.hostId,
      hostname: 'Worker-PC-Beta',
      platform: paired.platform,
      address: '127.0.0.1',
      addresses: ['127.0.0.1'],
      port: gateway.port,
      clientId: paired.clientId,
      clientKey: paired.clientKey,
      manual: true,
      pairedAt: new Date().toISOString(),
    });

    const adapters: Record<ProviderId, ProviderAdapter> = {
      codex: createMockAdapter('codex', 80),
      claude: createMockAdapter('claude', 80),
      antigravity: createMockAdapter('antigravity', 80),
      lmstudio: createMockAdapter('lmstudio', 80),
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.initialize();
    await quotaAggregator.refreshAll();
    cleanups.push(async () => quotaAggregator.dispose());

    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(coordWorkspace, '.vexil/memory'),
      enableGlobalMemory: false,
    });
    await memoryManager.ensureInitialized();

    const clusterManager = new ClusterManager({
      storageDir: coordStorage,
      workspaceRoot: coordWorkspace,
      disableDiscovery: true,
      getLocalCapabilities: () => ({
        providers: [
          { provider: 'codex', availability: 'available', availableModels: ['codex-default'], minRemainingPercent: 90 },
          { provider: 'claude', availability: 'available', availableModels: ['claude-default'], minRemainingPercent: 90 },
        ],
        activeSubagents: 0,
        maxConcurrentSubagents: 4,
      }),
    });
    await clusterManager.start();
    const nodes = await clusterManager.refreshNodes();
    cleanups.push(async () => clusterManager.dispose());

    const remoteNode = nodes.find((n) => !n.isLocal);
    expect(remoteNode).toBeDefined();
    expect(remoteNode!.online).toBe(true);
    expect(remoteNode!.hostname).toBe('Worker-PC-Beta');
    expect(remoteNode!.mappedWorkspaceRoot).toBe(workerWorkspace);
    expect(remoteNode!.providers.some((p) => p.provider === 'codex' && p.availability === 'available')).toBe(true);

    const worktreeManager = new WorktreeManager();
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager,
      defaultCwd: coordWorkspace,
      clusterExecutor: clusterManager,
    });
    cleanups.push(async () => subagentManager.disposeAll());

    // Spawn 1 local task + 1 auto-spread task in parallel under the single coordinator!
    const localRun = await subagentManager.spawnSubagent({
      role: 'Local Worker',
      provider: 'codex',
      model: 'codex-default',
      effort: 'high',
      prompt: 'Build frontend bundle',
      permissionMode: 'read-only',
      workspaceMode: 'shared',
      targetHost: 'local',
    });
    const remoteRun = await subagentManager.spawnSubagent({
      role: 'Remote Worker',
      provider: 'claude',
      model: 'claude-default',
      effort: 'high',
      prompt: 'Run integration tests on second machine',
      permissionMode: 'accept-edits',
      workspaceMode: 'worktree',
      targetHost: 'auto',
    });

    expect(localRun.hostId).toBeUndefined();
    expect(remoteRun.hostId).toBe(paired.hostId);
    expect(remoteRun.hostname).toBe('Worker-PC-Beta');

    // Forward a live steer update to the remote subagent while it is running
    const steerRec = await subagentManager.updateSubagent({
      runId: remoteRun.id,
      message: 'Also verify edge cases',
      mode: 'steer',
      source: 'orchestrator',
    });
    expect(steerRec.status).toBe('injected_mid_turn');
    expect(spawnedOnWorker[0]?.updates).toContain('Also verify edge cases');

    // Wait for BOTH local + remote subagents via the single coordinator's waitForSubagents
    const waitRes = await subagentManager.waitForSubagents([localRun.id, remoteRun.id]);
    expect(waitRes.wakeReason).toBe('completed');
    expect(waitRes.runs).toHaveLength(2);
    const completedRemote = waitRes.runs.find((r) => r.runId === remoteRun.id);
    expect(completedRemote?.status).toBe('completed');
    expect(completedRemote?.outputText).toContain('Remote worker handled: Run integration tests on second machine');

    // Pull remote diff and apply remote patch bundle straight into coordinator's local workspace
    const diffRes = await subagentManager.getWorktreeDiffForRun(remoteRun.id);
    expect(diffRes.isRemote).toBe(true);
    expect(diffRes.diff).toContain('+hello from remote pc');

    const applyLocal = await subagentManager.applyWorktreeForRun(remoteRun.id, 'local');
    expect(applyLocal.appliedFiles).toContain('remote-output.txt');
    const writtenContent = await fs.readFile(path.join(coordWorkspace, 'remote-output.txt'), 'utf8');
    expect(writtenContent).toBe('hello from worker pc\n');

    // Verify ControlBridgeServer MCP tool `list_cluster_nodes` exposes the paired worker node
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
    });
    const { url, token } = await bridge.start();
    cleanups.push(async () => bridge.stop());

    const resp = await fetch(`${url}/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tool: 'list_cluster_nodes', args: {} }),
    });
    const body = (await resp.json()) as { ok: boolean; result: { nodes: Array<{ hostname: string; isLocal: boolean }> } };
    expect(body.ok).toBe(true);
    expect(body.result.nodes.some((n) => !n.isLocal && n.hostname === 'Worker-PC-Beta')).toBe(true);
  });
});
