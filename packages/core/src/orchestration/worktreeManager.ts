import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execCapture } from '../process/processRegistry.js';
import type { PatchBundle } from './clusterTypes.js';

/** What a patch bundle carries inline; larger content is copied as files. */
const MAX_INLINE_PATCH_BYTES = 4 * 1024 * 1024;
const PATCH_TIMEOUT_MS = 10 * 60_000;

export interface WorktreeInfo {
  runId: string;
  repoRoot: string;
  worktreePath: string;
}

export class WorktreeManager {
  private readonly active = new Map<string, WorktreeInfo>();

  async isGitRepo(cwd: string): Promise<string | undefined> {
    const res = await execCapture('git', ['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 5000 });
    if (res.exitCode !== 0) return undefined;
    const root = res.stdout.trim();
    return root.length > 0 ? path.resolve(root) : undefined;
  }

  async getGitRemoteUrl(cwd: string): Promise<string | undefined> {
    const res = await execCapture('git', ['config', '--get', 'remote.origin.url'], {
      cwd,
      timeoutMs: 4000,
    });
    if (res.exitCode !== 0) return undefined;
    const url = res.stdout.trim();
    return url.length > 0 ? url : undefined;
  }

  async hasCommits(repoRoot: string): Promise<boolean> {
    const res = await execCapture('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repoRoot,
      timeoutMs: 5000,
    });
    return res.exitCode === 0;
  }

  async createWorktree(cwd: string, runId: string): Promise<WorktreeInfo | undefined> {
    const repoRoot = await this.isGitRepo(cwd);
    if (!repoRoot) return undefined;
    if (!(await this.hasCommits(repoRoot))) return undefined;

    const worktreeRoot = path.join(repoRoot, '.vexil', 'worktrees');
    await fs.mkdir(worktreeRoot, { recursive: true });
    const safeId = runId.replace(/[^a-zA-Z0-9_-]/g, '-');
    const worktreePath = path.join(worktreeRoot, safeId);

    const res = await execCapture(
      'git',
      ['worktree', 'add', '--detach', worktreePath, 'HEAD'],
      { cwd: repoRoot, timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to create git worktree: ${res.stderr.trim() || res.stdout.trim()}`);
    }

    const info: WorktreeInfo = { runId, repoRoot, worktreePath };
    this.active.set(runId, info);
    return info;
  }

  /** Makes the worktree's link to its repository relative, so git also works where the repository is mounted. */
  async makePortable(worktreePath: string): Promise<void> {
    const pointer = path.join(worktreePath, '.git');
    const gitDir = /^gitdir: (.+)$/m.exec(await fs.readFile(pointer, 'utf8'))?.[1]?.trim();
    if (!gitDir || !path.isAbsolute(gitDir)) return;
    const relative = path.relative(await fs.realpath(worktreePath), await fs.realpath(gitDir));
    if (path.isAbsolute(relative)) return;
    // Git hides this file on Windows, where only opening it without creating it is allowed.
    await fs.truncate(pointer);
    await fs.writeFile(pointer, `gitdir: ${relative.split(path.sep).join('/')}\n`, { flag: 'r+' });
  }

  getWorktree(runId: string): WorktreeInfo | undefined {
    return this.active.get(runId);
  }

  async reattachWorktree(runId: string, worktreePath: string, fallbackRepoRoot?: string): Promise<WorktreeInfo | undefined> {
    try {
      const stat = await fs.stat(worktreePath);
      if (!stat.isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    const repoRoot =
      (fallbackRepoRoot ? await this.isGitRepo(fallbackRepoRoot) : undefined) ??
      (await this.isGitRepo(worktreePath));
    if (!repoRoot) return undefined;
    const info: WorktreeInfo = { runId, repoRoot, worktreePath };
    this.active.set(runId, info);
    return info;
  }

  async getChangedFiles(worktreePath: string): Promise<string[]> {
    const res = await execCapture('git', ['status', '--porcelain'], {
      cwd: worktreePath,
      timeoutMs: 8000,
    });
    if (res.exitCode !== 0) return [];
    return res.stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 3)
      .map((line) => line.slice(3).trim());
  }

  async getDiff(worktreePath: string): Promise<string> {
    const tracked = await execCapture('git', ['diff', 'HEAD'], {
      cwd: worktreePath,
      timeoutMs: 10_000,
    });
    const untracked = await execCapture(
      'git',
      ['ls-files', '--others', '--exclude-standard'],
      { cwd: worktreePath, timeoutMs: 5000 },
    );
    const untrackedList = untracked.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let out = tracked.stdout;
    if (untrackedList.length > 0) {
      out += `\n# New untracked files:\n${untrackedList.map((f) => `+ ${f}`).join('\n')}\n`;
    }
    return out;
  }

  async applyToMainWorkspace(runId: string): Promise<{ appliedFiles: string[] }> {
    const info = this.active.get(runId);
    if (!info) {
      throw new Error(`No active worktree found for run ${runId}`);
    }

    const changedFiles = await this.getChangedFiles(info.worktreePath);
    if (changedFiles.length === 0) {
      return { appliedFiles: [] };
    }

    // Apply tracked diff via git apply
    const diffRes = await execCapture('git', ['diff', '--binary', 'HEAD'], {
      cwd: info.worktreePath,
      timeoutMs: 10_000,
    });
    if (diffRes.stdout.trim().length > 0) {
      const applyRes = await execCapture('git', ['apply', '--3way', '-'], {
        cwd: info.repoRoot,
        stdin: diffRes.stdout,
        timeoutMs: 15_000,
      });
      if (applyRes.exitCode !== 0) {
        throw new Error(`git apply failed: ${applyRes.stderr.trim() || applyRes.stdout.trim()}`);
      }
    }

    // Copy newly created untracked files cleanly
    const untracked = await execCapture(
      'git',
      ['ls-files', '--others', '--exclude-standard'],
      { cwd: info.worktreePath, timeoutMs: 5000 },
    );
    const untrackedFiles = untracked.stdout
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter(Boolean);

    for (const rel of untrackedFiles) {
      const src = path.join(info.worktreePath, rel);
      const dst = path.join(info.repoRoot, rel);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
    }

    return { appliedFiles: changedFiles };
  }

  async exportPatchBundle(runId: string): Promise<PatchBundle> {
    const info = this.active.get(runId);
    if (!info) {
      throw new Error(`No active worktree found for run ${runId}`);
    }
    const changedFiles = await this.getChangedFiles(info.worktreePath);
    const git = async (args: string[]) => {
      const res = await execCapture('git', args, { cwd: info.worktreePath, timeoutMs: PATCH_TIMEOUT_MS });
      if (res.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${res.stderr.trim()}`);
      return res.stdout;
    };
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-patch-'));
    try {
      let inlineBytes = 0;
      const fitsInline = (size: number) => {
        if (inlineBytes + size > MAX_INLINE_PATCH_BYTES) return false;
        inlineBytes += size;
        return true;
      };
      const diffFile = path.join(tempDir, 'changes.diff');
      await git(['diff', '--binary', `--output=${diffFile}`, 'HEAD']);
      const inlineDiff = fitsInline((await fs.stat(diffFile)).size);

      const untrackedFiles: PatchBundle['untrackedFiles'] = [];
      for (const relativePath of (await git(['ls-files', '-z', '--others', '--exclude-standard'])).split('\0')) {
        if (!relativePath) continue;
        const sourcePath = path.join(info.worktreePath, relativePath);
        const stat = await fs.stat(sourcePath).catch(() => undefined);
        if (!stat?.isFile()) continue;
        untrackedFiles.push(
          fitsInline(stat.size)
            ? { relativePath, contentBase64: (await fs.readFile(sourcePath)).toString('base64') }
            : { relativePath, sourcePath },
        );
      }
      return {
        diff: inlineDiff ? await fs.readFile(diffFile, 'utf8') : '',
        diffFile: inlineDiff ? undefined : diffFile,
        changedFiles,
        untrackedFiles,
        tempDir,
      };
    } catch (err) {
      await fs.rm(tempDir, { recursive: true, force: true });
      throw err;
    }
  }

  async applyPatchBundle(targetWorkspaceRoot: string, bundle: PatchBundle): Promise<{ appliedFiles: string[] }> {
    const repoRoot = (await this.isGitRepo(targetWorkspaceRoot)) ?? path.resolve(targetWorkspaceRoot);
    if (bundle.diffFile || bundle.diff.trim().length > 0) {
      const applyRes = await execCapture('git', ['apply', '--3way', bundle.diffFile ?? '-'], {
        cwd: repoRoot,
        stdin: bundle.diffFile ? undefined : bundle.diff,
        timeoutMs: PATCH_TIMEOUT_MS,
      });
      if (applyRes.exitCode !== 0) {
        throw new Error(`git apply failed: ${applyRes.stderr.trim() || applyRes.stdout.trim()}`);
      }
    }

    for (const file of bundle.untrackedFiles) {
      const normalizedRel = path.normalize(file.relativePath);
      if (normalizedRel.startsWith('..') || path.isAbsolute(normalizedRel)) {
        throw new Error(`Refusing unsafe relative path in remote patch bundle: ${file.relativePath}`);
      }
      const dst = path.join(repoRoot, normalizedRel);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      if (file.sourcePath) await fs.copyFile(file.sourcePath, dst);
      else await fs.writeFile(dst, Buffer.from(file.contentBase64 ?? '', 'base64'));
    }

    return { appliedFiles: bundle.changedFiles };
  }

  async removeWorktree(runId: string): Promise<void> {
    const info = this.active.get(runId);
    if (!info) return;
    this.active.delete(runId);
    await execCapture('git', ['worktree', 'remove', '--force', info.worktreePath], {
      cwd: info.repoRoot,
      timeoutMs: 10_000,
    });
  }

  async cleanupAll(): Promise<void> {
    const ids = Array.from(this.active.keys());
    await Promise.all(ids.map((id) => this.removeWorktree(id)));
  }
}
