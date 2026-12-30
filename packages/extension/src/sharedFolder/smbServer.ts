import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import { SHARE_CHUNK_BYTES, type ShareAttr, type ShareEntry } from './hostFs.js';
import { fileTime, NtlmLogin, spnegoOffer } from './ntlm.js';
import { joinPath, parentPath, type RemoteFs } from './remoteFs.js';

/*
 * Minimal SMB 2.1 server (MS-SMB2) on loopback, for Windows workers. Windows 11 24H2 and later map a share
 * on any port without admin rights and, unlike WebDAV, without a file size limit.
 */

const DIALECT = 0x0210;
const SIGNING_REQUIRED = 3;
const LARGE_MTU = 4;
const MAX_FRAME = 16 * 1024 * 1024;
const NO_FILE = 0xffffffffffffffffn;

const STATUS = {
  OK: 0,
  BUFFER_OVERFLOW: 0x80000005,
  NO_MORE_FILES: 0x80000006,
  INVALID_INFO_CLASS: 0xc0000003,
  INFO_LENGTH_MISMATCH: 0xc0000004,
  INVALID_PARAMETER: 0xc000000d,
  NO_SUCH_FILE: 0xc000000f,
  INVALID_DEVICE_REQUEST: 0xc0000010,
  END_OF_FILE: 0xc0000011,
  MORE_PROCESSING_REQUIRED: 0xc0000016,
  ACCESS_DENIED: 0xc0000022,
  NAME_INVALID: 0xc0000033,
  NAME_NOT_FOUND: 0xc0000034,
  NAME_COLLISION: 0xc0000035,
  PATH_NOT_FOUND: 0xc000003a,
  LOCK_NOT_GRANTED: 0xc0000055,
  LOGON_FAILURE: 0xc000006d,
  RANGE_NOT_LOCKED: 0xc000007e,
  DISK_FULL: 0xc000007f,
  FILE_IS_A_DIRECTORY: 0xc00000ba,
  NOT_SUPPORTED: 0xc00000bb,
  BAD_NETWORK_NAME: 0xc00000cc,
  DIRECTORY_NOT_EMPTY: 0xc0000101,
  NOT_A_DIRECTORY: 0xc0000103,
  NOT_SAME_DEVICE: 0xc00000d4,
  FILE_CLOSED: 0xc0000128,
  IO_DEVICE_ERROR: 0xc0000185,
  USER_SESSION_DELETED: 0xc0000203,
  FS_DRIVER_REQUIRED: 0xc000019c,
} as const;

const ERRNO_STATUS: Record<string, number> = {
  ENOENT: STATUS.NAME_NOT_FOUND, EACCES: STATUS.ACCESS_DENIED, EPERM: STATUS.ACCESS_DENIED,
  EROFS: STATUS.ACCESS_DENIED, EEXIST: STATUS.NAME_COLLISION, ENOTEMPTY: STATUS.DIRECTORY_NOT_EMPTY,
  ENOTDIR: STATUS.NOT_A_DIRECTORY, EISDIR: STATUS.FILE_IS_A_DIRECTORY, EINVAL: STATUS.NAME_INVALID,
  ENOSPC: STATUS.DISK_FULL, EXDEV: STATUS.NOT_SAME_DEVICE,
};

class SmbError extends Error {
  constructor(readonly status: number, readonly body?: Buffer) {
    super(`SMB status 0x${status.toString(16)}`);
  }
}

interface SmbShare {
  fs: RemoteFs;
  readOnly: boolean;
}

interface OpenFile {
  share: SmbShare;
  path: string;
  isDir: boolean;
  deleteOnClose: boolean;
  deleted: boolean;
  listing?: { entries: ShareEntry[]; next: number };
}

interface ByteLock {
  file: OpenFile;
  start: bigint;
  end: bigint;
  exclusive: boolean;
}

interface Request {
  command: number;
  body: Buffer;
  /** Body offsets in the protocol count from the start of the header. */
  at: (offset: number, length: number) => Buffer;
  fileId: (offset: number) => bigint;
}

/** Appends little-endian fields. */
class Fields {
  private readonly parts: Buffer[] = [];
  length = 0;
  raw(b: Buffer): this {
    this.parts.push(b);
    this.length += b.length;
    return this;
  }
  u8(v: number): this {
    return this.raw(Buffer.from([v]));
  }
  u16(v: number): this {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16LE(v);
    return this.raw(b);
  }
  u32(v: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v >>> 0);
    return this.raw(b);
  }
  u64(v: bigint | number): this {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(v));
    return this.raw(b);
  }
  zero(n: number): this {
    return this.raw(Buffer.alloc(n));
  }
  done(): Buffer {
    return Buffer.concat(this.parts);
  }
}

/** Characters Windows forbids in names travel in the private use area, as WSL and Cygwin do. */
function toWindowsName(name: string): string {
  return name
    .replace(/[\x01-\x1f"*:<>?|\\]/g, (c) => String.fromCharCode(0xf000 + c.charCodeAt(0)))
    .replace(/[. ]$/, (c) => String.fromCharCode(0xf000 + c.charCodeAt(0)));
}

function fromWindowsPath(raw: string): string {
  if (/[:*?"<>|]/.test(raw)) throw new SmbError(STATUS.NAME_INVALID); // Includes alternate data streams.
  return raw
    .split('\\')
    .filter(Boolean)
    .map((part) => part.replace(/[\uf001-\uf07f]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xf000)))
    .join('/');
}

function patternToRegExp(pattern: string): RegExp {
  const map: Record<string, string> = { '*': '.*', '<': '.*', '?': '.', '>': '.?', '"': '(\\.|$)' };
  const source = pattern.replace(/[\\^$.*+?()[\]{}|<>"]/g, (c) => map[c] ?? `\\${c}`);
  return new RegExp(`^${source}$`, 'iu');
}

function attributes(a: ShareAttr): number {
  if (a.type === 'dir') return 0x10;
  return a.mode & 0o200 ? 0x80 : 0x01;
}

function fileIndex(p: string): Buffer {
  return createHash('sha1').update(p).digest().subarray(0, 8);
}

function times(f: Fields, a: ShareAttr): Fields {
  const written = fileTime(a.mtimeMs);
  return f.u64(written).u64(fileTime(a.atimeMs)).u64(written).u64(fileTime(a.ctimeMs));
}

function sizes(a: ShareAttr): { end: number; allocated: number } {
  const end = a.type === 'dir' ? 0 : a.size;
  return { end, allocated: Math.ceil(end / 4096) * 4096 };
}

/** Serves any number of shares: Windows allows only one port and one user per server name. */
export class SmbServer {
  private server?: Server;
  private port?: Promise<number>;
  readonly sockets = new Set<Socket>();
  readonly user = 'vexil';
  readonly password = randomBytes(18).toString('base64url');
  readonly guid = randomBytes(16);
  readonly locks: ByteLock[] = [];
  /** By lower-case name. */
  readonly shares = new Map<string, SmbShare>();

  /** Port on 127.0.0.1, the only loopback address that the Windows SMB client reaches. */
  listen(): Promise<number> {
    this.port ??= this.start();
    return this.port;
  }

  private async start(): Promise<number> {
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      new SmbConnection(this, socket);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    return (server.address() as AddressInfo).port;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server?.close();
  }
}

class SmbConnection {
  private login?: NtlmLogin;
  private sessionKey?: Buffer;
  private readonly sessionId = randomBytes(8).readBigUInt64LE() & 0x7fffffffffffffffn | 1n;
  private readonly trees = new Map<number, SmbShare | 'pipe'>();
  private readonly files = new Map<bigint, OpenFile>();
  private nextFile = 1n;
  private nextTree = 1;

  constructor(private readonly srv: SmbServer, private readonly socket: Socket) {
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => {
      for (const file of this.files.values()) this.unlock(file);
    });
    let chunks: Buffer[] = [];
    let buffered = 0;
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      buffered += chunk.length;
      while (buffered >= 4) {
        if (chunks[0]!.length < 4) chunks = [Buffer.concat(chunks)];
        const need = 4 + (chunks[0]!.readUInt32BE(0) & 0xffffff);
        if (need > MAX_FRAME) {
          socket.destroy();
          return;
        }
        if (buffered < need) return;
        const all = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        const frame = all.subarray(4, need);
        chunks = all.length > need ? [all.subarray(need)] : [];
        buffered -= need;
        this.receive(frame).catch(() => socket.destroy());
      }
    });
  }

  private async receive(frame: Buffer): Promise<void> {
    if (frame.length >= 4 && frame.readUInt32BE(0) === 0xff534d42) {
      // SMB 1 negotiation that also offers SMB 2: continue with SMB 2.
      this.send([this.header(0, STATUS.OK, 0n, 1, 0), this.negotiateBody(0x02ff)]);
      return;
    }
    const replies: Array<{ head: Buffer; body: Buffer; sign: boolean }> = [];
    let related: { fileId: bigint; treeId: number; failed?: number } | undefined;

    for (let start = 0; ; ) {
      if (frame.length - start < 66 || frame.readUInt32BE(start) !== 0xfe534d42) throw new Error('Bad frame');
      const next = frame.readUInt32LE(start + 20);
      const msg = frame.subarray(start, next ? start + next : undefined);
      const command = msg.readUInt16LE(12);
      const flags = msg.readUInt32LE(16);
      const isRelated = Boolean(flags & 4);
      const treeId = isRelated && related ? related.treeId : msg.readUInt32LE(36);
      if (!isRelated || !related) related = { fileId: NO_FILE, treeId };
      const chain = related;

      if (command !== 12) { // CANCEL has no reply, and nothing here waits long enough to cancel.
        let status: number = STATUS.OK;
        let body: Buffer;
        let replyTree = treeId;
        try {
          this.checkAccess(command, msg, flags, treeId);
          if (isRelated && chain.failed !== undefined) throw new SmbError(chain.failed);
          const base = msg.subarray(64);
          const req: Request = {
            command,
            body: base,
            at: (offset, length) => {
              if (length === 0) return Buffer.alloc(0);
              if (offset + length > msg.length) throw new SmbError(STATUS.INVALID_PARAMETER);
              return msg.subarray(offset, offset + length);
            },
            fileId: (offset) => {
              const id = base.readBigUInt64LE(offset);
              return id === NO_FILE ? chain.fileId : id;
            },
          };
          const res = await this.dispatch(req, treeId);
          body = res.body;
          status = res.status ?? STATUS.OK;
          if (res.fileId !== undefined) chain.fileId = res.fileId;
          if (res.treeId !== undefined) replyTree = chain.treeId = res.treeId;
        } catch (err) {
          status = this.statusOf(err);
          if (command === 5) chain.failed = status;
          body = (err instanceof SmbError && err.body) || Buffer.from([9, 0, 0, 0, 0, 0, 0, 0, 0]);
        }
        const credits = Math.min(512, Math.max(1, msg.readUInt16LE(14)));
        replies.push({
          head: this.header(command, status, msg.readBigUInt64LE(24), credits, replyTree, isRelated),
          body,
          sign: Boolean(this.sessionKey) && command !== 0,
        });
      }
      if (!next) break;
      start += next;
    }
    if (replies.length === 0) return;

    const out: Buffer[] = [];
    replies.forEach(({ head, body, sign }, i) => {
      const parts = [head, body];
      if (i < replies.length - 1) {
        const pad = (8 - ((64 + body.length) % 8)) % 8;
        parts.push(Buffer.alloc(pad));
        head.writeUInt32LE(64 + body.length + pad, 20);
      }
      if (sign) this.sign(parts);
      out.push(...parts);
    });
    this.send(out);
  }

  private statusOf(err: unknown): number {
    if (err instanceof SmbError) return err.status;
    if (err instanceof RangeError) return STATUS.INVALID_PARAMETER;
    return ERRNO_STATUS[(err as NodeJS.ErrnoException).code ?? ''] ?? STATUS.IO_DEVICE_ERROR;
  }

  /** Everything but signing in needs a signed request of the signed-in session. */
  private checkAccess(command: number, msg: Buffer, flags: number, treeId: number): void {
    if (command === 0 || command === 1) return;
    if (!this.sessionKey) throw new SmbError(STATUS.USER_SESSION_DELETED);
    const copy = Buffer.from(msg);
    const given = Buffer.from(copy.subarray(48, 64));
    copy.fill(0, 48, 64);
    const expected = createHmac('sha256', this.sessionKey).update(copy).digest().subarray(0, 16);
    if (!(flags & 8) || !timingSafeEqual(given, expected)) throw new SmbError(STATUS.ACCESS_DENIED);
    if (![2, 3, 13].includes(command) && !this.trees.has(treeId)) {
      throw new SmbError(STATUS.BAD_NETWORK_NAME);
    }
  }

  private header(
    command: number, status: number, messageId: bigint, credits: number, treeId: number, related = false,
  ): Buffer {
    const h = Buffer.alloc(64);
    h.writeUInt32BE(0xfe534d42);
    h.writeUInt16LE(64, 4);
    h.writeUInt16LE(1, 6);
    h.writeUInt32LE(status, 8);
    h.writeUInt16LE(command, 12);
    h.writeUInt16LE(credits, 14);
    h.writeUInt32LE(related ? 5 : 1, 16);
    h.writeBigUInt64LE(messageId, 24);
    h.writeUInt32LE(treeId, 36);
    if (command !== 0) h.writeBigUInt64LE(this.sessionId, 40);
    return h;
  }

  private sign(parts: Buffer[]): void {
    const head = parts[0]!;
    head.writeUInt32LE((head.readUInt32LE(16) | 8) >>> 0, 16);
    const mac = createHmac('sha256', this.sessionKey!);
    for (const p of parts) mac.update(p);
    mac.digest().copy(head, 48, 0, 16);
  }

  private send(parts: Buffer[]): void {
    if (this.socket.destroyed) return;
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(parts.reduce((n, p) => n + p.length, 0));
    this.socket.write(Buffer.concat([len, ...parts]));
  }

  private negotiateBody(dialect: number): Buffer {
    const offer = spnegoOffer();
    return new Fields()
      .u16(65).u16(SIGNING_REQUIRED).u16(dialect).u16(0).raw(this.srv.guid).u32(LARGE_MTU)
      .u32(SHARE_CHUNK_BYTES).u32(SHARE_CHUNK_BYTES).u32(SHARE_CHUNK_BYTES)
      .u64(fileTime(Date.now())).u64(0).u16(128).u16(offer.length).u32(0).raw(offer)
      .done();
  }

  private async dispatch(
    req: Request, treeId: number,
  ): Promise<{ body: Buffer; status?: number; fileId?: bigint; treeId?: number }> {
    const { body } = req;
    const empty = { body: new Fields().u16(4).u16(0).done() };
    switch (req.command) {
      case 0: { // NEGOTIATE
        const dialects = Array.from({ length: body.readUInt16LE(2) }, (_, i) => body.readUInt16LE(36 + i * 2));
        if (!dialects.includes(DIALECT)) throw new SmbError(STATUS.NOT_SUPPORTED);
        return { body: this.negotiateBody(DIALECT) };
      }
      case 1: { // SESSION_SETUP
        if (this.sessionKey) throw new SmbError(STATUS.ACCESS_DENIED);
        const blob = req.at(body.readUInt16LE(12), body.readUInt16LE(14));
        this.login ??= new NtlmLogin(this.srv.user, this.srv.password);
        const step = this.login.step(blob);
        if (!step) {
          this.login = undefined;
          throw new SmbError(STATUS.LOGON_FAILURE);
        }
        if (step.sessionKey) this.sessionKey = step.sessionKey;
        return {
          status: step.sessionKey ? STATUS.OK : STATUS.MORE_PROCESSING_REQUIRED,
          body: new Fields().u16(9).u16(0).u16(72).u16(step.reply.length).raw(step.reply).done(),
        };
      }
      case 2: // LOGOFF
        return empty;
      case 3: { // TREE_CONNECT
        const name = req.at(body.readUInt16LE(4), body.readUInt16LE(6)).toString('utf16le').split('\\').pop()!;
        const tree = name.toUpperCase() === 'IPC$' ? 'pipe' : this.srv.shares.get(name.toLowerCase());
        if (!tree) throw new SmbError(STATUS.BAD_NETWORK_NAME);
        const id = this.nextTree++;
        this.trees.set(id, tree);
        const isDisk = tree !== 'pipe';
        const access = isDisk && tree.readOnly ? 0x001200a9 : 0x001f01ff;
        return {
          treeId: id,
          body: new Fields().u16(16).u8(isDisk ? 1 : 2).u8(0).u32(isDisk ? 0x30 : 0).u32(0).u32(access).done(),
        };
      }
      case 4: // TREE_DISCONNECT
        this.trees.delete(treeId);
        return empty;
      case 5: { // CREATE
        const share = this.trees.get(treeId);
        if (!share || share === 'pipe') throw new SmbError(STATUS.NAME_NOT_FOUND);
        return this.create(req, share);
      }
      case 6: { // CLOSE
        const id = req.fileId(8);
        const file = this.file(id);
        const wantsAttr = Boolean(body.readUInt16LE(2) & 1);
        this.files.delete(id);
        this.unlock(file);
        const attr = wantsAttr && !file.deleted ? await this.stat(file).catch(() => undefined) : undefined;
        if (file.deleteOnClose && !file.deleted) await this.remove(file);
        const f = new Fields().u16(60).u16(attr ? 1 : 0).u32(0);
        if (!attr) return { body: f.zero(52).done() };
        const { end, allocated } = sizes(attr);
        return { body: times(f, attr).u64(allocated).u64(end).u32(attributes(attr)).done() };
      }
      case 7: // FLUSH: writes are already on the host.
        this.file(req.fileId(8));
        return empty;
      case 8: { // READ
        const file = this.file(req.fileId(16));
        if (file.isDir) throw new SmbError(STATUS.INVALID_DEVICE_REQUEST);
        const length = Math.min(body.readUInt32LE(4), SHARE_CHUNK_BYTES);
        const data = await file.share.fs.read(file.path, Number(body.readBigUInt64LE(8)), length, true);
        if (data.length === 0 && length > 0) throw new SmbError(STATUS.END_OF_FILE);
        return { body: new Fields().u16(17).u8(80).u8(0).u32(data.length).u32(0).u32(0).raw(data).done() };
      }
      case 9: { // WRITE
        const file = this.file(req.fileId(16));
        const data = req.at(body.readUInt16LE(2), body.readUInt32LE(4));
        const rawOffset = body.readBigUInt64LE(8);
        const offset = rawOffset === NO_FILE ? (await this.stat(file)).size : Number(rawOffset);
        for (let i = 0; i < data.length; i += SHARE_CHUNK_BYTES) {
          await file.share.fs.write(file.path, offset + i, data.subarray(i, i + SHARE_CHUNK_BYTES), true);
        }
        return { body: new Fields().u16(17).u16(0).u32(data.length).u32(0).u32(0).done() };
      }
      case 10:
        this.lock(req);
        return empty;
      case 11:
        return this.ioctl(req);
      case 13: // ECHO
        return empty;
      case 14:
        return this.queryDirectory(req);
      case 16:
        return this.queryInfo(req);
      case 17:
        await this.setInfo(req);
        return { body: new Fields().u16(2).done() };
      default: // Includes change notifications; programs then poll.
        throw new SmbError(STATUS.NOT_SUPPORTED);
    }
  }

  private file(id: bigint): OpenFile {
    const file = this.files.get(id);
    if (!file) throw new SmbError(STATUS.FILE_CLOSED);
    return file;
  }

  private stat(file: OpenFile): Promise<ShareAttr> {
    return file.share.fs.lstat(file.path, true);
  }

  private async create(req: Request, share: SmbShare): Promise<{ body: Buffer; fileId: bigint }> {
    const { body } = req;
    const path = fromWindowsPath(req.at(body.readUInt16LE(44), body.readUInt16LE(46)).toString('utf16le'));
    const wanted = body.readUInt32LE(24);
    const disposition = body.readUInt32LE(36);
    const options = body.readUInt32LE(40);
    const { fs } = share;
    // Write, append, delete, change attributes, GENERIC_WRITE and GENERIC_ALL.
    if (share.readOnly && wanted & 0x50010156) throw new SmbError(STATUS.ACCESS_DENIED);

    let attr = await fs.lstat(path, true).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    let action = 1; // Opened
    if (attr) {
      if (disposition === 2) throw new SmbError(STATUS.NAME_COLLISION);
      if (attr.type === 'dir' && options & 0x40) throw new SmbError(STATUS.FILE_IS_A_DIRECTORY);
      if (attr.type !== 'dir' && options & 0x01) throw new SmbError(STATUS.NOT_A_DIRECTORY);
      if ([0, 4, 5].includes(disposition)) {
        if (attr.type === 'dir') throw new SmbError(STATUS.INVALID_PARAMETER);
        attr = await fs.create(path, { size: 0, follow: true });
        action = 3; // Overwritten
      }
    } else {
      const parentExists = await fs.lstat(parentPath(path), true).then((a) => a.type === 'dir', () => false);
      if (!parentExists) throw new SmbError(STATUS.PATH_NOT_FOUND);
      if (disposition === 1 || disposition === 4) throw new SmbError(STATUS.NAME_NOT_FOUND);
      attr = options & 0x01 ? await fs.mkdir(path) : await fs.create(path, { exclusive: true });
      action = 2; // Created
    }
    const id = this.nextFile++;
    this.files.set(id, {
      share, path, isDir: attr.type === 'dir', deleteOnClose: Boolean(options & 0x1000), deleted: false,
    });
    const { end, allocated } = sizes(attr);
    const f = times(new Fields().u16(89).u8(0).u8(0).u32(action), attr)
      .u64(allocated).u64(end).u32(attributes(attr)).u32(0).u64(id).u64(id).u32(0).u32(0);
    return { fileId: id, body: f.done() };
  }

  private async remove(file: OpenFile): Promise<void> {
    await file.share.fs.remove(file.path);
    file.deleted = true;
  }

  private unlock(file: OpenFile): void {
    const { locks } = this.srv;
    for (let i = locks.length - 1; i >= 0; i--) if (locks[i]!.file === file) locks.splice(i, 1);
  }

  private lock(req: Request): void {
    const file = this.file(req.fileId(8));
    const { locks } = this.srv;
    for (let i = 0; i < req.body.readUInt16LE(2); i++) {
      const at = 24 + i * 24;
      const start = req.body.readBigUInt64LE(at);
      const end = start + req.body.readBigUInt64LE(at + 8);
      const flags = req.body.readUInt32LE(at + 16);
      if (flags & 4) {
        const held = locks.findIndex((l) => l.file === file && l.start === start && l.end === end);
        if (held < 0) throw new SmbError(STATUS.RANGE_NOT_LOCKED);
        locks.splice(held, 1);
        continue;
      }
      const exclusive = Boolean(flags & 2);
      const sameFile = (l: ByteLock) => l.file.share === file.share && l.file.path === file.path;
      if (locks.some((l) => sameFile(l) && l.start < end && start < l.end && (exclusive || l.exclusive))) {
        throw new SmbError(STATUS.LOCK_NOT_GRANTED);
      }
      locks.push({ file, start, end, exclusive });
    }
  }

  private ioctl(req: Request): { body: Buffer } {
    const code = req.body.readUInt32LE(4);
    if (code === 0x00060194) throw new SmbError(STATUS.FS_DRIVER_REQUIRED); // DFS
    if (code !== 0x00140204) throw new SmbError(STATUS.INVALID_DEVICE_REQUEST);
    // The client checks that nobody tampered with the negotiation.
    const info = new Fields().u32(LARGE_MTU).raw(this.srv.guid).u16(SIGNING_REQUIRED).u16(DIALECT).done();
    return {
      body: new Fields().u16(49).u16(0).u32(code).raw(req.body.subarray(8, 24))
        .u32(112).u32(0).u32(112).u32(info.length).u32(0).u32(0).raw(info).done(),
    };
  }

  private async queryDirectory(req: Request): Promise<{ body: Buffer }> {
    const { body } = req;
    const infoClass = body.readUInt8(2);
    const flags = body.readUInt8(3);
    const dir = this.file(req.fileId(8));
    if (!dir.isDir) throw new SmbError(STATUS.INVALID_PARAMETER);
    const pattern = req.at(body.readUInt16LE(24), body.readUInt16LE(26)).toString('utf16le');
    const maxBytes = Math.min(body.readUInt32LE(28), SHARE_CHUNK_BYTES);
    const first = !dir.listing || Boolean(flags & 0x11);
    if (first) dir.listing = { entries: await this.findEntries(dir, pattern), next: 0 };
    const listing = dir.listing!;

    const chunks: Buffer[] = [];
    let used = 0;
    while (listing.next < listing.entries.length) {
      const entry = this.directoryEntry(infoClass, dir.path, listing.entries[listing.next]!);
      const pad = (8 - (used % 8)) % 8;
      if (used + pad + entry.length > maxBytes) {
        if (chunks.length === 0) throw new SmbError(STATUS.INFO_LENGTH_MISMATCH);
        break;
      }
      if (chunks.length > 0) {
        const previous = chunks[chunks.length - 1]!;
        previous.writeUInt32LE(previous.length + pad, 0);
        chunks[chunks.length - 1] = Buffer.concat([previous, Buffer.alloc(pad)]);
        used += pad;
      }
      chunks.push(entry);
      used += entry.length;
      listing.next++;
      if (flags & 2) break;
    }
    if (chunks.length === 0) throw new SmbError(first ? STATUS.NO_SUCH_FILE : STATUS.NO_MORE_FILES);
    return this.output(Buffer.concat(chunks));
  }

  private async findEntries(dir: OpenFile, pattern: string): Promise<ShareEntry[]> {
    if (pattern && !/[*?<>"]/.test(pattern)) {
      // By name, so linked directories that listings leave out are found as well.
      const name = fromWindowsPath(pattern);
      const attr = await dir.share.fs.lstat(joinPath(dir.path, name), true).catch(() => undefined);
      return attr ? [{ name, attr }] : [];
    }
    const self = await this.stat(dir);
    const all = [{ name: '.', attr: self }, { name: '..', attr: self }, ...(await dir.share.fs.list(dir.path, true))];
    const matches = patternToRegExp(pattern || '*');
    return all.filter((e) => matches.test(toWindowsName(e.name)));
  }

  private directoryEntry(infoClass: number, dir: string, { name, attr }: ShareEntry): Buffer {
    const isDot = name === '.' || name === '..';
    const encoded = Buffer.from(isDot ? name : toWindowsName(name), 'utf16le');
    if (infoClass === 12) return new Fields().u32(0).u32(0).u32(encoded.length).raw(encoded).done();
    const { end, allocated } = sizes(attr);
    const f = times(new Fields().u32(0).u32(0), attr).u64(end).u64(allocated).u32(attributes(attr)).u32(encoded.length);
    const index = fileIndex(isDot ? dir : joinPath(dir, name));
    switch (infoClass) {
      case 1: break;
      case 2: f.u32(0); break;
      case 3: f.u32(0).zero(26); break;
      case 37: f.u32(0).zero(26).u16(0).raw(index); break;
      case 38: f.u32(0).u32(0).raw(index); break;
      default: throw new SmbError(STATUS.INVALID_INFO_CLASS);
    }
    return f.raw(encoded).done();
  }

  private output(data: Buffer, maxBytes = Number.POSITIVE_INFINITY): { body: Buffer; status?: number } {
    const fits = data.length <= maxBytes;
    const sent = fits ? data : data.subarray(0, maxBytes);
    return {
      status: fits ? STATUS.OK : STATUS.BUFFER_OVERFLOW,
      body: new Fields().u16(9).u16(72).u32(sent.length).raw(sent).done(),
    };
  }

  private async queryInfo(req: Request): Promise<{ body: Buffer; status?: number }> {
    const { body } = req;
    const type = body.readUInt8(2);
    const infoClass = body.readUInt8(3);
    const maxBytes = body.readUInt32LE(4);
    const file = this.file(req.fileId(24));
    if (type === 2) return this.output(await this.volumeInfo(infoClass, file.share.fs), maxBytes);
    if (type === 3) {
      // An empty descriptor without access list: this server's own rules decide.
      return this.output(new Fields().u8(1).u8(0).u16(0x8004).zero(16).done(), maxBytes);
    }
    if (type !== 1) throw new SmbError(STATUS.INVALID_PARAMETER);

    const attr = await this.stat(file);
    const { end, allocated } = sizes(attr);
    const index = fileIndex(file.path);
    const name = Buffer.from(`\\${file.path.split('/').map(toWindowsName).join('\\')}`, 'utf16le');
    const basic = (f: Fields) => times(f, attr).u32(attributes(attr)).u32(0);
    const standard = (f: Fields) =>
      f.u64(allocated).u64(end).u32(attr.nlink).u8(file.deleteOnClose ? 1 : 0).u8(file.isDir ? 1 : 0).u16(0);
    const f = new Fields();
    switch (infoClass) {
      case 4: basic(f); break;
      case 5: standard(f); break;
      case 6: f.raw(index); break;
      case 7: case 16: case 17: f.u32(0); break;
      case 8: f.u32(file.share.readOnly ? 0x001200a9 : 0x001f01ff); break;
      case 14: f.u64(0); break;
      case 18:
        standard(basic(f)).raw(index).u32(0).u32(0x001f01ff).u64(0).u32(0).u32(0).u32(name.length).raw(name);
        break;
      case 22: {
        const stream = Buffer.from('::$DATA', 'utf16le');
        if (!file.isDir) f.u32(0).u32(stream.length).u64(end).u64(allocated).raw(stream);
        break;
      }
      case 34: times(f, attr).u64(allocated).u64(end).u32(attributes(attr)).u32(0); break;
      case 35: f.u32(attributes(attr)).u32(0); break;
      case 48: f.u32(name.length - 2).raw(name.subarray(2)); break;
      case 59: f.u64(0x56584c).raw(index).zero(8); break;
      default: throw new SmbError(STATUS.INVALID_INFO_CLASS);
    }
    return this.output(f.done(), maxBytes);
  }

  private async volumeInfo(infoClass: number, fs: RemoteFs): Promise<Buffer> {
    const f = new Fields();
    const units = async () => {
      const st = await fs.statfs();
      return { total: Math.floor(st.total / 4096), free: Math.floor(st.free / 4096) };
    };
    switch (infoClass) {
      case 1: {
        const label = Buffer.from('Vexil', 'utf16le');
        return f.u64(0).u32(0x56584c).u32(label.length).u8(0).u8(0).raw(label).done();
      }
      case 3: {
        const { total, free } = await units();
        return f.u64(total).u64(free).u32(8).u32(512).done();
      }
      case 4: return f.u32(7).u32(0x10).done();
      case 5: {
        const name = Buffer.from('NTFS', 'utf16le');
        return f.u32(0x06).u32(255).u32(name.length).raw(name).done();
      }
      case 7: {
        const { total, free } = await units();
        return f.u64(total).u64(free).u64(free).u32(8).u32(512).done();
      }
      case 11: return f.u32(512).u32(4096).u32(4096).u32(4096).u32(0).u32(0).u32(0).done();
      default: throw new SmbError(STATUS.INVALID_INFO_CLASS);
    }
  }

  private async setInfo(req: Request): Promise<void> {
    const { body } = req;
    const type = body.readUInt8(2);
    const infoClass = body.readUInt8(3);
    const data = req.at(body.readUInt16LE(8), body.readUInt32LE(4));
    const file = this.file(req.fileId(16));
    const { fs } = file.share;
    if (type === 3) return; // Access lists do not apply here.
    if (type !== 1) throw new SmbError(STATUS.NOT_SUPPORTED);
    switch (infoClass) {
      case 4: { // Times and attributes; 0 and -1 mean unchanged.
        const time = (at: number) => {
          const v = data.readBigInt64LE(at);
          return v > 0n ? Number(v / 10n) / 1000 - 11644473600000 : undefined;
        };
        const wanted = data.readUInt32LE(32);
        const change: { atimeMs?: number; mtimeMs?: number; mode?: number } = {
          atimeMs: time(8), mtimeMs: time(16),
        };
        if (wanted && !file.isDir) {
          const { mode } = await this.stat(file);
          const next = wanted & 1 ? mode & ~0o222 : mode & 0o200 ? mode : mode | 0o200;
          if (next !== mode) change.mode = next;
        }
        if (Object.values(change).some((v) => v !== undefined)) await fs.setattr(file.path, change, true);
        return;
      }
      case 10: case 65: case 11: { // Rename, link
        const target = fromWindowsPath(data.subarray(20, 20 + data.readUInt32LE(16)).toString('utf16le'));
        const replace = Boolean(data.readUInt8(0) & 1);
        const sameFile = target.toLowerCase() === file.path.toLowerCase();
        const existing = sameFile ? undefined : await fs.lstat(target).catch(() => undefined);
        if (existing && !replace) throw new SmbError(STATUS.NAME_COLLISION);
        if (existing?.type === 'dir') throw new SmbError(STATUS.ACCESS_DENIED);
        if (infoClass === 11) {
          if (existing) await fs.remove(target);
          await fs.link(file.path, target);
          return;
        }
        const from = file.path;
        await fs.rename(from, target);
        for (const open of this.files.values()) {
          if (open.share !== file.share) continue;
          if (open.path === from || open.path.startsWith(`${from}/`)) open.path = target + open.path.slice(from.length);
        }
        return;
      }
      case 13: case 64: // Delete now, so that a refusal reaches the program.
        if (data.readUInt8(0) & 1 && !file.deleted) await this.remove(file);
        return;
      case 14: case 16: case 19:
        return;
      case 20:
        await fs.setattr(file.path, { size: Number(data.readBigUInt64LE(0)) }, true);
        return;
      default:
        throw new SmbError(STATUS.NOT_SUPPORTED);
    }
  }
}
