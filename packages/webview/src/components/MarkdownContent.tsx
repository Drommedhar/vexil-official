import React, { useState } from 'react';
import { postToHost } from '../vscodeApi.js';
import {
  isLikelyFilePath,
  normalizeFileHref,
  splitTextWithPaths,
  stripPathLocationSuffix,
} from './pathLinks.js';
import { workspaceImage, type ImageRoot } from './workspaceImage.js';

const metadata = typeof document === 'undefined' ? undefined
  : document.querySelector<HTMLMetaElement>('meta[name="vexil-workspace"]')?.content;
const imageRoot: ImageRoot | undefined = metadata ? JSON.parse(decodeURIComponent(metadata)) : undefined;

function MarkdownImage({ alt, source }: { alt: string; source: string }) {
  const [failed, setFailed] = useState(false);
  const src = workspaceImage(source, imageRoot);
  if (/^https?:\/\//i.test(source)) {
    return <a className="dh-link" href={source} rel="noreferrer" target="_blank">{alt || source}</a>;
  }
  if (!src || failed) return <span title={source}>Image unavailable ({alt || source})</span>;
  return <img className="dh-md-image" src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} />;
}

interface MarkdownContentProps {
  text: string;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="dh-codeblock">
      <div className="dh-codeblock-header">
        <span>{lang || 'text'}</span>
        <button type="button" className="dh-btn" style={{ padding: '1px 6px' }} onClick={handleCopy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="dh-codeblock-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderPathButton(
  key: string,
  label: React.ReactNode,
  targetPath: string,
  asCode = false,
): React.ReactNode {
  return (
    <button
      key={key}
      type="button"
      className={asCode ? 'dh-inline-code dh-path-link' : 'dh-path-link'}
      title={`Open in Explorer: ${targetPath}`}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        postToHost({ type: 'reveal_in_explorer', path: targetPath });
      }}
    >
      {label}
    </button>
  );
}

function renderPlainWithPaths(text: string, keyPrefix: string): React.ReactNode[] {
  const segments = splitTextWithPaths(text);
  return segments.map((seg, i) =>
    seg.type === 'path' && seg.path
      ? renderPathButton(`${keyPrefix}-p-${i}`, seg.text, seg.path, false)
      : seg.text,
  );
}

const INLINE_TOKEN_SOURCE =
  '(!\\[[^\\]\\n]*\\]\\((?:[^()\\n]|\\([^()\\n]*\\))+\\)|`[^`]+`|\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__|~~[^~\\n]+?~~|\\*[^*\\n]+?\\*|\\[[^\\]]+\\]\\([^)]+\\))';

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const regex = new RegExp(INLINE_TOKEN_SOURCE, 'g');
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) break;
    if (match.index > lastIndex) {
      nodes.push(...renderPlainWithPaths(text.slice(lastIndex, match.index), `${keyPrefix}-t-${idx++}`));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      const inner = token.slice(1, -1);
      if (isLikelyFilePath(inner)) {
        nodes.push(renderPathButton(key, inner, stripPathLocationSuffix(inner), true));
      } else {
        nodes.push(
          <code key={key} className="dh-inline-code">
            {inner}
          </code>,
        );
      }
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(<del key={key}>{renderInline(token.slice(2, -2), key)}</del>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
    } else if (token.startsWith('![')) {
      const end = token.indexOf('](');
      const alt = token.slice(2, end);
      const source = token.slice(end + 2, -1).trim().replace(/\s+"[^"]*"$/, '').replace(/^<(.+)>$/, '$1');
      nodes.push(<MarkdownImage key={key + source} alt={alt} source={source} />);
    } else if (token.startsWith('[')) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch && linkMatch[1] && linkMatch[2]) {
        const href = linkMatch[2].trim();
        const isSafe = /^(https?:\/\/|mailto:)/i.test(href);
        const fileTarget = !isSafe ? normalizeFileHref(href) : undefined;
        if (isSafe) {
          nodes.push(
            <a key={key} href={href} target="_blank" rel="noreferrer" className="dh-link">
              {linkMatch[1]}
            </a>,
          );
        } else if (fileTarget) {
          nodes.push(renderPathButton(key, linkMatch[1], fileTarget, false));
        } else {
          nodes.push(
            <span key={key} className="dh-inline-code">
              {linkMatch[1]}
            </span>,
          );
        }
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(...renderPlainWithPaths(text.slice(lastIndex), `${keyPrefix}-tail`));
  }
  return nodes;
}

function isFenceOpen(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('```')) return null;
  const rest = trimmed.slice(3);
  // Single-line inline triple-backtick snippet (e.g. ```foo```) is NOT a fenced block.
  if (rest.includes('```')) return null;
  return rest.trim();
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function listItem(line: string) {
  const match = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/.exec(line);
  if (!match) return undefined;
  return {
    indent: Math.min(64, match[1]!.replace(/\t/g, '  ').length),
    number: match[3] === undefined ? undefined : Number(match[3]),
    text: match[4]!,
  };
}

function renderList(lines: string[], start: number): { node: React.ReactNode; end: number } {
  const first = listItem(lines[start]!)!;
  const Tag = first.number === undefined ? 'ul' : 'ol';
  const items: React.ReactNode[] = [];
  let end = start;
  while (end < lines.length) {
    const item = listItem(lines[end]!);
    if (!item || item.indent !== first.indent || (item.number === undefined) !== (Tag === 'ul')) break;
    const key = end++;
    const children: React.ReactNode[] = [];
    while ((listItem(lines[end] ?? '')?.indent ?? 0) > first.indent) {
      const nested = renderList(lines, end);
      children.push(nested.node);
      end = nested.end;
    }
    items.push(<li key={key}>{renderInline(item.text, `item-${key}`)}{children}</li>);
  }
  return {
    node: <Tag key={`list-${start}`} start={first.number} className="dh-md-list">{items}</Tag>,
    end,
  };
}

function isBlockStart(line: string): boolean {
  return (
    line.trim() === '' ||
    isFenceOpen(line) !== null ||
    /^(#{1,4})\s+\S/.test(line) ||
    Boolean(listItem(line)) ||
    /^\s*>\s?/.test(line) ||
    /^\s*([-*_])\1{2,}\s*$/.test(line)
  );
}

/** Memoized on `text`: every state update re-renders the whole chat, but parsing is expensive. */
export const MarkdownContent = React.memo(function MarkdownContent({ text }: MarkdownContentProps) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Blank line
    if (line.trim() === '') {
      i++;
      continue;
    }

    // Fenced code block
    const fenceLang = isFenceOpen(line);
    if (fenceLang !== null) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeBlock key={`b-${blockKey++}`} lang={fenceLang} code={codeLines.join('\n')} />);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="dh-md-hr" />);
      i++;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(\S.*)$/.exec(line);
    if (headingMatch && headingMatch[1] && headingMatch[2]) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2], `h-${blockKey}`);
      const k = `b-${blockKey++}`;
      if (level === 1) blocks.push(<h1 key={k} className="dh-md-h1">{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={k} className="dh-md-h2">{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={k} className="dh-md-h3">{content}</h3>);
      else blocks.push(<h4 key={k} className="dh-md-h4">{content}</h4>);
      i++;
      continue;
    }

    // Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <div key={k} className="dh-md-table-wrap">
          <table className="dh-md-table">
            <thead>
              <tr>
                {headers.map((h, ci) => (
                  <th key={ci}>{renderInline(h, `${k}-th-${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri}>
                  {headers.map((_, ci) => (
                    <td key={ci}>{renderInline(r[ci] ?? '', `${k}-td-${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      const k = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={k} className="dh-md-quote">
          {renderInline(quoteLines.join(' '), k)}
        </blockquote>,
      );
      continue;
    }

    if (listItem(line)) {
      const list = renderList(lines, i);
      blocks.push(list.node);
      i = list.end;
      continue;
    }

    // Paragraph: ALWAYS consume at least the current line first so progress is guaranteed.
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines[i]!)) {
      paraLines.push(lines[i]!);
      i++;
    }
    const k = `b-${blockKey++}`;
    blocks.push(
      <p key={k} className="dh-md-p">
        {paraLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, `${k}-p-${idx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className="dh-markdown">{blocks}</div>;
});
