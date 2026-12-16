import fs from 'node:fs/promises';
import path from 'node:path';
import { execCapture } from '../process/processRegistry.js';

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

  getWorktree(runId: string): WorktreeInfo | undefined {
    return this.active.get(runId);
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
