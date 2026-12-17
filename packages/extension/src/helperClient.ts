import type { Socket } from 'node:net';
import type { ExtensionContext, WorkspaceConfiguration } from 'vscode';
import type { WebviewToHostMessage } from '@drommedhar/shared';
import { resolveNodeRuntime } from '@drommedhar/core';
import { connect, type ServerMessage } from './connection.js';
import { launch } from './launcher.js';
import { endpoint, sendFrame, type HelperEvent, type HelperOptions } from './transport.js';

export class HelperClient {
  private socket?: Socket;
  private retry?: NodeJS.Timeout;
  private disposed = false;
  private stopped = false;
  private connecting = false;
  private subscribed = false;
  private attempts = 0;
  private readonly options: HelperOptions;

  constructor(
    context: ExtensionContext,
    workspaceRoot: string,
    cfg: WorkspaceConfiguration,
    private readonly publish: (event: HelperEvent) => void,
    private readonly disconnected: (stopped: boolean) => void,
    private readonly onConnected?: () => void,
  ) {
    const state = context.globalState;
    this.options = {
      storageDir: context.globalStorageUri.fsPath,
      tray: cfg.get('showTrayIcon', true),
      workspaceRoot,
      memoryDir: cfg.get('memoryDir', '.vexil/memory'),
      enableGlobalMemory: cfg.get('enableGlobalMemory', true),
      usageDisplayMode: cfg.get('usageDisplayMode', 'remaining'),
      usagePollIntervalSeconds: cfg.get('usagePollIntervalSeconds', 60),
      cliPaths: {
        codex: cfg.get<string>('cliPaths.codex'),
        claude: cfg.get<string>('cliPaths.claude'),
        antigravity: cfg.get<string>('cliPaths.antigravity'),
      },
      network: {
        enabled: cfg.get<boolean>('network.enabled', true),
        port: cfg.get<number>('network.port', 47420),
      },
      preferences: {
        presets: state.get('vexil.presets.v1'),
        orchestratorConfig: state.get('vexil.orchestratorConfig.v1'),
        orchestratorPolicy: state.get('vexil.orchestratorPolicy.v1'),
        usageCapPolicy: state.get('vexil.usageCapPolicy.v1'),
        showHiddenModels: state.get('vexil.showHiddenModels.v1'),
        lmStudioConfig: state.get('vexil.lmStudioConfig.v1'),
        cliUpdateConfig: state.get('vexil.cliUpdateConfig.v1'),
      },
    };
  }

  private receive = (message: ServerMessage) => {
    if (message.type === 'stopping') {
      this.stopped = true;
      this.publish({ type: 'toast', level: 'info', message: 'Helper stopped. Run Vexil: Start Helper to restart it.' });
    } else if (message.type !== 'health') {
      this.publish(message);
    }
  };

  async initialize(): Promise<void> {
    if (this.disposed || this.connecting || this.socket) return;
    this.connecting = true;
    clearTimeout(this.retry);
    try {
      const address = await endpoint(this.options.storageDir, this.options.workspaceRoot);
      const socket = await connect(address, this.receive);
      if (this.disposed) return void socket.destroy();
      this.socket = socket;
      this.stopped = false;
      this.attempts = 0;
      this.onConnected?.();
      socket.once('close', () => {
        this.socket = undefined;
        if (!this.disposed) this.disconnected(this.stopped);
        this.scheduleRetry();
      });
      this.subscribe(this.subscribed);
    } catch (error) {
      if (this.disposed) return;
      if (this.stopped) return this.scheduleRetry();
      if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' && this.attempts % 6 === 0) {
        try {
          await launch(this.options, await resolveNodeRuntime());
        } catch (launchError) {
          this.report(launchError);
        }
      } else if (this.attempts === 5) {
        this.disconnected(false);
        this.report(error);
      }
      this.attempts++;
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempts = 0;
    this.disconnected(false);
    if (!this.socket) void this.initialize();
  }

  private report(error: unknown): void {
    console.error('Vexil helper', error);
    this.publish({ type: 'toast', level: 'error', message: `Helper connection failed: ${error}` });
  }

  private scheduleRetry(): void {
    if (this.disposed) return;
    const delay = this.stopped ? 5000 : Math.min(5000, 200 * 2 ** Math.max(0, this.attempts - 1));
    this.retry = setTimeout(() => void this.initialize(), delay);
  }

  subscribe(enabled: boolean): void {
    this.subscribed = enabled;
    if (enabled && this.stopped) this.start();
    else if (this.socket) sendFrame(this.socket, { type: 'subscribe', enabled });
  }

  send(message: WebviewToHostMessage): void {
    if (this.socket?.writable) sendFrame(this.socket, message);
    else if (message.type !== 'ready') throw new Error('Vexil is disconnected. Retry after reconnecting.');
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retry);
    this.socket?.destroy();
  }
}
