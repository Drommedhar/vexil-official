import { describe, expect, it } from 'vitest';
import { previewLatestLine, previewLatestToolCall } from '../src/components/previewHelpers.js';
import {
  isLikelyFilePath,
  normalizeFileHref,
  splitTextWithPaths,
} from '../src/components/pathLinks.js';

describe('previewHelpers', () => {
  it('returns the latest meaningful line instead of the first line', () => {
    const text = [
      'First line that is now stale.',
      'Middle line doing setup.',
      '### Final check passed for all 11 maps.',
      '```',
      '---',
      '',
    ].join('\n');
    expect(previewLatestLine(text)).toBe('Final check passed for all 11 maps.');
    expect(previewLatestLine('   \n```\n---\n')).toBe('');
  });

  it('picks the latest running tool call or falls back to the last tool call', () => {
    const now = new Date().toISOString();
    expect(previewLatestToolCall([])).toBe('');
    expect(
      previewLatestToolCall([
        { id: '1', name: 'read_file', argsPreview: 'a.ts', status: 'completed', startedAt: now },
        { id: '2', name: 'run_command', argsPreview: 'pnpm test', status: 'running', startedAt: now },
        { id: '3', name: 'list_dir', argsPreview: 'src', status: 'completed', startedAt: now },
      ]),
    ).toBe('⚙ run_command: pnpm test');
    expect(
      previewLatestToolCall([
        { id: '1', name: 'read_file', argsPreview: 'a.ts', status: 'completed', startedAt: now },
        { id: '2', name: 'edit_file', argsPreview: 'b.ts', status: 'failed', startedAt: now },
      ]),
    ).toBe('✕ edit_file: b.ts');
  });
});

describe('pathLinks', () => {
  it('detects Windows absolute, relative, and bare filenames while rejecting non-paths', () => {
    expect(isLikelyFilePath('D:\\git\\EnhancedSCCTEngine')).toBe(true);
    expect(isLikelyFilePath('C:\\Users\\me\\AppData\\Local\\Vexil\\helper.js')).toBe(true);
    expect(
      isLikelyFilePath(
        '.vexil/memory/handoffs/coordinator-takeover-enhancedscctengine-completion-pass-2026-12-.md',
      ),
    ).toBe(true);
    expect(isLikelyFilePath('src/engine/stream_frames.cpp:42')).toBe(true);
    expect(isLikelyFilePath('slot.txt')).toBe(true);
    expect(isLikelyFilePath('rules.md')).toBe(true);

    expect(isLikelyFilePath('https://example.com/foo.md')).toBe(false);
    expect(isLikelyFilePath('5h/7d')).toBe(false);
    expect(isLikelyFilePath('1.5.31')).toBe(false);
    expect(isLikelyFilePath('eng/stream2')).toBe(false);
  });

  it('splits prose with clickable paths and strips trailing punctuation and line suffixes', () => {
    const segs = splitTextWithPaths(
      'Actively working in D:\\git\\EnhancedSCCTEngine. Edited src/engine/stream_frames.cpp:88 and rules.md, not https://example.com/a.md.',
    );
    const paths = segs.filter((s) => s.type === 'path');
    expect(paths.map((p) => p.path)).toEqual([
      'D:\\git\\EnhancedSCCTEngine',
      'src/engine/stream_frames.cpp',
      'rules.md',
    ]);
  });

  it('normalizes file:// URIs to local paths', () => {
    expect(normalizeFileHref('file:///home/dev/src/main.ts')).toBe('/home/dev/src/main.ts');
    expect(normalizeFileHref('file://server/share/main.ts')).toBe('//server/share/main.ts');
    expect(normalizeFileHref('file:///D:/git/DrommedharHarness/README.md#L10-L20')).toBe(
      'D:/git/DrommedharHarness/README.md',
    );
    expect(normalizeFileHref('https://example.com')).toBeUndefined();
  });
});
