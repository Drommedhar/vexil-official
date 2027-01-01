const KNOWN_FILE_EXTS = new Set([
  'md', 'txt', 'log', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'xml', 'xaml', 'ini', 'cfg', 'conf', 'env',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'css', 'scss', 'less', 'html', 'htm', 'svg',
  'c', 'h', 'cc', 'hh', 'cpp', 'hpp', 'cxx', 'hxx', 'inl', 'cs', 'csproj', 'sln', 'props', 'targets',
  'vsix', 'vsixmanifest', 'vsct', 'py', 'pyi', 'rs', 'go', 'java', 'kt', 'swift', 'rb', 'php', 'lua',
  'hlsl', 'glsl', 'wgsl', 'fx', 'shader', 'cmake', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'bat', 'cmd',
  'avif', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'dds', 'tga', 'pdf', 'csv', 'tsv', 'sql',
  'exe', 'dll', 'pdb', 'lib', 'so', 'dylib', 'zip', '7z', 'tar', 'gz', 'diff', 'patch', 'lock',
]);

const KNOWN_REL_ROOTS = new Set([
  '.vexil', '.git', '.github', '.vscode', '.gemini',
  'src', 'packages', 'scripts', 'dist', 'docs', 'test', 'tests', 'include', 'lib', 'bin', 'build', 'out',
  'assets', 'media', 'resources', 'config', 'tools', 'third_party', 'vendor', 'engine', 'shaders',
]);

const TRAILING_PUNCT_RE = /[.,;:!?)]+$/;
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i;

export function stripPathLocationSuffix(raw: string): string {
  return raw.replace(LINE_SUFFIX_RE, '');
}

function getExtension(p: string): string | undefined {
  const base = p.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

export function normalizeFileHref(href: string): string | undefined {
  let file = href.trim().replace(/\s+"[^"]*"$/, '').replace(/^<(.+)>$/, '$1');
  if (!file || file.startsWith('#')) return;
  if (/^file:\/\//i.test(file)) {
    file = file.slice(7);
    if (!file.startsWith('/') && !/^[a-z]:/i.test(file)) file = '//' + file;
  }
  try {
    file = decodeURIComponent(file);
  } catch {
    return;
  }
  file = stripPathLocationSuffix(file.replace(/^\/(?=[a-z]:[\\/])/i, ''));
  if (/[\x00-\x1f<>|"*?]/.test(file) || /^(?![a-z]:[\\/])[a-z][a-z0-9+.-]*:/i.test(file)) return;
  if (isLikelyFilePath(file)) return file;
  if (/^(?:[a-z]:[\\/]|\/|\.{1,2}[\\/])/i.test(file) || KNOWN_FILE_EXTS.has(getExtension(file) ?? '')) return file;
}

export function absoluteFilePath(file: string, root?: string): string {
  if (!root || /^(?:[a-z]:[\\/]|[\\/])/i.test(file)) return file;
  const sep = root.includes('\\') ? '\\' : '/';
  return root.replace(/[\\/]$/, '') + sep + file.replace(/^\.[\\/]/, '').replace(/[\\/]/g, sep);
}

export function isLikelyFilePath(candidate: string): boolean {
  const raw = candidate.trim();
  if (!raw || raw.length < 3 || raw.length > 320) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return false;
  if (/^mailto:/i.test(raw)) return false;

  const withoutLoc = stripPathLocationSuffix(raw);
  if (!withoutLoc) return false;

  // Windows absolute path: C:\foo or D:/git/Repo
  if (/^[A-Za-z]:[\\/][^\s<>"'|?*]+$/.test(withoutLoc)) return true;

  // Windows UNC path: \\server\share\...
  if (/^\\\\[^\s<>"'|?*\\]+\\[^\s<>"'|?*]+$/.test(withoutLoc)) return true;

  // Explicit relative dot-slash path: ./foo or ../foo
  if (/^\.{1,2}[\\/][^\s<>"'|?*]+$/.test(withoutLoc)) return true;

  // Unix-like absolute path with at least two segments: /usr/local/bin or /app/src/index.ts
  if (/^\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+$/.test(withoutLoc)) return true;

  // Must not contain whitespace for bare/relative paths
  if (/\s/.test(withoutLoc)) return false;

  const hasSep = withoutLoc.includes('/') || withoutLoc.includes('\\');
  const ext = getExtension(withoutLoc);

  if (hasSep) {
    // Reject obvious ratios/labels like 5h/7d, 3/4, a/b
    if (/^\d+[a-z]*\/\d+[a-z]*$/i.test(withoutLoc)) return false;
    const segments = withoutLoc.split(/[\\/]/).filter(Boolean);
    if (segments.length < 2) return false;
    // Known extension at the end (e.g. src/engine/stream_frames.cpp, .vexil/memory/foo.md)
    if (ext && KNOWN_FILE_EXTS.has(ext)) return true;
    // Known workspace root folder (e.g. .vexil/memory/handoffs, packages/core/src)
    if (KNOWN_REL_ROOTS.has(segments[0]!.toLowerCase())) return true;
    // Deep relative path (3+ segments, e.g. foo/bar/baz)
    if (segments.length >= 3 && segments.every((s) => /^[A-Za-z0-9._-]+$/.test(s))) return true;
    return false;
  }

  // Standalone filename with known extension (e.g. slot.txt, rules.md, package.json)
  if (ext && KNOWN_FILE_EXTS.has(ext) && /^[A-Za-z0-9._-]+$/.test(withoutLoc)) {
    // Avoid matching pure version numbers like 1.2.3
    if (/^\d+(?:\.\d+)+$/.test(withoutLoc)) return false;
    return true;
  }

  return false;
}

export interface TextPathSegment {
  type: 'text' | 'path';
  text: string;
  /** Cleaned path (stripped of :line:col / #L... suffix) when type === 'path'. */
  path?: string;
}

// Candidate token matcher for Windows absolute, UNC, explicit relative, slashed relative, or dotted filenames.
const PATH_CANDIDATE_RE =
  /(?:file:\/\/[^\s<>"'`|?*]+|\/(?:[a-zA-Z]:\/)?[^\s<>"'`|?*]+|[A-Za-z]:[\\/][^\s<>"'`|?*]+|\\\\[^\s<>"'`|?*\\]+\\[^\s<>"'`|?*]+|\.{1,2}[\\/][^\s<>"'`|?*]+|[A-Za-z0-9._-]+[\\/][^\s<>"'`|?*]+|[A-Za-z0-9_-][A-Za-z0-9._-]*\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?)/g;

export function splitTextWithPaths(text: string): TextPathSegment[] {
  if (!text) return [];
  const segments: TextPathSegment[] = [];
  let lastIndex = 0;
  PATH_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PATH_CANDIDATE_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];

    // Skip if preceded by URL scheme (e.g. https://example.com/foo.md) or identifier char
    const before = text.slice(Math.max(0, start - 10), start);
    if (/(?:https?:\/\/|mailto:|\/\/)$/i.test(before) || /[A-Za-z0-9_@]$/.test(before)) {
      continue;
    }

    // Trim trailing sentence punctuation while keeping balanced parens if any
    let candidate = raw;
    while (candidate.length > 0 && TRAILING_PUNCT_RE.test(candidate)) {
      const lastChar = candidate[candidate.length - 1]!;
      if (lastChar === ')') {
        const openCount = (candidate.match(/\(/g) ?? []).length;
        const closeCount = (candidate.match(/\)/g) ?? []).length;
        if (closeCount <= openCount) break;
      }
      candidate = candidate.slice(0, -1);
    }

    const path = isLikelyFilePath(candidate) || /^file:\/\//i.test(candidate)
      ? normalizeFileHref(candidate) : undefined;
    if (!path) {
      continue;
    }

    if (start > lastIndex) {
      segments.push({ type: 'text', text: text.slice(lastIndex, start) });
    }
    segments.push({
      type: 'path',
      text: candidate,
      path,
    });
    lastIndex = start + candidate.length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', text: text.slice(lastIndex) });
  }
  return segments;
}
