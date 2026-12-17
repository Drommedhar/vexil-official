import { randomBytes } from 'node:crypto';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import type {
  RemotePlatform,
  RemoteWorkspaceSummary,
  WebviewToHostMessage,
} from '@drommedhar/shared';
import { normalizePlatform } from './networkConfig.js';
import {
  EncryptedChannel,
  computePairingCodeProof,
  computeRemoteAuthProof,
  decryptPayload,
  derivePairingAesKey,
  deriveSessionKeys,
  generateEphemeralX25519,
  timingSafeHexEqual,
} from './remoteCrypto.js';
import type { HelperEvent } from './transport.js';

export interface ProbedRemoteHost {
  hostId: string;
  hostname: string;
  platform: RemotePlatform;
  version: string;
  address: string;
  addresses: string[];
  port: number;
  pairingEnabled: boolean;
  workspaces: RemoteWorkspaceSummary[];
}

export interface PairSuccessResult {
  hostId: string;
  hostname: string;
  platform: RemotePlatform;
  clientId: string;
  clientKey: string;
}

export interface RemoteHostCredentials {
  hostId: string;
  address: string;
  port: number;
  clientId: string;
  clientKey: string;
}

export function probeRemoteHost(
  address: string,
  port: number,
  timeoutMs = 4500,
): Promise<ProbedRemoteHost> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, address);
    let settled = false;
    const finish = (err?: Error, res?: ProbedRemoteHost) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    socket.setTimeout(timeoutMs, () => finish(new Error(`Timed out connecting to ${address}:${port}`)));
    socket.on('error', (err) => finish(err));
    socket.once('close', () => finish(new Error('Remote host closed connection')));

    const channel = new EncryptedChannel(socket, (raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'hello') {
        channel.send({ mode: 'probe' });
      } else if (msg.type === 'probe_result') {
        const addresses = Array.isArray(msg.addresses)
          ? msg.addresses.filter((a): a is string => typeof a === 'string')
          : [address];
        finish(undefined, {
          hostId: String(msg.hostId ?? ''),
          hostname: String(msg.hostname ?? address),
          platform: normalizePlatform(String(msg.platform ?? 'unknown')),
          version: String(msg.version ?? 'unknown'),
          address,
          addresses: Array.from(new Set([address, ...addresses])),
          port: typeof msg.port === 'number' && msg.port > 0 ? msg.port : port,
          pairingEnabled: msg.pairingEnabled !== false,
          workspaces: Array.isArray(msg.workspaces)
            ? (msg.workspaces as RemoteWorkspaceSummary[])
            : [],
        });
      }
    });
  });
}

export function pairWithHost(
  address: string,
  port: number,
  pairingCode: string,
  clientName = os.hostname(),
  timeoutMs = 6000,
): Promise<PairSuccessResult> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, address);
    const ephemeral = generateEphemeralX25519();
    let challenge = '';
    let serverPubKey = '';
    let settled = false;

    const finish = (err?: Error, res?: PairSuccessResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    socket.setTimeout(timeoutMs, () => finish(new Error('Pairing timed out')));
    socket.on('error', (err) => finish(err));
    socket.once('close', () => finish(new Error('Remote host closed connection during pairing')));

    const channel = new EncryptedChannel(socket, (raw) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Record<string, unknown>;
      if (msg.type === 'hello') {
        challenge = String(msg.challenge ?? '');
        serverPubKey = String(msg.serverPubKey ?? '');
        if (!/^[0-9a-f]{64}$/.test(challenge) || !serverPubKey) {
          finish(new Error('Invalid remote host hello during pairing'));
          return;
        }
        const codeProof = computePairingCodeProof(
          pairingCode,
          challenge,
          ephemeral.publicKeyBase64,
          serverPubKey,
        );
        channel.send({
          mode: 'pair',
          clientName,
          clientPubKey: ephemeral.publicKeyBase64,
          codeProof,
        });
      } else if (msg.type === 'pair_error') {
        finish(new Error(String(msg.error ?? 'Pairing failed')));
      } else if (msg.type === 'pair_ok' && typeof msg.payload === 'string') {
        try {
          const aesKey = derivePairingAesKey(ephemeral.privateKey, serverPubKey, challenge);
          const decrypted = decryptPayload<{
            clientId: string;
            clientKey: string;
            hostId: string;
            hostname: string;
            platform: string;
          }>(aesKey, 0, msg.payload);
          if (!decrypted.clientId || !decrypted.clientKey || !decrypted.hostId) {
            throw new Error('Incomplete pairing payload');
          }
          finish(undefined, {
            hostId: decrypted.hostId,
            hostname: decrypted.hostname || address,
            platform: normalizePlatform(decrypted.platform || 'unknown'),
            clientId: decrypted.clientId,
            clientKey: decrypted.clientKey,
          });
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  });
}

export function connectRemoteAuthenticated(
  creds: RemoteHostCredentials,
  onMessage: (message: Record<string, unknown>) => void,
  timeoutMs = 5000,
): Promise<{ socket: Socket; channel: EncryptedChannel }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(creds.port, creds.address);
    let challenge = '';
    let clientNonce = '';
    let expectedServerProof = '';
    let authenticated = false;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.setTimeout(timeoutMs, () => fail(new Error(`Timed out connecting to ${creds.address}:${creds.port}`)));
    socket.on('error', (err) => {
      if (!settled) fail(err);
    });
    socket.once('close', () => {
      if (!settled) fail(new Error('Remote host closed connection'));
    });

    const channel = new EncryptedChannel(
      socket,
      (raw) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as Record<string, unknown>;
        if (authenticated) {
          onMessage(msg);
          return;
        }
        if (msg.type === 'hello') {
          challenge = String(msg.challenge ?? '');
          if (!/^[0-9a-f]{64}$/.test(challenge)) {
            fail(new Error('Invalid remote challenge'));
            return;
          }
          clientNonce = randomBytes(32).toString('hex');
          const combined = challenge + clientNonce;
          expectedServerProof = computeRemoteAuthProof(creds.clientKey, 'server', combined);
          const clientProof = computeRemoteAuthProof(creds.clientKey, 'client', combined);
          channel.send({
            mode: 'auth',
            clientId: creds.clientId,
            nonce: clientNonce,
            proof: clientProof,
          });
        } else if (msg.type === 'auth_error') {
          fail(new Error(String(msg.error ?? 'Remote authentication failed')));
        } else if (msg.type === 'auth_ok') {
          const serverProof = String(msg.proof ?? '');
          if (!timingSafeHexEqual(serverProof, expectedServerProof)) {
            fail(new Error('Remote server authentication failed'));
            return;
          }
          const { c2sKey, s2cKey } = deriveSessionKeys(creds.clientKey, challenge, clientNonce);
          channel.enableEncryption(c2sKey, s2cKey);
          authenticated = true;
          settled = true;
          socket.setTimeout(0);
          resolve({ socket, channel });
        }
      },
      256 * 1024 * 1024,
    );
  });
}

async function runSingleRemoteRpc<T>(
  creds: RemoteHostCredentials,
  request: Record<string, unknown>,
  expectedType: string,
  timeoutMs = 6000,
): Promise<T> {
  const reqId = randomBytes(8).toString('hex');
  return new Promise<T>((resolve, reject) => {
    let sockRef: Socket | undefined;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sockRef?.destroy();
      reject(new Error(`Remote request ${String(request.type)} timed out`));
    }, timeoutMs);

    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sockRef?.destroy();
      if (err) reject(err);
      else resolve(val!);
    };

    void connectRemoteAuthenticated(
      creds,
      (msg) => {
        if (msg.reqId && msg.reqId !== reqId) return;
        if (msg.type === 'remote_error') {
          finish(new Error(String(msg.error ?? 'Remote error')));
        } else if (msg.type === expectedType) {
          finish(undefined, msg as unknown as T);
        }
      },
      timeoutMs,
    )
      .then(({ socket, channel }) => {
        sockRef = socket;
        socket.once('close', () => finish(new Error('Remote host closed connection')));
        channel.send({ ...request, reqId });
      })
      .catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

export async function queryRemoteWorkspaces(
  creds: RemoteHostCredentials,
): Promise<RemoteWorkspaceSummary[]> {
  const res = await runSingleRemoteRpc<{ workspaces: RemoteWorkspaceSummary[] }>(
    creds,
    { type: 'list_workspaces' },
    'workspaces',
  );
  return res.workspaces ?? [];
}

export async function openRemoteWorkspaceRpc(
  creds: RemoteHostCredentials,
  workspaceRoot: string,
): Promise<{ workspaceId: string; workspaceRoot: string; name: string }> {
  return runSingleRemoteRpc(
    creds,
    { type: 'open_workspace', workspaceRoot },
    'workspace_opened',
    15_000,
  );
}

export async function stopRemoteWorkspaceRpc(
  creds: RemoteHostCredentials,
  workspaceId: string,
): Promise<{ stopped: boolean; busy?: boolean }> {
  return runSingleRemoteRpc(
    creds,
    { type: 'stop_workspace', workspaceId },
    'workspace_stopped',
    8000,
  );
}

export class RemoteSessionClient {
  private socket?: Socket;
  private channel?: EncryptedChannel;
  private retry?: NodeJS.Timeout;
  private disposed = false;
  private connecting = false;
  private subscribed = false;
  private attached = false;
  private attempts = 0;
  private readonly pendingRpcs = new Map<
    string,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(
    public readonly creds: RemoteHostCredentials,
    public readonly workspaceId: string | undefined,
    public readonly workspaceRoot: string,
    private readonly publish: (event: HelperEvent) => void,
    private readonly onConnectionChange: (connected: boolean, error?: string) => void,
  ) {}

  async initialize(): Promise<void> {
    if (this.disposed || this.connecting || this.socket) return;
    this.connecting = true;
    clearTimeout(this.retry);
    try {
      const { socket, channel } = await connectRemoteAuthenticated(this.creds, (msg) =>
        this.handleMessage(msg),
      );
      if (this.disposed) {
        socket.destroy();
        return;
      }
      this.socket = socket;
      this.channel = channel;
      this.attempts = 0;
      this.attached = false;

      socket.once('close', () => {
        this.socket = undefined;
        this.channel = undefined;
        this.attached = false;
        this.rejectPendingRpcs(new Error('Disconnected from remote Vexil host'));
        if (!this.disposed) {
          this.onConnectionChange(false);
          this.scheduleRetry();
        }
      });

      const attachReqId = randomBytes(6).toString('hex');
      const attachedPromise = this.awaitRpc(attachReqId, 10_000);
      channel.send({
        type: 'attach_workspace',
        reqId: attachReqId,
        workspaceId: this.workspaceId,
        workspaceRoot: this.workspaceRoot,
      });
      await attachedPromise;

      if (this.disposed) {
        socket.destroy();
        return;
      }
      this.attached = true;
      this.onConnectionChange(true);
      channel.send({ type: 'subscribe', enabled: this.subscribed });
    } catch (err) {
      if (this.disposed) return;
      const message = err instanceof Error ? err.message : String(err);
      this.socket?.destroy();
      this.socket = undefined;
      this.channel = undefined;
      this.attached = false;
      this.onConnectionChange(false, message);
      if (this.attempts === 0 || this.attempts === 4) {
        this.publish({
          type: 'toast',
          level: 'warning',
          message: `Remote host connection: ${message}`,
        });
      }
      this.attempts++;
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  subscribe(enabled: boolean): void {
    this.subscribed = enabled;
    if (this.channel && this.attached) {
      this.channel.send({ type: 'subscribe', enabled });
    }
  }

  send(message: WebviewToHostMessage): void {
    if (this.channel && this.socket?.writable && this.attached) {
      this.channel.send(message);
    } else if (message.type !== 'ready') {
      throw new Error('Remote Vexil host is disconnected. Retry after reconnecting.');
    }
  }

  async readRemoteFile(filePath: string): Promise<{ path: string; content: string; truncated: boolean }> {
    if (!this.channel || !this.attached) {
      throw new Error('Remote Vexil host is not connected.');
    }
    const reqId = randomBytes(6).toString('hex');
    const promise = this.awaitRpc(reqId, 8000);
    this.channel.send({ type: 'read_remote_file', reqId, path: filePath });
    const res = await promise;
    return {
      path: String(res.path ?? filePath),
      content: String(res.content ?? ''),
      truncated: Boolean(res.truncated),
    };
  }

  async searchWorkspaceFiles(
    query: string,
  ): Promise<Array<{ relativePath: string; absolutePath: string; basename: string; isImage: boolean }>> {
    if (!this.channel || !this.attached) {
      throw new Error('Remote Vexil host is not connected.');
    }
    const requestId = `rpc-${randomBytes(6).toString('hex')}`;
    const promise = this.awaitRpc(requestId, 10_000);
    this.channel.send({ type: 'search_workspace_files', query, requestId });
    const res = await promise;
    return Array.isArray(res.items)
      ? (res.items as Array<{ relativePath: string; absolutePath: string; basename: string; isImage: boolean }>)
      : [];
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retry);
    this.rejectPendingRpcs(new Error('Remote session disposed'));
    this.socket?.destroy();
    this.socket = undefined;
    this.channel = undefined;
  }

  private awaitRpc(reqId: string, timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(reqId);
        reject(new Error('Remote request timed out'));
      }, timeoutMs);
      this.pendingRpcs.set(reqId, { resolve, reject, timer });
    });
  }

  private rejectPendingRpcs(err: Error): void {
    for (const [id, entry] of this.pendingRpcs) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private scheduleRetry(): void {
    if (this.disposed) return;
    const delay = Math.min(5000, 400 * 2 ** Math.min(4, this.attempts));
    this.retry = setTimeout(() => void this.initialize(), delay);
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const reqId =
      typeof msg.reqId === 'string'
        ? msg.reqId
        : typeof msg.requestId === 'string'
          ? msg.requestId
          : undefined;
    if (reqId && this.pendingRpcs.has(reqId)) {
      const entry = this.pendingRpcs.get(reqId)!;
      this.pendingRpcs.delete(reqId);
      clearTimeout(entry.timer);
      if (msg.type === 'remote_error') {
        entry.reject(new Error(String(msg.error ?? 'Remote error')));
      } else {
        entry.resolve(msg);
      }
      return;
    }

    if (msg.type === 'stopping') {
      this.publish({
        type: 'toast',
        level: 'info',
        message: 'Remote workspace session was stopped.',
      });
      return;
    }
    if (msg.type === 'health' || msg.type === 'workspaces' || msg.type === 'attached') {
      return;
    }
    if (msg.type === 'remote_error') {
      this.publish({
        type: 'toast',
        level: 'error',
        message: String(msg.error ?? 'Remote host error'),
      });
      return;
    }
    this.publish(msg as unknown as HelperEvent);
  }
}
