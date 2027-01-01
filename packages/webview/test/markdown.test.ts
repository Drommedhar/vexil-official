import { workspaceImage } from '../src/components/workspaceImage.js';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MarkdownContent } from '../src/components/MarkdownContent.js';
import { MarkdownWorkspace } from '../src/components/MarkdownFile.js';

describe('MarkdownContent renderer', () => {
  it('keeps nested lists and numbering when displaying a sent draft', () => {
    const text = '- Plan\n  3. Check docs\n  4. Review\n- Ship';
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text }));
    expect(html).toContain('<li>Plan<ol start="3"');
    expect(html).toContain('<li>Review</li></ol></li><li>Ship</li>');
  });

  it('renders headings, bold, lists, code blocks, and tables cleanly', () => {
    const md = [
      '## Available Models',
      '',
      '- **Codex:** `gpt-6-luna` — **low, medium, or high**',
      '- **Claude:** *Opus 5.5*, ~~old~~, [docs](https://example.com)',
      '',
      '```ts title="sample"',
      'const x = 1;',
      '```',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| 1 | 2 |',
    ].join('\n');

    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: md }));
    expect(html).toContain('<h2 class="dh-md-h2">Available Models</h2>');
    expect(html).toContain('<strong>Codex:</strong>');
    expect(html).toContain('<code class="dh-inline-code">gpt-6-luna</code>');
    expect(html).toContain('const x = 1;');
    expect(html).toContain('<table class="dh-md-table">');
  });

  it('never hangs on edge-case fences, empty headings, or malformed markdown', () => {
    const nastyInputs = [
      '```inline triple backticks```',
      '```ts with spaces in info string\nconsole.log(1);',
      '##   \n### \n##### 5 hashes',
      '```unclosed fence',
      '---\n***\n___',
      '> quote line\n> second line',
      '| only | header |',
      '**** ** ** ``` ```',
    ];

    for (const input of nastyInputs) {
      const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text: input }));
      expect(typeof html).toBe('string');
      expect(html.length).toBeGreaterThan(0);
    }
  });
});

describe('Markdown images', () => {
  const root = { path: 'D:\\git\\EnhancedSCCT', uri: 'https://webview.test/d%3A/git/EnhancedSCCT' };

  it('resolves both workspace previews and encodes local paths once', () => {
    for (const dir of ['lighthouse-before', 'lighthouse-final']) {
      const file = 'build/' + dir + '/preview.png';
      expect(workspaceImage(file, root)).toBe(root.uri + '/' + file);
    }
    for (const path of ['d:\\git\\EnhancedSCCT\\shot 1.png', 'file:///D:/git/EnhancedSCCT/shot%201.png']) {
      expect(workspaceImage(path, root)).toBe(root.uri + '/shot%201.png');
    }
  });

  it('rejects outside paths and unsafe schemes', () => {
    for (const path of ['../other.png', '%2e%2e%2fother.png', 'C:/other.png', '//server/x.png', 'javascript:x.png']) {
      expect(workspaceImage(path, root)).toBeUndefined();
    }
  });

  it('renders image tokens while keeping code and regular links intact', () => {
    const text = '![Preview](data:image/png;base64,AAAA) `![Code](file.png)` [Docs](https://example.org)';
    const html = renderToStaticMarkup(React.createElement(MarkdownContent, { text }));
    expect(html).toContain('<img ');
    expect(html).toContain('alt="Preview"');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('>![Code](file.png)</code>');
    expect(html).toContain('href="https://example.org"');
  });

  it('previews links, code paths and bare image paths with an expandable dialog', () => {
    const text = [
      '[Before](<D:/git/EnhancedSCCT/build/test (1).png>)',
      '[After](file:///D:/git/EnhancedSCCT/build/shot%202.jpg)',
      '`build/shot 3.webp` and build/latest.png',
      '![diagram](build/diagram.svg)',
      '`src/index.ts:24`',
    ].join('\n');
    const html = renderToStaticMarkup(React.createElement(MarkdownWorkspace.Provider, { value: root },
      React.createElement(MarkdownContent, { text })));
    expect(html.match(/<dialog /g)).toHaveLength(5);
    for (const file of ['test%20(1).png', 'shot%202.jpg', 'shot%203.webp', 'latest.png', 'diagram.svg']) {
      expect(html).toContain(root.uri + '/build/' + file);
    }
    expect(html).toContain('D:\\git\\EnhancedSCCT\\src\\index.ts:24');
  });

  it('keeps Unix paths absolute and avoids previewing remote or outside images', () => {
    const html = renderToStaticMarkup(React.createElement(MarkdownWorkspace.Provider, {
      value: { path: '/project', uri: 'https://webview.test/project' },
    }, React.createElement(MarkdownContent, {
      text: '/project/build/view.png [other](../other.png) [remote](https://example.org/file.png)',
    })));
    expect(html.match(/<dialog /g)).toHaveLength(1);
    expect(html).toContain('https://webview.test/project/build/view.png');
    expect(html).toContain('href="https://example.org/file.png"');
  });
});
