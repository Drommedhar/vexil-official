import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto';
import type { Socket } from 'node:net';
import { receiveFrames, sendFrame } from './transport.js';
import { normalizePairingCode } from './networkConfig.js';

export interface EphemeralKeyPair {
  publicKeyBase64: string;
  privateKey: KeyObject;
}

export function generateEphemeralX25519(): EphemeralKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return {
    publicKeyBase64: spki.toString('base64'),
    privateKey,
  };
}

export function derivePairingAesKey(
  privateKey: KeyObject,
  peerPublicKeyBase64: string,
  challenge: string,
): Buffer {
  const peerKey = createPublicKey({
    key: Buffer.from(peerPublicKeyBase64, 'base64'),
    type: 'spki',
    format: 'der',
  });
  const shared = diffieHellman({ privateKey, publicKey: peerKey });
  return Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(challenge, 'utf8'), Buffer.from('vexil/2/pair-key', 'utf8'), 32),
  );
}

export function computePairingCodeProof(
  pairingCode: string,
  challenge: string,
  clientPubKey: string,
  serverPubKey: string,
): string {
  const normalized = normalizePairingCode(pairingCode);
  return createHmac('sha256', Buffer.from(normalized, 'utf8'))
    .update(`vexil/2/pair/${challenge}/${clientPubKey}/${serverPubKey}`)
    .digest('hex');
}

export function computeRemoteAuthProof(
  clientKey: string,
  role: 'client' | 'server',
  nonce: string,
): string {
  return createHmac('sha256', clientKey)
    .update(`vexil/2/${role}/${nonce}`)
    .digest('hex');
}

export function timingSafeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function deriveSessionKeys(
  clientKey: string,
  challenge: string,
  clientNonce: string,
): { c2sKey: Buffer; s2cKey: Buffer } {
  const ikm = Buffer.from(clientKey, 'utf8');
  const salt = Buffer.from(`${challenge}:${clientNonce}`, 'utf8');
  const c2sKey = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('vexil/2/session/c2s', 'utf8'), 32),
  );
  const s2cKey = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('vexil/2/session/s2c', 'utf8'), 32),
  );
  return { c2sKey, s2cKey };
}

function makeSeqNonce(seq: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(0x56584c32, 0); // 'VXL2'
  nonce.writeBigUInt64BE(BigInt(seq), 4);
  return nonce;
}

export function encryptPayload(key: Buffer, seq: number, payload: unknown): string {
  const iv = makeSeqNonce(seq);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const aad = Buffer.from(`vexil/2/seq/${seq}`, 'utf8');
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([tag, ciphertext]).toString('base64');
}

export function decryptPayload<T = unknown>(key: Buffer, seq: number, encoded: string): T {
  const raw = Buffer.from(encoded, 'base64');
  if (raw.length < 16) throw new Error('Corrupt encrypted Vexil frame');
  const tag = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const iv = makeSeqNonce(seq);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`vexil/2/seq/${seq}`, 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8')) as T;
}

/** Everything another process needs to continue an encrypted channel on the same socket. */
export interface ChannelState {
  sendKey: string;
  recvKey: string;
  sendSeq: number;
  recvSeq: number;
}

/** File traffic is bursty: several transfer steps and long directory listings may wait at once. */
export const SHARE_QUEUE_BYTES = 256 * 1024 * 1024;

export class EncryptedChannel {
  /** Data that may wait for a slow peer before the connection counts as stalled. */
  maxQueuedBytes?: number;
  private sendKey?: Buffer;
  private recvKey?: Buffer;
  private sendSeq = 0;
  private recvSeq = 0;

  constructor(
    public readonly socket: Socket,
    onMessage: (message: unknown) => void,
    maxFrameBytes = 32 * 1024 * 1024,
    resume?: ChannelState,
  ) {
    if (resume) {
      this.enableEncryption(Buffer.from(resume.sendKey, 'hex'), Buffer.from(resume.recvKey, 'hex'));
      this.sendSeq = resume.sendSeq;
      this.recvSeq = resume.recvSeq;
    }
    receiveFrames(
      socket,
      (line) => {
        if (!line) return;
        const parsed = JSON.parse(line);
        if (this.recvKey) {
          if (!parsed || typeof parsed !== 'object' || typeof parsed.enc !== 'string') {
            throw new Error('Expected encrypted Vexil frame');
          }
          const decrypted = decryptPayload(this.recvKey, this.recvSeq++, parsed.enc);
          onMessage(decrypted);
        } else {
          onMessage(parsed);
        }
      },
      maxFrameBytes,
    );
  }

  /** Stops using the socket so another process can take over. The peer must be waiting for a message. */
  detach(): ChannelState {
    if (!this.sendKey || !this.recvKey) throw new Error('Channel is not encrypted yet');
    this.socket.removeAllListeners('data');
    this.socket.pause();
    return {
      sendKey: this.sendKey.toString('hex'),
      recvKey: this.recvKey.toString('hex'),
      sendSeq: this.sendSeq,
      recvSeq: this.recvSeq,
    };
  }

  enableEncryption(sendKey: Buffer, recvKey: Buffer): void {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendSeq = 0;
    this.recvSeq = 0;
  }

  send(message: unknown): void {
    if (this.socket.destroyed) return;
    if (this.sendKey) {
      const enc = encryptPayload(this.sendKey, this.sendSeq++, message);
      sendFrame(this.socket, { enc }, this.maxQueuedBytes);
    } else {
      sendFrame(this.socket, message, this.maxQueuedBytes);
    }
  }
}
