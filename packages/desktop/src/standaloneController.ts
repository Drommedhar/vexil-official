import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  WebviewToHostMessageSchema,
  type ActiveConnectionTarget,
  type AttachmentRef,
  type DiscoveredHost,
  type HostNetworkStatus,
  type HostToWebviewMessage,
  type RemoteStateSnapshot,
  type RemoteWorkspaceSummary,
  type StandaloneWorkspaceState,
  type WebviewToHostMessage,
} from '@drommedhar/shared';
import { atomicWriteFile } from '@drommedhar/core';
import { connect } from '../../extension/src/connection.js';
import { DiscoveryBrowser, type DiscoveredPeerEntry } from '../../extension/src/discovery.js';
import { launch } from '../../extension/src/launcher.js';
import {
  NetworkStore,
  generatePairingCode,
  normalizePlatform,
  type StoredTrustedHost,
} from '../../extension/src/networkConfig.js';
import {
  RemoteSessionClient,
  openRemoteWorkspaceRpc,
  pairWithHost,
  probeRemoteHost,
  queryRemoteWorkspaces,
  stopRemoteWorkspaceRpc,
  type ProbedRemoteHost,
} from '../../extension/src/remoteClient.js';
import {
  getLocalNetworkStatus,
  regenerateLocalPairingCode,
  revokeLocalClient,
  updateLocalNetworkConfig,
} from '../../extension/src/serviceClient.js';
import { endpoint, sendFrame, type HelperEvent, type HelperOptions } from '../../extension/src/transport.js';
import {
  collectWorkspaceFiles,
  filterAndRankWorkspaceFiles,
  resolveWorkspaceAttachment,
  type WorkspaceFileItem,
  type WorkspaceFolderDescriptor,
} from '../../extension/src/workspaceFileSearch.js';
import {
  launchLoginTerminal,
  openFileInOs,
  pickFilesNativeDialog,
  pickFolderNativeDialog,
  revealInOsExplorer,
} from './nativeDialogs.js';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

interface PersistedStandaloneWorkspaces {
  activeRoot?: string;
  extraFoldersByRoot: Record<string, string[]>;
  recentWorkspaces: string[];
}

export function defaultVexilStorageDir(): string {
  const base =
    process.env.APPDATA ??
    (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library/Application Support')
      : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'));
  return path.join(base, 'Code/User/globalStorage/vexil.vexil-harness');
}

export interface StandaloneControllerOptions {
  storageDir?: string;
  initialWorkspace?: string;
  hasNativeDialogs?: boolean;
  disableDiscovery?: boolean;
  disableHelperLaunch?: boolean;
  onPostMessage: (msg: HostToWebviewMessage) => void;
}

class LocalHelperConnection {
  private socket?: Socket;
  private retry?: NodeJS.Timeout;
  private disposed = false;
  private connecting = false;
  private subscribed = false;
  private attempts = 0;

  constructor(
    private readonly workspaceRoot: string,
    private readonly storageDir: string,
    private readonly preferences: HelperOptions['preferences'],
    private readonly onEvent: (event: HelperEvent) => void,
    private readonly onDisconnected: (stopped: boolean) => void,
    private readonly onConnected: () => void,
  ) {}

  async start(): Promise<void> {
    if (this.disposed || this.connecting || this.socket) return;
    this.connecting = true;
    clearTimeout(this.retry);
    try {
      const address = await endpoint(this.storageDir, this.workspaceRoot);
      const tryConnect = () =>
        connect(address, (event) => {
          if (event.type === 'stopping') {
            this.socket?.end();
            this.onDisconnected(true);
            return;
          }
          if (event.type !== 'health') {
            this.onEvent(event);
          }
        });

      let socket: Socket;
      try {
        socket = await tryConnect();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw err;
        const helperOptions: HelperOptions = {
          workspaceRoot: this.workspaceRoot,
          storageDir: this.storageDir,
          tray: true,
          memoryDir: '.vexil/memory',
          enableGlobalMemory: true,
          usageDisplayMode: 'remaining',
          usagePollIntervalSeconds: 60,
          cliPaths: {},
          network: { enabled: true, port: 47420 },
          preferences: this.preferences,
        };
        await launch(helperOptions, { command: process.execPath, extraEnv: {} });
        socket = await this.waitForHelper(tryConnect);
      }

      if (this.disposed) {
        socket.destroy();
        return;
      }

      this.socket = socket;
      this.attempts = 0;
      socket.once('close', () => {
        this.socket = undefined;
        if (!this.disposed) {
          this.onDisconnected(false);
          this.scheduleRetry();
        }
      });
      socket.on('error', () => {});
      this.onConnected();
      sendFrame(socket, { type: 'subscribe', enabled: this.subscribed });
    } catch {
      if (!this.disposed) {
        this.onDisconnected(false);
        this.scheduleRetry();
      }
    } finally {
      this.connecting = false;
    }
  }

  private async waitForHelper(tryConnect: () => Promise<Socket>): Promise<Socket> {
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (this.disposed) throw new Error('Disposed');
      try {
        return await tryConnect();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw err;
      }
    }
    throw new Error('Vexil workspace helper did not start in time.');
  }

  private scheduleRetry(): void {
    clearTimeout(this.retry);
    const delayMs = Math.min(5000, 400 * Math.pow(1.5, Math.min(this.attempts++, 6)));
    this.retry = setTimeout(() => {
      void this.start();
    }, delayMs);
  }

  setSubscribed(enabled: boolean): void {
    this.subscribed = enabled;
    if (this.socket && !this.socket.destroyed) {
      sendFrame(this.socket, { type: 'subscribe', enabled });
    }
  }

  send(msg: WebviewToHostMessage): void {
    if (this.socket && !this.socket.destroyed) {
      sendFrame(this.socket, msg);
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retry);
    this.socket?.destroy();
    this.socket = undefined;
  }
}

export class StandaloneController {
  private readonly storageDir: string;
  private readonly workspacesFile: string;
  private readonly preferencesFile: string;
  private readonly attachmentsDir: string;
  private readonly networkStore: NetworkStore;

  private workspaceRoot?: string;
  private extraFolders: string[] = [];
  private recentWorkspaces: string[] = [];
  private extraFoldersByRoot: Record<string, string[]> = {};
  private preferences: HelperOptions['preferences'] = {};

  private localClient?: LocalHelperConnection;
  private localConnected = false;
  private localStopped = false;
  private webviewSubscribed = false;

  private cachedWorkspaceFiles?: { fetchedAt: number; key: string; files: WorkspaceFileItem[] };

  private discoveryBrowser?: DiscoveryBrowser;
  private localHostId = '';
  private localNetworkStatus?: HostNetworkStatus;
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

  constructor(private readonly options: StandaloneControllerOptions) {
    this.storageDir = path.resolve(options.storageDir ?? defaultVexilStorageDir());
    this.workspacesFile = path.join(this.storageDir, 'standalone-workspaces.json');
    this.preferencesFile = path.join(this.storageDir, 'standalone-preferences.json');
    this.attachmentsDir = path.join(this.storageDir, 'attachments');
    this.networkStore = new NetworkStore(this.storageDir);
  }

  private get isRemote(): boolean {
    return Boolean(this.remoteTarget && this.remoteClient);
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.storageDir, { recursive: true, mode: 0o700 });
    await this.loadPersistedState();
    await this.initDiscoveryAndNetwork();

    if (this.options.initialWorkspace) {
      const resolved = path.resolve(this.options.initialWorkspace);
      const stat = await fs.stat(resolved).catch(() => undefined);
      if (stat?.isDirectory()) {
        await this.setWorkspace(resolved);
        return;
      }
    }

    if (this.workspaceRoot) {
      const stat = await fs.stat(this.workspaceRoot).catch(() => undefined);
      if (stat?.isDirectory()) {
        await this.connectLocalWorkspace(this.workspaceRoot);
      } else {
        this.workspaceRoot = undefined;
      }
    }

    this.pushStandaloneWorkspaceState();
    this.pushRemoteState();
  }

  getWorkspaceState(): StandaloneWorkspaceState {
    const folders = this.getActiveWorkspaceFolders();
    return {
      isStandalone: true,
      workspaceRoot: this.workspaceRoot,
      workspaceFolders: folders,
      recentWorkspaces: [...this.recentWorkspaces],
      hasNativeDialogs: Boolean(this.options.hasNativeDialogs),
    };
  }

  async setWorkspace(rawRoot: string, extraFolders?: string[]): Promise<void> {
    const resolved = path.resolve(rawRoot);
    const stat = await fs.stat(resolved).catch(() => undefined);
    if (!stat?.isDirectory()) {
      this.toast('error', `Folder not found: ${resolved}`);
      return;
    }

    // Disconnect remote if currently controlling a remote host
    if (this.remoteClient) {
      this.remoteClient.dispose();
      this.remoteClient = undefined;
      this.remoteTarget = undefined;
    }

    this.workspaceRoot = resolved;
    const savedExtras = extraFolders ?? this.extraFoldersByRoot[resolved] ?? [];
    this.extraFolders = savedExtras
      .map((f) => path.resolve(f))
      .filter((f) => f.toLowerCase() !== resolved.toLowerCase());
    this.extraFoldersByRoot[resolved] = [...this.extraFolders];

    this.recentWorkspaces = [
      resolved,
      ...this.recentWorkspaces.filter((r) => r.toLowerCase() !== resolved.toLowerCase()),
    ].slice(0, 15);
    this.cachedWorkspaceFiles = undefined;
    await this.savePersistedWorkspaces();
    this.pushStandaloneWorkspaceState();
    this.pushRemoteState();

    if (!this.options.disableHelperLaunch) {
      await this.connectLocalWorkspace(resolved);
    }
  }

  async addWorkspaceFolder(rawFolder: string): Promise<void> {
    const resolved = path.resolve(rawFolder);
    const stat = await fs.stat(resolved).catch(() => undefined);
    if (!stat?.isDirectory()) {
      this.toast('error', `Folder not found: ${resolved}`);
      return;
    }
    if (!this.workspaceRoot) {
      await this.setWorkspace(resolved);
      return;
    }
    const existing = this.getActiveWorkspaceFolders().map((f) => f.toLowerCase());
    if (!existing.includes(resolved.toLowerCase())) {
      this.extraFolders.push(resolved);
      this.extraFoldersByRoot[this.workspaceRoot] = [...this.extraFolders];
      this.cachedWorkspaceFiles = undefined;
      await this.savePersistedWorkspaces();
      this.pushStandaloneWorkspaceState();
      this.toast('info', `Added folder ${path.basename(resolved)} to workspace.`);
    }
  }

  async removeWorkspaceFolder(rawFolder: string): Promise<void> {
    if (!this.workspaceRoot) return;
    const lower = path.resolve(rawFolder).toLowerCase();
    this.extraFolders = this.extraFolders.filter((f) => f.toLowerCase() !== lower);
    this.extraFoldersByRoot[this.workspaceRoot] = [...this.extraFolders];
    this.cachedWorkspaceFiles = undefined;
    await this.savePersistedWorkspaces();
    this.pushStandaloneWorkspaceState();
  }

  async handleWebviewMessage(raw: unknown): Promise<void> {
    const parsed = WebviewToHostMessageSchema.safeParse(raw);
    if (!parsed.success) {
      console.warn('[vexil-standalone] Ignoring invalid message:', parsed.error.message);
      return;
    }
    const msg = parsed.data;

    try {
      switch (msg.type) {
        case 'ready':
          this.webviewSubscribed = true;
          this.pushStandaloneWorkspaceState();
          this.pushRemoteState();
          if (this.isRemote && this.remoteClient) {
            this.remoteClient.subscribe(true);
          } else if (this.localClient) {
            this.localClient.setSubscribed(true);
          }
          return;

        case 'standalone_pick_workspace_folder': {
          const picked = await pickFolderNativeDialog(this.workspaceRoot);
          if (!picked) return;
          if (msg.mode === 'add') {
            await this.addWorkspaceFolder(picked);
          } else {
            await this.setWorkspace(picked);
          }
          return;
        }

        case 'standalone_set_workspace':
          await this.setWorkspace(msg.workspaceRoot, msg.extraFolders);
          return;

        case 'standalone_add_workspace_folder':
          await this.addWorkspaceFolder(msg.folderPath);
          return;

        case 'standalone_remove_workspace_folder':
          await this.removeWorkspaceFolder(msg.folderPath);
          return;

        case 'standalone_remove_recent_workspace': {
          const lower = path.resolve(msg.workspaceRoot).toLowerCase();
          this.recentWorkspaces = this.recentWorkspaces.filter((r) => r.toLowerCase() !== lower);
          await this.savePersistedWorkspaces();
          this.pushStandaloneWorkspaceState();
          return;
        }

        case 'pick_attachments': {
          const picked = await pickFilesNativeDialog({
            initialDir: msg.source === 'workspace' ? this.workspaceRoot : undefined,
            imagesOnly: msg.source === 'images',
          });
          if (picked.length === 0) return;
          const attachments = await Promise.all(picked.map((p) => this.buildAttachmentFromPath(p)));
          this.post({ type: 'attachments_added', target: msg.target, attachments });
          return;
        }

        case 'upload_attachments': {
          const attachments: AttachmentRef[] = [];
          for (const file of msg.files) {
            if (file.path) {
              attachments.push(await this.buildAttachmentFromPath(file.path));
            } else if (file.dataUrl) {
              const saved = await this.saveUploadedFile(file.name, file.dataUrl, file.mimeType);
              if (saved) attachments.push(saved);
            }
          }
          if (attachments.length > 0) {
            this.post({ type: 'attachments_added', target: msg.target, attachments });
          }
          return;
        }

        case 'save_pasted_image': {
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          const att = await this.savePastedImage(msg);
          if (att) {
            this.post({ type: 'attachments_added', target: msg.target, attachments: [att] });
          }
          return;
        }

        case 'search_workspace_files': {
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          const items = await this.searchLocalWorkspaceFiles(msg.query);
          this.post({
            type: 'workspace_file_suggestions',
            requestId: msg.requestId,
            items,
          });
          return;
        }

        case 'attach_by_path': {
          if (this.isRemote) {
            this.sendToActiveClient(msg);
            return;
          }
          const att = await this.buildAttachmentFromPath(msg.path);
          this.post({ type: 'attachments_added', target: msg.target, attachments: [att] });
          return;
        }

        case 'open_attachment':
        case 'memory_open_file': {
          const targetPath = msg.type === 'open_attachment' ? msg.path : msg.absolutePath;
          if (!this.isRemote) {
            openFileInOs(targetPath);
          } else {
            this.toast('info', `Remote file: ${targetPath}`);
          }
          return;
        }

        case 'reveal_in_explorer':
          if (!this.isRemote) {
            revealInOsExplorer(msg.path);
          }
          return;

        case 'run_login_in_terminal':
          launchLoginTerminal(msg.provider);
          return;

        case 'remote_scan':
          this.discoveryBrowser?.scan();
          await this.probeSavedManualHosts();
          await this.refreshLocalNetworkStatus();
          this.pushRemoteState();
          return;

        case 'remote_pair':
          await this.handleRemotePair(msg.address, msg.port, msg.pairingCode, msg.hostId);
          return;

        case 'remote_connect_manual':
          await this.handleManualProbe(msg.address, msg.port);
          return;

        case 'remote_select_target':
          await this.handleSelectTarget(msg);
          return;

        case 'remote_open_workspace':
          await this.handleRemoteOpenWorkspace(msg.hostId, msg.workspaceRoot);
          return;

        case 'remote_stop_workspace':
          await this.handleRemoteStopWorkspace(msg.hostId, msg.workspaceId);
          return;

        case 'remote_forget_host':
          await this.handleForgetHost(msg.hostId);
          return;

        case 'network_update_config':
          await this.handleUpdateLocalNetworkConfig(msg);
          return;

        case 'network_regenerate_code':
          await this.handleRegeneratePairingCode();
          return;

        case 'network_revoke_client':
          await this.handleRevokeClient(msg.clientId);
          return;

        default:
          this.sendToActiveClient(msg);
          return;
      }
    } catch (err) {
      this.toast('error', err instanceof Error ? err.message : String(err));
    }
  }

  dispose(): void {
    this.localClient?.dispose();
    this.localClient = undefined;
    this.remoteClient?.dispose();
    this.remoteClient = undefined;
    this.discoveryBrowser?.close();
    this.discoveryBrowser = undefined;
  }

  private post(msg: HostToWebviewMessage): void {
    this.options.onPostMessage(msg);
  }

  private toast(level: 'info' | 'warning' | 'error', message: string): void {
    this.post({ type: 'toast', level, message });
  }

  private sendToActiveClient(msg: WebviewToHostMessage): void {
    if (this.isRemote && this.remoteClient) {
      this.remoteClient.send(msg);
    } else if (this.localClient) {
      this.localClient.send(msg);
    } else {
      this.toast('warning', 'Open a workspace folder first.');
    }
  }

  private getActiveWorkspaceFolders(): string[] {
    if (!this.workspaceRoot) return [];
    const seen = new Set<string>([this.workspaceRoot.toLowerCase()]);
    const list = [this.workspaceRoot];
    for (const extra of this.extraFolders) {
      const lower = extra.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        list.push(extra);
      }
    }
    return list;
  }

  private getFolderDescriptors(): WorkspaceFolderDescriptor[] {
    return this.getActiveWorkspaceFolders().map((fsPath) => ({
      name: path.basename(fsPath) || fsPath,
      fsPath,
    }));
  }

  private async connectLocalWorkspace(workspaceRoot: string): Promise<void> {
    this.localClient?.dispose();
    this.localConnected = false;
    this.localStopped = false;

    const client = new LocalHelperConnection(
      workspaceRoot,
      this.storageDir,
      this.preferences,
      (event) => this.handleSessionEvent(event, false),
      (stopped) => {
        this.localConnected = false;
        this.localStopped = stopped;
        this.pushRemoteState();
      },
      () => {
        this.localConnected = true;
        this.localStopped = false;
        void this.refreshLocalNetworkStatus();
        this.pushRemoteState();
      },
    );
    client.setSubscribed(this.webviewSubscribed);
    this.localClient = client;
    await client.start();
  }

  private handleSessionEvent(event: HelperEvent, fromRemote: boolean): void {
    if (fromRemote && !this.remoteTarget) return;
    if (!fromRemote && this.remoteTarget) return;

    if (event.type === 'preference') {
      if (!fromRemote) {
        this.savePreference(event.key, event.value);
      }
      return;
    }
    if (event.type === 'diff') {
      // diff_content is emitted alongside diff for standalone DiffViewerModal
      return;
    }
    if (event.type === 'status') {
      return;
    }
    this.post(event);
  }

  private savePreference(key: string, value: unknown): void {
    const map: Record<string, keyof HelperOptions['preferences']> = {
      'vexil.presets.v1': 'presets',
      'vexil.orchestratorConfig.v1': 'orchestratorConfig',
      'vexil.orchestratorPolicy.v1': 'orchestratorPolicy',
      'vexil.usageCapPolicy.v1': 'usageCapPolicy',
      'vexil.showHiddenModels.v1': 'showHiddenModels',
      'vexil.lmStudioConfig.v1': 'lmStudioConfig',
      'vexil.cliUpdateConfig.v1': 'cliUpdateConfig',
    };
    const field = map[key];
    if (!field) return;
    (this.preferences as Record<string, unknown>)[field] = value;
    void atomicWriteFile(this.preferencesFile, JSON.stringify(this.preferences, null, 2)).catch(() => {});
  }

  private async loadPersistedState(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(this.workspacesFile, 'utf8')) as Partial<PersistedStandaloneWorkspaces>;
      if (typeof raw.activeRoot === 'string' && raw.activeRoot.trim()) {
        this.workspaceRoot = path.resolve(raw.activeRoot);
      }
      if (raw.extraFoldersByRoot && typeof raw.extraFoldersByRoot === 'object') {
        this.extraFoldersByRoot = raw.extraFoldersByRoot;
        if (this.workspaceRoot && Array.isArray(raw.extraFoldersByRoot[this.workspaceRoot])) {
          this.extraFolders = raw.extraFoldersByRoot[this.workspaceRoot]!;
        }
      }
      if (Array.isArray(raw.recentWorkspaces)) {
        this.recentWorkspaces = raw.recentWorkspaces.filter((r): r is string => typeof r === 'string');
      }
    } catch {
      // Fresh standalone workspace state.
    }

    try {
      const prefs = JSON.parse(await fs.readFile(this.preferencesFile, 'utf8'));
      if (prefs && typeof prefs === 'object') {
        this.preferences = prefs as HelperOptions['preferences'];
      }
    } catch {
      // Fresh preferences.
    }
  }

  private async savePersistedWorkspaces(): Promise<void> {
    const payload: PersistedStandaloneWorkspaces = {
      activeRoot: this.workspaceRoot,
      extraFoldersByRoot: this.extraFoldersByRoot,
      recentWorkspaces: this.recentWorkspaces,
    };
    await atomicWriteFile(this.workspacesFile, JSON.stringify(payload, null, 2)).catch(() => {});
  }

  private pushStandaloneWorkspaceState(): void {
    this.post({
      type: 'standalone_workspace_state',
      workspace: this.getWorkspaceState(),
    });
  }

  private async searchLocalWorkspaceFiles(query: string): Promise<WorkspaceFileItem[]> {
    const folders = this.getFolderDescriptors();
    if (folders.length === 0) return [];
    const key = folders.map((f) => f.fsPath).join('|');
    const now = Date.now();
    if (
      !this.cachedWorkspaceFiles ||
      this.cachedWorkspaceFiles.key !== key ||
      now - this.cachedWorkspaceFiles.fetchedAt > 20_000
    ) {
      const files = await collectWorkspaceFiles(folders);
      this.cachedWorkspaceFiles = { fetchedAt: Date.now(), key, files };
    }
    return filterAndRankWorkspaceFiles(this.cachedWorkspaceFiles.files, query, 25);
  }

  private async buildAttachmentFromPath(rawPath: string): Promise<AttachmentRef> {
    const base = this.workspaceRoot ?? process.cwd();
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(base, rawPath);
    const ext = path.extname(abs).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const { insideWorkspace, label } = resolveWorkspaceAttachment(abs, this.getFolderDescriptors());
    const mimeType = isImage
      ? ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png'
      : undefined;
    let sizeBytes: number | undefined;
    let previewDataUrl: string | undefined;
    try {
      const stat = await fs.stat(abs);
      sizeBytes = stat.size;
      if (isImage && stat.size <= 350_000) {
        const buf = await fs.readFile(abs);
        previewDataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      }
    } catch {
      // Ignore stat errors.
    }
    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: isImage ? 'image' : insideWorkspace ? 'workspace_file' : 'external_file',
      label,
      path: abs,
      mimeType,
      previewDataUrl,
      sizeBytes,
    };
  }

  private async saveUploadedFile(
    filename: string,
    dataUrl: string,
    mimeType?: string,
  ): Promise<AttachmentRef | undefined> {
    const match = /^data:([^;]*);base64,(.+)$/.exec(dataUrl);
    if (!match || !match[2]) return undefined;
    await fs.mkdir(this.attachmentsDir, { recursive: true });
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').trim() || 'attachment';
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const fullPath = path.join(this.attachmentsDir, `${stamp}-${safeName}`);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(fullPath, buffer);
    const ext = path.extname(fullPath).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext) || Boolean(mimeType?.startsWith('image/'));
    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: isImage ? 'image' : 'external_file',
      label: filename,
      path: fullPath,
      mimeType: mimeType || match[1] || undefined,
      previewDataUrl: isImage && dataUrl.length <= 350_000 ? dataUrl : undefined,
      sizeBytes: buffer.length,
    };
  }

  private async savePastedImage(
    msg: Extract<WebviewToHostMessage, { type: 'save_pasted_image' }>,
  ): Promise<AttachmentRef | undefined> {
    const match = /^data:([^;]+);base64,(.+)$/.exec(msg.dataUrl);
    if (!match || !match[2]) {
      this.toast('error', 'Invalid pasted image payload.');
      return undefined;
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
    const isGeneric = /^(image|blob|paste|pasted|clipboard|screenshot)$/i.test(rawStem);
    const uniqueFileName = `${rawStem}-${stamp}.${ext}`;
    const label = cleanedName && !isGeneric ? cleanedName : uniqueFileName;
    const fullPath = path.join(this.attachmentsDir, uniqueFileName);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(fullPath, buffer);
    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'image',
      label,
      path: fullPath,
      mimeType,
      previewDataUrl: msg.dataUrl.length <= 350_000 ? msg.dataUrl : undefined,
      sizeBytes: buffer.length,
    };
  }

  // --- LAN Discovery & Remote Host Control ---

  private async initDiscoveryAndNetwork(): Promise<void> {
    try {
      const netCfg = await this.networkStore.loadConfig({ enabled: true, port: 47420 });
      this.localHostId = netCfg.hostId;
      this.trustedHosts = await this.networkStore.loadTrustedHosts();
      await this.refreshLocalNetworkStatus();

      if (!this.options.disableDiscovery && process.env.VEXIL_DISABLE_NETWORK !== '1') {
        this.discoveryBrowser = new DiscoveryBrowser({
          localHostId: this.localHostId,
          onChange: (peers) => {
            this.discoveredPeers = peers;
            void this.syncTrustedHostAddresses(peers);
            void this.refreshPairedWorkspacesForPeers(peers);
            this.pushRemoteState();
          },
        });
        await this.discoveryBrowser.start();
        void this.probeSavedManualHosts();
      }
    } catch (err) {
      console.warn('[vexil-standalone] Discovery init failed:', err);
    }
  }

  private async syncTrustedHostAddresses(peers: DiscoveredPeerEntry[]): Promise<void> {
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
          // Offline manual host.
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
      // Ignore transient errors.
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
        version: 'unknown',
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

  private pushRemoteState(): void {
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
          hostId: this.localHostId || undefined,
          hostname: os.hostname(),
          platform: normalizePlatform(process.platform),
          workspaceRoot: this.workspaceRoot ?? '',
          workspaceName: this.workspaceRoot
            ? path.basename(this.workspaceRoot) || this.workspaceRoot
            : 'No folder',
          connected: this.localConnected,
          stopped: this.localStopped,
        };

    const remote: RemoteStateSnapshot = {
      activeTarget,
      localHostId: this.localHostId,
      localNetwork: this.localNetworkStatus,
      discoveredHosts: this.buildDiscoveredHostList(),
    };
    this.post({ type: 'remote_state', remote });
  }

  private async handleManualProbe(address: string, port: number): Promise<void> {
    const probed = await probeRemoteHost(address, port);
    if (probed.hostId === this.localHostId) {
      this.toast('info', 'That address points to this machine.');
      return;
    }
    this.manualProbes.set(probed.hostId || `${address}:${port}`, probed);
    this.pushRemoteState();
    this.toast('info', `Found Vexil host ${probed.hostname} (${address}:${probed.port}).`);
  }

  private async handleRemotePair(
    address: string,
    port: number,
    pairingCode: string,
    expectedHostId?: string,
  ): Promise<void> {
    const res = await pairWithHost(address, port, pairingCode, `${os.hostname()} (Vexil App)`);
    if (expectedHostId && res.hostId !== expectedHostId) {
      throw new Error('Remote host identity changed during pairing.');
    }
    const peer = this.discoveredPeers.find((p) => p.hostId === res.hostId);
    const trusted: StoredTrustedHost = {
      hostId: res.hostId,
      hostname: res.hostname,
      platform: res.platform,
      address,
      addresses: peer?.addresses ?? [address],
      port,
      clientId: res.clientId,
      clientKey: res.clientKey,
      manual: !peer,
      pairedAt: new Date().toISOString(),
    };
    await this.networkStore.upsertTrustedHost(trusted);
    this.trustedHosts = await this.networkStore.loadTrustedHosts();

    const ws = await queryRemoteWorkspaces({
      hostId: trusted.hostId,
      address,
      port,
      clientId: trusted.clientId,
      clientKey: trusted.clientKey,
    }).catch(() => []);
    this.pairedWorkspacesCache.set(trusted.hostId, ws);
    this.pushRemoteState();
    // Notify active local session so ClusterManager picks up the newly paired worker PC immediately!
    this.localClient?.send({ type: 'refresh_cluster_nodes' });
    this.toast('info', `Paired with ${res.hostname}! It is now available in your multi-PC cluster.`);
  }

  private async handleSelectTarget(
    msg: Extract<WebviewToHostMessage, { type: 'remote_select_target' }>,
  ): Promise<void> {
    if (msg.mode === 'local') {
      this.remoteClient?.dispose();
      this.remoteClient = undefined;
      this.remoteTarget = undefined;
      this.pushRemoteState();
      if (this.localClient) {
        this.localClient.setSubscribed(this.webviewSubscribed);
      }
      return;
    }

    const trusted = this.trustedHosts.find((h) => h.hostId === msg.hostId);
    if (!trusted) {
      throw new Error('Host is not paired yet. Enter its pairing code first.');
    }
    const peer = this.discoveredPeers.find((p) => p.hostId === trusted.hostId);
    const address = msg.address ?? peer?.address ?? trusted.address;
    const port = msg.port ?? peer?.port ?? trusted.port;
    const wsRoot = msg.workspaceRoot ?? '';
    const wsName = path.basename(wsRoot) || wsRoot || 'Workspace';

    this.remoteClient?.dispose();
    this.localClient?.setSubscribed(false);

    this.remoteTarget = {
      hostId: trusted.hostId,
      hostname: peer?.hostname ?? trusted.hostname,
      platform: peer?.platform ?? trusted.platform,
      address,
      port,
      workspaceId: msg.workspaceId,
      workspaceRoot: wsRoot,
      workspaceName: wsName,
      connected: false,
    };
    this.pushRemoteState();

    const rc = new RemoteSessionClient(
      {
        hostId: trusted.hostId,
        address,
        port,
        clientId: trusted.clientId,
        clientKey: trusted.clientKey,
      },
      msg.workspaceId,
      wsRoot,
      (event) => this.handleSessionEvent(event, true),
      (connected, error) => {
        if (!this.remoteTarget) return;
        this.remoteTarget.connected = connected;
        this.remoteTarget.error = error;
        this.pushRemoteState();
      },
    );
    rc.subscribe(this.webviewSubscribed);
    this.remoteClient = rc;
    await rc.initialize();
  }

  private async handleRemoteOpenWorkspace(hostId: string, workspaceRoot: string): Promise<void> {
    const trusted = this.trustedHosts.find((h) => h.hostId === hostId);
    if (!trusted) throw new Error('Host is not paired.');
    const peer = this.discoveredPeers.find((p) => p.hostId === hostId);
    const creds = {
      hostId: trusted.hostId,
      address: peer?.address ?? trusted.address,
      port: peer?.port ?? trusted.port,
      clientId: trusted.clientId,
      clientKey: trusted.clientKey,
    };
    const opened = await openRemoteWorkspaceRpc(creds, workspaceRoot);
    const ws = await queryRemoteWorkspaces(creds).catch(() => []);
    this.pairedWorkspacesCache.set(hostId, ws);
    await this.handleSelectTarget({
      type: 'remote_select_target',
      mode: 'remote',
      hostId,
      address: creds.address,
      port: creds.port,
      workspaceId: opened.workspaceId,
      workspaceRoot: opened.workspaceRoot,
    });
  }

  private async handleRemoteStopWorkspace(hostId: string, workspaceId: string): Promise<void> {
    const trusted = this.trustedHosts.find((h) => h.hostId === hostId);
    if (!trusted) throw new Error('Host is not paired.');
    const peer = this.discoveredPeers.find((p) => p.hostId === hostId);
    const creds = {
      hostId: trusted.hostId,
      address: peer?.address ?? trusted.address,
      port: peer?.port ?? trusted.port,
      clientId: trusted.clientId,
      clientKey: trusted.clientKey,
    };
    const res = await stopRemoteWorkspaceRpc(creds, workspaceId);
    if (!res.stopped && res.busy) {
      this.toast('warning', 'Remote workspace is busy. Stop active runs first.');
    }
    const ws = await queryRemoteWorkspaces(creds).catch(() => []);
    this.pairedWorkspacesCache.set(hostId, ws);
    this.pushRemoteState();
  }

  private async handleForgetHost(hostId: string): Promise<void> {
    if (this.remoteTarget?.hostId === hostId) {
      await this.handleSelectTarget({ type: 'remote_select_target', mode: 'local' });
    }
    await this.networkStore.removeTrustedHost(hostId);
    this.trustedHosts = await this.networkStore.loadTrustedHosts();
    this.pairedWorkspacesCache.delete(hostId);
    this.manualProbes.delete(hostId);
    this.pushRemoteState();
    this.localClient?.send({ type: 'refresh_cluster_nodes' });
  }

  private async handleUpdateLocalNetworkConfig(
    msg: Extract<WebviewToHostMessage, { type: 'network_update_config' }>,
  ): Promise<void> {
    let status = await updateLocalNetworkConfig(this.storageDir, {
      enabled: msg.enabled,
      port: msg.port,
      pairingEnabled: msg.pairingEnabled,
    }).catch(() => undefined);
    if (!status) {
      const cfg = await this.networkStore.loadConfig();
      if (typeof msg.enabled === 'boolean') cfg.enabled = msg.enabled;
      if (typeof msg.port === 'number') cfg.port = msg.port;
      if (typeof msg.pairingEnabled === 'boolean') cfg.pairingEnabled = msg.pairingEnabled;
      await this.networkStore.saveConfig(cfg);
      status = await this.networkStore.buildStatus(cfg, 0);
    }
    this.localNetworkStatus = status;
    this.pushRemoteState();
  }

  private async handleRegeneratePairingCode(): Promise<void> {
    let status = await regenerateLocalPairingCode(this.storageDir).catch(() => undefined);
    if (!status) {
      const cfg = await this.networkStore.loadConfig();
      cfg.pairingCode = generatePairingCode();
      await this.networkStore.saveConfig(cfg);
      status = await this.networkStore.buildStatus(cfg, 0);
    }
    this.localNetworkStatus = status;
    this.pushRemoteState();
  }

  private async handleRevokeClient(clientId: string): Promise<void> {
    let status = await revokeLocalClient(this.storageDir, clientId).catch(() => undefined);
    if (!status) {
      await this.networkStore.revokeClient(clientId);
      const cfg = await this.networkStore.loadConfig();
      status = await this.networkStore.buildStatus(cfg, 0);
    }
    this.localNetworkStatus = status;
    this.pushRemoteState();
  }
}
