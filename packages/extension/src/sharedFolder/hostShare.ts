import type { Socket } from 'node:net';
import { SHARE_QUEUE_BYTES } from '../remoteCrypto.js';
import { connectRemoteAuthenticated, type RemoteHostCredentials } from '../remoteClient.js';
import { SharedTree, type ShareRequest } from './hostFs.js';

const OPEN_TIMEOUT_MS = 60_000;

/** Coordinator side of a share: a connection to the worker PC over which it reads and writes folders here. */
export class HostShare {
  private socket?: Socket;
  mountPath?: string;

  constructor(
    private readonly creds: RemoteHostCredentials,
    readonly tree: SharedTree,
    readonly id: string,
    private readonly readOnly: boolean,
  ) {}

  get isOpen(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  /** Asks the worker PC to mount the folder and resolves with its path there. */
  async open(): Promise<string> {
    if (this.isOpen && this.mountPath) return this.mountPath;
    let settle!: { resolve: (path: string) => void; reject: (err: Error) => void };
    const mounted = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    mounted.catch(() => {});
    const { socket, channel } = await connectRemoteAuthenticated(this.creds, (msg) => {
      if (msg.type === 'share_request') {
        const reqId = msg.reqId;
        this.tree.handle(msg.request as ShareRequest).then(
          (result) => channel.send({ type: 'share_response', reqId, result: result ?? null }),
          (err: NodeJS.ErrnoException) =>
            channel.send({ type: 'share_response', reqId, code: err.code ?? 'EIO', error: err.message }),
        );
      } else if (msg.type === 'share_mounted') {
        settle.resolve(String(msg.path));
      } else if (msg.type === 'remote_error') {
        settle.reject(new Error(String(msg.error ?? 'Could not mount the shared folder')));
      }
    }, 10_000);
    this.socket = socket;
    channel.maxQueuedBytes = SHARE_QUEUE_BYTES;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    socket.once('close', () => settle.reject(new Error('The other PC closed the shared folder connection')));
    const timer = setTimeout(() => settle.reject(new Error('Mounting the shared folder timed out')), OPEN_TIMEOUT_MS);
    channel.send({
      type: 'cluster_open_share',
      shareId: this.id,
      readOnly: this.readOnly,
      previousPath: this.mountPath,
    });
    try {
      this.mountPath = await mounted;
      return this.mountPath;
    } catch (err) {
      this.close();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The worker unmounts the folder once the connection ends. */
  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }
}
