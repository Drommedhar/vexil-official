import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');
const extDist = path.join(root, 'packages/extension/dist');
const outDir = path.join(__dirname, 'dist');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'packages/extension/package.json'), 'utf8'));
const version = typeof pkg.version === 'string' ? pkg.version : '0.1.25';

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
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
  entryPoints: [path.join(__dirname, 'src/cli.ts')],
  outfile: path.join(outDir, 'vexil-app.js'),
});

// Copy companion helper runtime & webview assets so packages/desktop/dist is self-contained
const companionFiles = [
  'helper.js',
  'vexil.js',
  'mcp-server.js',
  'claude-statusline.js',
  'vexil.png',
  'VexilTray.exe',
  'VexilTray',
];
for (const file of companionFiles) {
  const src = path.join(extDist, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(outDir, file));
  }
}

const webviewSrc = path.join(extDist, 'webview');
const webviewDst = path.join(outDir, 'webview');
if (fs.existsSync(webviewSrc)) {
  fs.rmSync(webviewDst, { recursive: true, force: true });
  fs.cpSync(webviewSrc, webviewDst, { recursive: true });
}

if (process.platform === 'win32' && process.env.VEXIL_SKIP_NATIVE_APP !== '1') {
  try {
    const csproj = path.join(__dirname, 'native-win/VexilApp.csproj');
    if (fs.existsSync(csproj)) {
      execFileSync(
        'dotnet',
        ['build', csproj, '-c', 'Release', '-o', outDir, '--nologo', '-v', 'minimal'],
        { stdio: 'inherit' },
      );
    }
  } catch (err) {
    console.warn(
      '[desktop] Warning: could not compile Windows native WebView2 shell (browser/CLI mode still works):',
      err instanceof Error ? err.message : err,
    );
  }
} else if (process.platform === 'darwin' && process.env.VEXIL_SKIP_NATIVE_APP !== '1') {
  try {
    const swiftSrc = path.join(__dirname, 'native-mac/VexilApp.swift');
    if (fs.existsSync(swiftSrc)) {
      execFileSync(
        'swiftc',
        ['-O', '-framework', 'Cocoa', '-framework', 'WebKit', '-o', path.join(outDir, 'VexilApp'), swiftSrc],
        { stdio: 'inherit' },
      );
    }
  } catch (err) {
    console.warn(
      '[desktop] Warning: could not compile macOS WKWebView shell (browser/CLI mode still works):',
      err instanceof Error ? err.message : err,
    );
  }
}
