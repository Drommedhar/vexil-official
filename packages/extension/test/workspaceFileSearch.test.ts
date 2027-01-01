import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectWorkspaceFiles,
  filterAndRankWorkspaceFiles,
  resolveWorkspaceAttachment,
  resolveWorkspaceLink,
  workspaceImageData,
} from '../src/workspaceFileSearch.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFileEnsured(filePath: string, content = ''): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('workspaceFileSearch', () => {
  it('previews workspace images and rejects traversal and links to external directories', async () => {
    const root = await makeTempDir('vexil-preview-');
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await writeFileEnsured(path.join(workspace, 'build', 'shot 1.png'), 'png');
    await writeFileEnsured(path.join(outside, 'other.png'), 'outside');
    await writeFileEnsured(path.join(workspace, 'main.ts'), 'code');
    await fs.symlink(outside, path.join(workspace, 'linked'), 'junction');
    expect(await workspaceImageData(workspace, 'build/shot 1.png')).toBe('data:image/png;base64,cG5n');
    for (const file of ['main.ts', '../outside/other.png', 'linked/other.png', 'missing.jpg']) {
      expect(await workspaceImageData(workspace, file)).toBeUndefined();
    }
  });
  it('resolves chat links against workspace folders regardless of the launch directory', async () => {
    const root = await makeTempDir('vexil-links-');
    const alpha = path.join(root, 'alpha');
    const beta = path.join(root, 'beta');
    const folders = [{ name: 'alpha', fsPath: alpha }, { name: 'API', fsPath: beta }];
    const resolve = (target: string) => resolveWorkspaceLink(target, folders, alpha);
    const entry = path.join(beta, 'src', 'main.ts');
    const note = path.join(alpha, '.vexil', 'memory', 'handoffs', 'note.md');
    await writeFileEnsured(entry);
    await writeFileEnsured(note);
    await writeFileEnsured(path.join(alpha, 'API', 'src', 'main.ts'));

    expect(await resolve('./src/main.ts:12:3')).toBe(entry);
    expect(await resolve('API\\src\\main.ts#L3')).toBe(entry);
    expect(await resolve('beta/src/main.ts')).toBe(entry);
    expect(await resolve(entry)).toBe(entry);
    expect(await resolve('note.md')).toBe(note);
    expect(await resolve('package.json')).toBeUndefined();
  });

  it('indexes all workspace folders, deep subdirectories, hidden dirs, and >1500 files without truncation', async () => {
    const root = await makeTempDir('vexil-ws-search-');
    const alpha = path.join(root, 'alpha');
    const beta = path.join(root, 'beta');

    // Create >1500 files in alpha so the old 1500 findFiles cap would have truncated everything else
    await fs.mkdir(path.join(alpha, 'bulk'), { recursive: true });
    await Promise.all(
      Array.from({ length: 1600 }, (_, i) =>
        fs.writeFile(path.join(alpha, 'bulk', `item-${String(i).padStart(4, '0')}.txt`), ''),
      ),
    );

    await Promise.all([
      writeFileEnsured(path.join(alpha, 'a', 'b', 'c', 'd', 'deep-target.ts'), 'export const x = 1;'),
      writeFileEnsured(path.join(alpha, '.github', 'workflows', 'ci.yml'), 'name: ci'),
      writeFileEnsured(path.join(alpha, '.git', 'config'), 'ignored'),
      writeFileEnsured(path.join(alpha, 'node_modules', 'pkg', 'index.js'), 'ignored'),
      writeFileEnsured(path.join(alpha, '.pnpm-store', 'v3', 'blob'), 'ignored'),
      writeFileEnsured(path.join(alpha, '.vexil', 'worktrees', 'wt1', 'temp.ts'), 'ignored'),
      writeFileEnsured(path.join(beta, 'services', 'auth', 'token.ts'), 'export {};'),
      writeFileEnsured(path.join(beta, 'assets', 'logo.png'), 'png'),
    ]);

    const files = await collectWorkspaceFiles([
      { name: 'alpha', fsPath: alpha },
      { name: 'beta', fsPath: beta },
    ]);

    const rels = new Set(files.map((f) => f.relativePath));
    expect(rels.has('alpha/a/b/c/d/deep-target.ts')).toBe(true);
    expect(rels.has('alpha/.github/workflows/ci.yml')).toBe(true);
    expect(rels.has('beta/services/auth/token.ts')).toBe(true);
    expect(rels.has('beta/assets/logo.png')).toBe(true);

    // Ignored VCS/dependency/worktree dirs are excluded
    expect(rels.has('alpha/.git/config')).toBe(false);
    expect(rels.has('alpha/node_modules/pkg/index.js')).toBe(false);
    expect(rels.has('alpha/.pnpm-store/v3/blob')).toBe(false);
    expect(rels.has('alpha/.vexil/worktrees/wt1/temp.ts')).toBe(false);

    // Image flag works across folders
    const logo = files.find((f) => f.relativePath === 'beta/assets/logo.png');
    expect(logo?.isImage).toBe(true);

    // Search finds deep file and second workspace folder file despite >1600 bulk files
    expect(filterAndRankWorkspaceFiles(files, 'deep-target')[0]?.relativePath).toBe(
      'alpha/a/b/c/d/deep-target.ts',
    );
    expect(filterAndRankWorkspaceFiles(files, 'beta/services/auth')[0]?.relativePath).toBe(
      'beta/services/auth/token.ts',
    );
    // Windows backslashes and leading ./ are normalized
    expect(filterAndRankWorkspaceFiles(files, '.\\beta\\services\\auth\\token.ts')[0]?.relativePath).toBe(
      'beta/services/auth/token.ts',
    );
  });

  it('omits folder prefix in single-root workspaces and resolves multi-root attachments safely', async () => {
    const root = await makeTempDir('vexil-ws-single-');
    const app = path.join(root, 'app');
    const appExtra = path.join(root, 'app-extra');
    const shared = path.join(root, 'shared');

    const nestedFile = path.join(app, 'src', 'nested', 'util.ts');
    const sharedFile = path.join(shared, 'lib', 'types.ts');
    const outsideSibling = path.join(appExtra, 'secret.ts');
    await Promise.all([
      writeFileEnsured(nestedFile),
      writeFileEnsured(sharedFile),
      writeFileEnsured(outsideSibling),
    ]);

    const singleFiles = await collectWorkspaceFiles([{ name: 'app', fsPath: app }]);
    expect(singleFiles.map((f) => f.relativePath)).toEqual(['src/nested/util.ts']);

    const multiFolders = [
      { name: 'app', fsPath: app },
      { name: 'shared', fsPath: shared },
    ];
    expect(resolveWorkspaceAttachment(nestedFile, multiFolders)).toEqual({
      insideWorkspace: true,
      label: 'app/src/nested/util.ts',
    });
    expect(resolveWorkspaceAttachment(sharedFile, multiFolders)).toEqual({
      insideWorkspace: true,
      label: 'shared/lib/types.ts',
    });
    // Must not falsely match sibling directory with shared prefix ("app-extra" vs "app")
    expect(resolveWorkspaceAttachment(outsideSibling, multiFolders)).toEqual({
      insideWorkspace: false,
      label: 'secret.ts',
    });
  });
});
