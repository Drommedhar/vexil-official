import {
  formatToolCallLine,
  type ToolCallRecord,
  type ToolDisplayOptions,
} from '@drommedhar/shared';

const FENCE_OR_RULE_RE = /^(```+|~~~+|[-*_]{3,}|[}\])]+)$/;

function cleanLineForPreview(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function previewFirstLine(text: string | undefined, max = 110): string {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

export function previewLatestLine(text: string | undefined, max = 110): string {
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i]?.trim() ?? '';
    if (!raw || FENCE_OR_RULE_RE.test(raw)) continue;
    const cleaned = cleanLineForPreview(raw);
    if (!cleaned || FENCE_OR_RULE_RE.test(cleaned)) continue;
    if (cleaned.length <= max) return cleaned;
    return `${cleaned.slice(0, max - 1)}…`;
  }
  return '';
}

export function previewLatestToolCall(
  toolCalls: readonly ToolCallRecord[] | undefined,
  max = 110,
  options?: ToolDisplayOptions,
): string {
  if (!toolCalls || toolCalls.length === 0) return '';
  const running = [...toolCalls].reverse().find((t) => t.status === 'running');
  const target = running ?? toolCalls[toolCalls.length - 1];
  if (!target || !target.name?.trim()) return '';
  return formatToolCallLine(target, options, max);
}
