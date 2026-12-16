import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface ExecCaptureOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
}

export interface ExecCaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export class ProcessRegistry {
  private readonly children = new Map<number, ChildProcess>();

  track(child: ChildProcess): void {
    if (child.pid === undefined) return;
    const pid = child.pid;
    this.children.set(pid, child);
    child.once('exit', () => {
      this.children.delete(pid);
    });
    child.once('error', () => {
      this.children.delete(pid);
    });
  }

  get activeCount(): number {
    return this.children.size;
  }

  async killProcess(child: ChildProcess, graceMs = 1500): Promise<void> {
    const pid = child.pid;
    if (pid === undefined || child.exitCode !== null || child.killed) {
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch {
      // Process may have already exited between check and signal.
    }

    const exited = await waitForExit(child, graceMs);
    if (exited) return;

    await forceKillTree(pid);
  }

  async disposeAll(): Promise<void> {
    const list = Array.from(this.children.values());
    await Promise.all(list.map((child) => this.killProcess(child, 800)));
    this.children.clear();
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

export function forceKillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => resolve());
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
    resolve();
  });
}

export function spawnSafe(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptions, 'shell'> = {},
  registry?: ProcessRegistry,
): ChildProcess {
  const needsCmdWrapper =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);

  const child = needsCmdWrapper
    ? spawn('cmd.exe', ['/d', '/s', '/c', command, ...args], {
        ...options,
        shell: false,
        windowsHide: true,
      })
    : spawn(command, [...args], {
        ...options,
        shell: false,
        windowsHide: true,
      });

  registry?.track(child);
  return child;
}

export async function execCapture(
  command: string,
  args: readonly string[],
  options: ExecCaptureOptions = {},
  registry?: ProcessRegistry,
): Promise<ExecCaptureResult> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const child = spawnSafe(
    command,
    args,
    {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
    registry,
  );

  let stdout = '';
  let stderr = '';
  let timedOut = false;

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  if (options.stdin !== undefined && child.stdin) {
    child.stdin.write(options.stdin);
    child.stdin.end();
  } else {
    child.stdin?.end();
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        void forceKillTree(child.pid);
      }
    }, timeoutMs);

    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: null,
        stdout,
        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
        timedOut,
      });
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });
  });
}

export async function resolveBinary(
  binaryName: string,
  explicitPath?: string,
): Promise<string | undefined> {
  if (explicitPath && explicitPath.trim().length > 0) {
    const trimmed = explicitPath.trim();
    if (fs.existsSync(trimmed)) {
      return trimmed;
    }
    return undefined;
  }

  if (path.isAbsolute(binaryName) && fs.existsSync(binaryName)) {
    return binaryName;
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const result = await execCapture(locator, [binaryName], { timeoutMs: 5000 });
  if (result.exitCode !== 0) {
    return undefined;
  }

  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (process.platform === 'win32') {
    const exeMatch = lines.find((line) => /\.exe$/i.test(line));
    if (exeMatch) return exeMatch;
    const cmdMatch = lines.find((line) => /\.(cmd|bat)$/i.test(line));
    if (cmdMatch) return cmdMatch;
  }

  return lines[0];
}

let cachedNodeRuntime: { command: string; extraEnv: Record<string, string> } | undefined;

/**
 * Resolves a real Node.js executable for spawning local helper scripts (MCP stdio server,
 * Claude statusLine collector). Inside the VS Code Extension Host `process.execPath` is
 * Electron (`Code.exe`), which would launch VS Code instead of Node unless we resolve `node`
 * or set `ELECTRON_RUN_AS_NODE=1`.
 */
export async function resolveNodeRuntime(): Promise<{
  command: string;
  extraEnv: Record<string, string>;
}> {
  if (cachedNodeRuntime) return cachedNodeRuntime;

  const isElectron =
    typeof process.versions.electron === 'string' ||
    /code(\s+-\s+insiders)?\.exe$/i.test(path.basename(process.execPath));

  if (!isElectron) {
    cachedNodeRuntime = { command: process.execPath, extraEnv: {} };
    return cachedNodeRuntime;
  }

  const nodeBin = await resolveBinary('node');
  if (nodeBin) {
    cachedNodeRuntime = { command: nodeBin, extraEnv: {} };
    return cachedNodeRuntime;
  }

  cachedNodeRuntime = {
    command: process.execPath,
    extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
  };
  return cachedNodeRuntime;
}
