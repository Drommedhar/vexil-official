import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { EncryptedChannel, SHARE_QUEUE_BYTES, type ChannelState } from '../remoteCrypto.js';
import { shareError } from './hostFs.js';
import { MountedShare, removeStaleMounts } from './mount.js';
import { SmbServer } from './smbServer.js';

/*
 * Shares are served outside the helper process. Starting an agent inside the mounted folder blocks the
 * helper's only thread until the mount answers, so the helper must not be the one answering.
 * On Windows one process serves all shares, because Windows connects a server name to one port only.
 */

export const SHARE_SERVER_ARG = '--share-server';

interface ShareServerOptions {
  id: string;
  storageDir: string;
  readOnly: boolean;
  previousPath?: string;
}

type ToShareServer =
  | { type: 'open'; channel: ChannelState; options: ShareServerOptions }
  | { type: 'close'; id: string };
type FromShareServer = { type: 'mounted'; id: string; path: string } | { type: 'closed'; id: string };

interface ShareProcess {
  child: ChildProcess;
  /** Open shares by id. */
  shares: Map<string, { onMounted: (path: string) => void; onExit: () => void }>;
}

/** The running process per storage folder, on Windows. */
const windowsProcesses = new Map<string, ShareProcess>();

function startShareProcess(scriptPath: string, storageDir: string): ShareProcess {
  const child = fork(scriptPath, [SHARE_SERVER_ARG], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  } as Parameters<typeof fork>[2]);
  const proc: ShareProcess = { child, shares: new Map() };
  const gone = () => {
    if (windowsProcesses.get(storageDir) === proc) windowsProcesses.delete(storageDir);
    for (const id of [...proc.shares.keys()]) endShare(proc, storageDir, id);
  };
  child.once('error', gone);
  child.once('exit', gone);
  child.on('message', (msg: FromShareServer) => {
    if (msg.type === 'mounted') proc.shares.get(msg.id)?.onMounted(msg.path);
    else endShare(proc, storageDir, msg.id);
  });
  if (process.platform === 'win32') windowsProcesses.set(storageDir, proc);
  return proc;
}

function endShare(proc: ShareProcess, storageDir: string, id: string): void {
  const share = proc.shares.get(id);
  if (!share) return;
  proc.shares.delete(id);
  if (proc.shares.size === 0) {
    // The process exits once it loses its parent channel.
    if (windowsProcesses.get(storageDir) === proc) windowsProcesses.delete(storageDir);
    if (proc.child.connected) proc.child.disconnect();
  }
  share.onExit();
}

/** Worker helper side: hands an authenticated connection over to a share process. */
export function launchShareServer(
  scriptPath: string,
  socket: Socket,
  channel: ChannelState,
  options: ShareServerOptions,
  onMounted: (path: string) => void,
  onExit: () => void,
): { stop: () => void } {
  const { id, storageDir } = options;
  const proc = windowsProcesses.get(storageDir) ?? startShareProcess(scriptPath, storageDir);
  proc.shares.set(id, { onMounted, onExit });
  proc.child.send({ type: 'open', channel, options } satisfies ToShareServer, socket, (err) => {
    // Once sent, the socket belongs to the child; destroying it here would corrupt the server's count.
    if (!err) return;
    socket.destroy();
    endShare(proc, storageDir, id);
  });
  return {
    stop: () => {
      if (proc.child.connected) proc.child.send({ type: 'close', id } satisfies ToShareServer, () => {});
    },
  };
}

/** Entry point of the share process. */
export function runShareServer(): void {
  const smb = new SmbServer();
  const shares = new Map<string, () => Promise<void>>();
  let ready: Promise<void> | undefined;
  let exiting = false;

  const exit = async () => {
    if (exiting) return;
    exiting = true;
    await Promise.all([...shares.values()].map((close) => close()));
    process.exit(0);
  };
  process.once('disconnect', () => void exit());
  process.on('SIGTERM', () => void exit());
  process.on('SIGINT', () => void exit());

  process.on('message', (msg: ToShareServer, handle: unknown) => {
    if (msg.type === 'close') {
      void shares.get(msg.id)?.();
      return;
    }
    const { id, storageDir } = msg.options;
    const closed = () => {
      shares.delete(id);
      if (process.connected) process.send?.({ type: 'closed', id } satisfies FromShareServer);
    };
    const socket = handle as Socket | undefined;
    if (!socket || exiting) {
      socket?.destroy();
      closed();
      return;
    }
    // No other process serves mounts on Windows, so any recorded here belong to one that crashed. They
    // would keep the server name connected to its port.
    ready ??= process.platform === 'win32' ? removeStaleMounts(storageDir) : Promise.resolve();
    shares.set(id, serveShare(socket, msg.channel, msg.options, smb, ready, closed));
  });
}

/** Mounts one share and returns the function that ends it. */
function serveShare(
  socket: Socket,
  state: ChannelState,
  options: ShareServerOptions,
  smb: SmbServer,
  ready: Promise<void>,
  onClosed: () => void,
): () => Promise<void> {
  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const channel = new EncryptedChannel(
    socket,
    (raw) => {
      const res = raw as { type?: string; reqId?: string; result?: unknown; code?: string; error?: string };
      const waiting = res.reqId ? pending.get(res.reqId) : undefined;
      if (res.type !== 'share_response' || !waiting) return;
      pending.delete(res.reqId!);
      if (res.error !== undefined) waiting.reject(shareError(res.code ?? 'EIO', res.error));
      else waiting.resolve(res.result);
    },
    SHARE_QUEUE_BYTES,
    state,
  );
  channel.maxQueuedBytes = SHARE_QUEUE_BYTES;
  socket.setKeepAlive(true, 15_000);
  socket.setNoDelay(true);

  const share = new MountedShare(
    (request) =>
      new Promise((resolve, reject) => {
        if (socket.destroyed) {
          reject(shareError('EIO', 'Lost connection to the host PC'));
          return;
        }
        const reqId = randomUUID();
        pending.set(reqId, { resolve, reject });
        channel.send({ type: 'share_request', reqId, request });
      }),
    options,
    smb,
  );

  const mounting = ready.then(() => share.mount());
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      await mounting.catch(() => {});
      await share.unmount();
      socket.destroy();
      onClosed();
    })();
    return closing;
  };
  socket.on('error', () => {});
  socket.once('close', () => {
    for (const p of pending.values()) p.reject(shareError('EIO', 'Lost connection to the host PC'));
    pending.clear();
    void close();
  });

  mounting.then(
    (path) => {
      // The helper must know the path before the coordinator starts a run in it.
      process.send?.({ type: 'mounted', id: options.id, path } satisfies FromShareServer, () => {
        channel.send({ type: 'share_mounted', path });
      });
    },
    (err: Error) => {
      channel.send({ type: 'remote_error', error: err.message });
      socket.end();
    },
  );
  return close;
}
