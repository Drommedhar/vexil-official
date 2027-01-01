import fs from 'node:fs/promises';
import path from 'node:path';

export interface WorkspaceFileItem {
  relativePath: string;
  absolutePath: string;
  basename: string;
  isImage: boolean;
}

export interface WorkspaceFolderDescriptor {
  name: string;
  fsPath: string;
}

export async function resolveWorkspaceLink(
  raw: string,
  folders: readonly WorkspaceFolderDescriptor[],
  workspaceRoot?: string,
  memoryDir = '.vexil/memory',
  allowParent = false,
): Promise<string | undefined> {
  const cleaned = raw.trim().replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
  if (!cleaned) return undefined;
  const target = path.normalize(cleaned.replace(/\\/g, '/'));
  const candidates = new Set<string>();
  if (path.isAbsolute(target)) {
    candidates.add(target);
  } else {
    const [prefix = '', ...rest] = target.split(path.sep);
    const matchesPrefix = (name: string) => process.platform === 'win32'
      ? name.toLowerCase() === prefix.toLowerCase()
      : name === prefix;
    for (const folder of folders) {
      const names = [folder.name, path.basename(folder.fsPath)];
      if (rest.length && names.some(matchesPrefix)) {
        candidates.add(path.join(folder.fsPath, ...rest));
      }
    }
    for (const folder of folders) candidates.add(path.join(folder.fsPath, target));
    if (workspaceRoot) {
      candidates.add(path.join(workspaceRoot, target));
      const memory = path.resolve(workspaceRoot, memoryDir);
      candidates.add(path.join(memory, target));
      candidates.add(path.join(memory, 'handoffs', target));
    }
  }
  for (const candidate of candidates) {
    if (await fs.stat(candidate).catch(() => undefined)) return candidate;
  }
  if (allowParent) {
    for (const candidate of candidates) {
      const parent = path.dirname(candidate);
      if (await fs.stat(parent).then(stat => stat.isDirectory(), () => false)) return parent;
    }
  }
  return undefined;
}

const PREVIEW_TYPES: Record<string, string> = {
  '.png': 'png', '.jpeg': 'jpeg', '.jpg': 'jpeg', '.webp': 'webp', '.gif': 'gif',
  '.bmp': 'bmp', '.avif': 'avif', '.svg': 'svg+xml', '.ico': 'x-icon',
};

export async function workspaceImageData(root: string, file: string): Promise<string | undefined> {
  const mime = PREVIEW_TYPES[path.extname(file).toLowerCase()];
  if (!mime || /[:\x00-\x1f]/.test(file) || path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return;
  try {
    const base = await fs.realpath(root);
    const target = await fs.realpath(path.join(base, file));
    const relative = path.relative(base, target);
    if (relative.startsWith('..') || path.isAbsolute(relative) || PREVIEW_TYPES[path.extname(target).toLowerCase()] !== mime) return;
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > 12 * 1024 * 1024) return;
    return 'data:image/' + mime + ';base64,' + (await fs.readFile(target)).toString('base64');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const SKIPPED_DIR_NAMES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm-store',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.parcel-cache',
  '.gradle',
  '.cache',
  'Pods',
  'DerivedData',
]);

const SKIPPED_RELATIVE_PATHS = new Set(['.vexil/worktrees', '.drommedhar/worktrees']);

const DEFAULT_MAX_FILES_PER_FOLDER = 25_000;
const DIR_READ_BATCH_SIZE = 16;

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function dedupeKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function shouldSkipDirectory(name: string, relDirPosix: string): boolean {
  if (SKIPPED_DIR_NAMES.has(name)) return true;
  if (SKIPPED_RELATIVE_PATHS.has(relDirPosix)) return true;
  return false;
}

async function walkFolderFiles(
  folder: WorkspaceFolderDescriptor,
  includeFolderPrefix: boolean,
  maxFiles: number,
): Promise<WorkspaceFileItem[]> {
  const rootPath = path.resolve(folder.fsPath);
  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(dedupeKey(await fs.realpath(rootPath)));
  } catch {
    return [];
  }

  const results: WorkspaceFileItem[] = [];
  const queue: Array<{ absDir: string; relDir: string }> = [{ absDir: rootPath, relDir: '' }];

  while (queue.length > 0 && results.length < maxFiles) {
    const batch = queue.splice(0, DIR_READ_BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (dir) => {
        try {
          const entries = await fs.readdir(dir.absDir, { withFileTypes: true });
          return { dir, entries };
        } catch {
          return { dir, entries: [] };
        }
      }),
    );

    for (const { dir, entries } of batchResults) {
      if (results.length >= maxFiles) break;

      for (const entry of entries) {
        if (results.length >= maxFiles) break;

        const name = entry.name;
        const absPath = path.join(dir.absDir, name);
        const relPosix = dir.relDir ? `${dir.relDir}/${name}` : name;

        let isDir = entry.isDirectory();
        let isFile = entry.isFile();

        if (entry.isSymbolicLink()) {
          try {
            const st = await fs.stat(absPath);
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch {
            continue;
          }
        }

        if (isDir) {
          if (shouldSkipDirectory(name, relPosix)) continue;
          try {
            const realKey = dedupeKey(await fs.realpath(absPath));
            if (visitedRealDirs.has(realKey)) continue;
            visitedRealDirs.add(realKey);
          } catch {
            continue;
          }
          queue.push({ absDir: absPath, relDir: relPosix });
          continue;
        }

        if (!isFile) continue;

        const displayRel = includeFolderPrefix ? `${folder.name}/${relPosix}` : relPosix;
        results.push({
          relativePath: displayRel,
          absolutePath: absPath,
          basename: name,
          isImage: IMAGE_EXTS.has(path.extname(name).toLowerCase()),
        });
      }
    }
  }

  return results;
}

export async function collectWorkspaceFiles(
  folders: readonly WorkspaceFolderDescriptor[],
  options?: { maxFilesPerFolder?: number; includeFolderPrefix?: boolean },
): Promise<WorkspaceFileItem[]> {
  if (folders.length === 0) return [];
  const includeFolderPrefix = options?.includeFolderPrefix ?? folders.length > 1;
  const maxFilesPerFolder = options?.maxFilesPerFolder ?? DEFAULT_MAX_FILES_PER_FOLDER;

  const perFolder = await Promise.all(
    folders.map((folder) => walkFolderFiles(folder, includeFolderPrefix, maxFilesPerFolder)),
  );

  const seen = new Set<string>();
  const combined: WorkspaceFileItem[] = [];
  for (const list of perFolder) {
    for (const item of list) {
      const key = dedupeKey(item.absolutePath);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(item);
    }
  }

  combined.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return combined;
}

export function filterAndRankWorkspaceFiles(
  files: readonly WorkspaceFileItem[],
  query: string,
  limit = 20,
): WorkspaceFileItem[] {
  const q = toPosixPath(query.trim()).replace(/^\.\//, '').toLowerCase();

  if (!q) {
    return [...files]
      .sort((a, b) => {
        const depthDiff = a.relativePath.split('/').length - b.relativePath.split('/').length;
        return depthDiff || a.relativePath.localeCompare(b.relativePath);
      })
      .slice(0, limit);
  }

  const scored: Array<{ item: WorkspaceFileItem; score: number }> = [];

  for (const item of files) {
    const rel = item.relativePath.toLowerCase();
    const base = item.basename.toLowerCase();
    let score = 0;

    if (rel === q) {
      score = 120;
    } else if (base === q) {
      score = 110;
    } else if (rel.endsWith(`/${q}`)) {
      score = 100;
    } else if (base.startsWith(q)) {
      score = 90;
    } else if (rel.startsWith(q)) {
      score = 85;
    } else if (rel.includes(`/${q}`)) {
      score = 75;
    } else if (base.includes(q)) {
      score = 70;
    } else if (rel.includes(q)) {
      score = 55;
    } else if (isSubsequence(q, base)) {
      score = 40;
    } else if (isSubsequence(q, rel)) {
      score = 25;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.item.relativePath.length - b.item.relativePath.length ||
        a.item.relativePath.localeCompare(b.item.relativePath),
    )
    .slice(0, limit)
    .map((entry) => entry.item);
}

export function resolveWorkspaceAttachment(
  fsPath: string,
  folders: readonly WorkspaceFolderDescriptor[],
): { insideWorkspace: boolean; label: string } {
  const abs = path.resolve(fsPath);
  const multiRoot = folders.length > 1;

  for (const folder of folders) {
    const folderRoot = path.resolve(folder.fsPath);
    const rel = path.relative(folderRoot, abs);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
      const relPosix = toPosixPath(rel);
      return {
        insideWorkspace: true,
        label: multiRoot ? `${folder.name}/${relPosix}` : relPosix,
      };
    }
  }

  return {
    insideWorkspace: false,
    label: path.basename(abs),
  };
}

function isSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}
