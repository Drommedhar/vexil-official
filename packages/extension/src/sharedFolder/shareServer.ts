import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { EncryptedChannel, SHARE_QUEUE_BYTES, type ChannelState } from '../remoteCrypto.js';
import { shareError } from './hostFs.js';
import { MountedShare } from './mount.js';

/*
 * Each share is served by its own process. Starting an agent inside the mounted folder blocks the
 * helper's only thread until the mount answers, so the helper must not be the one answering.
 */

export const SHARE_SERVER_ARG = '--share-server';

interface ShareServerOptions {
  id: string;
  storageDir: string;
  readOnly: boolean;
  previousPath?: string;
}

type ShareServerMessage = { type: 'mounted'; path: string };

/** Worker helper side: hands an authenticated connection over to a new share process. */
export function launchShareServer(
  scriptPath: string,
  socket: Socket,
  channel: ChannelState,
  options: ShareServerOptions,
  onMounted: (path: string) => void,
  onExit: () => void,
): { stop: () => void } {
  const child = fork(scriptPath, [SHARE_SERVER_ARG], {
    execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  } as Parameters<typeof fork>[2]);
  let exited = false;
  const done = () => {
    if (exited) return;
    exited = true;
    onExit();
  };
  child.once('error', done);
  child.once('exit', done);
  child.on('message', (msg: ShareServerMessage) => {
    if (msg.type === 'mounted') onMounted(msg.path);
  });
  child.send({ channel, options }, socket, (err) => {
    // Once sent, the socket belongs to the child; destroying it here would corrupt the server's count.
    if (!err) return;
    socket.destroy();
    child.kill();
  });
  return {
    stop: () => {
      // The process unmounts and exits once it loses its parent channel.
      if (child.connected) child.disconnect();
    },
  };
}

/** Entry point of the share process. */
export function runShareServer(): void {
  process.once('message', (msg: unknown, handle: unknown) => {
    const { channel: state, options } = msg as { channel: ChannelState; options: ShareServerOptions };
    const socket = handle as Socket | undefined;
    if (!socket) process.exit(1);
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
    );

    let closing = false;
    const mounting = share.mount();
    const close = async () => {
      if (closing) return;
      closing = true;
      await mounting.catch(() => {});
      await share.unmount();
      socket.destroy();
      process.exit(0);
    };
    socket.on('error', () => {});
    socket.once('close', () => {
      for (const p of pending.values()) p.reject(shareError('EIO', 'Lost connection to the host PC'));
      pending.clear();
      void close();
    });
    process.once('disconnect', () => void close());
    process.on('SIGTERM', () => void close());
    process.on('SIGINT', () => void close());

    mounting.then(
      (path) => {
        // The helper must know the path before the coordinator starts a run in it.
        process.send?.({ type: 'mounted', path } satisfies ShareServerMessage, () => {
          channel.send({ type: 'share_mounted', path });
        });
      },
      (err: Error) => {
        channel.send({ type: 'remote_error', error: err.message });
        socket.end();
      },
    );
  });
}
