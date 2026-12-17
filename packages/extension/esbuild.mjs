import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const vsManifestPath = path.join(root, 'packages/vs-extension/source.extension.vsixmanifest');
const vsManifestMatch = fs.existsSync(vsManifestPath)
  ? /Identity[^>]*Version="([^"]+)"/.exec(fs.readFileSync(vsManifestPath, 'utf8'))
  : null;
const version = vsManifestMatch?.[1] ?? (typeof pkg.version === 'string' ? pkg.version : '0.1.24');

const sharedOpts = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  define: {
    __VEXIL_VERSION__: JSON.stringify(version),
  },
  alias: {
    '@drommedhar/shared': path.join(root, 'packages/shared/src/index.ts'),
    '@drommedhar/core': path.join(root, 'packages/core/src/index.ts'),
  },
};

await Promise.all([
  ...['helper', 'vexil'].map(name => esbuild.build({
    ...sharedOpts,
    entryPoints: [path.join(__dirname, 'src', name + '.ts')],
    outfile: path.join(__dirname, 'dist', name + '.js'),
  })),
  esbuild.build({
    ...sharedOpts,
    entryPoints: [path.join(__dirname, 'src/extension.ts')],
    outfile: path.join(__dirname, 'dist/extension.js'),
    external: ['vscode'],
  }),
  esbuild.build({
    ...sharedOpts,
    entryPoints: [path.join(root, 'packages/core/src/mcp/stdioServer.ts')],
    outfile: path.join(__dirname, 'dist/mcp-server.js'),
  }),
  esbuild.build({
    ...sharedOpts,
    entryPoints: [path.join(root, 'packages/core/src/providers/claude/statusLineCollector.ts')],
    outfile: path.join(__dirname, 'dist/claude-statusline.js'),
  }),
]);

// Copy vexil.png beside dist binaries so standalone helper & macOS tray can display the icon.
const logoSrc = path.join(__dirname, 'media/vexil.png');
if (fs.existsSync(logoSrc)) {
  fs.copyFileSync(logoSrc, path.join(__dirname, 'dist/vexil.png'));
}

if (process.platform === 'win32') {
  const { execFileSync } = await import('node:child_process');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  execFileSync(compiler, [
    '/nologo', '/target:winexe', '/reference:System.Web.Extensions.dll',
    '/win32icon:' + path.join(__dirname, 'media/vexil.ico'),
    '/resource:' + path.join(__dirname, 'media/vexil-pending.ico') + ',pending.ico',
    '/out:' + path.join(__dirname, 'dist/VexilTray.exe'), path.join(__dirname, 'src/VexilTray.cs'),
  ], { stdio: 'inherit' });
} else if (process.platform === 'darwin') {
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const modCache = path.join(os.tmpdir(), 'vexil-swift-modcache');
  fs.mkdirSync(modCache, { recursive: true });
  const trayOut = path.join(__dirname, 'dist/VexilTray');
  try {
    execFileSync('swiftc', [
      '-O',
      '-module-cache-path', modCache,
      '-framework', 'Cocoa',
      '-o', trayOut,
      path.join(__dirname, 'src/VexilTray.swift'),
    ], { stdio: 'inherit' });

    // Sign VexilTray with the best available Apple signing identity (SHA-1 hash avoids duplicate-name ambiguity)
    let identity = process.env.VEXIL_CODESIGN_IDENTITY || '';
    if (!identity) {
      try {
        const listed = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const lines = listed.split(/\r?\n/);
        const pickHash = (pattern) => {
          for (const line of lines) {
            const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line);
            if (m && pattern.test(m[2])) return m[1];
          }
          return '';
        };
        identity = pickHash(/Developer ID Application/i) || pickHash(/Apple Development/i);
      } catch {
        // Keychain unavailable; fall back to ad-hoc.
      }
    }
    try {
      const signArgs = identity
        ? ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, trayOut]
        : ['--force', '--sign', '-', trayOut];
      execFileSync('codesign', signArgs, { stdio: 'inherit' });
    } catch (signErr) {
      console.warn('[esbuild] Warning: could not sign VexilTray:', signErr instanceof Error ? signErr.message : signErr);
    }
  } catch (err) {
    console.warn('[esbuild] Warning: could not compile macOS VexilTray via swiftc:', err instanceof Error ? err.message : err);
  }
}
