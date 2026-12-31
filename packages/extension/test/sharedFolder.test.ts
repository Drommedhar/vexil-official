import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderId, SpawnSubagentRequest, SubagentRun } from '@drommedhar/shared';
import { DEFAULT_ORCHESTRATOR_POLICY } from '@drommedhar/shared';
import {
  ControlBridgeServer,
  execCapture,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  type PatchBundle,
  type ProviderAdapter,
  type RunStartOptions,
} from '@drommedhar/core';
import { ClusterManager, type InlineClusterAttachment } from '../src/clusterManager.js';
import { NetworkStore } from '../src/networkConfig.js';
import { pairWithHost } from '../src/remoteClient.js';
import { RemoteGateway, type RemoteWorkspaceHandle, type WorkerSpawnOptions } from '../src/remoteGateway.js';
import { HostFolder, SharedTree, type ShareRequest } from '../src/sharedFolder/hostFs.js';
import { md4 } from '../src/sharedFolder/ntlm.js';
import { RemoteFs } from '../src/sharedFolder/remoteFs.js';
import { SmbServer } from '../src/sharedFolder/smbServer.js';

let tmp: string;
let root: string;
let folder: HostFolder;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-share-'));
  root = path.join(tmp, 'host');
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/a.txt'), 'hello');
  await fs.writeFile(path.join(tmp, 'secret.txt'), 'secret');
  folder = await HostFolder.open(root);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10 });
});

/** JSON round trip, as over the encrypted channel. */
const send = async (req: ShareRequest) =>
  JSON.parse(JSON.stringify((await folder.handle(JSON.parse(JSON.stringify(req)))) ?? null));

describe('HostFolder', () => {
  it('keeps the worker inside the shared folder', async () => {
    await expect(folder.handle({ op: 'read', path: '../secret.txt', length: 10 })).rejects.toMatchObject({ code: 'EINVAL' });
    await fs.symlink(path.join(tmp, 'secret.txt'), path.join(root, 'link'));
    await fs.symlink(tmp, path.join(root, 'up'));
    for (const req of [
      { op: 'read', path: 'link', length: 10 },
      { op: 'read', path: 'link', length: 10, follow: true },
      { op: 'read', path: 'up/secret.txt', length: 10 },
      { op: 'list', path: 'up' },
    ]) {
      await expect(folder.handle(req), JSON.stringify(req)).rejects.toThrow();
    }
    folder.allowWrites(['']);
    await expect(folder.handle({ op: 'symlink', path: 'evil', to: '../secret.txt' })).rejects.toMatchObject({ code: 'EACCES' });
    await expect(folder.handle({ op: 'create', path: 'up/new.txt' })).rejects.toThrow();
    await fs.symlink(path.join(tmp, 'planted.txt'), path.join(root, 'dangling'));
    for (const req of [
      { op: 'write', path: 'link', data: 'eA==' },
      { op: 'write', path: 'link', data: 'eA==', follow: true },
      { op: 'create', path: 'link', size: 0 },
      { op: 'create', path: 'dangling' },
      { op: 'create', path: 'dangling', follow: true },
    ]) {
      await expect(folder.handle(req), JSON.stringify(req)).rejects.toThrow();
    }
    await folder.handle({ op: 'setattr', path: 'link', size: 0 });
    expect(await fs.readFile(path.join(tmp, 'secret.txt'), 'utf8')).toBe('secret');
    await expect(fs.stat(path.join(tmp, 'planted.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    await folder.handle({ op: 'symlink', path: 'ok', to: 'src/a.txt' });
  });

  it('limits writes to the granted folders and protects git configuration', async () => {
    await expect(folder.handle({ op: 'create', path: 'src/b.txt' })).rejects.toMatchObject({ code: 'EROFS' });
    await fs.mkdir(path.join(root, '.git/hooks'), { recursive: true });
    await fs.mkdir(path.join(root, '.git/refs/heads'), { recursive: true });
    await fs.writeFile(path.join(root, '.git/config'), '');
    await fs.mkdir(path.join(root, 'wt'));
    await fs.writeFile(path.join(root, 'wt/.git'), 'gitdir: x');
    folder.allowWrites(['wt', '.git']);
    await folder.handle({ op: 'create', path: 'wt/new.txt' });
    await folder.handle({ op: 'create', path: '.git/refs/heads/config' });
    for (const p of ['src/a.txt', '.git/config', '.git/hooks/pre-commit', '.git', 'wt/.git', 'wt', '.GIT/config']) {
      await expect(folder.handle({ op: 'write', path: p, data: '' }), p).rejects.toMatchObject({ code: 'EACCES' });
      await expect(folder.handle({ op: 'remove', path: p, recursive: true }), p).rejects.toMatchObject({ code: 'EACCES' });
      await expect(folder.handle({ op: 'rename', path: 'wt/new.txt', to: p }), p).rejects.toMatchObject({ code: 'EACCES' });
      await expect(folder.handle({ op: 'link', path: p, to: 'wt/hard' }), p).rejects.toMatchObject({ code: 'EACCES' });
    }
  });
});

describe('SharedTree', () => {
  it('keeps shared folders apart and shows folders added later', async () => {
    const other = path.join(tmp, 'other', 'host');
    await fs.mkdir(other, { recursive: true });
    folder.allowWrites(['']);
    const tree = new SharedTree();
    expect(tree.add(folder)).toBe('host');
    expect(tree.add(await HostFolder.open(other))).toBe('host-2');
    expect(((await tree.handle({ op: 'list' })) as Array<{ name: string }>).map((e) => e.name)).toEqual(['host', 'host-2']);
    await tree.handle({ op: 'create', path: 'host/new.txt' });
    await expect(tree.handle({ op: 'create', path: 'host-2/new.txt' })).rejects.toMatchObject({ code: 'EROFS' });
    await expect(tree.handle({ op: 'rename', path: 'host/new.txt', to: 'host-2/new.txt' })).rejects.toMatchObject({ code: 'EXDEV' });
    for (const op of ['create', 'mkdir', 'remove', 'rename']) {
      await expect(tree.handle({ op, path: op === 'rename' ? 'host' : '', to: 'x' }), op).rejects.toThrow();
    }
    await expect(tree.handle({ op: 'remove', path: 'host', recursive: true })).rejects.toMatchObject({ code: 'EACCES' });
    await expect(tree.handle({ op: 'read', path: 'host/../host-2/x', length: 1 })).rejects.toMatchObject({ code: 'EINVAL' });

    // Sharing the same folder again changes its access.
    const writable = await HostFolder.open(other);
    writable.allowWrites(['']);
    expect(tree.add(writable)).toBe('host-2');
    await tree.handle({ op: 'create', path: 'host-2/new.txt' });
  });
});

describe('SmbServer', () => {
  it('computes MD4 as in RFC 1320', () => {
    expect(md4(Buffer.from('')).toString('hex')).toBe('31d6cfe0d16ae931b73c59d7e0c089c0');
    expect(md4(Buffer.from('1234567890'.repeat(8))).toString('hex')).toBe('e33b4ddc9c38f2199c3e7b164fcc0536');
  });

  it.runIf(process.platform === 'darwin')('works with a real SMB client, also beyond 4 GiB', async () => {
    folder.allowWrites(['']);
    const smb = new SmbServer();
    smb.shares.set('vexil', { fs: new RemoteFs(send), readOnly: false });
    const port = await smb.listen();
    const dir = path.join(tmp, 'mnt');
    await fs.mkdir(dir);
    const mount = (password: string) =>
      execCapture('/sbin/mount_smbfs', ['-N', '-o', 'nobrowse', `//vexil:${password}@127.0.0.1:${port}/vexil`, dir], { timeoutMs: 15_000 });
    const sh = async (script: string) => {
      const res = await execCapture('/bin/sh', ['-c', `cd "$0" && ${script}`, dir], { timeoutMs: 180_000 });
      if (res.exitCode !== 0) throw new Error(`${script}${res.timedOut ? ' (timed out)' : ''}\n${res.stderr}`);
      return res.stdout;
    };
    try {
      expect((await mount('wrong')).exitCode).not.toBe(0);
      expect(await mount(smb.password)).toMatchObject({ exitCode: 0 });
      expect(await sh('cat src/a.txt')).toBe('hello');
      await sh('mkdir -p d/e && echo "a b" > "d/e/x y" && mv d moved && rm src/a.txt && rmdir src');
      expect(await fs.readFile(path.join(root, 'moved/e/x y'), 'utf8')).toBe('a b\n');
      await sh('head -c 9000000 /dev/urandom > big && cp big big2 && cmp big big2 && rm big');
      // macOS fills the gap with 5 GB of zeros, which takes a while on slow machines.
      await sh('printf end | dd of=huge bs=1 seek=5000000000 conv=notrunc');
      expect((await fs.stat(path.join(root, 'huge'))).size).toBe(5_000_000_003);
      expect(await sh('tail -c 3 huge')).toBe('end');
      expect((await fs.readdir(root)).sort()).toEqual(['big2', 'huge', 'moved']);
    } finally {
      await execCapture('/sbin/umount', ['-f', dir], { timeoutMs: 10_000 });
      smb.close();
    }
  }, 240_000);
});

/** A coordinator and a worker PC on loopback, joined by the real gateway, share process and OS mount. */
describe('subagents on another PC', () => {
  let bundleDir: string;
  let shareServerScript: string;

  beforeAll(async () => {
    bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-share-bundle-'));
    shareServerScript = path.join(bundleDir, 'share-server.cjs');
    const src = path.resolve(import.meta.dirname, '../src');
    await build({
      stdin: { contents: "import { runShareServer } from './sharedFolder/shareServer.ts'; runShareServer();", resolveDir: src },
      bundle: true, platform: 'node', format: 'cjs', outfile: shareServerScript,
      alias: {
        '@drommedhar/shared': path.resolve(src, '../../shared/src/index.ts'),
        '@drommedhar/core': path.resolve(src, '../../core/src/index.ts'),
      },
    });
  });
  afterAll(() => fs.rm(bundleDir, { recursive: true, force: true }));

  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  interface Hosted {
    run: SubagentRun;
    options: WorkerSpawnOptions;
    attachments?: InlineClusterAttachment[];
    request: SpawnSubagentRequest;
    prompt: string;
    systemPrompt?: string;
    sh: (script: string) => Promise<string>;
    finish: (status?: SubagentRun['status']) => void;
    state: () => void;
  }

  async function setup(opts: { limit: number; script?: string; workerWorkspaces?: string[]; exportPatch?: () => Promise<PatchBundle> }) {
    vi.stubEnv('VEXIL_DISABLE_NETWORK', '');
    cleanups.push(() => vi.unstubAllEnvs());
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
    await fs.writeFile(path.join(root, 'run.sh'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
    await fs.writeFile(path.join(root, '.gitignore'), '.vexil/\n');
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    git('add', '.');
    git('commit', '-qm', 'init');

    const hosted: Hosted[] = [];
    const resolved: Array<{ scratch?: boolean; workspaceRoot?: string }> = [];
    let active = 0;
    const handle: RemoteWorkspaceHandle = {
      id: 'w', workspaceRoot: path.join(tmp, 'scratch'), name: 'scratch',
      health: () => ({}) as never, dispatch: () => {}, shutdown: () => true,
      attachRemote: () => ({ setSubscribed: () => {}, detach: () => {} }),
      cluster: {
        getCapabilities: () => ({ providers: [], activeSubagents: active, maxConcurrentSubagents: opts.limit }),
        getGitRemoteUrl: async () => undefined,
        spawnWorkerSubagent: async (req, attachments, onEvent, options = {}) => {
          active++;
          const run = {
            id: `remote-${hosted.length}`, role: req.role, provider: req.provider, model: req.model,
            effort: 'default', permissionMode: req.permissionMode, workspaceMode: req.workspaceMode,
            cwd: options.sharedCwd ?? handle.workspaceRoot, status: 'running', prompt: req.prompt,
            startedAt: new Date().toISOString(), outputText: '', thoughtsText: '', toolCalls: [], updates: [], todos: [],
          } as SubagentRun;
          hosted.push({
            run, options, attachments, request: req, prompt: req.prompt, systemPrompt: req.systemPrompt,
            sh: async (script) => {
              // `cd` in the child: this test process also plays the coordinator that answers the mount.
              const res = await execCapture('/bin/sh', ['-c', `cd "$0" && ${script}`, options.sharedCwd!], { timeoutMs: 40_000 });
              if (res.exitCode !== 0) throw new Error(`${script}\n${res.stderr}`);
              return res.stdout;
            },
            state: () => {
              active++;
              run.status = 'running';
              onEvent({ eventKind: 'state', run });
            },
            finish: (status = 'completed') => {
              active--;
              run.status = status;
              onEvent({ eventKind: 'terminal', run });
            },
          });
          return { run, detach: () => {} };
        },
        updateWorkerSubagent: async ({ remoteRunId, message }) => {
          const h = hosted.find((x) => x.run.id === remoteRunId)!;
          h.prompt = message;
          return 'injected_mid_turn';
        },
        cancelWorkerSubagent: async (id) => {
          const h = hosted.find((x) => x.run.id === id);
          if (h?.run.status === 'running') h.finish('cancelled');
        },
        respondWorkerApproval: async () => {},
        answerWorkerQuestion: () => true,
        getWorkerDiff: async () => '',
        exportWorkerPatchBundle: async () => opts.exportPatch!(),
        applyWorkerWorktree: async () => ({ appliedFiles: [] }),
      },
    };
    const workerStorage = path.join(tmp, 'worker');
    const delegate: ConstructorParameters<typeof RemoteGateway>[1] = {
      version: 'test',
      listWorkspaces: async () => (opts.workerWorkspaces ?? []).map((name) => ({
        id: name, name, workspaceRoot: path.join(tmp, 'elsewhere', name), running: true, busy: false,
        activeAgents: 0, pending: 0, queued: 0,
      })),
      listRunningWorkspaces: () => [],
      getWorkspace: () => handle,
      openWorkspace: async () => handle,
      stopWorkspace: async () => ({ stopped: true }),
      resolveClusterWorkspace: async (r) => {
        resolved.push(r);
        return handle;
      },
      getClusterCapabilities: async () => ({ providers: [], activeSubagents: active, maxConcurrentSubagents: opts.limit }),
      shareServerScript: 'script' in opts ? opts.script : shareServerScript,
    };
    let gateway = new RemoteGateway(workerStorage, delegate, { enabled: true, port: 0 });
    await gateway.start();
    cleanups.push(() => gateway.close());
    /** The worker PC's Vexil stops and starts again, as during an update. */
    const restartWorker = async (whileDown: () => unknown) => {
      const { port } = gateway;
      await gateway.close();
      await whileDown();
      active = 0;
      gateway = new RemoteGateway(workerStorage, delegate, { enabled: true, port });
      await gateway.start();
    };

    const paired = await pairWithHost('127.0.0.1', gateway.port, (await gateway.getStatus()).pairingCode, 'coord');
    const coordStorage = path.join(tmp, 'coord');
    await new NetworkStore(coordStorage).upsertTrustedHost({
      ...paired, hostname: 'worker-pc', address: '127.0.0.1', addresses: ['127.0.0.1'], port: gateway.port,
      manual: true, pairedAt: '',
    });
    const clusterManager = new ClusterManager({
      storageDir: coordStorage, workspaceRoot: root, disableDiscovery: true,
      getLocalCapabilities: () => ({ providers: [], activeSubagents: 0, maxConcurrentSubagents: 1 }),
    });
    await clusterManager.start();
    await clusterManager.refreshNodes();
    cleanups.push(() => clusterManager.dispose());

    const localPrompts: string[] = [];
    const adapter = (provider: ProviderId) => ({
      provider,
      checkAvailability: async () => ({ provider, availability: 'available', buckets: [], fetchedAt: '' }),
      listModels: async () => [{
        id: 'm', provider, displayName: 'm', supportedEfforts: ['default'], defaultEffort: 'default',
        isAvailable: true, isDefault: true, isHidden: false,
      }],
      startRun: async (run: RunStartOptions) => {
        let done!: () => void;
        const finished = new Promise<void>((r) => { done = r; });
        return {
          runId: run.runId,
          sendLiveUpdate: async (u: { message: string }) => {
            localPrompts.push(u.message);
            return 'injected_mid_turn' as const;
          },
          cancel: async () => done(),
          waitForCompletion: async () => { await finished; return { outputText: '' }; },
        };
      },
      dispose: async () => {},
    }) as unknown as ProviderAdapter;
    const adapters = Object.fromEntries(
      (['codex', 'claude', 'antigravity', 'lmstudio', 'colab'] as const).map((p) => [p, adapter(p)]),
    ) as Record<ProviderId, ProviderAdapter>;
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.initialize();
    await quotaAggregator.refreshAll();
    cleanups.push(() => quotaAggregator.dispose());
    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(root, '.vexil/memory'), enableGlobalMemory: false,
    });
    await memoryManager.ensureInitialized();
    const manager: SubagentManager = new SubagentManager({
      adapters, quotaAggregator, memoryManager, worktreeManager: new WorktreeManager(), defaultCwd: root,
      clusterExecutor: clusterManager,
      getPolicy: () => ({ ...DEFAULT_ORCHESTRATOR_POLICY, maxConcurrentSubagents: 1 }),
      callToolForRemoteAgent: (tool, args, runId) => bridge.callForRemoteAgent(tool, args, runId),
    });
    cleanups.push(() => manager.disposeAll());
    const bridge = new ControlBridgeServer({ quotaAggregator, subagentManager: manager, memoryManager });
    const { url, token } = await bridge.start();
    cleanups.push(() => bridge.stop());
    const callTool = async (tool: string, args: object, runId: string) => {
      const res = await fetch(`${url}/rpc`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool, args, caller: { runId } }),
      });
      return (await res.json()) as { ok: boolean; error?: string; result?: any };
    };
    const spawn = (role: string, extra: object = {}) => manager.spawnSubagent({
      role, provider: 'codex', model: 'm', effort: 'default', prompt: role,
      permissionMode: 'read-only', workspaceMode: 'shared', ...extra,
    }, { enforcePolicy: true });
    return { spawn, manager, hosted, resolved, clusterManager, localPrompts, callTool, git, restartWorker };
  }

  it('uses only the limit of the PC a subagent runs on', async () => {
    const own = { shareWorkspace: false };
    const { spawn, clusterManager, hosted, manager } = await setup({ limit: 2, workerWorkspaces: ['host'] });
    const hostId = clusterManager.listNodes().find((n) => !n.isLocal)!.hostId;
    await clusterManager.updateConfig({ enabled: true, autoSpread: true, nodeOverrides: { [hostId]: { ...own, maxConcurrent: 20 } } });
    expect(clusterManager.listNodes()[1]).toMatchObject({ maxConcurrentSubagents: 2, hostMaxConcurrentSubagents: 2 });

    // Two at once take both remote slots, a third is refused, and the single local slot stays free.
    const spawned = await Promise.allSettled([1, 2, 3].map((i) => spawn(`R${i}`, { targetHost: 'worker-pc' })));
    expect(spawned.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    const local = await spawn('L1', { targetHost: 'local' });
    expect(local.hostId).toBeUndefined();
    await expect(spawn('L2', { targetHost: 'local' })).rejects.toThrow('Max concurrent subagents (1)');

    // With this PC full, an untargeted subagent goes to the freed remote slot.
    hosted[0]!.finish();
    await vi.waitFor(() => expect(manager.getRuns().filter((r) => r.status === 'running')).toHaveLength(2));
    expect((await spawn('Overflow')).hostname).toBe('worker-pc');
  });

  it('continues a subagent under the same id once its restarted PC is back', async () => {
    const { spawn, clusterManager, hosted, manager, restartWorker } = await setup({ limit: 2, workerWorkspaces: ['host'] });
    const hostId = clusterManager.listNodes()[1]!.hostId;
    await clusterManager.updateConfig({ enabled: true, autoSpread: true, nodeOverrides: { [hostId]: { shareWorkspace: false } } });
    const run = await spawn('Mapper', { targetHost: 'worker-pc' });
    const { id } = run;
    hosted[0]!.run.outputText = 'half done';
    hosted[0]!.state();
    await vi.waitFor(() => expect(run.outputText).toBe('half done'));

    let ended = false;
    void manager.waitForCompletion(id).then(() => { ended = true; });
    await restartWorker(async () => {
      await vi.waitFor(() => expect(run.status).toBe('queued'));
      await expect(manager.updateSubagent({ runId: id, message: 'x', mode: 'steer', source: 'user' }))
        .resolves.toMatchObject({ status: 'failed' });
    });
    await vi.waitFor(() => expect(hosted).toHaveLength(2), { timeout: 15_000 });
    expect(hosted[1]!.options.resumeRunId).toBe('remote-0');
    expect(hosted[1]!.prompt).toContain('Original task:\nMapper');
    expect(hosted[1]!.prompt).toContain('half done');
    await vi.waitFor(() => expect(manager.getRun(id)!.remoteRunId).toBe('remote-1'));
    expect(ended).toBe(false);
    expect(manager.getRuns()).toHaveLength(1);

    hosted[1]!.run.outputText = 'all done';
    hosted[1]!.finish();
    await manager.waitForCompletion(id);
    expect(manager.getRun(id)).toMatchObject({ status: 'completed', prompt: 'Mapper', outputText: 'half done\nall done' });
    expect(clusterManager.listNodes()[1]!.activeSubagents).toBe(0);

    // A finished subagent whose PC restarted since takes a follow-up, too.
    await restartWorker(() => {});
    expect(await manager.updateSubagent({ runId: id, message: 'one more', mode: 'steer', source: 'user' }))
      .toMatchObject({ status: 'delivered_next_turn' });
    await vi.waitFor(() => expect(hosted).toHaveLength(3), { timeout: 15_000 });
    expect(hosted[2]!.prompt).toContain('[LIVE UPDATE]\none more');
    await vi.waitFor(() => expect(manager.getRun(id)!.remoteRunId).toBe('remote-2'));
    await manager.cancelSubagent(id);
    expect(manager.getRun(id)!.status).toBe('cancelled');
  }, 60_000);

  it('stops waiting for an absent PC when the subagent is cancelled', async () => {
    const { spawn, clusterManager, hosted, manager, restartWorker } = await setup({ limit: 2, workerWorkspaces: ['host'] });
    const hostId = clusterManager.listNodes()[1]!.hostId;
    await clusterManager.updateConfig({ enabled: true, autoSpread: true, nodeOverrides: { [hostId]: { shareWorkspace: false } } });
    const run = await spawn('R', { targetHost: 'worker-pc' });
    await restartWorker(async () => {
      await vi.waitFor(() => expect(run.status).toBe('queued'));
      await manager.cancelSubagent(run.id);
      expect((await manager.waitForSubagents([run.id])).runs[0]!.status).toBe('cancelled');
    });
    await new Promise((r) => setTimeout(r, 6000));
    expect(hosted).toHaveLength(1);
  }, 30_000);

  it('lets the worker PC refuse subagents beyond its own limit', async () => {
    const { spawn, clusterManager } = await setup({ limit: 1, workerWorkspaces: ['host'] });
    const node = clusterManager.listNodes()[1]!;
    // A coordinator that believes there is room.
    vi.spyOn(clusterManager, 'resolveTargetNode').mockReturnValue({ ...node, shareWorkspace: false });
    const spawned = await Promise.allSettled([1, 2].map((i) => spawn(`R${i}`)));
    expect(spawned.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(String((spawned.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason)).toContain('maximum of 1');
  });

  it('falls back only to the same project on the worker PC', async () => {
    const same = await setup({ limit: 4, script: undefined, workerWorkspaces: ['other', 'host'] });
    const run = await same.spawn('R', { targetHost: 'worker-pc' });
    expect(same.resolved).toEqual([expect.objectContaining({ scratch: false, workspaceRoot: path.join(tmp, 'elsewhere/host') })]);
    expect(run.fallbackNotice).toContain('Shared folder unavailable');
    expect(run.sharedFolder).toBeUndefined();
  });

  it('refuses to run in an unrelated project', async () => {
    const { spawn, hosted, clusterManager } = await setup({ limit: 4, script: undefined, workerWorkspaces: ['other'] });
    await expect(spawn('R', { targetHost: 'worker-pc' })).rejects.toThrow('Could not share the project folder');
    expect(hosted).toEqual([]);
    expect(clusterManager.listNodes()[1]!.activeSubagents).toBe(0);
  });

  it('connects local and remote subagents as peers and lets only the orchestrator start subagents', async () => {
    const { spawn, clusterManager, hosted, localPrompts, callTool, manager } = await setup({ limit: 4, workerWorkspaces: ['host'] });
    const hostId = clusterManager.listNodes()[1]!.hostId;
    await clusterManager.updateConfig({ enabled: true, autoSpread: true, nodeOverrides: { [hostId]: { shareWorkspace: false } } });
    const local = await spawn('Local', { targetHost: 'local' });
    const r1 = await spawn('RemoteOne', { targetHost: 'worker-pc' });
    await spawn('RemoteTwo', { targetHost: 'worker-pc' });
    await vi.waitFor(() => expect(manager.getRuns().every((r) => r.status === 'running')).toBe(true));
    const remote = hosted[0]!.options.callCoordinatorTool!;

    const { peers } = (await remote('list_peers', {})) as { peers: Array<{ role: string }> };
    expect(peers.map((p) => p.role).sort()).toEqual(['Local', 'RemoteTwo']);

    // Remote asks local, local answers.
    const asked = remote('message_peer', { targetRole: 'Local', message: 'ready?', expectReply: true });
    await vi.waitFor(() => expect(localPrompts[0]).toContain('ready?'));
    const toLocal = /requestId=(\S+)\)/.exec(localPrompts[0]!)![1];
    await callTool('reply_to_peer', { requestId: toLocal, reply: 'yes' }, local.id);
    expect(await asked).toMatchObject({ answered: true, reply: 'yes' });

    // Local asks remote, remote answers.
    const back = callTool('message_peer', { targetRunId: r1.id, message: 'port?', expectReply: true }, local.id);
    await vi.waitFor(() => expect(hosted[0]!.prompt).toContain('port?'));
    await remote('reply_to_peer', { requestId: /requestId=(\S+)\)/.exec(hosted[0]!.prompt)![1], reply: '8080' });
    expect((await back).result).toMatchObject({ answered: true, reply: '8080' });

    // Remote to remote.
    await remote('message_peer', { targetRole: 'RemoteTwo', message: 'hi two' });
    expect(hosted[1]!.prompt).toContain('hi two');

    const start = { role: 'X', provider: 'codex', model: 'm', prompt: 'x' };
    await expect(remote('spawn_subagent', start)).rejects.toThrow('not available to remote subagents');
    expect(await callTool('spawn_subagent', start, local.id)).toMatchObject({ ok: false, error: 'Only the Orchestrator can start subagents.' });
    // Claiming the role does not grant the right.
    const fake = await spawn('Orchestrator', { targetHost: 'worker-pc' });
    expect(fake.role).toBe('Subagent');
  });

  it.runIf(process.platform === 'darwin')('works directly in the host folder, isolated in a worktree, and resumes there', async () => {
    const { spawn, hosted, resolved, manager, git } = await setup({ limit: 4 });
    const run = await spawn('Writer', { targetHost: 'worker-pc', permissionMode: 'accept-edits', workspaceMode: 'worktree' });
    const agent = hosted[0]!;
    expect(resolved[0]).toMatchObject({ scratch: true });
    expect(run).toMatchObject({ sharedFolder: true, hostname: 'worker-pc' });
    expect(run.worktreePath).toContain(path.join(root, '.vexil/worktrees'));
    expect(agent.systemPrompt).toContain('SHARED PROJECT FOLDER');

    expect(await agent.sh('./run.sh')).toBe('ran\n');
    expect(await agent.sh('git status --porcelain')).toBe('');
    await agent.sh('echo changed > src/a.txt && echo new > new.txt && xattr -w k v new.txt');
    expect(await fs.readFile(path.join(run.worktreePath!, 'src/a.txt'), 'utf8')).toBe('changed\n');
    // The main checkout is out of reach.
    await expect(agent.sh('echo x > ../../../src/a.txt')).rejects.toThrow(/denied/i);
    expect(await agent.sh('cat ../../../src/a.txt')).toBe('hello');

    agent.finish();
    await manager.waitForCompletion(run.id);
    expect(run.changedFiles?.sort()).toEqual(['new.txt', 'src/a.txt']);
    expect((await manager.getWorktreeDiffForRun(run.id)).diff).toContain('+changed');

    // A finished subagent that gets a follow-up finds its files at the same path.
    await vi.waitFor(async () => expect(await fs.readdir(path.join(tmp, 'worker/shares'))).toEqual([]), 10_000);
    await manager.updateSubagent({ runId: run.id, message: 'more', mode: 'steer', source: 'user' });
    expect(run.status).toBe('running');
    agent.state();
    await agent.sh('git add -A && git -c user.name=w -c user.email=w@w commit -qm remote');
    agent.finish();
    await manager.waitForCompletion(run.id);
    expect(run.status).toBe('completed');
    expect(git('log', '--all', '--format=%s')).toContain('init');
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: run.worktreePath, encoding: 'utf8' })).toBe('remote\n');
  }, 60_000);

  it.runIf(process.platform === 'darwin')('shares folders outside the project when the orchestrator grants them', async () => {
    const { spawn, hosted, callTool, manager } = await setup({ limit: 4 });
    const assets = path.join(tmp, 'assets');
    const data = path.join(tmp, 'data');
    for (const dir of [assets, data]) {
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'f.txt'), path.basename(dir));
    }
    const run = await spawn('Writer', {
      targetHost: 'worker-pc', permissionMode: 'accept-edits', workspaceMode: 'worktree',
      sharedFolders: [{ path: assets, access: 'read-only' }],
    });
    const agent = hosted[0]!;
    // Paths of this PC mean nothing to the worker except in the instructions.
    expect(agent.request.sharedFolders).toBeUndefined();
    const mountedAt = (text: string, host: string) => new RegExp(`- ${host} → (\\S+) `).exec(text)![1]!;
    const at = mountedAt(agent.systemPrompt!, await fs.realpath(assets));
    expect(at.startsWith(agent.options.sharedRoot!)).toBe(true);
    expect(await agent.sh(`cat ${at}/f.txt`)).toBe('assets');
    await expect(agent.sh(`echo x > ${at}/f.txt`)).rejects.toThrow(/read-only|denied/i);

    // A second folder arrives while the subagent works.
    const grant = { runId: run.id, message: 'use data', sharedFolders: [{ path: data, access: 'read-write' }] };
    const main = await manager.spawnSubagent({
      role: 'Orchestrator', provider: 'codex', model: 'm', effort: 'default', prompt: 'x', permissionMode: 'read-only', workspaceMode: 'shared',
    }, { isOrchestrator: true });
    const other = await spawn('Local', { targetHost: 'local' });
    expect(await callTool('update_subagent', grant, other.id)).toMatchObject({ ok: false, error: 'Only the Orchestrator can share folders.' });
    expect(await callTool('update_subagent', grant, main.id)).toMatchObject({ ok: true });
    const dataAt = mountedAt(agent.prompt, await fs.realpath(data));
    await vi.waitFor(async () => expect(await agent.sh(`cat ${dataAt}/f.txt`)).toBe('data'), 10_000);
    await agent.sh(`echo new > ${dataAt}/new.txt && mv ${dataAt}/new.txt moved.txt`);
    expect(await fs.readFile(path.join(run.worktreePath!, 'moved.txt'), 'utf8')).toBe('new\n');
    expect(run.sharedFolders).toHaveLength(2);

    const refuse = (sharedFolders: object[], extra: object = {}) =>
      spawn('X', { targetHost: 'worker-pc', permissionMode: 'accept-edits', sharedFolders, ...extra });
    await expect(refuse([{ path: os.homedir(), access: 'read-only' }])).rejects.toThrow('whole home folder');
    await expect(refuse([{ path: path.join(tmp, 'missing'), access: 'read-only' }])).rejects.toThrow('not an existing folder');
    await expect(refuse([{ path: root, access: 'read-write' }])).rejects.toThrow('overlaps the project');
    await expect(refuse([{ path: data, access: 'read-write' }], { permissionMode: 'read-only' })).rejects.toThrow('read-only subagent');
  }, 60_000);

  it.runIf(process.platform === 'win32' && Number(os.release().split('.')[2]) >= 26100)(
    'mounts the host folder for several subagents at once on Windows', async () => {
      const { spawn, hosted, manager } = await setup({ limit: 4 });
      const mountRecords = () => fs.readdir(path.join(tmp, 'worker/shares'));
      const read = (i: number) => fs.readFile(path.join(hosted[i]!.options.sharedCwd!, 'src/a.txt'), 'utf8');
      const runs = await Promise.all(['A', 'B', 'C'].map((role) => spawn(role, { targetHost: 'worker-pc' })));
      expect(runs.map((r) => r.fallbackNotice)).toEqual([undefined, undefined, undefined]);
      expect(new Set(hosted.map((h) => h.options.sharedRoot)).size).toBe(3);
      expect(await Promise.all([0, 1, 2].map(read))).toEqual(['hello', 'hello', 'hello']);
      await expect(fs.writeFile(path.join(hosted[0]!.options.sharedCwd!, 'x'), 'x')).rejects.toThrow();

      // Ending one leaves the others mounted.
      hosted[0]!.finish();
      await vi.waitFor(async () => expect(await mountRecords()).toHaveLength(2), 10_000);
      expect(await Promise.all([1, 2].map(read))).toEqual(['hello', 'hello']);
      hosted[1]!.finish();
      hosted[2]!.finish();
      await vi.waitFor(async () => expect(await mountRecords()).toEqual([]), 10_000);

      // The next one starts a new share process on another port.
      const again = await spawn('D', { targetHost: 'worker-pc', permissionMode: 'accept-edits', workspaceMode: 'worktree' });
      expect(again.fallbackNotice).toBeUndefined();
      await fs.writeFile(path.join(hosted[3]!.options.sharedCwd!, 'new.txt'), 'new');
      expect(await fs.readFile(path.join(again.worktreePath!, 'new.txt'), 'utf8')).toBe('new');
      hosted[3]!.finish();
      await manager.waitForCompletion(again.id);
      await vi.waitFor(async () => expect(await mountRecords()).toEqual([]), 10_000);
    }, 60_000);

  it('does not start without a requested folder', async () => {
    const { spawn, hosted } = await setup({ limit: 4, script: undefined, workerWorkspaces: ['host'] });
    await fs.mkdir(path.join(tmp, 'assets'));
    await expect(spawn('R', { targetHost: 'worker-pc', sharedFolders: [{ path: path.join(tmp, 'assets'), access: 'read-only' }] }))
      .rejects.toThrow('Could not share folders');
    expect(hosted).toEqual([]);
  });

  it('moves attachments and patches of any size', async () => {
    const big = Buffer.alloc(40_000_000, 'large content ');
    await fs.writeFile(path.join(tmp, 'big.bin'), big);
    const worktrees = new WorktreeManager();
    const { spawn, hosted, manager, clusterManager } = await setup({
      limit: 4, workerWorkspaces: ['host'], exportPatch: () => worktrees.exportPatchBundle('r'),
    });
    const node = clusterManager.listNodes()[1]!;
    await clusterManager.updateConfig({ enabled: true, autoSpread: true, nodeOverrides: { [node.hostId]: { shareWorkspace: false } } });
    await fs.mkdir(path.join(tmp, 'assets'));
    await expect(spawn('R', { targetHost: 'worker-pc', sharedFolders: [{ path: path.join(tmp, 'assets'), access: 'read-only' }] }))
      .rejects.toThrow('turned off folder sharing');
    const attach = (name: string) => ({ id: name, kind: 'external_file', label: name, path: path.join(tmp, name) });
    const run = await spawn('R', { targetHost: 'worker-pc', attachments: [attach('secret.txt'), attach('big.bin')] });
    const [small, large] = hosted[0]!.attachments!;
    expect(Buffer.from(small!.dataBase64!, 'base64').toString()).toBe('secret');
    expect((await fs.readFile(large!.uploadedPath!)).equals(big)).toBe(true);

    const wt = (await worktrees.createWorktree(root, 'r'))!.worktreePath;
    await fs.writeFile(path.join(wt, 'src/a.txt'), 'changed\n'.repeat(1_000_000));
    await fs.writeFile(path.join(wt, 'größe.bin'), big);
    await fs.writeFile(path.join(wt, 'small.txt'), 'small');
    await manager.applyWorktreeForRun(run.id);
    expect((await fs.stat(path.join(root, 'src/a.txt'))).size).toBe(8_000_000);
    expect((await fs.readFile(path.join(root, 'größe.bin'))).equals(big)).toBe(true);
    expect(await fs.readFile(path.join(root, 'small.txt'), 'utf8')).toBe('small');
  }, 60_000);

  it.runIf(process.platform === 'darwin')('mounts the folder with working modes, links, large files and big directories', async () => {
    const { hosted, manager } = await setup({ limit: 4 });
    const run = await manager.spawnSubagent({
      role: 'Writer', provider: 'codex', model: 'm', effort: 'default', prompt: 'x',
      permissionMode: 'full-auto', workspaceMode: 'shared', targetHost: 'worker-pc',
    });
    expect(run.workspaceMode).toBe('shared');
    const { sh } = hosted[0]!;
    await sh('mkdir -p deep/er && printf data > deep/er/f && mv deep moved && ln -s er/f moved/l && ln moved/er/f moved/h');
    expect(await fs.readFile(path.join(root, 'moved/l'), 'utf8')).toBe('data');
    await sh('head -c 5000000 /dev/zero | tr "\\0" x > big && cp big big2 && cmp big big2 && chmod 700 big2');
    expect(await fs.stat(path.join(root, 'big2'))).toMatchObject({ size: 5_000_000 });
    await sh('mkdir many; cd many; i=0; while [ $i -lt 600 ]; do : > file$i; i=$((i+1)); done');
    expect((await sh('ls many | wc -l')).trim()).toBe('600');
    await sh('rm -rf many big big2');
    await sh('printf end | dd of=huge bs=1 seek=5000000000 conv=notrunc 2>/dev/null');
    expect((await fs.stat(path.join(root, 'huge'))).size).toBe(5_000_000_003);
    expect(await sh('tail -c 3 huge')).toBe('end');
    await sh('rm huge');
    await expect(sh('echo x > .git/hooks/post-commit')).rejects.toThrow(/denied/i);
    await expect(sh(`ln -s ${tmp}/secret.txt out`)).rejects.toThrow(/denied/i);
    // Changes made here show up there.
    await fs.writeFile(path.join(root, 'src/a.txt'), 'from host');
    await vi.waitFor(async () => expect(await sh('cat src/a.txt')).toBe('from host'), 10_000);
    expect((await fs.readdir(root, { recursive: true })).filter((f) => path.basename(f).startsWith('._'))).toEqual([]);
    await manager.cancelSubagent(run.id);
    await vi.waitFor(async () => expect(await fs.readdir(path.join(tmp, 'worker/shares'))).toEqual([]), 10_000);
  }, 60_000);
});
