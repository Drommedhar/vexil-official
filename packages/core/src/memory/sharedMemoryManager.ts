import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '../process/atomicFile.js';
import type {
  MemoryAuthorProvider,
  MemoryCategory,
  MemoryEntry,
  MemoryEntryMeta,
  MemoryScope,
  MemoryWriteInput,
} from '@drommedhar/shared';

export interface SharedMemoryOptions {
  workspaceMemoryDir: string;
  globalMemoryDir?: string;
  enableGlobalMemory?: boolean;
}

const CORE_FILES: Record<Exclude<MemoryCategory, 'handoffs' | 'entries'>, string> = {
  project: 'project.md',
  decisions: 'decisions.md',
  preferences: 'preferences.md',
};

const VALID_CATEGORIES = new Set<MemoryCategory>([
  'project',
  'decisions',
  'preferences',
  'handoffs',
  'entries',
]);

export class SharedMemoryManager {
  private readonly workspaceDir: string;
  private readonly globalDir: string | undefined;
  private readonly writeLocks = new Map<string, Promise<void>>();

  constructor(options: SharedMemoryOptions) {
    this.workspaceDir = path.resolve(options.workspaceMemoryDir);
    this.globalDir =
      options.enableGlobalMemory !== false
        ? path.resolve(options.globalMemoryDir ?? path.join(os.homedir(), '.vexil', 'memory'))
        : undefined;
  }

  getWorkspaceDir(): string {
    return this.workspaceDir;
  }

  getGlobalDir(): string | undefined {
    return this.globalDir;
  }

  getAllActiveDirs(): string[] {
    return this.globalDir ? [this.workspaceDir, this.globalDir] : [this.workspaceDir];
  }

  async ensureInitialized(): Promise<void> {
    await this.initScopeDir(this.workspaceDir);
    if (this.globalDir) {
      await this.initScopeDir(this.globalDir);
    }
  }

  private async initScopeDir(rootDir: string): Promise<void> {
    await fs.mkdir(path.join(rootDir, 'entries'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'handoffs'), { recursive: true });
    const indexPath = path.join(rootDir, 'INDEX.md');
    try {
      await fs.access(indexPath);
    } catch {
      await this.atomicWrite(
        indexPath,
        `# Combined Shared Memory Index\n\n_Shared across Codex, Claude Code, and Antigravity._\n\nNo entries yet.\n`,
      );
    }
  }

  private resolveScopeDir(scope: MemoryScope): string {
    if (scope === 'global') {
      if (!this.globalDir) {
        throw new Error('Global shared memory is disabled in settings.');
      }
      return this.globalDir;
    }
    return this.workspaceDir;
  }

  private async withWriteLock<T>(scopeDir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(scopeDir) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.writeLocks.set(scopeDir, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(scopeDir) === chained) {
        this.writeLocks.delete(scopeDir);
      }
    }
  }

  async writeEntry(input: MemoryWriteInput): Promise<MemoryEntryMeta> {
    const scope: MemoryScope = input.scope ?? 'workspace';
    const rootDir = this.resolveScopeDir(scope);

    return this.withWriteLock(rootDir, async () => {
      await this.initScopeDir(rootDir);

      const category: MemoryCategory = input.category ?? 'entries';
      const now = new Date().toISOString();
      const relativePath = this.determineRelativePath(category, input.title, input.filename);
      const absolutePath = this.safeJoin(rootDir, relativePath);

      await fs.mkdir(path.dirname(absolutePath), { recursive: true });

      const tags = Array.from(
        new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
      );

      let finalBody = input.content.trim();
      // For core category files (project.md, decisions.md, preferences.md), append if content exists and caller didn't overwrite explicitly.
      if (category in CORE_FILES && !input.filename) {
        const existing = await this.tryReadEntry(absolutePath, rootDir, scope);
        if (existing && existing.content.trim().length > 0 && !finalBody.startsWith('#')) {
          finalBody = `${existing.content.trim()}\n\n## ${input.title} (${now.slice(0, 10)})\n\n${finalBody}`;
        }
      }

      const serialized = serializeMarkdownWithFrontmatter(
        {
          title: input.title,
          category,
          tags,
          updatedAt: now,
          authorProvider: input.authorProvider ?? 'user',
          authorModel: input.authorModel,
          runId: input.runId,
        },
        finalBody,
      );

      await this.atomicWrite(absolutePath, serialized);
      await this.rebuildIndexUnlocked(rootDir, scope);

      const meta = parseEntryMeta(absolutePath, rootDir, scope, serialized);
      return meta;
    });
  }

  async listEntries(options?: {
    scope?: MemoryScope;
    query?: string;
    tags?: string[];
  }): Promise<MemoryEntryMeta[]> {
    const scopes: MemoryScope[] = options?.scope
      ? [options.scope]
      : this.globalDir
        ? ['workspace', 'global']
        : ['workspace'];

    const all: MemoryEntryMeta[] = [];
    for (const scope of scopes) {
      const rootDir = scope === 'global' ? this.globalDir : this.workspaceDir;
      if (!rootDir) continue;
      const files = await collectMarkdownFiles(rootDir);
      for (const filePath of files) {
        if (path.basename(filePath).toUpperCase() === 'INDEX.MD') continue;
        try {
          const raw = await fs.readFile(filePath, 'utf8');
          all.push(parseEntryMeta(filePath, rootDir, scope, raw));
        } catch {
          // Skip unreadable files.
        }
      }
    }

    let filtered = all;
    if (options?.tags && options.tags.length > 0) {
      const required = options.tags.map((t) => t.toLowerCase());
      filtered = filtered.filter((entry) =>
        required.every((tag) => entry.tags.includes(tag) || entry.category === tag),
      );
    }

    if (options?.query && options.query.trim().length > 0) {
      const q = options.query.trim().toLowerCase();
      const matched: MemoryEntryMeta[] = [];
      for (const meta of filtered) {
        const metaHit =
          meta.title.toLowerCase().includes(q) ||
          meta.summary.toLowerCase().includes(q) ||
          meta.tags.some((t) => t.includes(q)) ||
          meta.relativePath.toLowerCase().includes(q);
        if (metaHit) {
          matched.push(meta);
          continue;
        }
        try {
          const raw = await fs.readFile(meta.absolutePath, 'utf8');
          if (raw.toLowerCase().includes(q)) {
            matched.push(meta);
          }
        } catch {
          // Ignore.
        }
      }
      filtered = matched;
    }

    return filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async readEntry(targetPath: string, scope: MemoryScope = 'workspace'): Promise<MemoryEntry> {
    const rootDir = this.resolveScopeDir(scope);
    const absPath = path.isAbsolute(targetPath)
      ? this.assertInsideAllowedRoots(targetPath)
      : this.safeJoin(rootDir, targetPath);

    const effectiveScope: MemoryScope =
      this.globalDir && isPathInside(absPath, this.globalDir) ? 'global' : 'workspace';
    const effectiveRoot = effectiveScope === 'global' && this.globalDir ? this.globalDir : this.workspaceDir;

    const raw = await fs.readFile(absPath, 'utf8');
    const meta = parseEntryMeta(absPath, effectiveRoot, effectiveScope, raw);
    const { body } = splitFrontmatter(raw);
    return { meta, content: body };
  }

  async buildContextBriefing(maxChars = 4000): Promise<string> {
    await this.ensureInitialized();
    const entries = await this.listEntries();
    if (entries.length === 0) {
      return [
        '<shared_memory>',
        `Combined memory folder: ${this.workspaceDir}${this.globalDir ? ` (global: ${this.globalDir})` : ''}`,
        'No memory notes recorded yet. Use `memory_write` to persist important architecture facts, decisions, or handoff notes for all providers (Codex, Claude Code, Antigravity).',
        '</shared_memory>',
      ].join('\n');
    }

    const lines: string[] = [
      '<shared_memory>',
      `Combined memory folder: ${this.workspaceDir}${this.globalDir ? ` (global: ${this.globalDir})` : ''}`,
      'Available notes (read details via `memory_read` or search via `memory_search`; save new shared findings via `memory_write`):',
    ];

    let usedChars = lines.join('\n').length;

    for (const meta of entries) {
      const tagStr = meta.tags.length > 0 ? ` [${meta.tags.join(', ')}]` : '';
      const line = `- (${meta.scope}) ${meta.relativePath}: **${meta.title}**${tagStr} — ${meta.summary} (by ${meta.authorProvider})`;
      if (usedChars + line.length + 1 > maxChars - 200) break;
      lines.push(line);
      usedChars += line.length + 1;
    }

    lines.push('</shared_memory>');
    return lines.join('\n');
  }

  async importExistingContextFiles(workspaceRoot: string): Promise<MemoryEntryMeta[]> {
    const candidates = [
      { file: path.join(workspaceRoot, 'CLAUDE.md'), title: 'Imported CLAUDE.md', tag: 'claude-md' },
      { file: path.join(workspaceRoot, 'AGENTS.md'), title: 'Imported AGENTS.md', tag: 'agents-md' },
      {
        file: path.join(workspaceRoot, '.gemini', 'GEMINI.md'),
        title: 'Imported GEMINI.md',
        tag: 'gemini-md',
      },
    ];

    const imported: MemoryEntryMeta[] = [];
    for (const item of candidates) {
      try {
        const content = await fs.readFile(item.file, 'utf8');
        if (!content.trim()) continue;
        const meta = await this.writeEntry({
          title: item.title,
          category: 'entries',
          content,
          tags: ['imported', item.tag],
          scope: 'workspace',
          authorProvider: 'user',
          filename: `entries/imported-${item.tag}.md`,
        });
        imported.push(meta);
      } catch {
        // Source file doesn't exist — skip cleanly.
      }
    }
    return imported;
  }

  private async rebuildIndexUnlocked(rootDir: string, scope: MemoryScope): Promise<void> {
    const files = await collectMarkdownFiles(rootDir);
    const metas: MemoryEntryMeta[] = [];
    for (const f of files) {
      if (path.basename(f).toUpperCase() === 'INDEX.MD') continue;
      try {
        const raw = await fs.readFile(f, 'utf8');
        metas.push(parseEntryMeta(f, rootDir, scope, raw));
      } catch {
        // Ignore.
      }
    }
    metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const lines = [
      `# Combined Shared Memory Index (${scope})`,
      '',
      `_Auto-generated by DrommedharHarness. Shared across Codex, Claude Code, and Antigravity._`,
      '',
      `| Path | Title | Category | Tags | Author | Updated |`,
      `| :--- | :--- | :--- | :--- | :--- | :--- |`,
    ];

    for (const m of metas) {
      const author = m.authorModel ? `${m.authorProvider} (${m.authorModel})` : m.authorProvider;
      const tags = m.tags.join(', ');
      lines.push(
        `| \`${m.relativePath}\` | ${m.title.replace(/\|/g, '/')} | ${m.category} | ${tags} | ${author} | ${m.updatedAt.slice(0, 16).replace('T', ' ')} |`,
      );
    }

    await this.atomicWrite(path.join(rootDir, 'INDEX.md'), `${lines.join('\n')}\n`);
  }

  private determineRelativePath(
    category: MemoryCategory,
    title: string,
    explicitFilename?: string,
  ): string {
    if (explicitFilename && explicitFilename.trim().length > 0) {
      const cleaned = explicitFilename.trim().replace(/\\/g, '/').replace(/^\/+/, '');
      return cleaned.endsWith('.md') ? cleaned : `${cleaned}.md`;
    }
    if (category in CORE_FILES) {
      return CORE_FILES[category as keyof typeof CORE_FILES];
    }
    const slug = slugify(title) || `note-${Date.now()}`;
    const folder = category === 'handoffs' ? 'handoffs' : 'entries';
    return `${folder}/${slug}.md`;
  }

  private safeJoin(rootDir: string, relativePath: string): string {
    const resolved = path.resolve(rootDir, relativePath);
    if (!isPathInside(resolved, rootDir)) {
      throw new Error(`Memory path escapes memory root: ${relativePath}`);
    }
    return resolved;
  }

  private assertInsideAllowedRoots(absPath: string): string {
    const resolved = path.resolve(absPath);
    if (isPathInside(resolved, this.workspaceDir)) return resolved;
    if (this.globalDir && isPathInside(resolved, this.globalDir)) return resolved;
    throw new Error(`Memory path is outside allowed shared memory directories: ${absPath}`);
  }

  private async tryReadEntry(
    absPath: string,
    rootDir: string,
    scope: MemoryScope,
  ): Promise<MemoryEntry | undefined> {
    try {
      const raw = await fs.readFile(absPath, 'utf8');
      return {
        meta: parseEntryMeta(absPath, rootDir, scope, raw),
        content: splitFrontmatter(raw).body,
      };
    } catch {
      return undefined;
    }
  }

  private async atomicWrite(filePath: string, content: string): Promise<void> {
    await atomicWriteFile(filePath, content);
  }
}

function isPathInside(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdownFiles(full)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

function serializeMarkdownWithFrontmatter(
  fields: {
    title: string;
    category: MemoryCategory;
    tags: string[];
    updatedAt: string;
    authorProvider: MemoryAuthorProvider;
    authorModel?: string;
    runId?: string;
  },
  body: string,
): string {
  const lines = [
    '---',
    `title: ${JSON.stringify(fields.title)}`,
    `category: ${fields.category}`,
    `tags: [${fields.tags.map((t) => JSON.stringify(t)).join(', ')}]`,
    `updatedAt: ${fields.updatedAt}`,
    `authorProvider: ${fields.authorProvider}`,
  ];
  if (fields.authorModel) lines.push(`authorModel: ${JSON.stringify(fields.authorModel)}`);
  if (fields.runId) lines.push(`runId: ${JSON.stringify(fields.runId)}`);
  lines.push('---', '', body.trim(), '');
  return lines.join('\n');
}

function splitFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  const trimmed = raw.replace(/^\uFEFF/, '');
  if (!trimmed.startsWith('---\n') && !trimmed.startsWith('---\r\n')) {
    return { frontmatter: {}, body: trimmed };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(trimmed);
  if (!match) return { frontmatter: {}, body: trimmed };

  const fm: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) fm[key] = val;
  }
  return { frontmatter: fm, body: match[2] ?? '' };
}

function parseJsonStringOrRaw(val: string | undefined): string | undefined {
  if (!val) return undefined;
  if (val.startsWith('"') && val.endsWith('"')) {
    try {
      return JSON.parse(val) as string;
    } catch {
      return val.slice(1, -1);
    }
  }
  return val;
}

function parseTagArray(val: string | undefined): string[] {
  if (!val) return [];
  try {
    const parsed = JSON.parse(val) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase());
    }
  } catch {
    // Fallback comma-split
  }
  return val
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter(Boolean);
}

function parseEntryMeta(
  absolutePath: string,
  rootDir: string,
  scope: MemoryScope,
  raw: string,
): MemoryEntryMeta {
  const { frontmatter, body } = splitFrontmatter(raw);
  const relativePath = path.relative(rootDir, absolutePath).replace(/\\/g, '/');

  const rawCategory = parseJsonStringOrRaw(frontmatter.category) as MemoryCategory | undefined;
  const inferredCategory: MemoryCategory =
    rawCategory && VALID_CATEGORIES.has(rawCategory)
      ? rawCategory
      : relativePath.startsWith('handoffs/')
        ? 'handoffs'
        : relativePath === 'project.md'
          ? 'project'
          : relativePath === 'decisions.md'
            ? 'decisions'
            : relativePath === 'preferences.md'
              ? 'preferences'
              : 'entries';

  const title =
    parseJsonStringOrRaw(frontmatter.title) ||
    body.match(/^#\s+(.+)$/m)?.[1]?.trim() ||
    path.basename(absolutePath, '.md');

  const firstContentLine =
    body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#')) ?? '';

  const authorRaw = parseJsonStringOrRaw(frontmatter.authorProvider);
  const authorProvider: MemoryAuthorProvider =
    authorRaw === 'codex' || authorRaw === 'claude' || authorRaw === 'antigravity'
      ? authorRaw
      : 'user';

  return {
    id: `${scope}:${relativePath}`,
    title,
    relativePath,
    absolutePath,
    scope,
    category: inferredCategory,
    tags: parseTagArray(frontmatter.tags),
    updatedAt: parseJsonStringOrRaw(frontmatter.updatedAt) ?? new Date(0).toISOString(),
    authorProvider,
    authorModel: parseJsonStringOrRaw(frontmatter.authorModel),
    runId: parseJsonStringOrRaw(frontmatter.runId),
    summary: firstContentLine.slice(0, 140),
  };
}
