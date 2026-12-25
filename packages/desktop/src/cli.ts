import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { startStandaloneServer } from './server.js';

function parseArgs(argv: string[]) {
  let workspace: string | undefined;
  let storageDir: string | undefined;
  let port = 0;
  let serverOnly = false;
  let browserOnly = false;
  let hasNativeDialogs = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--server-only') {
      serverOnly = true;
    } else if (arg === '--browser') {
      browserOnly = true;
    } else if (arg === '--native-dialogs') {
      hasNativeDialogs = true;
    } else if (arg === '--storage' && argv[i + 1]) {
      storageDir = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      port = parseInt(argv[++i]!, 10) || 0;
    } else if (!arg.startsWith('-') && !workspace) {
      workspace = arg;
    }
  }

  return { workspace, storageDir, port, serverOnly, browserOnly, hasNativeDialogs };
}

function resolveWebviewDir(): string {
  const candidates = [
    path.join(__dirname, 'webview'),
    path.resolve(__dirname, '../../extension/dist/webview'),
    path.resolve(__dirname, '../dist/webview'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) {
      return c;
    }
  }
  return candidates[0]!;
}

function tryOpenAppWindow(url: string): boolean {
  if (process.platform === 'win32') {
    const edgePaths = [
      path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
      path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    ];
    for (const browser of edgePaths) {
      if (fs.existsSync(browser)) {
        const child = spawn(browser, [`--app=${url}`, '--window-size=1320,860'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return true;
      }
    }
    const fallback = spawn('cmd.exe', ['/c', 'start', '""', url], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    fallback.unref();
    return true;
  }

  if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  }

  const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  // If invoked directly (not --server-only and not --browser), launch the native desktop shell if present!
  if (!opts.serverOnly && !opts.browserOnly) {
    const nativeExe =
      process.platform === 'win32'
        ? path.join(__dirname, 'Vexil.exe')
        : process.platform === 'darwin'
          ? path.join(__dirname, 'VexilApp')
          : undefined;
    if (nativeExe && fs.existsSync(nativeExe)) {
      const nativeArgs: string[] = [];
      if (opts.workspace) nativeArgs.push(opts.workspace);
      if (opts.storageDir) nativeArgs.push('--storage', opts.storageDir);
      const child = spawn(nativeExe, nativeArgs, {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return;
    }
  }

  const handle = await startStandaloneServer({
    webviewDir: resolveWebviewDir(),
    storageDir: opts.storageDir,
    initialWorkspace: opts.workspace,
    port: opts.port,
    hasNativeDialogs: opts.hasNativeDialogs,
  });

  if (opts.serverOnly) {
    process.stdout.write(
      JSON.stringify({ url: handle.url, port: handle.port, token: handle.token }) + '\n',
    );
  } else {
    process.stdout.write(`Vexil standalone app running at ${handle.url}\n`);
    tryOpenAppWindow(handle.url);
  }

  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
