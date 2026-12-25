import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type {
  ActiveConnectionTarget,
  AttachmentRef,
  DiscoveredHost,
  HostNetworkStatus,
  HostToWebviewMessage,
  ProviderId,
  RemoteStateSnapshot,
  RemoteWorkspaceSummary,
  WebviewToHostMessage,
} from '@drommedhar/shared';
import { DiscoveryBrowser, type DiscoveredPeerEntry } from './discovery.js';
import { HelperClient } from './helperClient.js';
import {
  NetworkStore,
  generatePairingCode,
  normalizePlatform,
  type StoredTrustedHost,
} from './networkConfig.js';
import {
  RemoteSessionClient,
  openRemoteWorkspaceRpc,
  pairWithHost,
  probeRemoteHost,
  queryRemoteWorkspaces,
  stopRemoteWorkspaceRpc,
  type ProbedRemoteHost,
} from './remoteClient.js';
import {
  getLocalNetworkStatus,
  regenerateLocalPairingCode,
  revokeLocalClient,
  updateLocalNetworkConfig,
} from './serviceClient.js';
import { HarnessStatusBar } from './statusBar.js';
import type { HelperEvent } from './transport.js';
import {
  collectWorkspaceFiles,
  filterAndRankWorkspaceFiles,
  resolveWorkspaceAttachment,
  type WorkspaceFileItem,
  type WorkspaceFolderDescriptor,
} from './workspaceFileSearch.js';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const REMOTE_EXCLUDE_GLOB =
  '**/{node_modules,.git,.hg,.svn,.pnpm-store,.venv,__pycache__,.next,.nuxt,.turbo,.cache,.vexil/worktrees,.drommedhar/worktrees}/**';

export class HarnessController {
  private readonly context: vscode.ExtensionContext;
  private readonly storageDir: string;
  private readonly networkStore: NetworkStore;
  private readonly client: HelperClient;
  private readonly attachmentsDir: string;
  private readonly statusBar = new HarnessStatusBar();
  private readonly disposables: vscode.Disposable[] = [];
  private webviewPoster: ((msg: HostToWebviewMessage) => void) | undefined;
  private readonly workspaceRoot: string;
  private readonly hasLocalWorkspace: boolean;
  private cachedWorkspaceFiles:
    | { fetchedAt: number; files: WorkspaceFileItem[] }
    | undefined;
  private workspaceFilesPromise: Promise<WorkspaceFileItem[]> | undefined;

  private discoveryBrowser?: DiscoveryBrowser;
  private localHostId = '';
  private localNetworkStatus?: HostNetworkStatus;
  private localConnected = false;
  private localStopped = false;
  private webviewSubscribed = false;

  private discoveredPeers: DiscoveredPeerEntry[] = [];
  private manualProbes = new Map<string, ProbedRemoteHost>();
  private trustedHosts: StoredTrustedHost[] = [];
  private pairedWorkspacesCache = new Map<string, RemoteWorkspaceSummary[]>();
  private remoteClient?: RemoteSessionClient;
  private remoteTarget?: {
    hostId: string;
    hostname: string;
    platform: ActiveConnectionTarget['platform'];
    address: string;
    port: number;
    workspaceId?: string;
    workspaceRoot: string;
    workspaceName: string;
    connected: boolean;
    error?: string;
  };

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.storageDir = context.globalStorageUri.fsPath;
    this.networkStore = new NetworkStore(this.storageDir);
    const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.hasLocalWorkspace = Boolean(firstFolder);
    this.workspaceRoot = firstFolder ?? os.homedir();

    const cfg = vscode.workspace.getConfiguration('vexil');
    this.attachmentsDir = path.join(this.storageDir, 'attachments');

    this.client = new HelperClient(
      context,
      this.workspaceRoot,
      cfg,
      (event) => this.handleSessionEvent(event, false),
      (stopped) => {
        this.localConnected = false;
        this.localStopped = stopped;
        if (!this.remoteTarget) {
          this.statusBar.disconnected(stopped);
        }
        this.pushRemoteState();
      },
      () => {
        this.localConnected = true;
        this.localStopped = false;
        void this.refreshLocalNetworkStatus();
      },
    );

    const invalidateFiles = () => {
      this.cachedWorkspaceFiles = undefined;
    };
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(invalidateFiles),
      vscode.workspace.onDidCreateFiles(invalidateFiles),
      vscode.workspace.onDidDeleteFiles(invalidateFiles),
      vscode.workspace.onDidRenameFiles(invalidateFiles),
    );
  }

  private get isRemote(): boolean {
    return Boolean(this.remoteTarget && this.remoteClient);
  }

  private handleSessionEvent(event: HelperEvent, fromRemote: boolean): void {
    // Ignore events from the inactive client
    if (fromRemote && !this.remoteTarget) return;
    if (!fromRemote && this.remoteTarget) return;

    if (event.type === 'preference') {
      if (!fromRemote) {
        void this.context.globalState.update(event.key, event.value);
      }
    } else if (event.type === 'diff') {
      void vscode.workspace
        .openTextDocument({ language: 'diff', content: event.content })
        .then((doc) => vscode.window.showTextDocument(doc, { preview: true }));
    } else if (event.type === 'status') {
      this.statusBar.update(event.quotas, event.mode, event.running);
    } else {
      this.webviewPoster?.(event);
    }
  }

  async initialize(): Promise<void> {
    await this.initDiscoveryAndNetwork();
    if (this.hasLocalWorkspace) {
      await this.client.initialize();
    } else {
      this.statusBar.disconnected(true);
      this.pushRemoteState();
    }
  }

  private async initDiscoveryAndNetwork(): Promise<void> {
    try {
      const cfg = vscode.workspace.getConfiguration('vexil');
      const netCfg = await this.networkStore.loadConfig({
        enabled: cfg.get<boolean>('network.enabled', true),
        port: cfg.get<number>('network.port', 47420),
      });
      this.localHostId = netCfg.hostId;
      this.trustedHosts = await this.networkStore.loadTrustedHosts();
      await this.refreshLocalNetworkStatus();

      this.discoveryBrowser = new DiscoveryBrowser({
        localHostId: this.localHostId,
        onChange: (peers) => {
          this.discoveredPeers = peers;
          this.syncTrustedHostAddresses(peers);
          void this.refreshPairedWorkspacesForPeers(peers);
          this.pushRemoteState();
        },
      });
      await this.discoveryBrowser.start();
      void this.probeSavedManualHosts();
    } catch (err) {
      console.warn('[vexil] Network discovery initialization failed:', err);
    }
  }

  private syncTrustedHostAddresses(peers: DiscoveredPeerEntry[]): void {
    let dirty = false;
    for (const peer of peers) {
      const trusted = this.trustedHosts.find((h) => h.hostId === peer.hostId);
      if (trusted && (trusted.address !== peer.address || trusted.port !== peer.port || trusted.hostname !== peer.hostname)) {
        trusted.address = peer.address;
        trusted.addresses = peer.addresses;
        trusted.port = peer.port;
        trusted.hostname = peer.hostname;
        trusted.platform = peer.platform;
        dirty = true;
      }
    }
    if (dirty) {
      void this.networkStore.saveTrustedHosts(this.trustedHosts).catch(() => {});
    }
  }

  private async refreshPairedWorkspacesForPeers(peers: DiscoveredPeerEntry[]): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const peer of peers) {
      const trusted = this.trustedHosts.find((h) => h.hostId === peer.hostId);
      if (!trusted) continue;
      tasks.push(
        queryRemoteWorkspaces({
          hostId: trusted.hostId,
          address: peer.address,
          port: peer.port,
          clientId: trusted.clientId,
          clientKey: trusted.clientKey,
        })
          .then((list) => {
            this.pairedWorkspacesCache.set(trusted.hostId, list);
          })
          .catch(() => {}),
      );
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
      this.pushRemoteState();
    }
  }

  private async probeSavedManualHosts(): Promise<void> {
    const manualHosts = this.trustedHosts.filter((h) => h.manual);
    if (manualHosts.length === 0) return;
    await Promise.all(
      manualHosts.map(async (host) => {
        try {
          const probed = await probeRemoteHost(host.address, host.port);
          this.manualProbes.set(probed.hostId || `${host.address}:${host.port}`, probed);
          const list = await queryRemoteWorkspaces({
            hostId: host.hostId,
            address: host.address,
            port: host.port,
            clientId: host.clientId,
            clientKey: host.clientKey,
          });
          this.pairedWorkspacesCache.set(host.hostId, list);
        } catch {
          // Offline manual host; still listed from trustedHosts.
        }
      }),
    );
    this.pushRemoteState();
  }

  private async refreshLocalNetworkStatus(): Promise<void> {
    try {
      let status = await getLocalNetworkStatus(this.storageDir);
      if (!status) {
        const cfg = await this.networkStore.loadConfig();
        status = await this.networkStore.buildStatus(cfg, 0);
      }
      this.localNetworkStatus = status;
      this.localHostId = status.hostId;
      this.pushRemoteState();
    } catch {
      // Ignore transient IPC errors.
    }
  }

  private buildDiscoveredHostList(): DiscoveredHost[] {
    const byId = new Map<string, DiscoveredHost>();
    const trustedById = new Map(this.trustedHosts.map((h) => [h.hostId, h]));

    for (const peer of this.discoveredPeers) {
      const trusted = trustedById.get(peer.hostId);
      const cachedWs = trusted ? this.pairedWorkspacesCache.get(peer.hostId) : undefined;
      byId.set(peer.hostId, {
        hostId: peer.hostId,
        hostname: peer.hostname,
        platform: peer.platform,
        version: peer.version,
        address: peer.address,
        addresses: peer.addresses,
        port: peer.port,
        paired: Boolean(trusted),
        manual: Boolean(trusted?.manual),
        online: true,
        lastSeenAt: new Date(peer.lastSeenMs).toISOString(),
        workspaces: cachedWs ?? peer.workspaces,
      });
    }

    for (const probed of this.manualProbes.values()) {
      if (!probed.hostId || probed.hostId === this.localHostId) continue;
      if (byId.has(probed.hostId)) continue;
      const trusted = trustedById.get(probed.hostId);
      const cachedWs = trusted ? this.pairedWorkspacesCache.get(probed.hostId) : undefined;
      byId.set(probed.hostId, {
        hostId: probed.hostId,
        hostname: probed.hostname,
        platform: probed.platform,
        version: probed.version,
        address: probed.address,
        addresses: probed.addresses,
        port: probed.port,
        paired: Boolean(trusted),
        manual: true,
        online: true,
        lastSeenAt: new Date().toISOString(),
        workspaces: cachedWs ?? probed.workspaces,
      });
    }

    for (const trusted of this.trustedHosts) {
      if (byId.has(trusted.hostId)) continue;
      byId.set(trusted.hostId, {
        hostId: trusted.hostId,
        hostname: trusted.hostname,
        platform: trusted.platform,
        version: '',
        address: trusted.address,
        addresses: trusted.addresses,
        port: trusted.port,
        paired: true,
        manual: trusted.manual,
        online: false,
        lastSeenAt: trusted.lastConnectedAt ?? trusted.pairedAt,
        workspaces: this.pairedWorkspacesCache.get(trusted.hostId) ?? [],
      });
    }

    return [...byId.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.paired !== b.paired) return a.paired ? -1 : 1;
      return a.hostname.localeCompare(b.hostname);
    });
  }

  private buildRemoteStateSnapshot(): RemoteStateSnapshot {
    const activeTarget: ActiveConnectionTarget = this.remoteTarget
      ? {
          mode: 'remote',
          hostId: this.remoteTarget.hostId,
          hostname: this.remoteTarget.hostname,
          platform: this.remoteTarget.platform,
          address: this.remoteTarget.address,
          port: this.remoteTarget.port,
          workspaceId: this.remoteTarget.workspaceId,
          workspaceRoot: this.remoteTarget.workspaceRoot,
          workspaceName: this.remoteTarget.workspaceName,
          connected: this.remoteTarget.connected,
          error: this.remoteTarget.error,
        }
      : {
          mode: 'local',
          hostId: this.localHostId,
          hostname: os.hostname(),
          platform: normalizePlatform(process.platform),
          workspaceRoot: this.workspaceRoot,
          workspaceName: path.basename(this.workspaceRoot) || this.workspaceRoot,
          connected: this.localConnected,
          stopped: this.localStopped,
        };

    return {
      activeTarget,
      localHostId: this.localHostId,
      localNetwork: this.localNetworkStatus,
      discoveredHosts: this.buildDiscoveredHostList(),
    };
  }

  private pushRemoteState(): void {
    this.webviewPoster?.({
      type: 'remote_state',
      remote: this.buildRemoteStateSnapshot(),
    });
  }

  startHelper(): void {
    if (this.remoteClient) {
      void this.remoteClient.initialize();
      return;
    }
    this.client.start();
  }

  setWebviewPoster(poster: ((msg: HostToWebviewMessage) => void) | undefined): void {
    this.webviewPoster = poster;
    this.webviewSubscribed = Boolean(poster);
    if (this.remoteClient) {
      this.remoteClient.subscribe(this.webviewSubscribed);
    } else {
      this.client.subscribe(this.webviewSubscribed);
    }
    if (poster) {
      this.pushRemoteState();
      this.discoveryBrowser?.scan();
      void this.refreshLocalNetworkStatus();
    }
  }

  setChatVisible(visible: boolean): void {
    this.webviewSubscribed = visible;
    if (this.remoteClient) {
      this.remoteClient.subscribe(visible);
    } else {
      this.client.subscribe(visible);
    }
  }

  async refreshAllUsage(allowProbe = false): Promise<void> {
    this.sendToActiveClient({ type: 'refresh_usage', allowProbe });
  }

  async openMemoryFolder(): Promise<void> {
    if (this.isRemote && this.remoteClient) {
      try {
        const file = await this.remoteClient.readRemoteFile('.vexil/memory/INDEX.md');
        const doc = await vscode.workspace.openTextDocument({
          language: 'markdown',
          content: file.content,
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch {
        this.toast('info', 'Use the Memory tab in Vexil to view files on the remote host.');
      }
      return;
    }
    const dir = vscode.workspace.getConfiguration('vexil').get('memoryDir', '.vexil/memory');
    await vscode.window.showTextDocument(
      vscode.Uri.file(path.resolve(this.workspaceRoot, dir, 'INDEX.md')),
    );
  }

  async showPairingCode(): Promise<void> {
    await this.refreshLocalNetworkStatus();
    const status = this.localNetworkStatus;
    if (!status) {
      void vscode.window.showWarningMessage('Vexil network status is not available yet.');
      return;
    }
    const addrs = status.addresses.length > 0 ? status.addresses.join(', ') : 'LAN IP unavailable';
    const portInfo = status.port > 0 ? `:${status.port}` : ' (service not listening yet)';
    const action = await vscode.window.showInformationMessage(
      `Vexil Pairing Code for ${status.hostname} (${addrs}${portInfo}): ${status.pairingCode}`,
      'Copy Pairing Code',
      'Regenerate Code',
    );
    if (action === 'Copy Pairing Code') {
      await vscode.env.clipboard.writeText(status.pairingCode);
      void vscode.window.showInformationMessage('Copied Vexil pairing code to clipboard.');
    } else if (action === 'Regenerate Code') {
      await this.handleRegenerateCode();
    }
  }

  async pickAndSwitchHost(): Promise<void> {
    this.discoveryBrowser?.scan();
    const hosts = this.buildDiscoveredHostList();

    type HostPick = vscode.QuickPickItem & {
      action:
        | { kind: 'local' }
        | { kind: 'remote_ws'; host: DiscoveredHost; ws: RemoteWorkspaceSummary }
        | { kind: 'pair'; host: DiscoveredHost }
        | { kind: 'manual' };
    };

    const items: HostPick[] = [
      {
        label: `$(device-desktop) This Machine (${os.hostname()})`,
        description: path.basename(this.workspaceRoot),
        detail: !this.remoteTarget ? 'Currently active' : this.workspaceRoot,
        action: { kind: 'local' },
      },
    ];

    for (const host of hosts) {
      if (!host.paired) {
        items.push({
          label: `$(key) Pair with ${host.hostname}`,
          description: `${host.address}:${host.port} (${host.platform})`,
          detail: `${host.workspaces.length} active workspace(s) — enter pairing code to connect`,
          action: { kind: 'pair', host },
        });
      } else if (host.workspaces.length > 0) {
        for (const ws of host.workspaces) {
          const status = ws.running
            ? ws.busy
              ? `${ws.activeAgents} active, ${ws.pending} pending`
              : 'running (idle)'
            : 'stopped (click to start)';
          items.push({
            label: `$(remote) ${host.hostname} / ${ws.name}`,
            description: status,
            detail: ws.workspaceRoot,
            action: { kind: 'remote_ws', host, ws },
          });
        }
      } else {
        items.push({
          label: `$(remote) ${host.hostname}`,
          description: host.online ? 'online (no active workspaces)' : 'offline',
          detail: `${host.address}:${host.port}`,
          action: { kind: 'pair', host },
        });
      }
    }

    items.push({
      label: '$(add) Connect to Host by IP / Hostname…',
      description: 'Manual address (LAN / Tailscale / VPN)',
      action: { kind: 'manual' },
    });

    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select Vexil host and workspace to control',
    });
    if (!picked) return;

    if (picked.action.kind === 'local') {
      this.switchToLocal();
      return;
    }
    if (picked.action.kind === 'remote_ws') {
      await this.switchToRemote(
        picked.action.host.hostId,
        picked.action.host.address,
        picked.action.host.port,
        picked.action.ws.id,
        picked.action.ws.workspaceRoot,
      );
      return;
    }
    if (picked.action.kind === 'pair') {
      const code = await vscode.window.showInputBox({
        prompt: `Enter pairing code shown on ${picked.action.host.hostname}`,
        placeHolder: 'XXXX-XXXX',
      });
      if (code) {
        await this.handleRemotePair(
          picked.action.host.address,
          picked.action.host.port,
          code,
          picked.action.host.hostId,
        );
      }
      return;
    }
    if (picked.action.kind === 'manual') {
      const input = await vscode.window.showInputBox({
        prompt: 'Enter remote Vexil host address (host or host:port)',
        placeHolder: '192.168.1.42:47420',
      });
      if (!input) return;
      const [addr, portStr] = input.trim().split(':');
      if (!addr) return;
      const port = portStr ? parseInt(portStr, 10) : 47420;
      await this.handleManualConnect(addr, Number.isFinite(port) ? port : 47420);
    }
  }

  private sendToActiveClient(msg: WebviewToHostMessage): void {
    if (this.remoteClient) {
      this.remoteClient.send(msg);
    } else {
      this.client.send(msg);
    }
  }

  private switchToLocal(): void {
    if (this.remoteClient) {
      this.remoteClient.dispose();
      this.remoteClient = undefined;
    }
    this.remoteTarget = undefined;
    this.statusBar.setRemoteLabel(undefined);
    if (!this.localConnected) {
      this.statusBar.disconnected(this.localStopped);
    }
    this.client.subscribe(this.webviewSubscribed);
    this.pushRemoteState();
    this.toast('info', `Switched back to local workspace (${os.hostname()}).`);
  }

  private async switchToRemote(
    hostId: string,
    address?: string,
    port?: number,
    workspaceId?: string,
    workspaceRoot?: string,
  ): Promise<void> {
    const trusted = this.trustedHosts.find((h) => h.hostId === hostId);
    if (!trusted) {
      this.toast('warning', 'Pair with this host first before connecting.');
      return;
    }

    const peer = this.discoveredPeers.find((p) => p.hostId === hostId);
    const targetAddr = address || peer?.address || trusted.address;
    const targetPort = port || peer?.port || trusted.port;

    let targetWsId = workspaceId;
    let targetWsRoot = workspaceRoot;

    // If no workspace specified, fetch list and pick the first running one
    if (!targetWsId && !targetWsRoot) {
      const list = await queryRemoteWorkspaces({
        hostId: trusted.hostId,
        address: targetAddr,
        port: targetPort,
        clientId: trusted.clientId,
        clientKey: trusted.clientKey,
      });
      this.pairedWorkspacesCache.set(trusted.hostId, list);
      const first = list.find((w) => w.running) ?? list[0];
      if (!first) {
        this.toast('warning', `No workspaces found on ${trusted.hostname}. Open a workspace there first.`);
        this.pushRemoteState();
        return;
      }
      targetWsId = first.id;
      targetWsRoot = first.workspaceRoot;
    }

    // Disconnect previous remote client and pause local full subscription
    if (this.remoteClient) {
      this.remoteClient.dispose();
      this.remoteClient = undefined;
    }
    this.client.subscribe(false);

    const wsName =
      (targetWsRoot ? path.win32.basename(targetWsRoot) : '') ||
      (targetWsRoot ? path.posix.basename(targetWsRoot) : '') ||
      targetWsRoot ||
      targetWsId ||
      'Remote Workspace';

    this.remoteTarget = {
      hostId: trusted.hostId,
      hostname: peer?.hostname || trusted.hostname,
      platform: peer?.platform || trusted.platform,
      address: targetAddr,
      port: targetPort,
      workspaceId: targetWsId,
      workspaceRoot: targetWsRoot ?? '',
      workspaceName: wsName,
      connected: false,
    };

    this.statusBar.setRemoteLabel(this.remoteTarget.hostname);
    this.statusBar.disconnected(false);
    this.pushRemoteState();

    const remoteClient = new RemoteSessionClient(
      {
        hostId: trusted.hostId,
        address: targetAddr,
        port: targetPort,
        clientId: trusted.clientId,
        clientKey: trusted.clientKey,
      },
      targetWsId,
      targetWsRoot ?? '',
      (event) => this.handleSessionEvent(event, true),
      (connected, error) => {
        if (this.remoteClient !== remoteClient || !this.remoteTarget) return;
        this.remoteTarget.connected = connected;
        this.remoteTarget.error = error;
        if (!connected) {
          this.statusBar.disconnected(false);
        }
        this.pushRemoteState();
      },
    );

    this.remoteClient = remoteClient;
    remoteClient.subscribe(this.webviewSubscribed);
    await remoteClient.initialize();

    trusted.lastConnectedAt = new Date().toISOString();
    void this.networkStore.saveTrustedHosts(this.trustedHosts).catch(() => {});
  }

  private async handleRemotePair(
    address: string,
    port: number,
    pairingCode: string,
    _hostId?: string,
  ): Promise<void> {
    const res = await pairWithHost(address, port, pairingCode, os.hostname());
    const peer = this.discoveredPeers.find((p) => p.hostId === res.hostId);
    const manual = !peer;

    const record: StoredTrustedHost = {
      hostId: res.hostId,
      hostname: res.hostname,
      platform: res.platform,
      address,
      addresses: peer?.addresses ?? [address],
      port,
      clientId: res.clientId,
      clientKey: res.clientKey,
      manual,
      pairedAt: new Date().toISOString(),
    };
    await this.networkStore.upsertTrustedHost(record);
    this.trustedHosts = await this.networkStore.loadTrustedHosts();

    try {
      const workspaces = await queryRemoteWorkspaces({
        hostId: record.hostId,
        address: record.address,
        port: record.port,
        clientId: record.clientId,
        clientKey: record.clientKey,
      });
      this.pairedWorkspacesCache.set(record.hostId, workspaces);
    } catch {
      // Ignore workspace query failure right after pairing.
    }

    this.pushRemoteState();
    this.client.send({ type: 'refresh_cluster_nodes' });
    this.toast('info', `Paired with ${res.hostname}! Available for remote control and multi-PC cluster work.`);
  }

  private async handleManualConnect(address: string, port: number): Promise<void> {
    const probed = await probeRemoteHost(address, port);
    if (!probed.hostId) {
      throw new Error(`No Vexil service responded at ${address}:${port}`);
    }
    if (probed.hostId === this.localHostId) {
      this.toast('info', 'That address belongs to this machine.');
      return;
    }
    this.manualProbes.set(probed.hostId, probed);

    const trusted = this.trustedHosts.find((h) => h.hostId === probed.hostId);
    if (trusted) {
      trusted.address = address;
      trusted.port = probed.port;
      trusted.manual = true;
      await this.networkStore.saveTrustedHosts(this.trustedHosts);
      try {
        const ws = await queryRemoteWorkspaces({
          hostId: trusted.hostId,
          address,
          port: probed.port,
          clientId: trusted.clientId,
          clientKey: trusted.clientKey,
        });
        this.pairedWorkspacesCache.set(trusted.hostId, ws);
      } catch {
        // Ignore.
      }
    }

    this.pushRemoteState();
    this.toast(
      'info',
      trusted
        ? `Found paired host ${probed.hostname} (${address}:${probed.port}).`
        : `Found ${probed.hostname} (${address}:${probed.port}). Enter its pairing code to connect.`,
    );
  }

  private async handleRegenerateCode(): Promise<void> {
    let status = await regenerateLocalPairingCode(this.storageDir);
    if (!status) {
      const cfg = await this.networkStore.loadConfig();
      cfg.pairingCode = generatePairingCode();
      await this.networkStore.saveConfig(cfg);
      status = await this.networkStore.buildStatus(cfg, 0);
    }
    this.localNetworkStatus = status;
    this.pushRemoteState();
    this.toast('info', `Generated new pairing code: ${status.pairingCode}`);
  }

  async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready':
          this.pushRemoteState();
          this.sendToActiveClient(msg);
          return;

        case 'remote_scan':
          this.discoveryBrowser?.scan();
          await this.refreshLocalNetworkStatus();
          await Promise.all([
            this.refreshPairedWorkspacesForPeers(this.discoveredPeers),
            this.probeSavedManualHosts(),
          ]);
          this.pushRemoteState();
          return;

        case 'remote_pair':
          await this.handleRemotePair(msg.address, msg.port, msg.pairingCode, msg.hostId);
          return;

        case 'remote_connect_manual':
          await this.handleManualConnect(msg.address, msg.port);
          return;

        case 'remote_select_target':
          if (msg.mode === 'local') {
            this.switchToLocal();
          } else if (msg.hostId) {
            await this.switchToRemote(
              msg.hostId,
              msg.address,
              msg.port,
              msg.workspaceId,
              msg.workspaceRoot,
            );
          }
          return;

        case 'remote_open_workspace': {
          const trusted = this.trustedHosts.find((h) => h.hostId === msg.hostId);
          if (!trusted) throw new Error('Host is not paired.');
          const peer = this.discoveredPeers.find((p) => p.hostId === msg.hostId);
          const addr = peer?.address ?? trusted.address;
          const port = peer?.port ?? trusted.port;
          const opened = await openRemoteWorkspaceRpc(
            {
              hostId: trusted.hostId,
              address: addr,
              port,
              clientId: trusted.clientId,
              clientKey: trusted.clientKey,
            },
            msg.workspaceRoot,
          );
          const updated = await queryRemoteWorkspaces({
            hostId: trusted.hostId,
            address: addr,
            port,
            clientId: trusted.clientId,
            clientKey: trusted.clientKey,
          });
          this.pairedWorkspacesCache.set(trusted.hostId, updated);
          this.pushRemoteState();
          await this.switchToRemote(
            trusted.hostId,
            addr,
            port,
            opened.workspaceId,
            opened.workspaceRoot,
          );
          return;
        }

        case 'remote_stop_workspace': {
          const trusted = this.trustedHosts.find((h) => h.hostId === msg.hostId);
          if (!trusted) throw new Error('Host is not paired.');
          const peer = this.discoveredPeers.find((p) => p.hostId === msg.hostId);
          const addr = peer?.address ?? trusted.address;
          const port = peer?.port ?? trusted.port;
          const res = await stopRemoteWorkspaceRpc(
            {
              hostId: trusted.hostId,
              address: addr,
              port,
              clientId: trusted.clientId,
              clientKey: trusted.clientKey,
            },
            msg.workspaceId,
          );
          if (res.busy) {
            this.toast('warning', 'Remote workspace is busy. Cancel active work before stopping.');
          } else if (res.stopped) {
            this.toast('info', 'Stopped idle remote workspace.');
          }
          const updated = await queryRemoteWorkspaces({
            hostId: trusted.hostId,
            address: addr,
            port,
            clientId: trusted.clientId,
            clientKey: trusted.clientKey,
          });
          this.pairedWorkspacesCache.set(trusted.hostId, updated);
          this.pushRemoteState();
          return;
        }

        case 'remote_forget_host': {
          await this.networkStore.removeTrustedHost(msg.hostId);
          this.trustedHosts = await this.networkStore.loadTrustedHosts();
          this.pairedWorkspacesCache.delete(msg.hostId);
          this.manualProbes.delete(msg.hostId);
          if (this.remoteTarget?.hostId === msg.hostId) {
            this.switchToLocal();
          }
          this.pushRemoteState();
          this.toast('info', 'Removed saved remote host.');
          return;
        }

        case 'network_update_config': {
          const patch = {
            enabled: msg.enabled,
            port: msg.port,
            pairingEnabled: msg.pairingEnabled,
          };
          if (typeof msg.enabled === 'boolean') {
            await vscode.workspace
              .getConfiguration('vexil')
              .update('network.enabled', msg.enabled, vscode.ConfigurationTarget.Global);
          }
          if (typeof msg.port === 'number') {
            await vscode.workspace
              .getConfiguration('vexil')
              .update('network.port', msg.port, vscode.ConfigurationTarget.Global);
          }
          let status = await updateLocalNetworkConfig(this.storageDir, patch);
          if (!status) {
            const cfg = await this.networkStore.loadConfig();
            if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
            if (typeof patch.port === 'number') cfg.port = patch.port;
            if (typeof patch.pairingEnabled === 'boolean') cfg.pairingEnabled = patch.pairingEnabled;
            await this.networkStore.saveConfig(cfg);
            status = await this.networkStore.buildStatus(cfg, 0);
          }
          this.localNetworkStatus = status;
          this.pushRemoteState();
          return;
        }

        case 'network_regenerate_code':
          await this.handleRegenerateCode();
          return;

        case 'network_revoke_client': {
          let status = await revokeLocalClient(this.storageDir, msg.clientId);
          if (!status) {
            await this.networkStore.revokeClient(msg.clientId);
            const cfg = await this.networkStore.loadConfig();
            status = await this.networkStore.buildStatus(cfg, 0);
          }
          this.localNetworkStatus = status;
          this.pushRemoteState();
          this.toast('info', 'Revoked remote client access.');
          return;
        }

        case 'set_usage_display_mode':
          if (!this.isRemote) {
            await vscode.workspace
              .getConfiguration('vexil')
              .update('usageDisplayMode', msg.mode, vscode.ConfigurationTarget.Global);
          }
          this.sendToActiveClient(msg);
          return;

        case 'memory_open_file': {
          if (this.isRemote && this.remoteClient) {
            const file = await this.remoteClient.readRemoteFile(msg.absolutePath);
            const doc = await vscode.workspace.openTextDocument({
              language: msg.absolutePath.endsWith('.md') ? 'markdown' : 'plaintext',
              content: file.truncated
                ? `${file.content}\n\n--- [Truncated at 512 KB — remote file on ${this.remoteTarget?.hostname}] ---`
                : file.content,
            });
            await vscode.window.showTextDocument(doc, { preview: true });
            return;
          }
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.absolutePath));
          await vscode.window.showTextDocument(doc);
          return;
        }

        case 'run_login_in_terminal': {
          const cmdMap: Record<ProviderId, string> = {
            codex: 'codex login',
            claude: 'claude auth login',
            antigravity: 'agy login',
            lmstudio: 'lms server start',
          };
          if (this.isRemote) {
            this.toast(
              'info',
              `Run "${cmdMap[msg.provider]}" directly on ${this.remoteTarget?.hostname ?? 'the remote PC'} to authenticate.`,
            );
            return;
          }
          const term = vscode.window.createTerminal({ name: `Vexil Login (${msg.provider})` });
          term.show();
          term.sendText(cmdMap[msg.provider]);
          return;
        }

        case 'pick_attachments':
          if (this.isRemote && this.remoteClient) {
            await this.handleRemotePickAttachments(msg.source, msg.target);
            return;
          }
          await this.handlePickAttachments(msg.source, msg.target);
          return;

        case 'save_pasted_image':
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          await this.handleSavePastedImage(msg);
          return;

        case 'open_attachment': {
          if (this.isRemote && this.remoteClient) {
            const file = await this.remoteClient.readRemoteFile(msg.path);
            const doc = await vscode.workspace.openTextDocument({
              content: file.content,
            });
            await vscode.window.showTextDocument(doc, { preview: true });
            return;
          }
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.path));
          return;
        }

        case 'reveal_in_explorer':
          if (this.isRemote) {
            void vscode.env.clipboard.writeText(msg.path);
            this.toast(
              'info',
              `Remote file on ${this.remoteTarget?.hostname}: ${msg.path} (copied path to clipboard)`,
            );
            return;
          }
          await this.handleRevealInExplorer(msg.path);
          return;

        case 'search_workspace_files':
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          await this.handleSearchWorkspaceFiles(msg.query, msg.requestId);
          return;

        case 'attach_by_path': {
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          const att = await this.buildAttachmentFromPath(msg.path);
          this.webviewPoster?.({
            type: 'attachments_added',
            target: msg.target,
            attachments: [att],
          });
          return;
        }
        default:
          this.sendToActiveClient(msg);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.toast('error', message);
    }
  }

  private getWorkspaceFolderDescriptors(): WorkspaceFolderDescriptor[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0) {
      return folders.map((f) => ({ name: f.name, fsPath: f.uri.fsPath }));
    }
    return [{ name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot }];
  }

  private async getWorkspaceFiles(): Promise<WorkspaceFileItem[]> {
    const now = Date.now();
    if (this.cachedWorkspaceFiles && now - this.cachedWorkspaceFiles.fetchedAt <= 20_000) {
      return this.cachedWorkspaceFiles.files;
    }

    if (!this.workspaceFilesPromise) {
      this.workspaceFilesPromise = this.scanAllWorkspaceFiles().finally(() => {
        this.workspaceFilesPromise = undefined;
      });
    }

    const files = await this.workspaceFilesPromise;
    this.cachedWorkspaceFiles = { fetchedAt: Date.now(), files };
    return files;
  }

  private async scanAllWorkspaceFiles(): Promise<WorkspaceFileItem[]> {
    const wsFolders = vscode.workspace.workspaceFolders ?? [];
    if (wsFolders.length === 0) {
      return collectWorkspaceFiles([
        { name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot },
      ]);
    }

    const includeFolderPrefix = wsFolders.length > 1;
    const localFolders: WorkspaceFolderDescriptor[] = [];
    const remoteFolders: vscode.WorkspaceFolder[] = [];

    for (const folder of wsFolders) {
      if (folder.uri.scheme === 'file') {
        localFolders.push({ name: folder.name, fsPath: folder.uri.fsPath });
      } else {
        remoteFolders.push(folder);
      }
    }

    const [localFiles, remoteLists] = await Promise.all([
      collectWorkspaceFiles(localFolders, { includeFolderPrefix }),
      Promise.all(
        remoteFolders.map(async (folder) => {
          const uris = await vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, '**/*'),
            REMOTE_EXCLUDE_GLOB,
          );
          return uris.map((uri): WorkspaceFileItem => {
            const rel = vscode.workspace
              .asRelativePath(uri, includeFolderPrefix)
              .replace(/\\/g, '/');
            const base = path.basename(uri.fsPath);
            return {
              relativePath: rel,
              absolutePath: uri.fsPath,
              basename: base,
              isImage: IMAGE_EXTS.has(path.extname(base).toLowerCase()),
            };
          });
        }),
      ),
    ]);

    const seen = new Set<string>();
    const merged: WorkspaceFileItem[] = [];
    for (const item of [...localFiles, ...remoteLists.flat()]) {
      const key =
        process.platform === 'win32'
          ? path.resolve(item.absolutePath).toLowerCase()
          : path.resolve(item.absolutePath);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    merged.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return merged;
  }

  private async handleRevealInExplorer(rawPath: string): Promise<void> {
    const cleaned = rawPath
      .trim()
      .replace(/^file:\/\/\/?/i, '')
      .replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
    if (!cleaned) return;

    const candidates: string[] = [];
    if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\')) {
      candidates.push(path.resolve(cleaned));
    } else {
      for (const folder of this.getWorkspaceFolderDescriptors()) {
        candidates.push(path.resolve(folder.fsPath, cleaned));
      }
      const primary = path.resolve(this.workspaceRoot, cleaned);
      if (!candidates.includes(primary)) candidates.push(primary);
      const configuredMemoryDir = vscode.workspace
        .getConfiguration('vexil')
        .get<string>('memoryDir', '.vexil/memory');
      const memDir = path.resolve(this.workspaceRoot, configuredMemoryDir);
      candidates.push(path.join(memDir, cleaned));
      candidates.push(path.join(memDir, 'handoffs', cleaned));
    }

    let resolved: string | undefined;
    for (const cand of candidates) {
      try {
        await fs.stat(cand);
        resolved = cand;
        break;
      } catch {
        // Try next candidate
      }
    }

    if (!resolved) {
      for (const cand of candidates) {
        const parent = path.dirname(cand);
        if (parent === cand) continue;
        try {
          const stat = await fs.stat(parent);
          if (stat.isDirectory()) {
            resolved = parent;
            break;
          }
        } catch {
          // keep searching
        }
      }
    }

    if (!resolved) {
      this.toast('warning', `Path not found on disk: ${cleaned}`);
      return;
    }

    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(resolved));
  }

  private async handleSearchWorkspaceFiles(query: string, requestId: string): Promise<void> {
    const allFiles = await this.getWorkspaceFiles();
    const scored = filterAndRankWorkspaceFiles(allFiles, query, 20);

    this.webviewPoster?.({
      type: 'workspace_file_suggestions',
      requestId,
      items: scored,
    });
  }

  private async handleRemotePickAttachments(
    source: 'workspace' | 'external' | 'active_editor' | 'images',
    target: 'composer' | 'dispatch',
  ): Promise<void> {
    if (!this.remoteClient) return;
    if (source === 'workspace') {
      const files = await this.remoteClient.searchWorkspaceFiles('');
      if (files.length === 0) {
        this.toast('warning', `No workspace files found on ${this.remoteTarget?.hostname ?? 'remote host'}.`);
        return;
      }
      const items = files.map((file) => ({
        label: file.relativePath,
        description: file.basename,
        remotePath: file.absolutePath,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        placeHolder: `Select file(s) on ${this.remoteTarget?.hostname ?? 'remote host'}`,
      });
      if (!picked || picked.length === 0) return;
      for (const item of picked) {
        this.remoteClient.send({ type: 'attach_by_path', path: item.remotePath, target });
      }
      return;
    }

    if (source === 'external') {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFiles: true,
        canSelectFolders: false,
        filters: { Images: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
        openLabel: 'Upload Image(s) to Remote Host',
      });
      if (!picked || picked.length === 0) return;
      for (const uri of picked) {
        const ext = path.extname(uri.fsPath).toLowerCase();
        if (!IMAGE_EXTS.has(ext)) {
          this.toast('warning', `Only images can be uploaded from this machine; use Workspace files for files on ${this.remoteTarget?.hostname ?? 'the remote host'}.`);
          continue;
        }
        const buf = await fs.readFile(uri.fsPath);
        const mimeType =
          ext === '.jpg' || ext === '.jpeg'
            ? 'image/jpeg'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : 'image/png';
        const dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
        this.remoteClient.send({
          type: 'save_pasted_image',
          dataUrl,
          mimeType,
          filename: path.basename(uri.fsPath),
          target,
        });
      }
      return;
    }

    this.toast(
      'info',
      `Active editor is local to this machine. Pick a remote workspace file or type @ to reference files on ${this.remoteTarget?.hostname ?? 'the remote host'}.`,
    );
  }

  private async handlePickAttachments(
    source: 'workspace' | 'external' | 'active_editor' | 'images',
    target: 'composer' | 'dispatch',
  ): Promise<void> {
    const attachments: AttachmentRef[] = [];

    if (source === 'active_editor') {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') {
        this.toast('warning', 'No active file editor to attach.');
        return;
      }
      const fsPath = editor.document.uri.fsPath;
      const sel = editor.selection;
      const lineRange = !sel.isEmpty
        ? `L${sel.start.line + 1}-L${sel.end.line + 1}`
        : undefined;
      attachments.push(await this.buildAttachmentFromPath(fsPath, lineRange));
    } else if (source === 'workspace') {
      const files = await this.getWorkspaceFiles();
      if (files.length === 0) {
        this.toast('warning', 'No workspace files found.');
        return;
      }
      const items = files.map((file) => ({
        label: file.relativePath,
        description: file.basename,
        fsPath: file.absolutePath,
      }));

      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        placeHolder: 'Select workspace file(s) to reference',
      });
      if (!picked || picked.length === 0) return;

      for (const item of picked) {
        attachments.push(await this.buildAttachmentFromPath(item.fsPath));
      }
    } else {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFiles: true,
        canSelectFolders: false,
        openLabel: 'Attach File(s)',
      });
      if (!picked || picked.length === 0) return;

      for (const uri of picked) {
        attachments.push(await this.buildAttachmentFromPath(uri.fsPath));
      }
    }

    if (attachments.length > 0) {
      this.webviewPoster?.({ type: 'attachments_added', target, attachments });
    }
  }

  private async handleSavePastedImage(
    msg: Extract<WebviewToHostMessage, { type: 'save_pasted_image' }>,
  ): Promise<void> {
    const match = /^data:([^;]+);base64,(.+)$/.exec(msg.dataUrl);
    if (!match || !match[2]) {
      this.toast('error', 'Invalid pasted image payload.');
      return;
    }

    const mimeType = msg.mimeType || match[1] || 'image/png';
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('webp')
        ? 'webp'
        : mimeType.includes('gif')
          ? 'gif'
          : 'png';

    await fs.mkdir(this.attachmentsDir, { recursive: true });
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19)}-${crypto.randomBytes(4).toString('hex')}`;
    const cleanedName = msg.filename?.replace(/[^a-zA-Z0-9._-]/g, '_').trim();
    const rawStem = cleanedName
      ? path.basename(cleanedName, path.extname(cleanedName)) || 'image'
      : 'screenshot';
    const isGenericClipboardName = /^(image|blob|paste|pasted|clipboard|screenshot)$/i.test(rawStem);
    const uniqueFileName = `${rawStem}-${stamp}.${ext}`;
    const label = cleanedName && !isGenericClipboardName ? cleanedName : uniqueFileName;
    const fullPath = path.join(this.attachmentsDir, uniqueFileName);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(fullPath, buffer);

    const attachment: AttachmentRef = {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'image',
      label,
      path: fullPath,
      mimeType,
      previewDataUrl: msg.dataUrl.length <= 350_000 ? msg.dataUrl : undefined,
      sizeBytes: buffer.length,
    };

    this.webviewPoster?.({
      type: 'attachments_added',
      target: msg.target,
      attachments: [attachment],
    });
  }

  private async buildAttachmentFromPath(
    fsPath: string,
    lineRange?: string,
  ): Promise<AttachmentRef> {
    const abs = path.resolve(fsPath);
    const ext = path.extname(abs).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const { insideWorkspace, label } = resolveWorkspaceAttachment(
      abs,
      this.getWorkspaceFolderDescriptors(),
    );

    let sizeBytes: number | undefined;
    let previewDataUrl: string | undefined;
    const mimeType = isImage
      ? ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png'
      : undefined;

    try {
      const stat = await fs.stat(abs);
      sizeBytes = stat.size;
      if (isImage && stat.size <= 250_000) {
        const buf = await fs.readFile(abs);
        previewDataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      }
    } catch {
      // Ignore stat errors.
    }

    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: isImage ? 'image' : insideWorkspace ? 'workspace_file' : 'external_file',
      label: lineRange ? `${label} (${lineRange})` : label,
      path: abs,
      mimeType,
      lineRange,
      previewDataUrl,
      sizeBytes,
    };
  }

  private toast(level: 'info' | 'warning' | 'error', message: string): void {
    this.webviewPoster?.({ type: 'toast', level, message });
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
    this.discoveryBrowser?.close();
    this.remoteClient?.dispose();
    this.client.dispose();
    this.statusBar.dispose();
  }
}
