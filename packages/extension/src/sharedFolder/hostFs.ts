import { constants, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/** File attributes as they travel between the two PCs. */
export interface ShareAttr {
  type: 'file' | 'dir' | 'link';
  mode: number;
  size: number;
  nlink: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface ShareEntry {
  name: string;
  attr: ShareAttr;
}

export interface ShareRequest {
  op: string;
  path?: string;
  to?: string;
  /** Resolve a final symlink on the host (Windows clients get no symlinks); it must stay inside the share. */
  follow?: boolean;
  offset?: number;
  length?: number;
  data?: string;
  mode?: number;
  size?: number;
  atimeMs?: number;
  mtimeMs?: number;
  exclusive?: boolean;
  recursive?: boolean;
}

/** Size of one transfer step; files of any size are moved in these steps. */
export const SHARE_CHUNK_BYTES = 1024 * 1024;

export function shareError(code: string, message = code): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function toSharePath(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

/** Git files that make git on the host run commands or read another repository's settings. */
const GIT_CONTROL_FILES =
  /^\.git\/((modules|worktrees)\/((?!(refs|logs)\/)[^/]+\/)+)?(config|config\.worktree|commondir|hooks)(\/|$)/i;

function toAttr(st: Stats): ShareAttr {
  return {
    type: st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : 'file',
    mode: st.mode & 0o777,
    size: st.size,
    nlink: st.nlink,
    atimeMs: st.atimeMs,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
  };
}

/**
 * Opens a file but never through a symlink in its last path component. Windows has no O_NOFOLLOW, so
 * there the path is checked before opening, and again afterwards in case it was swapped meanwhile.
 */
async function openNoFollow(target: string, flags: number, mode?: number): Promise<fs.FileHandle> {
  if (constants.O_NOFOLLOW !== undefined) return fs.open(target, flags | constants.O_NOFOLLOW, mode);
  const refuseLink = (st: { isSymbolicLink(): boolean } | undefined) => {
    if (st?.isSymbolicLink()) throw shareError('ELOOP', 'Symlinks are not followed');
  };
  refuseLink(
    await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    }),
  );
  const file = await fs.open(target, flags, mode);
  try {
    const [named, opened] = await Promise.all([fs.lstat(target, { bigint: true }), file.stat({ bigint: true })]);
    refuseLink(named);
    if (named.ino !== opened.ino) throw shareError('EACCES', 'File was replaced while opening');
    return file;
  } catch (err) {
    await file.close();
    throw err;
  }
}

/**
 * Serves one folder of this PC to a paired worker PC.
 *
 * Every path is resolved through the real filesystem and must stay inside the folder, and writes are
 * limited to `writablePaths`, so a worktree-isolated subagent cannot touch the main checkout.
 */
export class HostFolder {
  /** Temporary mode changes run one at a time, so none restores another's intermediate mode. */
  private modeChanges: Promise<unknown> = Promise.resolve();

  private constructor(
    readonly root: string,
    private writablePaths: readonly string[],
  ) {}

  /** Opens the folder read-only; call `allowWrites` to grant more. */
  static async open(root: string): Promise<HostFolder> {
    return new HostFolder(await fs.realpath(root), []);
  }

  /** Share-relative directories the worker may change; `''` means the whole folder. */
  allowWrites(paths: readonly string[]): void {
    this.writablePaths = paths;
  }

  async handle(req: ShareRequest): Promise<unknown> {
    switch (req.op) {
      case 'lstat':
        return toAttr(await fs.lstat(await this.resolve(req.path, req.follow)));
      case 'list':
        return this.list(await this.resolve(req.path, true), req.follow);
      case 'readlink':
        return fs.readlink(await this.resolve(req.path));
      case 'read': {
        const length = Math.min(Math.max(0, req.length ?? 0), SHARE_CHUNK_BYTES);
        const file = await openNoFollow(
          await this.resolve(req.path, req.follow),
          constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
        );
        try {
          const buf = Buffer.allocUnsafe(length);
          const { bytesRead } = await file.read(buf, 0, length, req.offset ?? 0);
          return buf.subarray(0, bytesRead).toString('base64');
        } finally {
          await file.close();
        }
      }
      case 'write': {
        const file = await this.openForWrite(await this.resolveWritable(req.path, req.follow));
        try {
          const buf = Buffer.from(req.data ?? '', 'base64');
          let written = 0;
          while (written < buf.length) {
            const res = await file.write(buf, written, buf.length - written, (req.offset ?? 0) + written);
            written += res.bytesWritten;
          }
          return toAttr(await file.stat());
        } finally {
          await file.close();
        }
      }
      case 'create': {
        const target = await this.resolveWritable(req.path, req.follow);
        const file = await openNoFollow(
          target,
          constants.O_RDWR | constants.O_CREAT | (req.exclusive ? constants.O_EXCL : 0),
          req.mode ?? 0o644,
        );
        try {
          if (req.size !== undefined) await file.truncate(req.size);
          return toAttr(await file.stat());
        } finally {
          await file.close();
        }
      }
      case 'setattr': {
        const target = await this.resolveWritable(req.path, req.follow);
        const before = await fs.lstat(target);
        if (!before.isSymbolicLink()) {
          if (req.mode !== undefined) await fs.chmod(target, req.mode & 0o777);
          if (req.size !== undefined) await fs.truncate(target, req.size);
        }
        if (req.atimeMs !== undefined || req.mtimeMs !== undefined) {
          await fs.lutimes(
            target,
            (req.atimeMs ?? before.atimeMs) / 1000,
            (req.mtimeMs ?? before.mtimeMs) / 1000,
          );
        }
        return toAttr(await fs.lstat(target));
      }
      case 'mkdir': {
        const target = await this.resolveWritable(req.path);
        await fs.mkdir(target, { mode: req.mode ?? 0o755 });
        return toAttr(await fs.lstat(target));
      }
      case 'symlink': {
        const target = await this.resolveWritable(req.path);
        const pointsTo = req.to ?? '';
        if (!isInside(this.root, path.resolve(path.dirname(target), pointsTo))) {
          throw shareError('EACCES', 'Symlinks must point inside the shared folder');
        }
        await fs.symlink(pointsTo, target);
        return toAttr(await fs.lstat(target));
      }
      case 'link': {
        // The source becomes writable through the new name, so it needs write access as well.
        const from = await this.resolveWritable(req.path);
        await fs.link(from, await this.resolveWritable(req.to));
        return toAttr(await fs.lstat(from));
      }
      case 'remove': {
        const target = await this.resolveWritable(req.path);
        if (!(await fs.lstat(target)).isDirectory()) await fs.unlink(target);
        else if (req.recursive) {
          await this.assertTreeWritable(target);
          await fs.rm(target, { recursive: true });
        } else await fs.rmdir(target);
        return null;
      }
      case 'rename': {
        const from = await this.resolveWritable(req.path);
        await this.assertTreeWritable(from);
        await fs.rename(from, await this.resolveWritable(req.to));
        return null;
      }
      case 'statfs': {
        const st = await fs.statfs(this.root);
        return {
          total: st.blocks * st.bsize,
          free: st.bavail * st.bsize,
          caseInsensitive: process.platform !== 'linux',
        };
      }
      default:
        throw shareError('ENOSYS', `Unknown shared folder operation: ${req.op}`);
    }
  }

  /**
   * Opens a file for writing even if its mode is read-only, as NFS servers do for the owner: a program
   * may create a read-only file and write through the handle it already holds, like git does.
   */
  private async openForWrite(target: string): Promise<fs.FileHandle> {
    const flags = constants.O_WRONLY | (constants.O_NONBLOCK ?? 0);
    try {
      return await openNoFollow(target, flags);
    } catch (err) {
      if (!['EACCES', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
    const attempt = this.modeChanges.then(async () => {
      const st = await fs.lstat(target);
      if (!st.isFile()) throw shareError('EACCES');
      await fs.chmod(target, st.mode | 0o200);
      try {
        return await openNoFollow(target, flags);
      } finally {
        await fs.chmod(target, st.mode);
      }
    });
    this.modeChanges = attempt.catch(() => {});
    return attempt;
  }

  private async list(dir: string, follow?: boolean): Promise<ShareEntry[]> {
    const names = await fs.readdir(dir);
    const entries = await Promise.all(
      names.map(async (name): Promise<ShareEntry | undefined> => {
        try {
          const full = path.join(dir, name);
          let attr = toAttr(await fs.lstat(full));
          if (follow && attr.type === 'link') {
            attr = toAttr(await fs.lstat(await this.confine(full)));
            // Linked directories open by name but stay out of listings, or recursive tools would loop.
            if (attr.type === 'dir') return undefined;
          }
          return { name, attr };
        } catch {
          return undefined; // Deleted meanwhile, or a link that leaves the share.
        }
      }),
    );
    return entries.filter((e): e is ShareEntry => e !== undefined);
  }

  private async confine(target: string): Promise<string> {
    const real = await fs.realpath(target);
    if (!isInside(this.root, real)) throw shareError('EACCES', 'Path leaves the shared folder');
    return real;
  }

  private async resolve(sharePath = '', follow = false): Promise<string> {
    const parts = sharePath.split('/').filter((p) => p !== '');
    for (const part of parts) {
      if (
        part === '..' ||
        part === '.' ||
        part.includes('\0') ||
        (process.platform === 'win32' && /[\\:]|[. ]$/.test(part))
      ) {
        throw shareError('EINVAL', 'Invalid path');
      }
    }
    if (parts.length === 0) return this.root;
    const name = parts.pop()!;
    const full = path.join(await this.confine(path.join(this.root, ...parts)), name);
    if (!follow) return full;
    try {
      return await this.confine(full);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      // A missing file is fine for creation; a dangling symlink is not.
      if (missing && !(await fs.lstat(full).catch(() => undefined))) return full;
      throw err;
    }
  }

  private async resolveWritable(sharePath?: string, follow?: boolean): Promise<string> {
    if (this.writablePaths.length === 0) throw shareError('EROFS', 'Shared folder is read-only');
    const full = await this.resolve(sharePath, follow);
    const rel = toSharePath(this.root, full);
    const scope = this.writablePaths.find((w) => isInside(path.join(this.root, w), full));
    if (scope === undefined || rel === '' || rel === scope) {
      throw shareError('EACCES', 'Outside the folders this subagent may change');
    }
    if (rel.toLowerCase() === '.git' || rel.toLowerCase() === `${scope}/.git`.toLowerCase() || GIT_CONTROL_FILES.test(rel)) {
      throw shareError('EACCES', 'Git configuration and hooks can only be changed on the host PC');
    }
    return full;
  }

  /** Moving or deleting a directory also moves what is inside it, so check for protected content. */
  private async assertTreeWritable(target: string): Promise<void> {
    const rel = toSharePath(this.root, target).toLowerCase();
    const containsScope = this.writablePaths.some(
      (w) => w !== '' && isInside(target, path.join(this.root, w)),
    );
    if (containsScope || /^\.git\/(modules|worktrees)(\/|$)/.test(rel)) {
      const isDir = (await fs.lstat(target)).isDirectory();
      if (isDir) throw shareError('EACCES', 'This folder can only be moved or deleted on the host PC');
    }
  }
}

/**
 * What one worker mount shows: each shared folder as a directory of its own below a read-only root.
 * A folder added while the subagent runs appears there at once, without another mount.
 */
export class SharedTree {
  private readonly folders = new Map<string, HostFolder>();
  private changedMs = Date.now();

  /** Adds a folder and returns its name in the tree. */
  add(folder: HostFolder): string {
    const existing = this.find(folder.root);
    if (existing) {
      this.folders.set(existing, folder);
      return existing;
    }
    const base = path.basename(folder.root).replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+|\.+$/g, '') || 'folder';
    const taken = new Set([...this.folders.keys()].map((n) => n.toLowerCase()));
    let name = base;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base}-${i}`;
    this.folders.set(name, folder);
    this.changedMs = Math.max(Date.now(), this.changedMs + 1);
    return name;
  }

  private find(root: string): string | undefined {
    return [...this.folders].find(([, f]) => f.root === root)?.[0];
  }

  async handle(req: ShareRequest): Promise<unknown> {
    const [name, inner] = this.split(req.path);
    if (name === undefined) return this.handleRoot(req);
    const folder = this.folder(name);
    if (req.op !== 'rename' && req.op !== 'link') return folder.handle({ ...req, path: inner });
    const [toName, toInner] = this.split(req.to);
    if (toName === undefined || this.folder(toName) !== folder) {
      throw shareError('EXDEV', 'Shared folders are separate volumes');
    }
    return folder.handle({ ...req, path: inner, to: toInner });
  }

  private async handleRoot(req: ShareRequest): Promise<unknown> {
    switch (req.op) {
      case 'lstat':
        return {
          type: 'dir', mode: 0o555, size: 0, nlink: 2 + this.folders.size,
          atimeMs: this.changedMs, mtimeMs: this.changedMs, ctimeMs: this.changedMs,
        } satisfies ShareAttr;
      case 'list': {
        const entries = await Promise.all([...this.folders].map(async ([name, folder]) => {
          const attr = (await folder.handle({ op: 'lstat' }).catch(() => undefined)) as ShareAttr | undefined;
          return attr && { name, attr };
        }));
        return entries.filter(Boolean);
      }
      case 'statfs': {
        const first = this.folders.values().next().value;
        if (!first) throw shareError('ENOENT');
        return first.handle(req);
      }
      default:
        throw shareError('EACCES', 'Only the shared folders themselves can be changed');
    }
  }

  private split(sharePath = ''): [string | undefined, string] {
    const [name, ...rest] = sharePath.split('/').filter(Boolean);
    return [name, rest.join('/')];
  }

  private folder(name: string): HostFolder {
    const exact = this.folders.get(name);
    if (exact) return exact;
    // Windows and macOS programs may change the case.
    for (const [key, folder] of this.folders) if (key.toLowerCase() === name.toLowerCase()) return folder;
    throw shareError('ENOENT');
  }
}
