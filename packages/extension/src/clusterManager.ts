import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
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
  type SharedFolderGrant,
  type SpawnSubagentRequest,
  type SubagentRun,
} from '@drommedhar/shared';
import {
  atomicWriteFile,
  type ClusterExecutor,
  type PatchBundle,
  type RemoteClusterRunHandle,
  type RemoteSubagentCallbacks,
  type SharedFolderPlan,
} from '@drommedhar/core';
import { DiscoveryBrowser, type DiscoveredPeerEntry } from './discovery.js';
import { NetworkStore, normalizePlatform, type StoredTrustedHost } from './networkConfig.js';
import { connectRemoteAuthenticated, type RemoteHostCredentials } from './remoteClient.js';
import type { EncryptedChannel } from './remoteCrypto.js';
import { HostFolder, SHARE_CHUNK_BYTES, SharedTree, toSharePath } from './sharedFolder/hostFs.js';
import { HostShare } from './sharedFolder/hostShare.js';

export interface InlineClusterAttachment {
  name: string;
  kind: AttachmentRef['kind'];
  mimeType?: string;
  /** Small files travel inline, others are uploaded in steps before the request that uses them. */
  dataBase64?: string;
  uploadId?: string;
  /** Where the receiving PC stored the upload. */
  uploadedPath?: string;
  originalPath: string;
}

interface RemoteCapabilitiesCache {
  fetchedAt: number;
  providers: ClusterNodeProviderSummary[];
  workspaces: RemoteWorkspaceSummary[];
  /** Subagents running there that this coordinator did not start. */
  otherSubagents: number;
  maxConcurrentSubagents?: number;
  error?: string;
}

type PendingRpcs = Map<
  string,
  { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
>;

type Rpc = <T = Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs?: number) => Promise<T>;

/** A patch bundle as the worker sends it: large content is fetched in steps by export id. */
interface OfferedPatchBundle {
  diff: string;
  diffExport?: string;
  changedFiles: string[];
  untrackedFiles: Array<{ relativePath: string; contentBase64?: string; exportId?: string }>;
}

interface ActiveRemoteConnection {
  socket: Socket;
  channel: EncryptedChannel;
  remoteRunId: string;
  hostId: string;
  hostname: string;
  pendingRpcs: PendingRpcs;
}

/** Hands a reply to the request that waits for it. */
function settleRpc(pending: PendingRpcs, msg: Record<string, unknown>): boolean {
  const waiting = typeof msg.reqId === 'string' ? pending.get(msg.reqId) : undefined;
  if (!waiting) return false;
  pending.delete(msg.reqId as string);
  if (msg.type === 'remote_error') waiting.reject(new Error(String(msg.error ?? 'Remote cluster error')));
  else waiting.resolve(msg);
  return true;
}

/** All attachments of one request that travel inside it; the rest is uploaded in steps. */
const MAX_INLINE_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const PATCH_TIMEOUT_MS = 10 * 60_000;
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

function sharedProjectNote(node: ClusterNodeInfo, hostRoot: string, mountPath: string): string {
  return [
    `SHARED PROJECT FOLDER: You run on ${node.hostname}, but the project folder ${mountPath} is a live network mount of ${hostRoot} on ${os.hostname()}, the coordinator's PC. Your changes appear there immediately; do not copy the project or send files back.`,
    `Paths you are given that start with ${hostRoot} refer to the same place below ${mountPath}.`,
    'Dependencies and build output in the folder were made for the other PC. If they do not work here, install or build outside the shared folder instead of replacing them.',
    'Git hooks and git configuration in the folder are read-only for you.',
    'If you need a folder of that PC outside the project, ask for it with `ask_coordinator`; the Orchestrator can share it while you run.',
    ...(node.platform === 'win32'
      ? ['Run git as `git -c safe.directory=* -c core.fileMode=false …` in this folder.']
      : []),
  ].join('\n');
}

/** Joins paths of the other PC, whose separator may differ from the one here. */
function joinMount(mountPath: string, separator: string, name: string): string {
  return `${mountPath.replace(/[\\/]+$/, '')}${separator}${name}`;
}

function extraFoldersNote(folders: ReadonlyArray<SharedFolderGrant & { mountPath: string }>): string {
  return [
    `MORE SHARED FOLDERS of ${os.hostname()}, the coordinator's PC, mounted here. Paths you are given below the first path are below the second one here:`,
    ...folders.map((f) => `- ${f.path} → ${f.mountPath} (${f.access})`),
  ].join('\n');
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
      shareWorkspace: false,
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
      const activeSubagents = (cached?.otherSubagents ?? 0) + trackedLocalDispatches;
      const hostLimit = cached?.maxConcurrentSubagents;
      const maxConcurrentSubagents = Math.min(override?.maxConcurrent ?? hostLimit ?? 4, hostLimit ?? 20);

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
        maxConcurrentSubagents,
        hostMaxConcurrentSubagents: hostLimit,
        shareWorkspace: override?.shareWorkspace ?? true,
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
    localCap = Number.POSITIVE_INFINITY,
  ): ClusterNodeInfo | undefined {
    const localFull = localActiveWorkers >= localCap;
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
      if (match.activeSubagents >= match.maxConcurrentSubagents) {
        throw new Error(
          `${match.hostname} already runs its maximum of ${match.maxConcurrentSubagents} concurrent subagents. Wait for one to finish or use another machine.`,
        );
      }
      return match;
    }

    if (!this.config.enabled) return undefined;

    const eligibleRemotes = remotes.filter(
      (n) =>
        n.online &&
        n.paired &&
        n.enabledForCluster &&
        (n.shareWorkspace || !req.sharedFolders?.length) &&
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
      if (req.targetWorkspaceRoot || node.shareWorkspace || node.mappedWorkspaceRoot) {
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

    // Remote slots are separate from the local limit, so a full PC overflows to the others.
    if (localFull) return best.node;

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
    sharedFolder?: SharedFolderPlan,
    resumeRemoteRunId?: string,
  ): Promise<RemoteClusterRunHandle> {
    // Take the slot before the first await, so parallel spawns cannot exceed the limit together.
    const slot = this.takeRemoteSlot(node.hostId);
    try {
      return await this.startRemoteSubagent(node, localRunId, req, callbacks, slot, sharedFolder, resumeRemoteRunId);
    } catch (err) {
      slot.release();
      throw err;
    }
  }

  private async startRemoteSubagent(
    node: ClusterNodeInfo,
    localRunId: string,
    req: SpawnSubagentRequest,
    callbacks: RemoteSubagentCallbacks,
    slot: { take: () => void; release: () => void },
    sharedFolder?: SharedFolderPlan,
    resumeRemoteRunId?: string,
  ): Promise<RemoteClusterRunHandle> {
    if (req.sharedFolders?.length && !node.shareWorkspace) {
      throw new Error(`The user turned off folder sharing with ${node.hostname}.`);
    }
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

    const pendingRpcs: PendingRpcs = new Map();

    let remoteRunId = '';
    let remoteWorkspaceRoot = req.targetWorkspaceRoot || node.mappedWorkspaceRoot;
    let connRef: ActiveRemoteConnection | undefined;
    let terminalSent = false;
    let share: HostShare | undefined;
    let projectShared = false;
    const tree = new SharedTree();
    /** Makes folders outside the project visible in the mount and tells the subagent where they are. */
    const addFolders = async (grants: readonly SharedFolderGrant[], mountPath: string): Promise<string> => {
      const folders = await Promise.all(grants.map(async (grant) => {
        const folder = await HostFolder.open(grant.path);
        if (grant.access === 'read-write') folder.allowWrites(['']);
        return { grant, folder };
      }));
      const separator = node.platform === 'win32' ? '\\' : '/';
      return extraFoldersNote(folders.map(({ grant, folder }) => ({
        ...grant, mountPath: joinMount(mountPath, separator, tree.add(folder)),
      })));
    };

    const sendRpc = <T = Record<string, unknown>>(
      channel: EncryptedChannel,
      payload: Record<string, unknown>,
      timeoutMs = 20_000,
      pending: PendingRpcs = pendingRpcs,
    ): Promise<T> => {
      const reqId = randomBytes(8).toString('hex');
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId);
          reject(new Error(`Cluster RPC ${String(payload.type)} on ${node.hostname} timed out`));
        }, timeoutMs);
        pending.set(reqId, {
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
      slot.release();
      share?.close();
      callbacks.onTerminal(patch);
    };

    const connected = await connectRemoteAuthenticated(
      creds,
      (msg) => {
        if (settleRpc(pendingRpcs, msg)) return;

        if (msg.type === 'agent_tool_call') {
          const toolReqId = msg.reqId;
          callbacks
            .onToolCall(String(msg.tool), (msg.args ?? {}) as Record<string, unknown>)
            .then(
              (result) => connected.channel.send({ type: 'agent_tool_result', reqId: toolReqId, result }),
              (err: unknown) =>
                connected.channel.send({
                  type: 'agent_tool_result',
                  reqId: toolReqId,
                  error: err instanceof Error ? err.message : String(err),
                }),
            );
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
    const { socket, channel } = connected;

    socket.once('close', () => {
      for (const [id, p] of pendingRpcs) {
        clearTimeout(p.timer);
        p.reject(new Error(`Lost connection to worker PC ${node.hostname}`));
        pendingRpcs.delete(id);
      }
      this.activeConnections.delete(localRunId);
      // Before the run exists there, the request itself fails and reports this.
      if (!terminalSent && connRef) {
        terminalSent = true;
        slot.release();
        share?.close();
        callbacks.onConnectionLost();
      }
    });

    try {
      let request: SpawnSubagentRequest = {
        ...req,
        cwd: undefined,
        targetHost: undefined,
        targetWorkspaceRoot: undefined,
        sharedFolders: undefined,
      };
      let sharePayload: { id: string; cwd?: string } | undefined;
      const notes: string[] = [];
      const grants = req.sharedFolders ?? [];
      if (sharedFolder || grants.length > 0) {
        const root = await sharedFolder?.root();
        const project = root === undefined ? undefined : await HostFolder.open(root);
        const projectName = project && tree.add(project);
        // Folders the orchestrator asked for exist only here, so the worker's own copy cannot replace them.
        const opened = await this.openShare(node, creds, localRunId, req, tree, grants.length === 0);
        if ('share' in opened) {
          share = opened.share;
          const mountPath = share.mountPath!;
          sharePayload = { id: share.id };
          if (sharedFolder && project && projectName !== undefined) {
            const plan = await sharedFolder.prepare();
            project.allowWrites(plan.writablePaths.map((p) => toSharePath(project.root, p)));
            projectShared = true;
            sharePayload.cwd = [projectName, toSharePath(project.root, plan.cwd)].filter(Boolean).join('/');
            remoteWorkspaceRoot = undefined;
            // Worktrees are created here, inside the shared folder.
            request = { ...request, workspaceMode: 'shared' };
            const separator = node.platform === 'win32' ? '\\' : '/';
            notes.push(
              sharedProjectNote(node, project.root, joinMount(mountPath, separator, projectName)),
              plan.memoryBriefing,
            );
          }
          if (grants.length > 0) notes.push(await addFolders(grants, mountPath));
          request.systemPrompt = [req.systemPrompt, ...notes].filter(Boolean).join('\n\n');
        } else {
          remoteWorkspaceRoot = opened.ownCopy;
          callbacks.onRunUpdate({
            fallbackNotice: `Shared folder unavailable (${opened.reason}). Using ${node.hostname}'s own copy at ${opened.ownCopy}, which may differ from this PC.`,
          });
        }
      }

      const inlineAttachments = await this.sendAttachments(
        req.attachments, (payload, timeoutMs) => sendRpc(channel, payload, timeoutMs),
      );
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
          request,
          share: sharePayload,
          resumeRunId: resumeRemoteRunId,
          toolRelay: true,
          inlineAttachments,
        },
        25_000,
      );

      remoteRunId = spawned.remoteRunId;
      if (spawned.workspaceRoot && !projectShared) {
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
      terminalSent = true; // The caller reports this failure.
      share?.close();
      socket.destroy();
      throw err;
    }

    /** Uses the run's connection, or a new one if that is gone. */
    const withConnection = async <T>(use: (rpc: Rpc) => Promise<T>): Promise<T> => {
      if (connRef && !connRef.socket.destroyed) {
        const { channel: live } = connRef;
        return use((payload, timeoutMs) => sendRpc(live, payload, timeoutMs));
      }
      const pending: PendingRpcs = new Map();
      const fresh = await connectRemoteAuthenticated(creds, (msg) => void settleRpc(pending, msg), 10_000);
      fresh.socket.once('close', () => {
        for (const p of pending.values()) p.reject(new Error('Remote worker closed connection'));
        pending.clear();
      });
      try {
        return await use((payload, timeoutMs) => sendRpc(fresh.channel, payload, timeoutMs, pending));
      } finally {
        fresh.socket.destroy();
      }
    };

    const runRemoteOp = <T>(payload: Record<string, unknown>, timeoutMs = 15_000): Promise<T> =>
      withConnection((rpc) => rpc<T>(payload, timeoutMs));

    return {
      hostId: node.hostId,
      hostname: node.hostname,
      remoteRunId,
      remoteWorkspaceRoot,
      sharedFolder: projectShared,
      isConnected: () => !socket.destroyed,
      update: async (params: {
        message: string;
        mode: LiveUpdateMode;
        newProvider?: ProviderId;
        newModel?: string;
        newEffort?: EffortLevel;
        attachments?: AttachmentRef[];
        sharedFolders?: SharedFolderGrant[];
      }): Promise<LiveUpdateRecord['status']> => {
        let { message } = params;
        if (params.sharedFolders?.length) {
          if (!share?.mountPath) {
            throw new Error(`${node.hostname} has no shared folders for this subagent. Start a new one with sharedFolders.`);
          }
          message = `${await addFolders(params.sharedFolders, share.mountPath)}\n\n${message}`;
        }
        const resuming = terminalSent;
        if (resuming && share) {
          if (socket.destroyed) throw new Error(`Lost connection to ${node.hostname}.`);
          await share.open();
        }
        if (resuming && !socket.destroyed) {
          terminalSent = false;
          slot.take();
        }
        const undoResume = () => {
          if (!resuming || terminalSent) return;
          terminalSent = true;
          slot.release();
          share?.close();
        };
        const res = await withConnection(async (rpc) => rpc<{ status: LiveUpdateRecord['status'] }>(
          {
            type: 'cluster_update_subagent',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
            message,
            mode: params.mode,
            newProvider: params.newProvider,
            newModel: params.newModel,
            newEffort: params.newEffort,
            inlineAttachments: await this.sendAttachments(params.attachments, rpc),
          },
          20_000,
        )).catch((err: unknown) => {
          undoResume();
          throw err;
        });
        if (res.status === 'failed') undoResume();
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
            8000,
          );
        } finally {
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
          15_000,
        );
        return res.diff ?? '';
      },
      exportPatchBundle: async (): Promise<PatchBundle> => {
        return withConnection(async (rpc) => {
          const { bundle } = await rpc<{ bundle: OfferedPatchBundle }>(
            { type: 'cluster_export_patch', remoteRunId, workspaceRoot: remoteWorkspaceRoot },
            PATCH_TIMEOUT_MS,
          );
          const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-patch-'));
          try {
            const fetchExport = async (id: string) => {
              const file = path.join(tempDir, randomBytes(8).toString('hex'));
              const handle = await fs.open(file, 'wx', 0o600);
              try {
                for (let offset = 0; ; ) {
                  const { data } = await rpc<{ data: string }>({ type: 'cluster_read_export', id, offset });
                  const chunk = Buffer.from(data, 'base64');
                  if (chunk.length === 0) return file;
                  await handle.writeFile(chunk);
                  offset += chunk.length;
                }
              } finally {
                await handle.close();
              }
            };
            const untrackedFiles: PatchBundle['untrackedFiles'] = [];
            for (const { relativePath, contentBase64, exportId } of bundle.untrackedFiles) {
              // Only paths made here may be copied from, so nothing else of the reply is passed on.
              untrackedFiles.push(
                exportId ? { relativePath, sourcePath: await fetchExport(exportId) } : { relativePath, contentBase64 },
              );
            }
            return {
              diff: bundle.diff,
              diffFile: bundle.diffExport && (await fetchExport(bundle.diffExport)),
              changedFiles: bundle.changedFiles,
              untrackedFiles,
              tempDir,
            };
          } catch (err) {
            await fs.rm(tempDir, { recursive: true, force: true });
            throw err;
          }
        });
      },
      applyOnRemote: async (): Promise<{ appliedFiles: string[] }> => {
        const res = await runRemoteOp<{ appliedFiles: string[] }>(
          {
            type: 'cluster_apply_worktree',
            remoteRunId,
            workspaceRoot: remoteWorkspaceRoot,
          },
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

  /** Mounts `tree` on the worker, or finds the worker's own clone of this project if that is impossible. */
  private async openShare(
    node: ClusterNodeInfo,
    creds: RemoteHostCredentials,
    localRunId: string,
    req: SpawnSubagentRequest,
    tree: SharedTree,
    mayUseOwnCopy: boolean,
  ): Promise<{ share: HostShare } | { ownCopy: string; reason: string }> {
    const share = new HostShare(
      creds,
      tree,
      // The same id again gives a continued run the same path on a Mac.
      createHash('sha256').update(localRunId).digest('hex').slice(0, 16),
      (req.permissionMode ?? 'read-only') === 'read-only',
    );
    try {
      await share.open();
      return { share };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!mayUseOwnCopy) throw new Error(`Could not share folders with ${node.hostname}: ${reason}`);
      const ownCopy =
        this.config.nodeOverrides[node.hostId]?.workspaceRoot?.trim() ||
        this.findSameProject(node.workspaces)?.workspaceRoot;
      // Never fall back to an unrelated workspace that happens to be open there.
      if (!ownCopy) {
        throw new Error(`Could not share the project folder with ${node.hostname}: ${reason}`);
      }
      return { ownCopy, reason };
    }
  }

  private takeRemoteSlot(hostId: string): { take: () => void; release: () => void } {
    let held = false;
    const slot = {
      take: () => {
        if (held) return;
        held = true;
        this.incrementRemoteCount(hostId);
      },
      release: () => {
        if (!held) return;
        held = false;
        this.decrementRemoteCount(hostId);
      },
    };
    slot.take();
    return slot;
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
    const ownBefore = this.remoteActiveCounts.get(target.trusted.hostId) ?? 0;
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
        maxConcurrentSubagents?: number;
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
          maxConcurrentSubagents?: number;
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
                maxConcurrentSubagents:
                  typeof msg.maxConcurrentSubagents === 'number' && msg.maxConcurrentSubagents >= 1
                    ? msg.maxConcurrentSubagents
                    : undefined,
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
        // Own runs may have started or ended during the probe; assume the lower number belongs to others.
        otherSubagents: Math.max(
          0,
          (result.activeSubagents ?? 0) -
            Math.max(ownBefore, this.remoteActiveCounts.get(target.trusted.hostId) ?? 0),
        ),
        maxConcurrentSubagents: result.maxConcurrentSubagents,
      });
    } catch (err) {
      this.capabilitiesByHost.set(target.trusted.hostId, {
        fetchedAt: Date.now(),
        providers: [],
        workspaces: [],
        otherSubagents: 0,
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
    return (
      this.findSameProject(remoteWorkspaces) ??
      remoteWorkspaces.find((ws) => ws.running) ??
      remoteWorkspaces[0]
    )?.workspaceRoot;
  }

  private findSameProject(
    remoteWorkspaces: readonly RemoteWorkspaceSummary[],
  ): RemoteWorkspaceSummary | undefined {
    const localGit = normalizeGitUrl(this.localGitRemoteUrl);
    if (localGit) {
      const gitMatch = remoteWorkspaces.find(
        (ws) => normalizeGitUrl(ws.gitRemoteUrl) === localGit,
      );
      if (gitMatch) return gitMatch;
    }
    const localName = path.basename(this.options.workspaceRoot).toLowerCase();
    return remoteWorkspaces.find((ws) => ws.name.toLowerCase() === localName);
  }

  private async sendAttachments(
    attachments: readonly AttachmentRef[] | undefined,
    rpc: Rpc,
  ): Promise<InlineClusterAttachment[] | undefined> {
    const out: InlineClusterAttachment[] = [];
    let inlineBytes = 0;
    for (const att of attachments ?? []) {
      if (!att.path) continue;
      const stat = await fs.stat(att.path).catch(() => undefined);
      if (!stat?.isFile()) continue;
      const item: InlineClusterAttachment = {
        name: path.basename(att.path),
        kind: att.kind,
        mimeType: att.mimeType,
        originalPath: att.path,
      };
      if (inlineBytes + stat.size <= MAX_INLINE_ATTACHMENT_BYTES) {
        inlineBytes += stat.size;
        item.dataBase64 = (await fs.readFile(att.path)).toString('base64');
      } else {
        item.uploadId = randomBytes(8).toString('hex');
        for await (const chunk of createReadStream(att.path, { highWaterMark: SHARE_CHUNK_BYTES })) {
          await rpc({
            type: 'cluster_upload_chunk', uploadId: item.uploadId, data: (chunk as Buffer).toString('base64'),
          });
        }
      }
      out.push(item);
    }
    return out.length > 0 ? out : undefined;
  }
}
