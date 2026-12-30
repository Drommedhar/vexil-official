import type { ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import { spawnSafe, type ProcessRegistry } from '../../process/processRegistry.js';

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: unknown;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

export type ServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

export type NotificationHandler = (method: string, params: unknown) => void;

export class JsonRpcStdioClient {
  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationListeners = new Set<NotificationHandler>();
  private serverRequestHandler: ServerRequestHandler | undefined;
  private initialized = false;
  private stderrBuffer = '';

  constructor(
    private readonly binaryPath: string,
    private readonly args: readonly string[],
    private readonly registry?: ProcessRegistry,
    private readonly env?: NodeJS.ProcessEnv,
  ) {}

  get isRunning(): boolean {
    return this.child !== undefined && this.child.exitCode === null && !this.child.killed;
  }

  onNotification(listener: NotificationHandler): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  setServerRequestHandler(handler: ServerRequestHandler | undefined): void {
    this.serverRequestHandler = handler;
  }

  async ensureStarted(clientInfo: { name: string; version: string }): Promise<void> {
    if (this.isRunning && this.initialized) return;

    await this.dispose();
    this.stderrBuffer = '';

    const child = spawnSafe(
      this.binaryPath,
      this.args,
      { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] },
      this.registry,
    );
    this.child = child;

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-4000);
    });

    if (!child.stdout || !child.stdin) {
      throw new Error('Failed to open stdio streams for JSON-RPC process');
    }

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      this.handleLine(line);
    });

    const fail = (err: Error) => {
      this.initialized = false;
      for (const req of this.pending.values()) {
        clearTimeout(req.timer);
        req.reject(err);
      }
      this.pending.clear();
    };
    child.once('error', fail);
    child.once('exit', (code, signal) => {
      fail(
        new Error(
          `JSON-RPC process exited (code=${String(code)}, signal=${String(signal)}): ${this.stderrBuffer.trim()}`,
        ),
      );
    });

    await this.request('initialize', {
      clientInfo,
      capabilities: {
        experimentalApi: true,
      },
    });
    this.notify('initialized', {});
    this.initialized = true;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 20_000): Promise<T> {
    if (!this.child?.stdin || !this.isRunning) {
      return Promise.reject(new Error(`JSON-RPC process not running when calling ${method}`));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      this.child?.stdin?.write(`${payload}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.child?.stdin || !this.isRunning) return;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.child.stdin.write(`${payload}\n`);
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: JsonRpcResponseMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcResponseMessage;
    } catch {
      return;
    }

    // Response to one of our outgoing requests
    if (msg.id !== undefined && msg.method === undefined) {
      const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = this.pending.get(numericId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(numericId);

      if (msg.error) {
        pending.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Incoming server-to-client request (e.g. approval prompt)
    if (msg.id !== undefined && msg.method !== undefined) {
      const requestId = msg.id;
      const method = msg.method;
      const params = msg.params;
      if (!this.serverRequestHandler) {
        this.sendResponse(requestId, undefined, {
          code: -32601,
          message: `Unhandled client request: ${method}`,
        });
        return;
      }
      void this.serverRequestHandler(method, params)
        .then((result) => this.sendResponse(requestId, result))
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.sendResponse(requestId, undefined, { code: -32000, message });
        });
      return;
    }

    // Incoming notification
    if (msg.method !== undefined) {
      for (const listener of this.notificationListeners) {
        listener(msg.method, msg.params);
      }
    }
  }

  private sendResponse(
    id: number | string,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    if (!this.child?.stdin || !this.isRunning) return;
    const payload = error
      ? JSON.stringify({ jsonrpc: '2.0', id, error })
      : JSON.stringify({ jsonrpc: '2.0', id, result: result ?? {} });
    this.child.stdin.write(`${payload}\n`);
  }

  async dispose(): Promise<void> {
    this.initialized = false;
    const child = this.child;
    this.child = undefined;
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore already-closed stdin.
      }
      if (this.registry) {
        await this.registry.killProcess(child, 1000);
      } else {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
      }
    }
  }
}
