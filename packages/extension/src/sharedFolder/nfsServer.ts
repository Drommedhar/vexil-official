import { randomBytes } from 'node:crypto';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import type { ShareAttr, ShareEntry } from './hostFs.js';
import { joinPath, parentPath, type RemoteFs } from './remoteFs.js';

/*
 * Minimal NFSv3 server (RFC 1813) on loopback, for macOS workers. Unlike WebDAV, macOS mounts it without
 * `noexec` and with real modes and symlinks, so scripts, package managers and git work in the folder.
 */

const PROGRAM_NFS = 100003;
const PROGRAM_MOUNT = 100005;
const MAX_IO = 256 * 1024;
const MAX_RECORD = 4 * 1024 * 1024;

const NFS_ERRORS: Record<string, number> = {
  EPERM: 1, ENOENT: 2, EIO: 5, EACCES: 13, EEXIST: 17, EXDEV: 18, ENOTDIR: 20, EISDIR: 21, EINVAL: 22,
  EFBIG: 27, ENOSPC: 28, EROFS: 30, EMLINK: 31, ENAMETOOLONG: 63, ENOTEMPTY: 66, ELOOP: 13,
  ESTALE: 70, ENOSYS: 10004,
};

class XdrReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}
  u32(): number {
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  u64(): number {
    const v = this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return Number(v);
  }
  fixed(len: number): Buffer {
    if (this.pos + len > this.buf.length) throw new RangeError('Truncated NFS request');
    const v = this.buf.subarray(this.pos, this.pos + len);
    this.pos += (len + 3) & ~3;
    return v;
  }
  opaque(): Buffer {
    return this.fixed(this.u32());
  }
  str(): string {
    return this.opaque().toString('utf8');
  }
}

class XdrWriter {
  private readonly parts: Buffer[] = [];
  length = 0;
  private push(b: Buffer): this {
    this.parts.push(b);
    this.length += b.length;
    return this;
  }
  u32(v: number): this {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(v >>> 0);
    return this.push(b);
  }
  u64(v: number): this {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64BE(BigInt(Math.max(0, Math.trunc(v))));
    return this.push(b);
  }
  bool(v: boolean): this {
    return this.u32(v ? 1 : 0);
  }
  fixed(b: Buffer): this {
    this.push(b);
    const pad = (4 - (b.length % 4)) % 4;
    return pad ? this.push(Buffer.alloc(pad)) : this;
  }
  opaque(b: Buffer | string): this {
    const buf = typeof b === 'string' ? Buffer.from(b, 'utf8') : b;
    return this.u32(buf.length).fixed(buf);
  }
  time(ms: number): this {
    const sec = Math.floor(ms / 1000);
    return this.u32(sec).u32(Math.min(999_999_999, Math.max(0, Math.round((ms - sec * 1000) * 1e6))));
  }
  append(other: XdrWriter): this {
    return this.push(other.toBuffer());
  }
  toBuffer(): Buffer {
    return Buffer.concat(this.parts);
  }
}

interface Sattr {
  mode?: number;
  size?: number;
  atimeMs?: number;
  mtimeMs?: number;
}

function readSattr(r: XdrReader): Sattr {
  const out: Sattr = {};
  if (r.u32()) out.mode = r.u32();
  if (r.u32()) r.u32(); // uid
  if (r.u32()) r.u32(); // gid
  if (r.u32()) out.size = r.u64();
  for (const key of ['atimeMs', 'mtimeMs'] as const) {
    const how = r.u32();
    if (how === 1) out[key] = Date.now();
    else if (how === 2) out[key] = r.u32() * 1000 + r.u32() / 1e6;
  }
  return out;
}

export class NfsServer {
  private server?: Server;
  private readonly sockets = new Set<Socket>();
  /** Other accounts on this PC can reach the port, so file handles start with an unguessable secret. */
  private readonly secret = randomBytes(24);
  readonly exportPath = `/${randomBytes(24).toString('hex')}`;
  private readonly pathById = new Map<number, string>([[1, '']]);
  private readonly idByPath = new Map<string, number>([['', 1]]);
  private nextId = 2;
  private readonly listings = new Map<number, Array<{ verf: number; entries: ShareEntry[] }>>();
  private nextVerf = 1;

  constructor(
    private readonly fs: RemoteFs,
    private readonly readOnly: boolean,
  ) {}

  async listen(): Promise<number> {
    const server = net.createServer((socket) => this.accept(socket));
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

  private accept(socket: Socket): void {
    socket.setNoDelay(true);
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    let pending = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    socket.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 4) {
        const mark = pending.readUInt32BE(0);
        const len = mark & 0x7fffffff;
        if (len > MAX_RECORD) {
          socket.destroy();
          return;
        }
        if (pending.length < 4 + len) return;
        fragments.push(pending.subarray(4, 4 + len));
        pending = pending.subarray(4 + len);
        if (mark & 0x80000000) {
          const record = Buffer.concat(fragments);
          fragments = [];
          void this.reply(socket, record);
        }
      }
    });
  }

  private async reply(socket: Socket, record: Buffer): Promise<void> {
    try {
      const r = new XdrReader(record);
      const xid = r.u32();
      if (r.u32() !== 0) return;
      r.u32(); // RPC version
      const program = r.u32();
      const version = r.u32();
      const proc = r.u32();
      r.u32();
      r.opaque(); // credentials
      r.u32();
      r.opaque(); // verifier

      const out = new XdrWriter().u32(xid).u32(1).u32(0).u32(0).u32(0);
      const known = program === PROGRAM_NFS || program === PROGRAM_MOUNT;
      if (!known) out.u32(1);
      else if (version !== 3) out.u32(2).u32(3).u32(3);
      else {
        const body = program === PROGRAM_NFS ? await this.nfs(proc, r) : this.mount(proc, r);
        if (body) out.u32(0).append(body);
        else out.u32(3);
      }
      const payload = out.toBuffer();
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE((0x80000000 | payload.length) >>> 0);
      if (!socket.destroyed) socket.write(Buffer.concat([header, payload]));
    } catch {
      socket.destroy(); // Malformed request.
    }
  }

  private mount(proc: number, r: XdrReader): XdrWriter | undefined {
    const w = new XdrWriter();
    if (proc === 0 || proc === 3 || proc === 4) return w;
    if (proc !== 1) return undefined;
    if (r.str() !== this.exportPath) return w.u32(13);
    return w.u32(0).opaque(this.handle('')).u32(1).u32(1);
  }

  private idFor(p: string): number {
    let id = this.idByPath.get(p);
    if (id === undefined) {
      id = this.nextId++;
      this.idByPath.set(p, id);
      this.pathById.set(id, p);
    }
    return id;
  }

  private handle(p: string): Buffer {
    const id = Buffer.allocUnsafe(8);
    id.writeBigUInt64BE(BigInt(this.idFor(p)));
    return Buffer.concat([this.secret, id]);
  }

  private readHandle(r: XdrReader): string {
    const fh = r.opaque();
    const valid = fh.length === 32 && fh.subarray(0, 24).equals(this.secret);
    const p = valid ? this.pathById.get(Number(fh.readBigUInt64BE(24))) : undefined;
    if (p === undefined) throw Object.assign(new Error('Stale handle'), { code: 'ESTALE' });
    return p;
  }

  private forget(p: string): void {
    for (const [known, id] of this.idByPath) {
      if (known === p || known.startsWith(`${p}/`)) {
        this.idByPath.delete(known);
        this.pathById.delete(id);
        this.listings.delete(id);
      }
    }
  }

  private moved(from: string, to: string): void {
    if (from === to) return;
    this.forget(to);
    for (const [known, id] of [...this.idByPath]) {
      if (known === from || known.startsWith(`${from}/`)) {
        const next = to + known.slice(from.length);
        this.idByPath.delete(known);
        this.idByPath.set(next, id);
        this.pathById.set(id, next);
      }
    }
  }

  private fattr(w: XdrWriter, p: string, a: ShareAttr): XdrWriter {
    return w
      .u32(a.type === 'dir' ? 2 : a.type === 'link' ? 5 : 1)
      .u32(a.mode)
      .u32(a.nlink)
      .u32(process.getuid?.() ?? 0)
      .u32(process.getgid?.() ?? 0)
      .u64(a.size)
      .u64(a.size)
      .u32(0)
      .u32(0)
      .u64(1)
      .u64(this.idFor(p))
      .time(a.atimeMs)
      .time(a.mtimeMs)
      .time(a.ctimeMs);
  }

  private postAttr(w: XdrWriter, p: string, a?: ShareAttr): XdrWriter {
    return a ? this.fattr(w.u32(1), p, a) : w.u32(0);
  }

  private wcc(w: XdrWriter, p: string, a?: ShareAttr): XdrWriter {
    return this.postAttr(w.u32(0), p, a);
  }

  private stat(p: string): Promise<ShareAttr | undefined> {
    return this.fs.lstat(p).catch(() => undefined);
  }

  private async nfs(proc: number, r: XdrReader): Promise<XdrWriter | undefined> {
    if (proc === 0) return new XdrWriter();
    if (proc > 21) return undefined;
    try {
      return await this.call(proc, r);
    } catch (err) {
      if (err instanceof RangeError) throw err;
      const code = (err as NodeJS.ErrnoException).code ?? 'EIO';
      const w = new XdrWriter().u32(NFS_ERRORS[code] ?? 5);
      // Each failure body is a run of absent optional attributes, whose count depends on the procedure.
      const absent = proc === 1 ? 0 : proc === 14 ? 4 : proc === 15 ? 3 : [2, 7, 8, 9, 10, 11, 12, 13, 21].includes(proc) ? 2 : 1;
      for (let i = 0; i < absent; i++) w.u32(0);
      return w;
    }
  }

  private async created(dir: string, p: string, attr: ShareAttr): Promise<XdrWriter> {
    const w = new XdrWriter().u32(0).u32(1).opaque(this.handle(p));
    return this.wcc(this.postAttr(w, p, attr), dir, await this.stat(dir));
  }

  private async call(proc: number, r: XdrReader): Promise<XdrWriter> {
    const w = new XdrWriter();
    const p = this.readHandle(r);
    switch (proc) {
      case 1: // GETATTR
        return this.fattr(w.u32(0), p, await this.fs.lstat(p));
      case 2: { // SETATTR
        const attr = readSattr(r);
        return this.wcc(w.u32(0), p, await this.fs.setattr(p, attr));
      }
      case 3: { // LOOKUP
        const name = r.str();
        const target = name === '.' ? p : name === '..' ? parentPath(p) : joinPath(p, name);
        const attr = await this.fs.lstat(target);
        return this.postAttr(this.postAttr(w.u32(0).opaque(this.handle(target)), target, attr), p);
      }
      case 4: { // ACCESS
        const wanted = r.u32();
        const attr = await this.fs.lstat(p);
        let granted = 0x01 | 0x02;
        if (!this.readOnly) granted |= 0x04 | 0x08 | 0x10;
        if (attr.type === 'dir' || attr.mode & 0o111) granted |= 0x20;
        return this.postAttr(w.u32(0), p, attr).u32(wanted & granted);
      }
      case 5: // READLINK
        return this.postAttr(w.u32(0), p).opaque(await this.fs.readlink(p));
      case 6: { // READ
        const offset = r.u64();
        const count = Math.min(r.u32(), MAX_IO);
        const [attr, data] = await Promise.all([this.fs.lstat(p), this.fs.read(p, offset, count)]);
        return this.postAttr(w.u32(0), p, attr)
          .u32(data.length)
          .bool(offset + data.length >= attr.size)
          .opaque(data);
      }
      case 7: { // WRITE
        const offset = r.u64();
        r.u32();
        r.u32();
        const data = r.opaque();
        const attr = await this.fs.write(p, offset, data);
        return this.wcc(w.u32(0), p, attr).u32(data.length).u32(2).fixed(this.secret.subarray(0, 8));
      }
      case 8: { // CREATE
        const target = joinPath(p, r.str());
        const how = r.u32();
        const attr = how === 2 ? {} : readSattr(r);
        const made = await this.fs.create(target, {
          mode: attr.mode, size: attr.size, exclusive: how !== 0,
        });
        return this.created(p, target, made);
      }
      case 9: { // MKDIR
        const target = joinPath(p, r.str());
        return this.created(p, target, await this.fs.mkdir(target, readSattr(r).mode));
      }
      case 10: { // SYMLINK
        const target = joinPath(p, r.str());
        readSattr(r);
        return this.created(p, target, await this.fs.symlink(target, r.str()));
      }
      case 12: // REMOVE
      case 13: { // RMDIR
        const target = joinPath(p, r.str());
        await this.fs.remove(target);
        this.forget(target);
        return this.wcc(w.u32(0), p, await this.stat(p));
      }
      case 14: { // RENAME
        const from = joinPath(p, r.str());
        const toDir = this.readHandle(r);
        const to = joinPath(toDir, r.str());
        await this.fs.rename(from, to);
        this.moved(from, to);
        this.wcc(w.u32(0), p, await this.stat(p));
        return this.wcc(w, toDir, await this.stat(toDir));
      }
      case 15: { // LINK
        const dir = this.readHandle(r);
        const attr = await this.fs.link(p, joinPath(dir, r.str()));
        return this.wcc(this.postAttr(w.u32(0), p, attr), dir, await this.stat(dir));
      }
      case 16:
      case 17:
        return this.readdir(p, r, proc === 17);
      case 18: { // FSSTAT
        const st = await this.fs.statfs();
        return this.postAttr(w.u32(0), p)
          .u64(st.total).u64(st.free).u64(st.free).u64(1e9).u64(1e9).u64(1e9).u32(0);
      }
      case 19: // FSINFO
        return this.postAttr(w.u32(0), p, await this.stat(p))
          .u32(MAX_IO).u32(MAX_IO).u32(4096)
          .u32(MAX_IO).u32(MAX_IO).u32(4096)
          .u32(65536).u64(2 ** 52).u32(0).u32(1000).u32(0x1b);
      case 20: { // PATHCONF
        const st = await this.fs.statfs();
        return this.postAttr(w.u32(0), p)
          .u32(32000).u32(255).bool(true).bool(true).bool(st.caseInsensitive).bool(true);
      }
      case 21: // COMMIT: writes are already on the host.
        return this.wcc(w.u32(0), p, await this.stat(p)).fixed(this.secret.subarray(0, 8));
      default:
        throw Object.assign(new Error('Unsupported'), { code: 'ENOSYS' });
    }
  }

  private async readdir(p: string, r: XdrReader, plus: boolean): Promise<XdrWriter> {
    const id = this.idFor(p);
    let cookie = r.u64();
    const wantedVerf = Number(r.fixed(8).readBigUInt64BE());
    if (plus) r.u32();
    const maxBytes = Math.min(r.u32(), MAX_IO);

    // Continue on the listing a reader started with, so deleting while iterating skips nothing.
    const known = this.listings.get(id) ?? [];
    let listing = cookie > 0 ? known.find((l) => l.verf === wantedVerf) : undefined;
    if (!listing) {
      const entries = (await this.fs.list(p)).sort((a, b) => (a.name < b.name ? -1 : 1));
      listing = { verf: this.nextVerf++, entries };
      this.listings.set(id, [listing, ...known].slice(0, 4));
    }

    const verf = Buffer.alloc(8);
    verf.writeBigUInt64BE(BigInt(listing.verf));
    const w = this.postAttr(new XdrWriter().u32(0), p, await this.stat(p)).fixed(verf);
    const total = listing.entries.length + 2;
    for (; cookie < total; cookie++) {
      const entry = cookie >= 2 ? listing.entries[cookie - 2] : undefined;
      const name = entry?.name ?? (cookie === 0 ? '.' : '..');
      const target = entry ? joinPath(p, entry.name) : cookie === 0 ? p : parentPath(p);
      const item = new XdrWriter().u32(1).u64(this.idFor(target)).opaque(name).u64(cookie + 1);
      if (plus) {
        this.postAttr(item, target, entry?.attr);
        if (entry) item.u32(1).opaque(this.handle(target));
        else item.u32(0);
      }
      if (w.length + item.length + 8 > maxBytes) break;
      w.append(item);
    }
    return w.u32(0).bool(cookie >= total);
  }
}

