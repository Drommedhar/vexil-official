import path from 'node:path';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { DEFAULT_ORCHESTRATOR_POLICY, WebviewToHostMessageSchema, type RemoteWorkspaceSummary } from '@drommedhar/shared';
import { attachWorkspace } from './serviceClient.js';
import { startTray } from './tray.js';
import { HarnessSession } from './harnessSession.js';
import { RemoteGateway, type RemoteWorkspaceHandle } from './remoteGateway.js';
import { removeStaleMounts } from './sharedFolder/mount.js';
import { runShareServer, SHARE_SERVER_ARG } from './sharedFolder/shareServer.js';
import {
  endpoint,
  serviceEndpoint,
  workspaceHash,
  proof,
  receiveFrames,
  sendFrame,
  type HelperOptions,
  type HelperEvent,
} from './transport.js';

/** Snapshots carry the whole session; bursts from busy workers must not flood the UI. */
const STATE_PUSH_INTERVAL_MS = 150;

declare const __VEXIL_VERSION__: string | undefined;
const VEXIL_VERSION = typeof __VEXIL_VERSION__ === 'string' ? __VEXIL_VERSION__ : '0.1.24';

function createServer(
  clients: Map<Socket, boolean>,
  key: string,
  dispatch: (frame: unknown, socket: Socket) => void,
) {
  const server = net.createServer(socket => {
    socket.on('error', error => console.warn(error.message));
    socket.on('close', () => clients.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    const challenge = randomBytes(32).toString('hex');
    sendFrame(socket, { challenge });
    receiveFrames(socket, line => {
      const frame = JSON.parse(line);
      if (!clients.has(socket)) {
        const nonce = challenge + frame.nonce;
        if (frame.proof !== proof(key, 'client', nonce)) return socket.destroy();
        socket.setTimeout(0);
        clients.set(socket, false);
        sendFrame(socket, { proof: proof(key, 'server', nonce) });
        return;
      }
      dispatch(frame, socket);
    }, 8 * 1024 * 1024);
  });
  server.maxConnections = 32;
  return server;
}

interface RemoteSubscriber {
  subscribed: boolean;
  send: (event: HelperEvent | { type: 'stopping' }) => void;
}

function openWorkspace(
  options: HelperOptions,
  { host, port, key }: Awaited<ReturnType<typeof endpoint>>,
  remove: () => void,
  onActivityChanged: () => void,
): RemoteWorkspaceHandle & { tray?: boolean; ready: Promise<void> } {
  const workspaceId = workspaceHash(options.workspaceRoot);
  const clients = new Map<Socket, boolean>();
  const remoteSubscribers = new Set<RemoteSubscriber>();
  let lastNotifiedSummary = '';

  const publish = (event: HelperEvent) => {
    for (const [socket, subscribed] of clients) {
      if (subscribed || event.type === 'status' || event.type === 'preference') sendFrame(socket, event);
    }
    for (const sub of remoteSubscribers) {
      if (sub.subscribed || event.type === 'status') sub.send(event);
    }
    if (event.type === 'status' || event.type === 'state_snapshot') {
      const h = health();
      const sig = `${h.busy}|${h.agents.length}|${h.pending}|${h.queued}`;
      if (sig !== lastNotifiedSummary) {
        lastNotifiedSummary = sig;
        onActivityChanged();
      }
    }
  };
  const session = new HarnessSession(options, publish, STATE_PUSH_INTERVAL_MS);
  let readyResolve: () => void;
  let readyReject: (err: unknown) => void;
  let ready = new Promise<void>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  let lastActive = Date.now();
  let requests = 0;
  let stopping = false;

  const health = () => {
    const state = session.health();
    return { ...state, busy: state.busy || requests > 0 };
  };

  function shutdown(failed = false) {
    if (stopping || (!failed && health().busy)) return false;
    stopping = true;
    clearInterval(idle);
    if (server.listening) server.close();
    for (const socket of clients.keys()) {
      sendFrame(socket, { type: 'stopping' });
      socket.end();
    }
    for (const sub of remoteSubscribers) {
      sub.send({ type: 'stopping' });
    }
    remoteSubscribers.clear();
    session.dispose();
    remove();
    return true;
  }

  function dispatch(frame: unknown, reply?: (event: unknown) => void, localSocket?: Socket) {
    if (stopping) return;
    if (typeof frame === 'object' && frame && 'type' in frame) {
      const msg = frame as Record<string, unknown>;
      if (msg.type === 'health' || msg.type === 'shutdown') {
        if (msg.type === 'shutdown' && shutdown()) return;
        reply?.(health());
        return;
      }
      if (msg.type === 'prepare_handoff') {
        void ready
          .then(() => session.prepareForHotUpdateHandoff())
          .then((summary) => {
            reply?.({ type: 'handoff_ready', ...summary });
            setTimeout(() => shutdown(true), 50);
          })
          .catch((err) => {
            reply?.({
              type: 'handoff_error',
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return;
      }
      if (msg.type === 'subscribe') {
        if (localSocket) {
          clients.set(localSocket, msg.enabled === true);
        }
        const wantFull = msg.enabled === true;
        void ready.then(() => session.sendSnapshot(event => {
          const isSubscribed = localSocket ? clients.get(localSocket) : wantFull;
          if (isSubscribed || event.type === 'status') reply?.(event);
        })).catch(() => {});
        return;
      }
      if (msg.type === 'read_remote_file') {
        const reqId = typeof msg.reqId === 'string' ? msg.reqId : undefined;
        const filePath = typeof msg.path === 'string' ? msg.path : '';
        void ready
          .then(() => session.readFileForRemote(filePath))
          .then((result) => reply?.({ type: 'remote_file_content', reqId, ...result }))
          .catch((err) =>
            reply?.({
              type: 'remote_error',
              reqId,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        return;
      }
    }
    const message = WebviewToHostMessageSchema.parse(frame);
    requests++;
    void ready
      .then(() =>
        session.handleWebviewMessage(message, (event) => {
          reply?.(event);
        }),
      )
      .finally(() => {
        requests--;
      });
  }

  const server = createServer(clients, key, (frame, socket) => {
    dispatch(frame, (event) => sendFrame(socket, event), socket);
  });
  const idle = setInterval(() => {
    if (clients.size || remoteSubscribers.size || health().busy || session.isWaitingForQuotaRecovery()) {
      lastActive = Date.now();
    } else if (Date.now() - lastActive >= 600_000) {
      shutdown();
    }
  }, 15_000);
  function failed(error: unknown) {
    console.error(options.workspaceRoot, error);
    readyReject(error);
    shutdown(true);
  }
  server.on('error', failed);
  server.listen(port, host, () => {
    requests++;
    session
      .initialize()
      .then(() => readyResolve())
      .catch(failed)
      .finally(() => {
        requests--;
        onActivityChanged();
      });
  });

  return {
    id: workspaceId,
    workspaceRoot: options.workspaceRoot,
    name: path.basename(options.workspaceRoot) || options.workspaceRoot,
    health,
    dispatch: (frame, reply) => dispatch(frame, reply),
    attachRemote: (send) => {
      const sub: RemoteSubscriber = { subscribed: false, send };
      remoteSubscribers.add(sub);
      lastActive = Date.now();
      return {
        setSubscribed: (enabled: boolean) => {
          sub.subscribed = enabled;
          lastActive = Date.now();
        },
        detach: () => {
          remoteSubscribers.delete(sub);
        },
      };
    },
    shutdown,
    tray: options.tray,
    ready,
    cluster: {
      getCapabilities: () => session.getClusterCapabilities(),
      getGitRemoteUrl: () => session.getGitRemoteUrl(),
      spawnWorkerSubagent: async (req, inlineAttachments, onEvent, spawnOptions) => {
        await ready;
        return session.spawnClusterWorkerSubagent(req, inlineAttachments, onEvent, spawnOptions);
      },
      updateWorkerSubagent: async (params) => {
        await ready;
        return session.updateClusterWorkerSubagent(params);
      },
      cancelWorkerSubagent: async (remoteRunId) => {
        await ready;
        await session.cancelClusterWorkerSubagent(remoteRunId);
      },
      respondWorkerApproval: async (approvalId, approved) => {
        await ready;
        await session.respondClusterWorkerApproval(approvalId, approved);
      },
      answerWorkerQuestion: (questionId, answer, answeredBy) =>
        session.answerClusterWorkerQuestion(questionId, answer, answeredBy),
      getWorkerDiff: async (remoteRunId) => {
        await ready;
        return session.getClusterWorkerDiff(remoteRunId);
      },
      exportWorkerPatchBundle: async (remoteRunId) => {
        await ready;
        return session.exportClusterWorkerPatchBundle(remoteRunId);
      },
      applyWorkerWorktree: async (remoteRunId) => {
        await ready;
        return session.applyClusterWorkerWorktree(remoteRunId);
      },
    },
  };
}

async function defaultOptionsForWorkspace(
  storageDir: string,
  workspaceRoot: string,
): Promise<HelperOptions> {
  const target = await endpoint(storageDir, workspaceRoot);
  try {
    const saved = JSON.parse(
      await fs.readFile(path.join(target.dir, 'options.json'), 'utf8'),
    ) as HelperOptions;
    return { ...saved, workspaceRoot, storageDir };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const fresh: HelperOptions = {
      workspaceRoot,
      storageDir,
      tray: true,
      memoryDir: '.vexil/memory',
      enableGlobalMemory: true,
      usageDisplayMode: 'remaining',
      usagePollIntervalSeconds: 60,
      cliPaths: {},
      preferences: {},
    };
    await fs.writeFile(path.join(target.dir, 'options.json'), JSON.stringify(fresh), { mode: 0o600 });
    return fresh;
  }
}

async function start(
  storageDir: string,
  initialOptions?: HelperOptions,
  daemonMode = false,
) {
  const address = await serviceEndpoint(storageDir);
  const sessions = new Map<string, ReturnType<typeof openWorkspace>>();
  let trayStarted = false;
  let opening = 0;

  function summarizeRunning(): RemoteWorkspaceSummary[] {
    return [...sessions.values()].map((s) => {
      const h = s.health();
      return {
        id: s.id,
        workspaceRoot: s.workspaceRoot,
        name: s.name,
        running: true,
        busy: h.busy,
        activeAgents: h.agents.length,
        pending: h.pending,
        queued: h.queued,
        pid: h.pid,
      };
    });
  }

  async function listAllWorkspaces(): Promise<RemoteWorkspaceSummary[]> {
    const running = summarizeRunning();
    const byId = new Map<string, RemoteWorkspaceSummary>(running.map((r) => [r.id, r]));

    const helpersDir = path.join(storageDir, 'helpers');
    try {
      const dirs = await fs.readdir(helpersDir, { withFileTypes: true });
      for (const entry of dirs) {
        if (!entry.isDirectory()) continue;
        const optPath = path.join(helpersDir, entry.name, 'options.json');
        try {
          const opt = JSON.parse(await fs.readFile(optPath, 'utf8')) as Partial<HelperOptions>;
          if (!opt.workspaceRoot || typeof opt.workspaceRoot !== 'string') continue;
          const id = workspaceHash(opt.workspaceRoot);
          if (byId.has(id)) continue;
          // Verify workspace directory still exists on disk
          try {
            const stat = await fs.stat(opt.workspaceRoot);
            if (!stat.isDirectory()) continue;
          } catch {
            continue;
          }
          byId.set(id, {
            id,
            workspaceRoot: opt.workspaceRoot,
            name: path.basename(opt.workspaceRoot) || opt.workspaceRoot,
            running: false,
            busy: false,
            activeAgents: 0,
            pending: 0,
            queued: 0,
          });
        } catch {
          // Ignore malformed options.json.
        }
      }
    } catch {
      // helpers dir may not exist yet.
    }

    return [...byId.values()].sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  function findSession(idOrRoot: string): ReturnType<typeof openWorkspace> | undefined {
    for (const s of sessions.values()) {
      if (s.id === idOrRoot || !path.relative(s.workspaceRoot, idOrRoot)) {
        return s;
      }
    }
    return undefined;
  }

  const scratchDir = path.join(storageDir, 'cluster-scratch');

  /** Neutral session for subagents of other PCs that bring their own folder or match no workspace here. */
  async function openScratchSession() {
    await fs.mkdir(scratchDir, { recursive: true });
    const opts = await defaultOptionsForWorkspace(storageDir, scratchDir);
    const opened = await register(opts.workspaceRoot, opts);
    if (!opened) throw new Error('Could not initialize cluster worker session.');
    return opened;
  }

  /** Subagent limit of this PC: the highest one among its open workspaces, else the last one saved. */
  async function machineSubagentLimit(): Promise<number> {
    const open = [...sessions.values()]
      .filter((s) => s.workspaceRoot !== scratchDir)
      .map((s) => s.cluster!.getCapabilities().maxConcurrentSubagents);
    if (open.length > 0) return Math.max(...open);

    const helpersDir = path.join(storageDir, 'helpers');
    let latest = { savedAt: 0, limit: DEFAULT_ORCHESTRATOR_POLICY.maxConcurrentSubagents };
    for (const name of await fs.readdir(helpersDir).catch(() => [] as string[])) {
      try {
        const file = path.join(helpersDir, name, 'options.json');
        const { mtimeMs } = await fs.stat(file);
        const saved = JSON.parse(await fs.readFile(file, 'utf8')) as HelperOptions;
        const limit = saved.preferences.orchestratorPolicy?.maxConcurrentSubagents;
        if (limit && mtimeMs > latest.savedAt) latest = { savedAt: mtimeMs, limit };
      } catch {
        // Not a workspace folder, or unreadable options.
      }
    }
    return latest.limit;
  }

  const gateway = new RemoteGateway(
    storageDir,
    {
      version: VEXIL_VERSION,
      listWorkspaces: listAllWorkspaces,
      listRunningWorkspaces: summarizeRunning,
      getWorkspace: (idOrRoot) => findSession(idOrRoot),
      openWorkspace: async (root) => {
        const existing = findSession(root);
        if (existing) return existing;
        const opts = await defaultOptionsForWorkspace(storageDir, path.resolve(root));
        const opened = await register(opts.workspaceRoot, opts);
        if (!opened) throw new Error(`Could not open workspace: ${root}`);
        return opened;
      },
      stopWorkspace: async (idOrRoot) => {
        const target = findSession(idOrRoot);
        if (!target) return { stopped: true };
        if (target.health().busy) return { stopped: false, busy: true };
        return { stopped: target.shutdown() };
      },
      getClusterCapabilities: async () => {
        let totalActive = 0;
        let primaryProviders: import('@drommedhar/shared').ClusterNodeProviderSummary[] = [];
        for (const s of sessions.values()) {
          const caps = s.cluster?.getCapabilities();
          if (!caps) continue;
          totalActive += caps.activeSubagents;
          if (primaryProviders.length === 0 && caps.providers.length > 0) {
            primaryProviders = caps.providers;
          }
        }
        return {
          providers: primaryProviders,
          activeSubagents: totalActive,
          maxConcurrentSubagents: await machineSubagentLimit(),
        };
      },
      shareServerScript: __filename,
      resolveClusterWorkspace: async ({ workspaceRoot, workspaceName, gitRemoteUrl, scratch }) => {
        if (scratch) return openScratchSession();
        const normGit = (u?: string) =>
          u?.trim().toLowerCase().replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, '').replace(/\/+$/, '');
        if (workspaceRoot) {
          const existing = findSession(workspaceRoot);
          if (existing) return existing;
          try {
            const stat = await fs.stat(workspaceRoot);
            if (stat.isDirectory()) {
              const opts = await defaultOptionsForWorkspace(storageDir, path.resolve(workspaceRoot));
              const opened = await register(opts.workspaceRoot, opts);
              if (opened) return opened;
            }
          } catch {
            // Fall through to workspace matching if explicit path doesn't exist on this PC.
          }
        }
        const allWs = await listAllWorkspaces();
        if (gitRemoteUrl) {
          const wanted = normGit(gitRemoteUrl);
          for (const s of sessions.values()) {
            const url = await s.cluster?.getGitRemoteUrl().catch(() => undefined);
            if (url && normGit(url) === wanted) return s;
          }
        }
        if (workspaceName) {
          const lowerName = workspaceName.toLowerCase();
          const matchRunning = [...sessions.values()].find((s) => s.name.toLowerCase() === lowerName);
          if (matchRunning) return matchRunning;
          const matchKnown = allWs.find((w) => w.name.toLowerCase() === lowerName);
          if (matchKnown) {
            const opts = await defaultOptionsForWorkspace(storageDir, path.resolve(matchKnown.workspaceRoot));
            const opened = await register(opts.workspaceRoot, opts);
            if (opened) return opened;
          }
        }
        const firstRunning = sessions.values().next().value;
        if (firstRunning) return firstRunning;
        const firstKnown = allWs[0];
        if (firstKnown) {
          const opts = await defaultOptionsForWorkspace(storageDir, path.resolve(firstKnown.workspaceRoot));
          const opened = await register(opts.workspaceRoot, opts);
          if (opened) return opened;
        }
        // Fallback: dedicated cluster scratch directory on this worker machine
        return openScratchSession();
      },
    },
    initialOptions?.network,
  );

  function stopIfEmpty() {
    if (daemonMode || sessions.size || opening) return;
    service.close();
    void gateway.close().finally(() => {
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }

  function ensureTrayStarted() {
    if (trayStarted) return;
    trayStarted = true;
    startTray(
      () => [...sessions.values()].filter(item => item.tray).map(item => item.health()),
      trayCommand,
      storageDir,
    );
  }

  function trayCommand(line: string) {
    try {
      const { workspace, command } = JSON.parse(line);
      const target = sessions.get(workspace);
      if (target?.tray) target.dispatch(command, () => {});
    } catch (error) {
      console.error('Invalid tray command', error);
    }
  }

  async function register(
    root: string,
    initial?: HelperOptions,
  ): Promise<ReturnType<typeof openWorkspace> | undefined> {
    opening++;
    try {
      const target = await endpoint(storageDir, root);
      const saved: HelperOptions = initial ?? JSON.parse(
        await fs.readFile(path.join(target.dir, 'options.json'), 'utf8'),
      );
      const workspace = saved.workspaceRoot;
      if (path.relative(root, workspace) || path.relative(storageDir, saved.storageDir)) {
        throw new Error('Workspace configuration does not match request');
      }
      const existing = findSession(workspace);
      if (existing) return existing;
      const session = openWorkspace(
        saved,
        target,
        () => {
          sessions.delete(workspace);
          gateway.notifyWorkspacesChanged();
          stopIfEmpty();
        },
        () => gateway.notifyWorkspacesChanged(),
      );
      sessions.set(workspace, session);
      gateway.notifyWorkspacesChanged();
      if (session.tray) {
        ensureTrayStarted();
      }
      return session;
    } catch (error) {
      console.error('Cannot open workspace', error);
      return undefined;
    } finally {
      opening--;
      stopIfEmpty();
    }
  }

  const service = createServer(new Map(), address.key, (frame, socket) => {
    void (async () => {
      try {
        if (frame && typeof frame === 'object') {
          const msg = frame as Record<string, unknown>;
          if (typeof msg.workspaceRoot === 'string' && path.isAbsolute(msg.workspaceRoot) && !('type' in msg)) {
            void register(msg.workspaceRoot);
            socket.end();
            return;
          }
          switch (msg.type) {
            case 'get_network_status': {
              const status = await gateway.getStatus();
              sendFrame(socket, { type: 'network_status', status });
              socket.end();
              return;
            }
            case 'update_network_config': {
              const status = await gateway.updateConfig({
                enabled: typeof msg.enabled === 'boolean' ? msg.enabled : undefined,
                port: typeof msg.port === 'number' ? msg.port : undefined,
                pairingEnabled:
                  typeof msg.pairingEnabled === 'boolean' ? msg.pairingEnabled : undefined,
              });
              sendFrame(socket, { type: 'network_status', status });
              socket.end();
              return;
            }
            case 'regenerate_pairing_code': {
              const status = await gateway.regeneratePairingCode();
              sendFrame(socket, { type: 'network_status', status });
              socket.end();
              return;
            }
            case 'revoke_client': {
              const clientId = typeof msg.clientId === 'string' ? msg.clientId : '';
              const status = await gateway.revokeClient(clientId);
              sendFrame(socket, { type: 'network_status', status });
              socket.end();
              return;
            }
            case 'list_workspaces': {
              const workspaces = await listAllWorkspaces();
              sendFrame(socket, { type: 'workspaces', workspaces });
              socket.end();
              return;
            }
            case 'stop_workspace': {
              const target = typeof msg.workspaceId === 'string' ? findSession(msg.workspaceId) : undefined;
              const stopped = target ? target.shutdown() : true;
              sendFrame(socket, { type: 'workspace_stopped', stopped });
              socket.end();
              return;
            }
          }
        }
      } catch (err) {
        sendFrame(socket, {
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      }
      socket.end();
    })();
  });

  service.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    // Another IDE won the simultaneous startup race.
    if (initialOptions) {
      void attachWorkspace(storageDir, initialOptions.workspaceRoot).catch(console.error);
    }
  });

  service.listen(address.port, address.host, () => {
    void removeStaleMounts(storageDir);
    void gateway.start().catch((err) => {
      console.error('[vexil-helper] Failed to start remote gateway:', err);
    });
    if (initialOptions) {
      void register(initialOptions.workspaceRoot, initialOptions);
    } else if (daemonMode) {
      ensureTrayStarted();
    }
  });

  const gracefulExit = () => {
    void gateway.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', gracefulExit);
  process.on('SIGINT', gracefulExit);
}

async function main(): Promise<void> {
  const first = process.argv[2];
  if (first === SHARE_SERVER_ARG) {
    runShareServer();
    return;
  }
  if (first === '--daemon') {
    const storageDir = process.argv[3];
    if (!storageDir) throw new Error('Usage: node helper.js --daemon <storageDir>');
    await start(path.resolve(storageDir), undefined, true);
    return;
  }
  if (!first) throw new Error('Usage: node helper.js <options.json> | --daemon <storageDir>');
  const options = JSON.parse(await fs.readFile(first, 'utf8')) as HelperOptions;
  await start(options.storageDir, options, false);
}

process.on('unhandledRejection', (reason) => {
  console.error('[vexil-helper] Unhandled promise rejection (kept daemon alive):', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[vexil-helper] Uncaught exception (kept daemon alive):', error);
});

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
