import { shareError, type ShareAttr, type ShareEntry, type ShareRequest } from './hostFs.js';

const MAX_PARALLEL_TRANSFERS = 16;

export type ShareTransport = (req: ShareRequest) => Promise<unknown>;

export function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

export function parentPath(p: string): string {
  return p.slice(0, Math.max(0, p.lastIndexOf('/')));
}

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

/** macOS stores extended attributes on network volumes in `._name` files, one for nearly every file. */
function isSidecar(p: string): boolean {
  const name = baseName(p);
  return name.startsWith('._') || name === '.DS_Store';
}

/** The worker's view of the host folder. macOS metadata files stay in memory here instead of littering it. */
export class RemoteFs {
  private readonly sidecars = new Map<string, { data: Buffer; attr: ShareAttr }>();

  private transfers = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly send: ShareTransport) {}

  /** Clients queue many transfers at once; sending a few at a time keeps memory use flat. */
  private async transfer(req: ShareRequest): Promise<unknown> {
    if (this.transfers >= MAX_PARALLEL_TRANSFERS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.transfers++;
    try {
      return await this.send(req);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.transfers--;
    }
  }

  async lstat(path: string, follow?: boolean): Promise<ShareAttr> {
    if (isSidecar(path)) return this.sidecar(path).attr;
    return (await this.send({ op: 'lstat', path, follow })) as ShareAttr;
  }

  async list(path: string, follow?: boolean): Promise<ShareEntry[]> {
    const entries = (await this.send({ op: 'list', path, follow })) as ShareEntry[];
    return entries.filter((e) => !isSidecar(e.name));
  }

  async readlink(path: string): Promise<string> {
    return (await this.send({ op: 'readlink', path })) as string;
  }

  async read(path: string, offset: number, length: number, follow?: boolean): Promise<Buffer> {
    if (isSidecar(path)) return this.sidecar(path).data.subarray(offset, offset + length);
    return Buffer.from((await this.transfer({ op: 'read', path, offset, length, follow })) as string, 'base64');
  }

  async write(path: string, offset: number, data: Buffer, follow?: boolean): Promise<ShareAttr> {
    if (isSidecar(path)) {
      const entry = this.sidecar(path);
      const size = Math.max(entry.data.length, offset + data.length);
      this.resizeSidecar(entry, size);
      data.copy(entry.data, offset);
      return entry.attr;
    }
    return (await this.transfer({
      op: 'write', path, offset, data: data.toString('base64'), follow,
    })) as ShareAttr;
  }

  async create(
    path: string,
    opts: { mode?: number; size?: number; exclusive?: boolean; follow?: boolean },
  ): Promise<ShareAttr> {
    if (isSidecar(path)) {
      const existing = this.sidecars.get(path);
      if (existing && opts.exclusive) throw shareError('EEXIST');
      const now = Date.now();
      const entry = existing ?? {
        data: Buffer.alloc(0),
        attr: {
          type: 'file' as const, mode: opts.mode ?? 0o644, size: 0, nlink: 1,
          atimeMs: now, mtimeMs: now, ctimeMs: now,
        },
      };
      if (opts.size !== undefined) this.resizeSidecar(entry, opts.size);
      this.sidecars.set(path, entry);
      return entry.attr;
    }
    return (await this.send({ op: 'create', path, ...opts })) as ShareAttr;
  }

  async setattr(
    path: string,
    attr: { mode?: number; size?: number; atimeMs?: number; mtimeMs?: number },
    follow?: boolean,
  ): Promise<ShareAttr> {
    if (isSidecar(path)) {
      const entry = this.sidecar(path);
      if (attr.size !== undefined) this.resizeSidecar(entry, attr.size);
      if (attr.mode !== undefined) entry.attr.mode = attr.mode & 0o777;
      return entry.attr;
    }
    return (await this.send({ op: 'setattr', path, follow, ...attr })) as ShareAttr;
  }

  async mkdir(path: string, mode?: number): Promise<ShareAttr> {
    return (await this.send({ op: 'mkdir', path, mode })) as ShareAttr;
  }

  async symlink(path: string, to: string): Promise<ShareAttr> {
    return (await this.send({ op: 'symlink', path, to })) as ShareAttr;
  }

  async link(path: string, to: string): Promise<ShareAttr> {
    return (await this.send({ op: 'link', path, to })) as ShareAttr;
  }

  async remove(path: string, recursive?: boolean): Promise<void> {
    if (isSidecar(path)) {
      if (!this.sidecars.delete(path)) throw shareError('ENOENT');
      return;
    }
    await this.send({ op: 'remove', path, recursive });
  }

  async rename(path: string, to: string): Promise<void> {
    if (isSidecar(path) !== isSidecar(to)) throw shareError('EACCES');
    if (isSidecar(path)) {
      const entry = this.sidecar(path);
      this.sidecars.delete(path);
      this.sidecars.set(to, entry);
      return;
    }
    await this.send({ op: 'rename', path, to });
  }

  async statfs(): Promise<{ total: number; free: number; caseInsensitive: boolean }> {
    return (await this.send({ op: 'statfs' })) as {
      total: number; free: number; caseInsensitive: boolean;
    };
  }

  private sidecar(path: string): { data: Buffer; attr: ShareAttr } {
    const entry = this.sidecars.get(path);
    if (!entry) throw shareError('ENOENT');
    return entry;
  }

  private resizeSidecar(entry: { data: Buffer; attr: ShareAttr }, size: number): void {
    if (size !== entry.data.length) {
      const next = Buffer.alloc(size);
      entry.data.copy(next, 0, 0, Math.min(size, entry.data.length));
      entry.data = next;
    }
    entry.attr.size = size;
    entry.attr.mtimeMs = entry.attr.ctimeMs = Date.now();
  }
}
