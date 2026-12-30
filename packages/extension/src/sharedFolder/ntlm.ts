import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * Server side of NTLMv2 (MS-NLMP) in SPNEGO, the only sign-in that Windows offers for a share with its
 * own user name and password. The credentials are random and live as long as the share.
 */

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1');
const KEY_EXCHANGE = 0x40000000;
const NTLM_OID = Buffer.from('060a2b06010401823702020a', 'hex');
const SPNEGO_OID = Buffer.from('06062b0601050502', 'hex');

/** MD4 (RFC 1320); OpenSSL 3 no longer provides it, but NTLM is defined on top of it. */
export function md4(input: Buffer): Buffer {
  const padded = Buffer.alloc((((input.length + 8) >> 6) + 1) * 64);
  input.copy(padded);
  padded[input.length] = 0x80;
  padded.writeUInt32LE((input.length * 8) >>> 0, padded.length - 8);
  const state = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  const rounds = [
    { add: 0, shifts: [3, 7, 11, 19], order: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] },
    { add: 0x5a827999, shifts: [3, 5, 9, 13], order: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15] },
    { add: 0x6ed9eba1, shifts: [3, 9, 11, 15], order: [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15] },
  ];
  for (let block = 0; block < padded.length; block += 64) {
    let [a, b, c, d] = state as [number, number, number, number];
    rounds.forEach(({ add, shifts, order }, round) => {
      order.forEach((word, i) => {
        const mix =
          round === 0 ? (b & c) | (~b & d) : round === 1 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
        const sum = (a + mix + padded.readUInt32LE(block + word * 4) + add) | 0;
        const s = shifts[i % 4]!;
        [a, b, c, d] = [d, (sum << s) | (sum >>> (32 - s)), b, c];
      });
    });
    [a, b, c, d].forEach((v, i) => { state[i] = (state[i]! + v) | 0; });
  }
  const out = Buffer.alloc(16);
  state.forEach((v, i) => out.writeInt32LE(v, i * 4));
  return out;
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Uint8Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  let i = 0;
  let j = 0;
  return Buffer.from(data.map((byte) => {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    return byte ^ s[(s[i]! + s[j]!) & 255]!;
  }));
}

function hmacMd5(key: Buffer, ...data: Buffer[]): Buffer {
  const h = createHmac('md5', key);
  for (const d of data) h.update(d);
  return h.digest();
}

function der(tag: number, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content);
  const len = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...len]), body]);
}

/** Offers NTLM as the only mechanism. */
export function spnegoOffer(): Buffer {
  return der(0x60, SPNEGO_OID, der(0xa0, der(0x30, der(0xa0, der(0x30, NTLM_OID)))));
}

const SPNEGO_ACCEPTED = der(0xa1, der(0x30, der(0xa0, Buffer.from([0x0a, 1, 0]))));

function spnegoContinue(token: Buffer): Buffer {
  return der(
    0xa1,
    der(0x30, der(0xa0, Buffer.from([0x0a, 1, 1])), der(0xa1, NTLM_OID), der(0xa2, der(0x04, token))),
  );
}

export function fileTime(ms: number): bigint {
  return (BigInt(Math.max(0, Math.round(ms))) + 11644473600000n) * 10000n;
}

/** One sign-in attempt. */
export class NtlmLogin {
  private readonly challenge = randomBytes(8);

  constructor(private readonly user: string, private readonly password: string) {}

  /** Returns the reply, and the session key once the client proved that it knows the password. */
  step(securityBlob: Buffer): { reply: Buffer; sessionKey?: Buffer } | undefined {
    const start = securityBlob.indexOf(SIGNATURE);
    if (start < 0) return undefined;
    const msg = securityBlob.subarray(start);
    const type = msg.readUInt32LE(8);
    if (type === 1) return { reply: spnegoContinue(this.challengeMessage(msg.readUInt32LE(12))) };
    if (type !== 3) return undefined;
    const sessionKey = this.verify(msg);
    return sessionKey && { reply: SPNEGO_ACCEPTED, sessionKey };
  }

  private challengeMessage(clientFlags: number): Buffer {
    const name = Buffer.from('VEXIL', 'utf16le');
    const av = (id: number, value: Buffer) => {
      const head = Buffer.alloc(4);
      head.writeUInt16LE(id);
      head.writeUInt16LE(value.length, 2);
      return Buffer.concat([head, value]);
    };
    const time = Buffer.alloc(8);
    time.writeBigUInt64LE(fileTime(Date.now()));
    const info = Buffer.concat([av(2, name), av(1, name), av(4, name), av(3, name), av(7, time), av(0, Buffer.alloc(0))]);
    const head = Buffer.alloc(56);
    SIGNATURE.copy(head);
    head.writeUInt32LE(2, 8);
    head.writeUInt16LE(name.length, 12);
    head.writeUInt16LE(name.length, 14);
    head.writeUInt32LE(56, 16);
    const optional = KEY_EXCHANGE | 0x20000000 | 0x80000000 | 0x10;
    head.writeUInt32LE(((clientFlags & optional) | 0x02000000 | 0x00800000 | 0x00080000 | 0x00020000 | 0x8000 | 0x200 | 5) >>> 0, 20);
    this.challenge.copy(head, 24);
    head.writeUInt16LE(info.length, 40);
    head.writeUInt16LE(info.length, 42);
    head.writeUInt32LE(56 + name.length, 44);
    head.set([10, 0, 0x5d, 0x58, 0, 0, 0, 15], 48);
    return Buffer.concat([head, name, info]);
  }

  private verify(msg: Buffer): Buffer | undefined {
    const field = (at: number) => {
      const offset = msg.readUInt32LE(at + 4);
      return msg.subarray(offset, offset + msg.readUInt16LE(at));
    };
    const response = field(20);
    const user = field(36).toString('utf16le');
    if (response.length < 24 || user.toLowerCase() !== this.user.toLowerCase()) return undefined;
    const key = hmacMd5(
      md4(Buffer.from(this.password, 'utf16le')),
      Buffer.from(user.toUpperCase(), 'utf16le'),
      field(28),
    );
    const proof = response.subarray(0, 16);
    if (!timingSafeEqual(proof, hmacMd5(key, this.challenge, response.subarray(16)))) return undefined;
    const baseKey = hmacMd5(key, proof);
    return msg.readUInt32LE(60) & KEY_EXCHANGE ? rc4(baseKey, field(52)) : baseKey;
  }
}
