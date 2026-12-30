import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import net, { type Server, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  ClusterNodeProviderSummary,
  EffortLevel,
  HostNetworkStatus,
  LiveUpdateMode,
  LiveUpdateRecord,
  ProviderId,
  RemoteWorkspaceSummary,
  SpawnSubagentRequest,
  SubagentRun,
} from '@drommedhar/shared';
import type { PatchBundle } from '@drommedhar/core';
import type { InlineClusterAttachment } from './clusterManager.js';
import type { Health } from './connection.js';
import { DiscoveryAnnouncer } from './discovery.js';
import {
  NetworkStore,
  generatePairingCode,
  getLanAddresses,
  normalizePlatform,
  type PersistedNetworkConfig,
} from './networkConfig.js';
import {
  EncryptedChannel,
  computePairingCodeProof,
  computeRemoteAuthProof,
  derivePairingAesKey,
  deriveSessionKeys,
  encryptPayload,
  generateEphemeralX25519,
  timingSafeHexEqual,
} from './remoteCrypto.js';
import { SHARE_CHUNK_BYTES } from './sharedFolder/hostFs.js';
import { launchShareServer } from './sharedFolder/shareServer.js';
import type { HelperEvent } from './transport.js';

export interface RemoteWorkspaceSubscription {
  setSubscribed: (enabled: boolean) => void;
  detach: () => void;
}

export interface WorkerSpawnOptions {
  /** Mounted folder of the coordinator PC to work in, instead of this workspace. */
  sharedCwd?: string;
  /** Where the coordinator's folders are mounted; more may appear there while the run works. */
  sharedRoot?: string;
  /** Sends a tool call of the run to the coordinator; missing when it runs an older version. */
  callCoordinatorTool?: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Earlier run here that the new one continues. */
  resumeRunId?: string;
}

export interface RemoteWorkspaceClusterApi {
  getCapabilities: () => {
    providers: ClusterNodeProviderSummary[];
    activeSubagents: number;
    maxConcurrentSubagents: number;
  };
  getGitRemoteUrl: () => Promise<string | undefined>;
  spawnWorkerSubagent: (
    req: SpawnSubagentRequest,
    inlineAttachments: InlineClusterAttachment[] | undefined,
    onEvent: (event: Record<string, unknown>) => void,
    options?: WorkerSpawnOptions,
  ) => Promise<{ run: SubagentRun; detach: () => void }>;
  updateWorkerSubagent: (params: {
    remoteRunId: string;
    message: string;
    mode: LiveUpdateMode;
    newProvider?: ProviderId;
    newModel?: string;
    newEffort?: EffortLevel;
    inlineAttachments?: InlineClusterAttachment[];
  }) => Promise<LiveUpdateRecord['status']>;
  cancelWorkerSubagent: (remoteRunId: string) => Promise<void>;
  respondWorkerApproval: (approvalId: string, approved: boolean) => Promise<void>;
  answerWorkerQuestion: (
    questionId: string,
    answer: string,
    answeredBy?: 'coordinator' | 'user',
  ) => boolean;
  getWorkerDiff: (remoteRunId: string) => Promise<string>;
  exportWorkerPatchBundle: (remoteRunId: string) => Promise<PatchBundle>;
  applyWorkerWorktree: (remoteRunId: string) => Promise<{ appliedFiles: string[] }>;
}

export interface RemoteWorkspaceHandle {
  id: string;
  workspaceRoot: string;
  name: string;
  health: () => Health;
  dispatch: (frame: unknown, reply: (event: unknown) => void) => void;
  attachRemote: (send: (event: HelperEvent | { type: 'stopping' }) => void) => RemoteWorkspaceSubscription;
  shutdown: () => boolean;
  cluster?: RemoteWorkspaceClusterApi;
}

export interface RemoteGatewayDelegate {
  version: string;
  listWorkspaces: () => Promise<RemoteWorkspaceSummary[]>;
  listRunningWorkspaces: () => RemoteWorkspaceSummary[];
  getWorkspace: (idOrRoot: string) => RemoteWorkspaceHandle | undefined;
  openWorkspace: (workspaceRoot: string) => Promise<RemoteWorkspaceHandle>;
  stopWorkspace: (idOrRoot: string) => Promise<{ stopped: boolean; busy?: boolean }>;
  resolveClusterWorkspace?: (opts: {
    workspaceRoot?: string;
    workspaceName?: string;
    gitRemoteUrl?: string;
    /** The run brings its own shared folder, so use the neutral scratch session. */
    scratch?: boolean;
  }) => Promise<RemoteWorkspaceHandle>;
  getClusterCapabilities?: () => Promise<{
    providers: ClusterNodeProviderSummary[];
    activeSubagents: number;
    maxConcurrentSubagents?: number;
  }>;
  /** Script that runs `runShareServer` when started with `SHARE_SERVER_ARG`. */
  shareServerScript?: string;
  discoveryPort?: number;
  multicastAddr?: string;
}

interface AuthenticatedConnection {
  socket: Socket;
  channel: EncryptedChannel;
  clientId: string;
  clientName: string;
  serviceSubscribed: boolean;
  attachedWorkspace?: RemoteWorkspaceHandle;
  workspaceSub?: RemoteWorkspaceSubscription;
  clusterRunDetachers: Map<
    string,
    { workspace: RemoteWorkspaceHandle; detach: () => void; shareId?: string }
  >;
  /** Tool calls waiting for the coordinator's answer. */
  pendingToolCalls: Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void }>;
  /** Attachments being received in steps, by upload id. */
  uploads: Map<string, string>;
  /** Files of patch bundles that the coordinator may fetch in steps. */
  exports: Map<string, string>;
  /** Removed when the connection ends. */
  tempPaths: string[];
}

interface ActiveShare {
  clientId: string;
  path?: string;
  stop: () => void;
  exited: Promise<void>;
}

const PAIR_WINDOW_MS = 5 * 60_000;
const PAIR_MAX_FAILURES = 5;

export class RemoteGateway {
  private readonly store: NetworkStore;
  private config!: PersistedNetworkConfig;
  private server?: Server;
  private announcer?: DiscoveryAnnouncer;
  private boundPort = 0;
  private readonly connections = new Set<AuthenticatedConnection>();
  private readonly pairFailures = new Map<string, number[]>();
  private closed = false;
  private readonly shares = new Map<string, ActiveShare>();
  /** Runs being started, which the sessions do not count yet. */
  private startingRuns = 0;

  constructor(
    private readonly storageDir: string,
    private readonly delegate: RemoteGatewayDelegate,
    private readonly initialDefaults?: { enabled?: boolean; port?: number },
  ) {
    this.store = new NetworkStore(storageDir);
  }

  async start(): Promise<void> {
    this.config = await this.store.loadConfig(this.initialDefaults);
    if (this.config.enabled && process.env.VEXIL_DISABLE_NETWORK !== '1') {
      await this.startListener();
    }
  }

  get hostId(): string {
    return this.config?.hostId ?? '';
  }

  get port(): number {
    return this.boundPort;
  }

  async getStatus(): Promise<HostNetworkStatus> {
    if (!this.config) {
      this.config = await this.store.loadConfig(this.initialDefaults);
    }
    return this.store.buildStatus(this.config, this.boundPort);
  }

  async updateConfig(patch: {
    enabled?: boolean;
    port?: number;
    pairingEnabled?: boolean;
  }): Promise<HostNetworkStatus> {
    const prevEnabled = this.config.enabled;
    const prevPort = this.config.port;

    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (typeof patch.port === 'number' && patch.port >= 1024 && patch.port <= 65535) {
      this.config.port = patch.port;
    }
    if (typeof patch.pairingEnabled === 'boolean') {
      this.config.pairingEnabled = patch.pairingEnabled;
    }
    await this.store.saveConfig(this.config);

    if (process.env.VEXIL_DISABLE_NETWORK !== '1') {
      if (!this.config.enabled && (prevEnabled || this.server)) {
        await this.stopListener();
      } else if (this.config.enabled && (!this.server || prevPort !== this.config.port)) {
        await this.stopListener();
        await this.startListener();
      }
    }

    return this.getStatus();
  }

  async regeneratePairingCode(): Promise<HostNetworkStatus> {
    this.config.pairingCode = generatePairingCode();
    await this.store.saveConfig(this.config);
    return this.getStatus();
  }

  async revokeClient(clientId: string): Promise<HostNetworkStatus> {
    await this.store.revokeClient(clientId);
    for (const conn of this.connections) {
      if (conn.clientId === clientId) {
        conn.socket.destroy();
      }
    }
    return this.getStatus();
  }

  notifyWorkspacesChanged(): void {
    this.announcer?.notifyChange();
    const hasSubscribers = [...this.connections].some((c) => c.serviceSubscribed);
    if (!hasSubscribers) return;
    void this.delegate.listWorkspaces().then((workspaces) => {
      for (const conn of this.connections) {
        if (conn.serviceSubscribed) {
          conn.channel.send({
            type: 'workspaces',
            host: {
              hostId: this.config.hostId,
              hostname: os.hostname(),
              platform: normalizePlatform(process.platform),
              version: this.delegate.version,
            },
            workspaces,
          });
        }
      }
    }).catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.stopListener();
  }

  private async startListener(): Promise<void> {
    if (this.closed || this.server) return;

    const server = net.createServer((socket) => this.handleSocket(socket));
    server.maxConnections = 64;

    const listenOn = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '0.0.0.0');
      });

    try {
      this.boundPort = await listenOn(this.config.port);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        this.boundPort = await listenOn(0);
      } else {
        console.error('[vexil-remote] Failed to bind remote gateway:', err);
        return;
      }
    }

    server.on('error', (err) => {
      console.warn('[vexil-remote] Gateway error:', err.message);
    });
    this.server = server;

    const announcer = new DiscoveryAnnouncer({
      hostId: this.config.hostId,
      version: this.delegate.version,
      getPort: () => this.boundPort,
      getWorkspaces: () => this.delegate.listRunningWorkspaces(),
      discoveryPort: this.delegate.discoveryPort,
      multicastAddr: this.delegate.multicastAddr,
    });
    this.announcer = announcer;
    await announcer.start();
  }

  private async stopListener(): Promise<void> {
    const shares = [...this.shares.values()];
    for (const share of shares) share.stop();
    this.announcer?.close();
    this.announcer = undefined;
    for (const conn of this.connections) {
      conn.workspaceSub?.detach();
      conn.socket.destroy();
    }
    this.connections.clear();
    await Promise.race([
      Promise.all(shares.map((s) => s.exited)),
      new Promise((resolve) => setTimeout(resolve, 5000).unref()),
    ]);
    const server = this.server;
    this.server = undefined;
    this.boundPort = 0;
    if (server) {
      // This stops listening at once and all connections are already destroyed. Node never reports
      // completion after a socket was handed to a share process, so do not wait for it.
      server.close();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private isRateLimited(ip: string): boolean {
    const now = Date.now();
    const recent = (this.pairFailures.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
    if (recent.length === 0) {
      this.pairFailures.delete(ip);
      return false;
    }
    this.pairFailures.set(ip, recent);
    return recent.length >= PAIR_MAX_FAILURES;
  }

  private recordPairFailure(ip: string): void {
    const now = Date.now();
    const recent = (this.pairFailures.get(ip) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
    recent.push(now);
    this.pairFailures.set(ip, recent);
  }

  private handleSocket(socket: Socket): void {
    socket.on('error', (err) => {
      console.warn('[vexil-remote] Socket error:', err.message);
    });
    socket.setTimeout(10_000, () => socket.destroy());

    const challenge = randomBytes(32).toString('hex');
    const ephemeral = generateEphemeralX25519();
    const remoteIp = socket.remoteAddress ?? 'unknown';
    let authedConn: AuthenticatedConnection | undefined;

    const channel = new EncryptedChannel(
      socket,
      (frame) => {
        if (!authedConn) {
          void this.handleHandshake(socket, channel, frame, challenge, ephemeral, remoteIp, (conn) => {
            authedConn = conn;
            this.connections.add(conn);
          });
          return;
        }
        void this.handleAuthenticatedFrame(authedConn, frame);
      },
      32 * 1024 * 1024,
    );

    socket.on('close', () => {
      if (authedConn) {
        authedConn.workspaceSub?.detach();
        for (const [runId, entry] of authedConn.clusterRunDetachers) {
          entry.detach();
          // Its files live on the PC that just disconnected, so the run cannot go on.
          if (entry.shareId) this.stopSharedRun(entry.workspace, runId);
        }
        for (const call of authedConn.pendingToolCalls.values()) {
          call.reject(new Error('Lost connection to the coordinator PC'));
        }
        authedConn.pendingToolCalls.clear();
        for (const temp of authedConn.tempPaths) void fs.rm(temp, { recursive: true, force: true }).catch(() => {});
        authedConn.clusterRunDetachers.clear();
        this.connections.delete(authedConn);
      }
    });

    channel.send({
      type: 'hello',
      proto: 2,
      hostId: this.config.hostId,
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      version: this.delegate.version,
      challenge,
      pairingEnabled: this.config.pairingEnabled,
      serverPubKey: ephemeral.publicKeyBase64,
    });
  }

  private async handleHandshake(
    socket: Socket,
    channel: EncryptedChannel,
    frame: unknown,
    challenge: string,
    ephemeral: ReturnType<typeof generateEphemeralX25519>,
    remoteIp: string,
    onAuthed: (conn: AuthenticatedConnection) => void,
  ): Promise<void> {
    if (!frame || typeof frame !== 'object') {
      socket.destroy();
      return;
    }
    const msg = frame as Record<string, unknown>;

    if (msg.mode === 'probe') {
      const workspaces = this.delegate.listRunningWorkspaces().map((w) => ({
        ...w,
        workspaceRoot: w.name,
      }));
      channel.send({
        type: 'probe_result',
        hostId: this.config.hostId,
        hostname: os.hostname(),
        platform: normalizePlatform(process.platform),
        version: this.delegate.version,
        port: this.boundPort,
        addresses: getLanAddresses(),
        pairingEnabled: this.config.pairingEnabled,
        workspaces,
      });
      socket.end();
      return;
    }

    if (msg.mode === 'pair') {
      if (!this.config.pairingEnabled) {
        channel.send({ type: 'pair_error', error: 'Pairing is disabled on this host.' });
        socket.end();
        return;
      }
      if (this.isRateLimited(remoteIp)) {
        channel.send({
          type: 'pair_error',
          error: 'Too many failed pairing attempts. Try again in a few minutes.',
        });
        socket.end();
        return;
      }
      const clientPubKey = typeof msg.clientPubKey === 'string' ? msg.clientPubKey : '';
      const codeProof = typeof msg.codeProof === 'string' ? msg.codeProof : '';
      const clientName = typeof msg.clientName === 'string' ? msg.clientName : 'Vexil IDE';
      if (!clientPubKey || !codeProof) {
        channel.send({ type: 'pair_error', error: 'Invalid pairing request.' });
        socket.end();
        return;
      }

      const expectedProof = computePairingCodeProof(
        this.config.pairingCode,
        challenge,
        clientPubKey,
        ephemeral.publicKeyBase64,
      );
      if (!timingSafeHexEqual(codeProof, expectedProof)) {
        this.recordPairFailure(remoteIp);
        channel.send({ type: 'pair_error', error: 'Invalid pairing code.' });
        socket.end();
        return;
      }

      try {
        const aesKey = derivePairingAesKey(ephemeral.privateKey, clientPubKey, challenge);
        const client = await this.store.registerClient(clientName);
        const encrypted = encryptPayload(aesKey, 0, {
          clientId: client.clientId,
          clientKey: client.clientKey,
          hostId: this.config.hostId,
          hostname: os.hostname(),
          platform: normalizePlatform(process.platform),
        });
        channel.send({ type: 'pair_ok', payload: encrypted });
      } catch (err) {
        channel.send({
          type: 'pair_error',
          error: err instanceof Error ? err.message : 'Pairing failed.',
        });
      }
      socket.end();
      return;
    }

    if (msg.mode === 'auth') {
      const clientId = typeof msg.clientId === 'string' ? msg.clientId : '';
      const nonce = typeof msg.nonce === 'string' ? msg.nonce : '';
      const clientProof = typeof msg.proof === 'string' ? msg.proof : '';
      if (!clientId || !/^[0-9a-f]{64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(clientProof)) {
        channel.send({ type: 'auth_error', error: 'Invalid authentication frame.' });
        socket.destroy();
        return;
      }

      const record = await this.store.findClient(clientId);
      if (!record) {
        channel.send({ type: 'auth_error', error: 'Unknown or revoked client. Pair again.' });
        socket.destroy();
        return;
      }

      const combined = challenge + nonce;
      const expected = computeRemoteAuthProof(record.clientKey, 'client', combined);
      if (!timingSafeHexEqual(clientProof, expected)) {
        channel.send({ type: 'auth_error', error: 'Authentication failed.' });
        socket.destroy();
        return;
      }

      const serverProof = computeRemoteAuthProof(record.clientKey, 'server', combined);
      channel.send({ type: 'auth_ok', proof: serverProof, cipher: 'aes-256-gcm' });

      const { c2sKey, s2cKey } = deriveSessionKeys(record.clientKey, challenge, nonce);
      channel.enableEncryption(s2cKey, c2sKey);
      socket.setTimeout(0);

      void this.store.touchClient(record.clientId).catch(() => {});

      const conn: AuthenticatedConnection = {
        socket,
        channel,
        clientId: record.clientId,
        clientName: record.clientName,
        serviceSubscribed: false,
        clusterRunDetachers: new Map(),
        pendingToolCalls: new Map(),
        uploads: new Map(),
        exports: new Map(),
        tempPaths: [],
      };
      onAuthed(conn);
      return;
    }

    socket.destroy();
  }

  private async handleAuthenticatedFrame(conn: AuthenticatedConnection, frame: unknown): Promise<void> {
    if (!frame || typeof frame !== 'object' || !('type' in frame)) return;
    const msg = frame as Record<string, unknown>;
    const reqId = typeof msg.reqId === 'string' ? msg.reqId : undefined;

    try {
      switch (msg.type) {
        case 'list_workspaces': {
          const workspaces = await this.delegate.listWorkspaces();
          conn.channel.send({
            type: 'workspaces',
            reqId,
            host: {
              hostId: this.config.hostId,
              hostname: os.hostname(),
              platform: normalizePlatform(process.platform),
              version: this.delegate.version,
            },
            workspaces,
          });
          return;
        }

        case 'subscribe_service': {
          conn.serviceSubscribed = msg.enabled === true;
          if (conn.serviceSubscribed) {
            const workspaces = await this.delegate.listWorkspaces();
            conn.channel.send({
              type: 'workspaces',
              host: {
                hostId: this.config.hostId,
                hostname: os.hostname(),
                platform: normalizePlatform(process.platform),
                version: this.delegate.version,
              },
              workspaces,
            });
          }
          return;
        }

        case 'open_workspace': {
          const root = typeof msg.workspaceRoot === 'string' ? msg.workspaceRoot : '';
          if (!root) throw new Error('workspaceRoot is required');
          const handle = await this.delegate.openWorkspace(root);
          conn.channel.send({
            type: 'workspace_opened',
            reqId,
            workspaceId: handle.id,
            workspaceRoot: handle.workspaceRoot,
            name: handle.name,
          });
          return;
        }

        case 'stop_workspace': {
          const target =
            typeof msg.workspaceId === 'string'
              ? msg.workspaceId
              : typeof msg.workspaceRoot === 'string'
                ? msg.workspaceRoot
                : '';
          if (!target) throw new Error('workspaceId is required');
          const result = await this.delegate.stopWorkspace(target);
          conn.channel.send({ type: 'workspace_stopped', reqId, ...result });
          return;
        }

        case 'attach_workspace': {
          const targetId = typeof msg.workspaceId === 'string' ? msg.workspaceId : '';
          const targetRoot = typeof msg.workspaceRoot === 'string' ? msg.workspaceRoot : '';
          let handle =
            (targetId ? this.delegate.getWorkspace(targetId) : undefined) ??
            (targetRoot ? this.delegate.getWorkspace(targetRoot) : undefined);

          if (!handle && targetRoot) {
            handle = await this.delegate.openWorkspace(targetRoot);
          }
          if (!handle) {
            throw new Error(`Workspace not running on ${os.hostname()}`);
          }

          conn.workspaceSub?.detach();
          conn.attachedWorkspace = handle;
          conn.workspaceSub = handle.attachRemote((event) => {
            conn.channel.send(event);
          });

          conn.channel.send({
            type: 'attached',
            reqId,
            workspaceId: handle.id,
            workspaceRoot: handle.workspaceRoot,
            name: handle.name,
          });
          return;
        }

        case 'get_network_status': {
          const status = await this.getStatus();
          conn.channel.send({ type: 'network_status', reqId, status });
          return;
        }

        case 'update_network_config': {
          const status = await this.updateConfig({
            enabled: typeof msg.enabled === 'boolean' ? msg.enabled : undefined,
            port: typeof msg.port === 'number' ? msg.port : undefined,
            pairingEnabled:
              typeof msg.pairingEnabled === 'boolean' ? msg.pairingEnabled : undefined,
          });
          conn.channel.send({ type: 'network_status', reqId, status });
          return;
        }

        case 'regenerate_pairing_code': {
          const status = await this.regeneratePairingCode();
          conn.channel.send({ type: 'network_status', reqId, status });
          return;
        }

        case 'revoke_client': {
          const cid = typeof msg.clientId === 'string' ? msg.clientId : '';
          if (!cid) throw new Error('clientId is required');
          const status = await this.revokeClient(cid);
          conn.channel.send({ type: 'network_status', reqId, status });
          return;
        }

        case 'subscribe': {
          if (!conn.attachedWorkspace || !conn.workspaceSub) return;
          conn.workspaceSub.setSubscribed(msg.enabled === true);
          conn.attachedWorkspace.dispatch(frame, (ev) => conn.channel.send(ev));
          return;
        }

        case 'cluster_capabilities': {
          const workspaces = await this.delegate.listWorkspaces();
          const caps = this.delegate.getClusterCapabilities
            ? await this.delegate.getClusterCapabilities()
            : { providers: [], activeSubagents: 0 };
          conn.channel.send({
            type: 'cluster_capabilities_result',
            reqId,
            hostId: this.config.hostId,
            hostname: os.hostname(),
            platform: normalizePlatform(process.platform),
            version: this.delegate.version,
            workspaces,
            providers: caps.providers,
            activeSubagents: caps.activeSubagents,
            maxConcurrentSubagents: caps.maxConcurrentSubagents,
          });
          return;
        }

        case 'cluster_open_share': {
          await this.openShare(conn, msg);
          return;
        }

        case 'cluster_upload_chunk': {
          const id = String(msg.uploadId ?? '');
          if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('Invalid upload id.');
          let file = conn.uploads.get(id);
          if (!file) {
            const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-upload-'));
            conn.tempPaths.push(dir);
            file = path.join(dir, 'data');
            conn.uploads.set(id, file);
          }
          await fs.appendFile(file, Buffer.from(String(msg.data ?? ''), 'base64'), { mode: 0o600 });
          conn.channel.send({ type: 'cluster_upload_ok', reqId });
          return;
        }

        case 'cluster_read_export': {
          const file = conn.exports.get(String(msg.id ?? ''));
          if (!file) throw new Error('Unknown patch file.');
          const handle = await fs.open(file, 'r');
          try {
            const buf = Buffer.allocUnsafe(SHARE_CHUNK_BYTES);
            const { bytesRead } = await handle.read(buf, 0, buf.length, Number(msg.offset) || 0);
            conn.channel.send({
              type: 'cluster_export_data', reqId, data: buf.subarray(0, bytesRead).toString('base64'),
            });
          } finally {
            await handle.close();
          }
          return;
        }

        case 'agent_tool_result': {
          const pending = reqId ? conn.pendingToolCalls.get(reqId) : undefined;
          if (!pending) return;
          conn.pendingToolCalls.delete(reqId!);
          if (typeof msg.error === 'string') pending.reject(new Error(msg.error));
          else pending.resolve(msg.result);
          return;
        }

        case 'cluster_spawn_subagent': {
          if (!this.delegate.resolveClusterWorkspace) {
            throw new Error('This Vexil host does not support cluster subagent execution.');
          }
          const localRunId = typeof msg.localRunId === 'string' ? msg.localRunId : '';
          const reqObj = msg.request as SpawnSubagentRequest | undefined;
          if (!reqObj || typeof reqObj !== 'object') {
            throw new Error('Missing subagent request payload.');
          }
          const { shareId, sharedCwd, sharedRoot } = this.resolveShare(conn, msg.share);

          // This PC's own limit always wins, whatever the coordinator believes.
          const caps = await this.delegate.getClusterCapabilities?.();
          const limit = caps?.maxConcurrentSubagents;
          if (caps && limit !== undefined && caps.activeSubagents + this.startingRuns >= limit) {
            throw new Error(`${os.hostname()} already runs its maximum of ${limit} concurrent subagents.`);
          }
          this.startingRuns++;
          try {
            const wsHandle = await this.delegate.resolveClusterWorkspace({
              workspaceRoot: typeof msg.workspaceRoot === 'string' ? msg.workspaceRoot : undefined,
              workspaceName: typeof msg.workspaceName === 'string' ? msg.workspaceName : undefined,
              gitRemoteUrl: typeof msg.gitRemoteUrl === 'string' ? msg.gitRemoteUrl : undefined,
              scratch: sharedCwd !== undefined,
            });
            if (!wsHandle.cluster) {
              throw new Error('Workspace does not expose cluster execution API.');
            }
            const inlineAttachments = this.receivedAttachments(conn, msg.inlineAttachments);
            const { run, detach } = await wsHandle.cluster.spawnWorkerSubagent(
              reqObj,
              inlineAttachments,
              (ev) => {
                conn.channel.send({
                  type: 'cluster_run_event',
                  localRunId,
                  remoteRunId: run.id,
                  ...ev,
                });
              },
              {
                sharedCwd,
                sharedRoot,
                resumeRunId: typeof msg.resumeRunId === 'string' ? msg.resumeRunId : undefined,
                callCoordinatorTool:
                  msg.toolRelay === true
                    ? (tool, args) => this.callCoordinatorTool(conn, tool, args)
                    : undefined,
              },
            );
            conn.clusterRunDetachers.set(run.id, { workspace: wsHandle, detach, shareId });
            const shareLost = shareId !== undefined && !this.shares.has(shareId);
            if (conn.socket.destroyed || shareLost) {
              if (shareId) this.stopSharedRun(wsHandle, run.id);
              if (shareLost) throw new Error('The shared folder was disconnected.');
              return;
            }
            conn.channel.send({
              type: 'cluster_spawned',
              reqId,
              remoteRunId: run.id,
              workspaceRoot: wsHandle.workspaceRoot,
              run,
            });
          } finally {
            this.startingRuns--;
          }
          return;
        }

        case 'cluster_update_subagent': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          const status = await wsHandle.cluster.updateWorkerSubagent({
            remoteRunId,
            message: String(msg.message ?? ''),
            mode: (msg.mode as LiveUpdateMode | undefined) ?? 'steer',
            newProvider: msg.newProvider as ProviderId | undefined,
            newModel: typeof msg.newModel === 'string' ? msg.newModel : undefined,
            newEffort: msg.newEffort as EffortLevel | undefined,
            inlineAttachments: this.receivedAttachments(conn, msg.inlineAttachments),
          });
          conn.channel.send({ type: 'cluster_updated', reqId, status });
          return;
        }

        case 'cluster_cancel_subagent': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (wsHandle?.cluster) {
            await wsHandle.cluster.cancelWorkerSubagent(remoteRunId);
          }
          conn.channel.send({ type: 'cluster_cancelled', reqId });
          return;
        }

        case 'cluster_respond_approval': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          await wsHandle.cluster.respondWorkerApproval(
            String(msg.approvalId ?? ''),
            Boolean(msg.approved),
          );
          conn.channel.send({ type: 'cluster_approval_ok', reqId });
          return;
        }

        case 'cluster_answer_question': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          wsHandle.cluster.answerWorkerQuestion(
            String(msg.questionId ?? ''),
            String(msg.answer ?? ''),
            msg.answeredBy === 'user' ? 'user' : 'coordinator',
          );
          conn.channel.send({ type: 'cluster_question_ok', reqId });
          return;
        }

        case 'cluster_get_diff': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          const diff = await wsHandle.cluster.getWorkerDiff(remoteRunId);
          conn.channel.send({ type: 'cluster_diff', reqId, diff });
          return;
        }

        case 'cluster_export_patch': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          const bundle = await wsHandle.cluster.exportWorkerPatchBundle(remoteRunId);
          if (bundle.tempDir) conn.tempPaths.push(bundle.tempDir);
          const offer = (file: string) => {
            const id = randomBytes(8).toString('hex');
            conn.exports.set(id, file);
            return id;
          };
          conn.channel.send({
            type: 'cluster_patch_bundle',
            reqId,
            bundle: {
              diff: bundle.diff,
              diffExport: bundle.diffFile && offer(bundle.diffFile),
              changedFiles: bundle.changedFiles,
              untrackedFiles: bundle.untrackedFiles.map(({ sourcePath, ...file }) =>
                sourcePath ? { ...file, exportId: offer(sourcePath) } : file),
            },
          });
          return;
        }

        case 'cluster_apply_worktree': {
          const remoteRunId = typeof msg.remoteRunId === 'string' ? msg.remoteRunId : '';
          const wsHandle = this.findClusterWorkspaceForRun(conn, remoteRunId, msg.workspaceRoot);
          if (!wsHandle?.cluster) throw new Error(`Remote subagent ${remoteRunId} not found.`);
          const result = await wsHandle.cluster.applyWorkerWorktree(remoteRunId);
          conn.channel.send({ type: 'cluster_applied', reqId, appliedFiles: result.appliedFiles });
          return;
        }

        default: {
          if (!conn.attachedWorkspace) {
            conn.channel.send({
              type: 'remote_error',
              reqId,
              error: 'Not attached to a workspace.',
            });
            return;
          }
          conn.attachedWorkspace.dispatch(frame, (ev) => conn.channel.send(ev));
        }
      }
    } catch (err) {
      conn.channel.send({
        type: 'remote_error',
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async openShare(conn: AuthenticatedConnection, msg: Record<string, unknown>): Promise<void> {
    const script = this.delegate.shareServerScript;
    if (!script) throw new Error('This Vexil host does not support shared folders.');
    const id = typeof msg.shareId === 'string' ? msg.shareId : '';
    if (!/^[a-z0-9]{8,64}$/.test(id)) throw new Error('Invalid shared folder id.');

    const previous = this.shares.get(id);
    if (previous) {
      if (previous.clientId !== conn.clientId) throw new Error('Shared folder id is already in use.');
      previous.stop();
      await previous.exited;
    }
    if (conn.socket.destroyed || this.shares.has(id)) return;

    let exited!: () => void;
    const share: ActiveShare = {
      clientId: conn.clientId,
      stop: () => {},
      exited: new Promise((resolve) => { exited = resolve; }),
    };
    this.shares.set(id, share);
    this.connections.delete(conn);
    share.stop = launchShareServer(
      script,
      conn.socket,
      conn.channel.detach(),
      {
        id,
        storageDir: this.storageDir,
        readOnly: msg.readOnly !== false,
        previousPath: typeof msg.previousPath === 'string' ? msg.previousPath : undefined,
      },
      (mountPath) => { share.path = mountPath; },
      () => {
        this.shares.delete(id);
        exited();
        for (const other of this.connections) {
          for (const [runId, entry] of other.clusterRunDetachers) {
            if (entry.shareId === id) this.stopSharedRun(entry.workspace, runId);
          }
        }
      },
    ).stop;
  }

  private receivedAttachments(conn: AuthenticatedConnection, raw: unknown): InlineClusterAttachment[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    return (raw as InlineClusterAttachment[]).map((item) => {
      const { uploadId } = item;
      const uploadedPath = uploadId ? conn.uploads.get(uploadId) : undefined;
      if (uploadId && !uploadedPath) throw new Error(`Attachment ${item.name} did not arrive.`);
      // Set here only: a path sent by the other PC must never be used.
      return { ...item, uploadedPath };
    });
  }

  private resolveShare(
    conn: AuthenticatedConnection,
    raw: unknown,
  ): { shareId?: string; sharedCwd?: string; sharedRoot?: string } {
    if (!raw || typeof raw !== 'object') return {};
    const { id, cwd } = raw as { id?: unknown; cwd?: unknown };
    const share = typeof id === 'string' ? this.shares.get(id) : undefined;
    if (!share?.path || share.clientId !== conn.clientId) throw new Error('The shared folder is not mounted.');
    const found = { shareId: id as string, sharedRoot: share.path };
    if (typeof cwd !== 'string') return found; // Only extra folders; the run works in this PC's own copy.
    const parts = cwd.split('/').filter(Boolean);
    if (parts.includes('..')) throw new Error('Invalid shared working directory.');
    return { ...found, sharedCwd: path.join(share.path, ...parts) };
  }

  private stopSharedRun(workspace: RemoteWorkspaceHandle, runId: string): void {
    void workspace.cluster?.cancelWorkerSubagent(runId).catch((err) => {
      console.warn('[vexil-remote] Could not stop subagent after losing its shared folder:', err);
    });
  }

  private callCoordinatorTool(
    conn: AuthenticatedConnection,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (conn.socket.destroyed) return Promise.reject(new Error('Lost connection to the coordinator PC'));
    const reqId = randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      conn.pendingToolCalls.set(reqId, { resolve, reject });
      conn.channel.send({ type: 'agent_tool_call', reqId, tool, args });
    });
  }

  private findClusterWorkspaceForRun(
    conn: AuthenticatedConnection,
    remoteRunId: string,
    workspaceRoot?: unknown,
  ): RemoteWorkspaceHandle | undefined {
    const tracked = conn.clusterRunDetachers.get(remoteRunId);
    if (tracked) return tracked.workspace;
    if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
      return this.delegate.getWorkspace(workspaceRoot.trim());
    }
    return conn.attachedWorkspace;
  }
}
