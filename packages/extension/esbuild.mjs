import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..', '..');

const sharedOpts = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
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

if (process.platform === 'win32') {
  const { execFileSync } = await import('node:child_process');
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  execFileSync(compiler, [
    '/nologo', '/target:winexe', '/reference:System.Web.Extensions.dll',
    '/win32icon:' + path.join(__dirname, 'media/vexil.ico'),
    '/resource:' + path.join(__dirname, 'media/vexil-pending.ico') + ',pending.ico',
    '/out:' + path.join(__dirname, 'dist/VexilTray.exe'), path.join(__dirname, 'src/VexilTray.cs'),
  ], { stdio: 'inherit' });
}
