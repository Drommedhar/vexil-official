import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execCapture } from '@drommedhar/core';
import { NfsServer } from './nfsServer.js';
import { RemoteFs, type ShareTransport } from './remoteFs.js';
import { SmbServer } from './smbServer.js';

const MOUNT_TIMEOUT_MS = 20_000;

async function run(cmd: string, args: string[], timeoutMs = MOUNT_TIMEOUT_MS): Promise<string> {
  const res = await execCapture(cmd, args, { timeoutMs });
  if (res.exitCode !== 0) {
    throw new Error(`${path.basename(cmd)} failed: ${(res.stderr || res.stdout).trim() || `exit ${res.exitCode}`}`);
  }
  return res.stdout;
}

function sharesDir(storageDir: string): string {
  return path.join(storageDir, 'shares');
}

/** `net.exe` translates its messages; only the number in them is the same everywhere. */
function netErrorCode(err: unknown): number {
  return Number(/failed: \D*(\d+)/.exec(String(err))?.[1]);
}

/** The letter is in use, or Windows remembers it for another connection, which does not show as a drive. */
const DRIVE_TAKEN = [85, 1202];
/**
 * Windows still connects this server name to another user (1219) or port (0xC05D000B), or to a server that has
 * just gone (67).
 */
const NAME_TAKEN = [67, 1219, 0xc05d000b];
/** Two names for the same address, which Windows treats as two servers. */
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost'];
const NAME_RETRY_MS = 25_000;

async function connectDrive(drive: string, share: string, server: SmbServer): Promise<string> {
  const port = await server.listen();
  const giveUpAt = Date.now() + NAME_RETRY_MS;
  for (;;) {
    let failure: unknown;
    for (const name of LOOPBACK_NAMES) {
      const unc = `\\\\${name}\\${share}`;
      try {
        await run('net.exe', [
          'use', drive, unc, server.password, `/user:${server.user}`, `/tcpport:${port}`, '/persistent:no',
        ]);
        return unc;
      } catch (err) {
        if (!NAME_TAKEN.includes(netErrorCode(err))) throw err;
        failure = err;
      }
    }
    if (Date.now() > giveUpAt) throw failure;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function connectFreeDrive(share: string, server: SmbServer): Promise<{ drive: string; unc: string }> {
  for (const letter of 'ZYXWVUTSRQPONMLKJIHGFE') {
    const drive = `${letter}:`;
    if (await fs.stat(`${drive}\\`).catch((e: NodeJS.ErrnoException) => e.code !== 'ENOENT')) continue;
    try {
      return { drive, unc: await connectDrive(drive, share, server) };
    } catch (err) {
      if (!DRIVE_TAKEN.includes(netErrorCode(err))) throw err;
    }
  }
  throw new Error('No free drive letter for the shared folder.');
}

/** Windows 11 24H2, the first version that can connect to an SMB share on a custom port. */
const MIN_WINDOWS_BUILD = 26100;

/** Folders of the coordinator PC, mounted on this worker PC for one subagent. */
export class MountedShare {
  private readonly fs: RemoteFs;
  private nfs?: NfsServer;
  private mountPath?: string;
  private mounted = false;

  constructor(
    transport: ShareTransport,
    private readonly options: {
      id: string;
      storageDir: string;
      readOnly: boolean;
      /** Path of an earlier mount; a resumed subagent expects its files there. */
      previousPath?: string;
    },
    /** Shared by all Windows mounts of this PC. */
    private readonly smb = new SmbServer(),
  ) {
    if (!/^[a-z0-9]{8,64}$/.test(options.id)) throw new Error('Invalid shared folder id.');
    this.fs = new RemoteFs(transport);
  }

  async mount(): Promise<string> {
    try {
      if (process.platform === 'darwin') await this.mountMac();
      else if (process.platform === 'win32') await this.mountWindows();
      else throw new Error('Shared folders need a macOS or Windows worker.');
      this.mounted = true;
      return this.mountPath!;
    } catch (err) {
      await this.unmount();
      throw err;
    }
  }

  private async mountMac(): Promise<void> {
    const dir = path.join(sharesDir(this.options.storageDir), this.options.id);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    this.mountPath = dir;
    const server = new NfsServer(this.fs, this.options.readOnly);
    this.nfs = server;
    const port = await server.listen();
    const options = [
      'vers=3', 'tcp', `port=${port}`, `mountport=${port}`, 'locallocks', 'nobrowse',
      'soft', 'intr', 'timeo=100', 'retrans=3', 'deadtimeout=45',
      'actimeo=1', 'rdirplus', 'rsize=262144', 'wsize=262144',
      ...(this.options.readOnly ? ['rdonly'] : []),
    ];
    await run('/sbin/mount_nfs', ['-o', options.join(','), `127.0.0.1:${server.exportPath}`, dir]);
  }

  private async mountWindows(): Promise<void> {
    if (Number(os.release().split('.')[2]) < MIN_WINDOWS_BUILD) {
      throw new Error('Shared folders need Windows 11 24H2 or later on the other PC.');
    }
    const { id } = this.options;
    const dir = sharesDir(this.options.storageDir);
    await fs.mkdir(dir, { recursive: true });
    this.smb.shares.set(id, { fs: this.fs, readOnly: this.options.readOnly });
    const previous = /^([A-Z]:)\\$/.exec(this.options.previousPath ?? '')?.[1];
    const { drive, unc } = previous
      ? { drive: previous, unc: await connectDrive(previous, id, this.smb) }
      : await connectFreeDrive(id, this.smb);
    this.mountPath = `${drive}\\`;
    await fs.writeFile(path.join(dir, `${id}.json`), JSON.stringify({ drive, unc }));
  }

  async unmount(): Promise<void> {
    if (this.mountPath && process.platform === 'darwin') {
      if (this.mounted) await run('/sbin/umount', ['-f', this.mountPath]).catch(warnUnmount);
      // rmdir only: if the unmount failed, this must never delete the host's files.
      await fs.rmdir(this.mountPath).catch(() => {});
    } else if (this.mountPath && this.mounted) {
      await run('net.exe', ['use', this.mountPath.slice(0, 2), '/delete', '/y']).catch(warnUnmount);
      await fs.rm(path.join(sharesDir(this.options.storageDir), `${this.options.id}.json`), { force: true });
    }
    this.mounted = false;
    this.smb.shares.delete(this.options.id);
    this.nfs?.close();
    this.nfs = undefined;
  }
}

function warnUnmount(err: unknown): void {
  console.warn('[vexil-share] Could not unmount shared folder:', err);
}

/** Removes mounts left behind when the helper crashed; their server is gone, so they only return errors. */
export async function removeStaleMounts(storageDir: string): Promise<void> {
  const dir = sharesDir(storageDir);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      if (process.platform === 'darwin') {
        await run('/sbin/umount', ['-f', full]).catch(() => {});
        await fs.rmdir(full);
      } else if (process.platform === 'win32' && name.endsWith('.json')) {
        const { drive, unc } = JSON.parse(await fs.readFile(full, 'utf8')) as { drive: string; unc: string };
        // The letter may belong to something else by now.
        if ((await run('net.exe', ['use', drive]).catch(() => '')).includes(unc)) {
          await run('net.exe', ['use', drive, '/delete', '/y']);
        }
        await fs.rm(full, { force: true });
      }
    } catch (err) {
      warnUnmount(err);
    }
  }
}
