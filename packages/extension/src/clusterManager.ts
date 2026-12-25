import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ClusterConfigSchema,
  DEFAULT_CLUSTER_CONFIG,
  type ApprovalRequest,
  type AttachmentRef,
  type ClusterConfig,
  type ClusterNodeInfo,
  type ClusterNodeProviderSummary,
  type EffortLevel,
  type LiveUpdateMode,
  type LiveUpdateRecord,
  type PendingSubagentQuestion,
  type ProviderId,
  type RemoteWorkspaceSummary,
  type SpawnSubagentRequest,
  type SubagentRun,
} from '@drommedhar/shared';
import {
  atomicWriteFile,
  type ClusterExecutor,
  type PatchBundle,
  type RemoteClusterRunHandle,
  type RemoteSubagentCallbacks,
} from '@drommedhar/core';
import { DiscoveryBrowser, type DiscoveredPeerEntry } from './discovery.js';
import { NetworkStore, normalizePlatform, type StoredTrustedHost } from './networkConfig.js';
import { connectRemoteAuthenticated, type RemoteHostCredentials } from './remoteClient.js';
import type { EncryptedChannel } from './remoteCrypto.js';

export interface InlineClusterAttachment {
  name: string;
  kind: AttachmentRef['kind'];
  mimeType?: string;
  dataBase64: string;
  originalPath: string;
}

interface RemoteCapabilitiesCache {
  fetchedAt: number;
  providers: ClusterNodeProviderSummary[];
  workspaces: RemoteWorkspaceSummary[];
  activeSubagents: number;
  error?: string;
}

interface ActiveRemoteConnection {
  socket: Socket;
  channel: EncryptedChannel;
  remoteRunId: string;
  hostId: string;
  hostname: string;
  pendingRpcs: Map<
    string,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >;
}

const MAX_INLINE_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const CAPABILITIES_REFRESH_INTERVAL_MS = 30_000;

function normalizeGitUrl(url?: string): string | undefined {
  if (!url) return undefined;
  return url
    .trim()
    .toLowerCase()
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

async function readGitOriginUrlFast(workspaceRoot: string): Promise<string | undefined> {
  try {
    const gitConfig = await fs.readFile(path.join(workspaceRoot, '.git', 'config'), 'utf8');
    const match = /\[remote\s+"origin"\][\s\S]*?(?=\n\[|$)/i.exec(gitConfig);
    if (!match) return undefined;
    const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(match[0]);
    return urlMatch?.[1]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export class ClusterManager implements ClusterExecutor {
  private readonly networkStore: NetworkStore;
  private readonly clusterConfigFile: string;
  private config: ClusterConfig = { ...DEFAULT_CLUSTER_CONFIG, nodeOverrides: {} };
  private localHostId = '';
  private localGitRemoteUrl?: string;
  private discoveryBrowser?: DiscoveryBrowser;
  private discoveredPeers: DiscoveredPeerEntry[] = [];
  private trustedHosts: StoredTrustedHost[] = [];
  private readonly capabilitiesByHost = new Map<string, RemoteCapabilitiesCache>();
  private readonly activeConnections = new Map<string, ActiveRemoteConnection>();
  private readonly remoteActiveCounts = new Map<string, number>();
  private refreshTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(
    private readonly options: {
      storageDir: string;
      workspaceRoot: string;
      getLocalCapabilities: () => {
        providers: ClusterNodeProviderSummary[];
        activeSubagents: number;
        maxConcurrentSubagents: number;
      };
      getLocalGitRemoteUrl?: () => Promise<string | undefined>;
      onChange?: () => void;
      disableDiscovery?: boolean;
    },
  ) {
    this.networkStore = new NetworkStore(options.storageDir);
    this.clusterConfigFile = path.join(options.storageDir, 'network', 'cluster-config.json');
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    await this.loadConfig();
    if (this.disposed) return;
    const netCfg = await this.networkStore.loadConfig();
    if (this.disposed) return;
    this.localHostId = netCfg.hostId;
    this.trustedHosts = await this.networkStore.loadTrustedHosts();
    if (this.disposed) return;
    if (this.options.getLocalGitRemoteUrl) {
      this.localGitRemoteUrl = await this.options.getLocalGitRemoteUrl().catch(() => undefined);
    } else {
      this.localGitRemoteUrl = await readGitOriginUrlFast(this.options.workspaceRoot);
    }
    if (this.disposed) return;

    if (!this.options.disableDiscovery && process.env.VEXIL_DISABLE_NETWORK !== '1') {
      try {
        this.discoveryBrowser = new DiscoveryBrowser({
          localHostId: this.localHostId,
          onChange: (peers) => {
            this.discoveredPeers = peers;
            void this.syncDiscoveredPeers(peers);
          },
        });
        await this.discoveryBrowser.start();
      } catch (err) {
        console.warn('[vexil-cluster] Discovery start failed:', err);
      }
    }

    void this.refreshNodes();
    this.refreshTimer = setInterval(() => {
      if (!this.disposed) {
        void this.refreshNodes();
      }
    }, CAPABILITIES_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref();
  }

  getConfig(): ClusterConfig {
    return {
      enabled: this.config.enabled,
      autoSpread: this.config.autoSpread,
      nodeOverrides: { ...this.config.nodeOverrides },
    };
  }

  async updateConfig(next: ClusterConfig): Promise<ClusterConfig> {
    const parsed = ClusterConfigSchema.parse(next);
    this.config = parsed;
    await fs.mkdir(path.dirname(this.clusterConfigFile), { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.clusterConfigFile, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    this.options.onChange?.();
    return this.getConfig();
  }

  async refreshNodes(): Promise<ClusterNodeInfo[]> {
    if (this.disposed) return [];
    this.trustedHosts = await this.networkStore.loadTrustedHosts();
    const targets = this.resolveReachableTrustedHosts();
    await Promise.all(targets.map((host) => this.probeHostCapabilities(host)));
    this.options.onChange?.();
    return this.listNodes();
  }

  listNodes(): ClusterNodeInfo[] {
    const localCaps = this.options.getLocalCapabilities();
    const localNode: ClusterNodeInfo = {
      hostId: this.localHostId || 'local',
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      address: '127.0.0.1',
      port: 47420,
      online: true,
      paired: true,
      isLocal: true,
      enabledForCluster: true,
      maxConcurrentSubagents: localCaps.maxConcurrentSubagents,
      activeSubagents: localCaps.activeSubagents,
      workspaces: [
        {
          id: 'local',
          workspaceRoot: this.options.workspaceRoot,
          name: path.basename(this.options.workspaceRoot) || this.options.workspaceRoot,
          running: true,
          busy: localCaps.activeSubagents > 0,
          activeAgents: localCaps.activeSubagents,
          pending: 0,
          queued: 0,
          gitRemoteUrl: this.localGitRemoteUrl,
        },
      ],
      mappedWorkspaceRoot: this.options.workspaceRoot,
      providers: localCaps.providers,
      lastSyncedAt: new Date().toISOString(),
    };

    const peerById = new Map(this.discoveredPeers.map((p) => [p.hostId, p]));
    const remoteNodes: ClusterNodeInfo[] = [];

    for (const trusted of this.trustedHosts) {
      if (trusted.hostId === this.localHostId) continue;
      const peer = peerById.get(trusted.hostId);
      const cached = this.capabilitiesByHost.get(trusted.hostId);
      const override = this.config.nodeOverrides[trusted.hostId];
      const online = Boolean(peer) || Boolean(cached && !cached.error);
      const workspaces = cached?.workspaces ?? peer?.workspaces ?? [];
      const mappedWorkspaceRoot = this.resolveMappedWorkspace(
        override?.workspaceRoot,
        workspaces,
      );
      const trackedLocalDispatches = this.remoteActiveCounts.get(trusted.hostId) ?? 0;
      const activeSubagents = Math.max(cached?.activeSubagents ?? 0, trackedLocalDispatches);

      remoteNodes.push({
        hostId: trusted.hostId,
        hostname: peer?.hostname ?? trusted.hostname,
        platform: peer?.platform ?? trusted.platform,
        address: peer?.address ?? trusted.address,
        port: peer?.port ?? trusted.port,
        online,
        paired: true,
        isLocal: false,
        enabledForCluster: override?.enabled ?? true,
        maxConcurrentSubagents: override?.maxConcurrent ?? 4,
        activeSubagents,
        workspaces,
        mappedWorkspaceRoot,
        providers: cached?.providers ?? [],
        lastSyncedAt: cached ? new Date(cached.fetchedAt).toISOString() : undefined,
        error: cached?.error,
      });
    }

    remoteNodes.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.hostname.localeCompare(b.hostname);
    });

    return [localNode, ...remoteNodes];
  }

  resolveTargetNode(
    req: SpawnSubagentRequest,
    localActiveWorkers: number,
  ): ClusterNodeInfo | undefined {
    const requested = req.targetHost?.trim();
    if (!requested || requested.toLowerCase() === 'local') {
      // Implicit auto-spread only triggers when cluster + autoSpread are enabled and local already has active work
      if (requested?.toLowerCase() === 'local') return undefined;
      if (!this.config.enabled || !this.config.autoSpread || localActiveWorkers < 1) {
        return undefined;
      }
    }

    const nodes = this.listNodes();
    const remotes = nodes.filter((n) => !n.isLocal);

    if (requested && requested.toLowerCase() !== 'auto') {
      const lower = requested.toLowerCase();
      if (lower === this.localHostId.toLowerCase() || lower === os.hostname().toLowerCase()) {
        return undefined;
      }
      const match = remotes.find(
        (n) =>
          n.hostId.toLowerCase() === lower ||
          n.hostname.toLowerCase() === lower ||
          n.address.toLowerCase() === lower,
      );
      if (!match) {
        throw new Error(
          `Cluster target host "${requested}" is not paired. Pair it in Host Switcher / Network Settings first.`,
        );
      }
      if (!match.online) {
        throw new Error(`Cluster target host "${match.hostname}" is currently offline.`);
      }
      if (!match.enabledForCluster) {
        throw new Error(`Cluster target host "${match.hostname}" is disabled as a cluster worker.`);
      }
      return match;
    }

    if (!this.config.enabled) return undefined;

    const eligibleRemotes = remotes.filter(
      (n) =>
        n.online &&
        n.paired &&
        n.enabledForCluster &&
        n.activeSubagents < n.maxConcurrentSubagents,
    );
    if (eligibleRemotes.length === 0) return undefined;

    const localNode = nodes.find((n) => n.isLocal);
    const localProviderInfo = localNode?.providers.find((p) => p.provider === req.provider);
    const localProviderHealthy =
      !localProviderInfo ||
      localProviderInfo.availability === 'available' ||
      localProviderInfo.availability === 'partially_available';

    const scoreRemote = (node: ClusterNodeInfo): number => {
      let score = 0;
      const prov = node.providers.find((p) => p.provider === req.provider);
      if (prov) {
        if (prov.availability === 'available' || prov.availability === 'partially_available') {
          score += 40;
          if (prov.minRemainingPercent !== undefined) {
            score += Math.round(prov.minRemainingPercent * 0.25);
          }
        } else if (prov.availability === 'cli_missing' || prov.availability === 'unauthenticated') {
          return -1000;
        } else if (prov.availability === 'rate_limited') {
          score -= 50;
        }
      }
      // Prefer nodes with a mapped/matching workspace when editing or reading project files
      if (req.targetWorkspaceRoot || node.mappedWorkspaceRoot) {
        score += 30;
      } else if (req.permissionMode && req.permissionMode !== 'read-only') {
        score -= 40;
      }
      // Strongly reward lower current worker load so parallel work spreads evenly across PCs
      score -= node.activeSubagents * 35;
      return score;
    };

    const ranked = eligibleRemotes
      .map((node) => ({ node, score: scoreRemote(node) }))
      .filter((entry) => entry.score > -500)
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    if (!best) return undefined;

    // For explicit 'auto', pick remote whenever its load is <= local active workers OR local provider is unhealthy
    if (requested?.toLowerCase() === 'auto') {
      if (!localProviderHealthy || best.node.activeSubagents <= localActiveWorkers) {
        return best.node;
      }
      return undefined;
    }

    // For implicit autoSpread (local already has >= 1 worker), spread to remote when remote has fewer active workers
    if (!localProviderHealthy || best.node.activeSubagents < localActiveWorkers) {
      return best.node;
    }
    return undefined;
  }

  async spawnRemoteSubagent(
    node: ClusterNodeInfo,
    localRunId: string,
    req: SpawnSubagentRequest,
    callbacks: RemoteSubagentCallbacks,
  ): Promise<RemoteClusterRunHandle> {
    const trusted = this.trustedHosts.find((h) => h.hostId === node.hostId);
    if (!trusted) {
      throw new Error(`Missing pairing credentials for remote host ${node.hostname}.`);
    }

    const creds: RemoteHostCredentials = {
      hostId: trusted.hostId,
      address: node.address,
      port: node.port,
      clientId: trusted.clientId,
      clientKey: trusted.clientKey,
    };

    const inlineAttachments = await this.encodeInlineAttachments(req.attachments);
    const pendingRpcs = new Map<
      string,
      { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
    >();

    let remoteRunId = '';
    let remoteWorkspaceRoot = req.targetWorkspaceRoot || node.mappedWorkspaceRoot;
    let connRef: ActiveRemoteConnection | undefined;
    let terminalSent = false;

    const sendRpc = <T = Record<string, unknown>>(
      channel: EncryptedChannel,
      payload: Record<string, unknown>,
      timeoutMs = 20_000,
    ): Promise<T> => {
      const reqId = randomBytes(8).toString('hex');
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRpcs.delete(reqId);
          reject(new Error(`Cluster RPC ${String(payload.type)} on ${node.hostname} timed out`));
        }, timeoutMs);
        pendingRpcs.set(reqId, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg as unknown as T);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
          timer,
        });
        channel.send({ ...payload, reqId });
      });
    };

    const finishTerminal = (patch: Partial<SubagentRun> & { status: SubagentRun['status'] }) => {
      if (terminalSent) return;
      terminalSent = true;
      this.decrementRemoteCount(node.hostId);
      callbacks.onTerminal(patch);
    };

    const { socket, channel } = await connectRemoteAuthenticated(
      creds,
      (msg) => {
        const reqId = typeof msg.reqId === 'string' ? msg.reqId : undefined;
        if (reqId && pendingRpcs.has(reqId)) {
          const pending = pendingRpcs.get(reqId)!;
          pendingRpcs.delete(reqId);
          if (msg.type === 'remote_error') {
            pending.reject(new Error(String(msg.error ?? 'Remote cluster error')));
          } else {
            pending.resolve(msg);
          }
          return;
        }

        if (msg.type === 'cluster_run_event') {
          const kind = String(msg.eventKind ?? '');
          if (kind === 'delta') {
            const deltaKind = msg.kind === 'thought' ? 'thought' : 'text';
            callbacks.onStreamDelta(
              deltaKind,
              String(msg.delta ?? ''),
              typeof msg.latestStep === 'string' ? msg.latestStep : undefined,
            );
          } else if (kind === 'state' && msg.run && typeof msg.run === 'object') {
            callbacks.onRunUpdate(msg.run as Partial<SubagentRun>);
          } else if (kind === 'approval' && msg.approval && typeof msg.approval === 'object') {
            const approval = msg.approval as ApprovalRequest;
            callbacks.onApprovalRequest(approval, async (approved) => {
              if (!connRef || connRef.socket.destroyed) return;
              await sendRpc(connRef.channel, {
                type: 'cluster_respond_approval',
                remoteRunId,
                approvalId: approval.id,
                approved,
              }).catch(() => {});
            });
          } else if (kind === 'question' && msg.question && typeof msg.question === 'object') {
            const question = msg.question as PendingSubagentQuestion;
            callbacks.onSubagentQuestion(question, async (answer, answeredBy) => {
              if (!connRef || connRef.socket.destroyed) return;
              await sendRpc(connRef.channel, {
                type: 'cluster_answer_question',
                remoteRunId,
                questionId: question.id,
                answer,
                answeredBy,
              }).catch(() => {});
            });
          } else if (kind === 'terminal' && msg.run && typeof msg.run === 'object') {
            const finalRun = msg.run as Partial<SubagentRun> & { status: SubagentRun['status'] };
            finishTerminal(finalRun);
          }
        }
      },
      10_000,
    );

    socket.once('close', () => {
      for (const [id, p] of pendingRpcs) {
        clearTimeout(p.timer);
        p.reject(new Error(`Lost connection to worker PC ${node.hostname}`));
        pendingRpcs.delete(id);
      }
      this.activeConnections.delete(localRunId);
      if (!terminalSent) {
        finishTerminal({
          status: 'failed',
          error: `Connection to worker PC ${node.hostname} closed before subagent finished.`,
        });
      }
    });

    this.incrementRemoteCount(node.hostId);

    try {
      const spawned = await sendRpc<{
        remoteRunId: string;
        workspaceRoot?: string;
        run?: Partial<SubagentRun>;
      }>(
        channel,
        {
          type: 'cluster_spawn_subagent',
          localRunId,
          workspaceRoot: remoteWorkspaceRoot,
          workspaceName: path.basename(this.options.workspaceRoot),
          gitRemoteUrl: this.localGitRemoteUrl,
          request: {
            ...req,
            targetHost: undefined,
            targetWorkspaceRoot: undefined,
          },
          inlineAttachments,
        },
        25_000,
      );

      remoteRunId = spawned.remoteRunId;
      if (spawned.workspaceRoot) {
        remoteWorkspaceRoot = spawned.workspaceRoot;
      }
      connRef = {
        socket,
        channel,
        remoteRunId,
        hostId: node.hostId,
        hostname: node.hostname,
        pendingRpcs,
      };
      this.activeConnections.set(localRunId, connRef);
      if (spawned.run) {
        callbacks.onRunUpdate(spawned.run);
      }
    } catch (err) {
      this.decrementRemoteCount(node.hostId);
      socket.destroy();
      throw err;
    }

    const ensureConnection = async (): Promise<{ socket: Socket; channel: EncryptedChannel; ephemeral: boolean }> => {
      if (connRef && !connRef.socket.destroyed) {
        return { socket: connRef.socket, channel: connRef.channel, ephemeral: false };
      }
      const fresh = await connectRemoteAuthenticated(creds, () => {}, 8000);
      return { ...fresh, ephemeral: true };
    };

    const runRemoteOp = async <T>(
      payload: Record<string, unknown>,
      expectedType: string,
      timeoutMs = 15_000,
    ): Promise<T> => {
      if (connRef && !connRef.socket.destroyed) {
        return sendRpc<T>(connRef.channel, payload, timeoutMs);
      }
      const reqId = randomBytes(8).toString('hex');
      return new Promise<T>((resolve, reject) => {
        let sockRef: Socket | undefined;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          sockRef?.destroy();
          reject(new Error(`Cluster RPC ${String(payload.type)} timed out`));
        }, timeoutMs);
        const done = (err?: Error, res?: T) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sockRef?.destroy();
          if (err) reject(err);
          else resolve(res!);
        };
        void connectRemoteAuthenticated(
          creds,
          (m) => {
            if (m.reqId && m.reqId !== reqId) return;
            if (m.type === 'remote_error') done(new Error(String(m.error ?? 'Remote error')));
            else if (m.type === expectedType) done(undefined, m as unknown as T);
          },
          timeoutMs,
        )
          .then(({ socket: s, channel: ch }) => {
            sockRef = s;
            s.once('close', () => done(new Error('Remote worker closed connection')));
            ch.send({ ...payload, reqId });
          })
          .catch((e) => done(e instanceof Error ? e : new Error(String(e))));
      });
    };

    return {
      hostId: node.hostId,
      hostname: node.hostname,
      remoteRunId,
      remoteWorkspaceRoot,
      update: async (params: {
        message: string;
        mode: LiveUpdateMode;
        newProvider?: ProviderId;
        newModel?: string;
        newEffort?: EffortLevel;
        attachments?: AttachmentRef[];
      }): Promise<LiveUpdateRecord['status']> => {
        const inline = await this.encodeInlineAttachments(params.attachments);
        const res = await runRemoteOp<{ status: LiveUpdateRecord['status'] }>(
          {
            type: 'cluster_update_subagent',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
            message: params.message,
            mode: params.mode,
            newProvider: params.newProvider,
            newModel: params.newModel,
            newEffort: params.newEffort,
            inlineAttachments: inline,
          },
          'cluster_updated',
          20_000,
        );
        return res.status ?? 'delivered_next_turn';
      },
      cancel: async () => {
        try {
          await runRemoteOp(
            {
              type: 'cluster_cancel_subagent',
              remoteRunId,
              workspaceRoot: remoteWorkspaceRoot,
            },
            'cluster_cancelled',
            8000,
          );
        } finally {
          const conn = await ensureConnection().catch(() => undefined);
          if (conn && conn.ephemeral) conn.socket.destroy();
          if (connRef && !connRef.socket.destroyed) {
            connRef.socket.end();
          }
          this.activeConnections.delete(localRunId);
        }
      },
      getDiff: async () => {
        const res = await runRemoteOp<{ diff: string }>(
          {
            type: 'cluster_get_diff',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
          },
          'cluster_diff',
          15_000,
        );
        return res.diff ?? '';
      },
      exportPatchBundle: async (): Promise<PatchBundle> => {
        const res = await runRemoteOp<{ bundle: PatchBundle }>(
          {
            type: 'cluster_export_patch',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
          },
          'cluster_patch_bundle',
          20_000,
        );
        return res.bundle;
      },
      applyOnRemote: async (): Promise<{ appliedFiles: string[] }> => {
        const res = await runRemoteOp<{ appliedFiles: string[] }>(
          {
            type: 'cluster_apply_worktree',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
          },
          'cluster_applied',
          20_000,
        );
        return { appliedFiles: res.appliedFiles ?? [] };
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
    }
    this.discoveryBrowser?.close();
    this.discoveryBrowser = undefined;
    for (const conn of this.activeConnections.values()) {
      for (const p of conn.pendingRpcs.values()) {
        clearTimeout(p.timer);
      }
      conn.socket.destroy();
    }
    this.activeConnections.clear();
  }

  private incrementRemoteCount(hostId: string): void {
    this.remoteActiveCounts.set(hostId, (this.remoteActiveCounts.get(hostId) ?? 0) + 1);
    this.options.onChange?.();
  }

  private decrementRemoteCount(hostId: string): void {
    const cur = this.remoteActiveCounts.get(hostId) ?? 0;
    this.remoteActiveCounts.set(hostId, Math.max(0, cur - 1));
    this.options.onChange?.();
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(this.clusterConfigFile, 'utf8'));
      const parsed = ClusterConfigSchema.safeParse(raw);
      if (parsed.success) {
        this.config = parsed.data;
        return;
      }
    } catch {
      // Fall back to default cluster config.
    }
    this.config = { ...DEFAULT_CLUSTER_CONFIG, nodeOverrides: {} };
  }

  private async syncDiscoveredPeers(peers: DiscoveredPeerEntry[]): Promise<void> {
    this.trustedHosts = await this.networkStore.loadTrustedHosts();
    let dirty = false;
    for (const peer of peers) {
      const trusted = this.trustedHosts.find((h) => h.hostId === peer.hostId);
      if (
        trusted &&
        (trusted.address !== peer.address ||
          trusted.port !== peer.port ||
          trusted.hostname !== peer.hostname)
      ) {
        trusted.address = peer.address;
        trusted.addresses = peer.addresses;
        trusted.port = peer.port;
        trusted.hostname = peer.hostname;
        trusted.platform = peer.platform;
        dirty = true;
      }
    }
    if (dirty) {
      await this.networkStore.saveTrustedHosts(this.trustedHosts).catch(() => {});
    }
    const reachable = this.resolveReachableTrustedHosts();
    await Promise.all(reachable.map((h) => this.probeHostCapabilities(h)));
    this.options.onChange?.();
  }

  private resolveReachableTrustedHosts(): Array<{
    trusted: StoredTrustedHost;
    address: string;
    port: number;
  }> {
    const peerById = new Map(this.discoveredPeers.map((p) => [p.hostId, p]));
    const out: Array<{ trusted: StoredTrustedHost; address: string; port: number }> = [];
    for (const trusted of this.trustedHosts) {
      if (trusted.hostId === this.localHostId) continue;
      const peer = peerById.get(trusted.hostId);
      if (peer) {
        out.push({ trusted, address: peer.address, port: peer.port });
      } else if (trusted.address && trusted.port) {
        out.push({ trusted, address: trusted.address, port: trusted.port });
      }
    }
    return out;
  }

  private async probeHostCapabilities(target: {
    trusted: StoredTrustedHost;
    address: string;
    port: number;
  }): Promise<void> {
    const reqId = randomBytes(6).toString('hex');
    const creds: RemoteHostCredentials = {
      hostId: target.trusted.hostId,
      address: target.address,
      port: target.port,
      clientId: target.trusted.clientId,
      clientKey: target.trusted.clientKey,
    };

    try {
      const result = await new Promise<{
        providers?: ClusterNodeProviderSummary[];
        workspaces?: RemoteWorkspaceSummary[];
        activeSubagents?: number;
      }>((resolve, reject) => {
        let sockRef: Socket | undefined;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          sockRef?.destroy();
          reject(new Error('Capabilities probe timed out'));
        }, 4500);
        const done = (err?: Error, val?: {
          providers?: ClusterNodeProviderSummary[];
          workspaces?: RemoteWorkspaceSummary[];
          activeSubagents?: number;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sockRef?.destroy();
          if (err) reject(err);
          else resolve(val ?? {});
        };
        void connectRemoteAuthenticated(
          creds,
          (msg) => {
            if (msg.reqId && msg.reqId !== reqId) return;
            if (msg.type === 'remote_error') {
              done(new Error(String(msg.error ?? 'Probe error')));
            } else if (msg.type === 'cluster_capabilities_result') {
              done(undefined, {
                providers: Array.isArray(msg.providers)
                  ? (msg.providers as ClusterNodeProviderSummary[])
                  : [],
                workspaces: Array.isArray(msg.workspaces)
                  ? (msg.workspaces as RemoteWorkspaceSummary[])
                  : [],
                activeSubagents:
                  typeof msg.activeSubagents === 'number' ? msg.activeSubagents : 0,
              });
            }
          },
          4500,
        )
          .then(({ socket, channel }) => {
            sockRef = socket;
            socket.once('close', () => done(new Error('Remote host closed during probe')));
            channel.send({ type: 'cluster_capabilities', reqId });
          })
          .catch((err) => done(err instanceof Error ? err : new Error(String(err))));
      });

      this.capabilitiesByHost.set(target.trusted.hostId, {
        fetchedAt: Date.now(),
        providers: result.providers ?? [],
        workspaces: result.workspaces ?? [],
        activeSubagents: result.activeSubagents ?? 0,
      });
    } catch (err) {
      this.capabilitiesByHost.set(target.trusted.hostId, {
        fetchedAt: Date.now(),
        providers: [],
        workspaces: [],
        activeSubagents: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private resolveMappedWorkspace(
    overrideRoot: string | undefined,
    remoteWorkspaces: readonly RemoteWorkspaceSummary[],
  ): string | undefined {
    if (overrideRoot && overrideRoot.trim()) {
      return overrideRoot.trim();
    }
    const localGit = normalizeGitUrl(this.localGitRemoteUrl);
    if (localGit) {
      const gitMatch = remoteWorkspaces.find(
        (ws) => normalizeGitUrl(ws.gitRemoteUrl) === localGit,
      );
      if (gitMatch) return gitMatch.workspaceRoot;
    }
    const localName = path.basename(this.options.workspaceRoot).toLowerCase();
    const nameMatch = remoteWorkspaces.find((ws) => ws.name.toLowerCase() === localName);
    if (nameMatch) return nameMatch.workspaceRoot;
    return remoteWorkspaces.find((ws) => ws.running)?.workspaceRoot ?? remoteWorkspaces[0]?.workspaceRoot;
  }

  private async encodeInlineAttachments(
    attachments?: readonly AttachmentRef[],
  ): Promise<InlineClusterAttachment[] | undefined> {
    if (!attachments || attachments.length === 0) return undefined;
    const out: InlineClusterAttachment[] = [];
    for (const att of attachments) {
      if (!att.path) continue;
      try {
        const stat = await fs.stat(att.path);
        if (!stat.isFile() || stat.size > MAX_INLINE_ATTACHMENT_BYTES) continue;
        const buf = await fs.readFile(att.path);
        out.push({
          name: path.basename(att.path),
          kind: att.kind,
          mimeType: att.mimeType,
          dataBase64: buf.toString('base64'),
          originalPath: att.path,
        });
      } catch {
        // Skip unreadable attachments.
      }
    }
    return out.length > 0 ? out : undefined;
  }
}
