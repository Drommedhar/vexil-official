import type { ToolCallRecord } from './types/subagent.js';

export interface ToolDisplayOptions {
  resolveRunRole?: (runId: string) => string | undefined;
}

export interface FormattedToolDisplay {
  isInternal: boolean;
  label: string;
  detail?: string;
}

const INTERNAL_TOOL_NAMES = new Set([
  'list_available_models',
  'spawn_subagent',
  'wait_for_subagents',
  'update_subagent',
  'broadcast_update',
  'cancel_subagent',
  'ask_user',
  'list_subagent_questions',
  'answer_subagent_question',
  'ask_coordinator',
  'list_peers',
  'message_peer',
  'reply_to_peer',
  'update_todo_list',
  'memory_search',
  'memory_read',
  'memory_write',
  'web_fetch',
]);

const PREFIX_RE = /^(?:mcp__vexil__|vexil[.:/])([a-z0-9_]+)$/i;

function extractInternalToolName(rawName: string): string | undefined {
  const trimmed = rawName.trim();
  const prefixed = PREFIX_RE.exec(trimmed);
  if (prefixed && prefixed[1]) {
    const base = prefixed[1].toLowerCase();
    return INTERNAL_TOOL_NAMES.has(base) ? base : undefined;
  }
  const lower = trimmed.toLowerCase();
  return INTERNAL_TOOL_NAMES.has(lower) ? lower : undefined;
}

function tryParseArgs(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Args preview is often truncated mid-JSON; fall back to targeted field extraction below.
  }
  return undefined;
}

function extractStringArg(
  parsed: Record<string, unknown> | undefined,
  raw: string | undefined,
  key: string,
): string | undefined {
  const direct = parsed?.[key];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  if (!raw) return undefined;
  const match = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(raw);
  if (!match || match[1] === undefined) return undefined;
  try {
    return JSON.parse(`"${match[1]}"`).trim() || undefined;
  } catch {
    return match[1].trim() || undefined;
  }
}

function extractNumberArg(
  parsed: Record<string, unknown> | undefined,
  raw: string | undefined,
  key: string,
): number | undefined {
  const direct = parsed?.[key];
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return direct;
  }
  if (!raw) return undefined;
  const match = new RegExp(`"${key}"\\s*:\\s*(\\d+(?:\\.\\d+)?)`).exec(raw);
  return match?.[1] ? Number(match[1]) : undefined;
}

function extractStringArrayArg(
  parsed: Record<string, unknown> | undefined,
  raw: string | undefined,
  key: string,
): string[] {
  const direct = parsed?.[key];
  if (Array.isArray(direct)) {
    return direct.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  }
  if (!raw) return [];
  const arrMatch = new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)`).exec(raw);
  if (!arrMatch || !arrMatch[1]) return [];
  const items: string[] = [];
  const itemRe = /"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(arrMatch[1])) !== null) {
    if (m[1]) items.push(m[1]);
  }
  return items;
}

function clip(text: string | undefined, max = 72): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function describeRunList(
  runIds: readonly string[],
  resolveRunRole?: (runId: string) => string | undefined,
): string | undefined {
  if (runIds.length === 0) return undefined;
  const labels = runIds
    .map((id) => resolveRunRole?.(id))
    .filter((role): role is string => Boolean(role && role.trim().length > 0));
  if (labels.length === runIds.length) {
    if (labels.length <= 2) return labels.join(', ');
    return `${labels.slice(0, 2).join(', ')} +${labels.length - 2} more`;
  }
  if (labels.length > 0) {
    const rest = runIds.length - labels.length;
    return `${labels[0]} +${rest} more`;
  }
  return runIds.length === 1 ? '1 subagent' : `${runIds.length} subagents`;
}

export function formatToolCallDisplay(
  tool: Pick<ToolCallRecord, 'name' | 'argsPreview'>,
  options?: ToolDisplayOptions,
): FormattedToolDisplay {
  const baseName = extractInternalToolName(tool.name);
  if (!baseName) {
    const cleanArgs = tool.argsPreview?.replace(/\s+/g, ' ').trim();
    return {
      isInternal: false,
      label: tool.name,
      detail: cleanArgs && cleanArgs !== '{}' ? cleanArgs : undefined,
    };
  }

  const raw = tool.argsPreview;
  const parsed = tryParseArgs(raw);
  const str = (k: string) => extractStringArg(parsed, raw, k);
  const num = (k: string) => extractNumberArg(parsed, raw, k);
  const arr = (k: string) => extractStringArrayArg(parsed, raw, k);

  switch (baseName) {
    case 'wait_for_subagents': {
      const ids = arr('runIds');
      const single = str('runId');
      const targetIds = ids.length > 0 ? ids : single ? [single] : [];
      const who = describeRunList(targetIds, options?.resolveRunRole);
      const waitMode = str('waitMode');
      const timeout = num('timeoutSec');
      const detailParts = [
        who,
        waitMode === 'any' ? 'any finishes' : undefined,
        timeout && timeout > 0 ? `${timeout}s timeout` : 'event-driven',
      ].filter(Boolean);
      return {
        isInternal: true,
        label: 'Wait for subagents',
        detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
      };
    }

    case 'spawn_subagent': {
      const role = str('role');
      const provider = str('provider');
      const model = str('model');
      const effort = str('effort');
      const modelTag =
        provider && model
          ? `${provider}/${model}${effort && effort !== 'default' ? ` · ${effort}` : ''}`
          : model ?? provider;
      const detail =
        role && modelTag ? `${role} (${modelTag})` : role ?? modelTag;
      return { isInternal: true, label: 'Spawn subagent', detail: clip(detail, 85) };
    }

    case 'update_subagent': {
      const mode = str('mode') ?? 'steer';
      const label =
        mode === 'interrupt_now'
          ? 'Interrupt subagent'
          : mode === 'queue'
            ? 'Queue for subagent'
            : 'Steer subagent';
      const runId = str('runId');
      const who = (runId ? options?.resolveRunRole?.(runId) : undefined) ?? (runId ? 'subagent' : undefined);
      const model = str('model');
      const provider = str('provider');
      const msg = clip(str('message'), 60);
      const switchTag = model ? `→ ${provider ? `${provider}/` : ''}${model}` : undefined;
      const detailParts = [who, switchTag, msg].filter(Boolean);
      return {
        isInternal: true,
        label,
        detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
      };
    }

    case 'broadcast_update': {
      const ids = arr('runIds');
      const rawRunIds = str('runIds');
      const who =
        rawRunIds === 'all_running' || ids.length === 0
          ? 'all running'
          : describeRunList(ids, options?.resolveRunRole);
      const msg = clip(str('message'), 60);
      const detailParts = [who, msg].filter(Boolean);
      return {
        isInternal: true,
        label: 'Broadcast update',
        detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
      };
    }

    case 'cancel_subagent': {
      const runId = str('runId');
      const who = runId ? options?.resolveRunRole?.(runId) ?? runId : undefined;
      return { isInternal: true, label: 'Cancel subagent', detail: who };
    }

    case 'list_available_models':
      return { isInternal: true, label: 'Check models & quotas' };

    case 'ask_user': {
      const title = clip(str('title'), 70);
      const firstQ =
        Array.isArray(parsed?.questions) &&
        parsed.questions[0] &&
        typeof parsed.questions[0] === 'object'
          ? clip(String((parsed.questions[0] as Record<string, unknown>).question ?? ''), 70)
          : clip(str('question'), 70);
      return { isInternal: true, label: 'Ask user', detail: title ?? firstQ };
    }

    case 'list_subagent_questions':
      return { isInternal: true, label: 'Check subagent questions' };

    case 'answer_subagent_question': {
      const answer = clip(str('answer'), 70);
      return { isInternal: true, label: 'Answer subagent', detail: answer };
    }

    case 'ask_coordinator': {
      const question = clip(str('question'), 70);
      return { isInternal: true, label: 'Ask orchestrator', detail: question };
    }

    case 'list_peers':
      return { isInternal: true, label: 'List peer subagents' };

    case 'message_peer': {
      const targetRunId = str('targetRunId');
      const targetRole = str('targetRole');
      const who =
        (targetRunId ? options?.resolveRunRole?.(targetRunId) : undefined) ??
        targetRole ??
        (targetRunId ? 'peer' : undefined);
      const msg = clip(str('message'), 60);
      const expectReply = parsed?.expectReply === true || /"expectReply"\s*:\s*true/.test(raw ?? '');
      const detail = [who, msg].filter(Boolean).join(' · ') || undefined;
      return {
        isInternal: true,
        label: expectReply ? 'Ask peer' : 'Message peer',
        detail,
      };
    }

    case 'reply_to_peer': {
      const reply = clip(str('reply'), 70);
      return { isInternal: true, label: 'Reply to peer', detail: reply };
    }

    case 'update_todo_list': {
      const items = Array.isArray(parsed?.todos)
        ? (parsed.todos as Array<Record<string, unknown>>)
        : [];
      if (items.length > 0) {
        const done = items.filter((t) => t?.status === 'completed').length;
        const active = items.find((t) => t?.status === 'in_progress');
        const activeText = typeof active?.text === 'string' ? clip(active.text, 55) : undefined;
        const summary = activeText ? `${done}/${items.length} · ${activeText}` : `${done}/${items.length} done`;
        return { isInternal: true, label: 'Update checklist', detail: summary };
      }
      return { isInternal: true, label: 'Update checklist' };
    }

    case 'memory_search': {
      const query = clip(str('query'), 60);
      const scope = str('scope');
      const detail = [query ? `"${query}"` : undefined, scope].filter(Boolean).join(' · ') || undefined;
      return { isInternal: true, label: 'Search memory', detail };
    }

    case 'memory_read': {
      const p = str('path');
      return { isInternal: true, label: 'Read memory', detail: clip(p, 80) };
    }

    case 'memory_write': {
      const title = clip(str('title'), 55);
      const category = str('category');
      const filename = str('filename');
      const target = filename ?? category;
      const detail = title && target ? `${title} (${target})` : title ?? target;
      return { isInternal: true, label: 'Save memory', detail };
    }

    case 'web_fetch': {
      const url = clip(str('url'), 80);
      return { isInternal: true, label: 'Fetch web page', detail: url };
    }

    default:
      return { isInternal: true, label: baseName.replace(/_/g, ' ') };
  }
}

export function formatToolCallLine(
  tool: Pick<ToolCallRecord, 'name' | 'argsPreview' | 'status'>,
  options?: ToolDisplayOptions,
  max = 110,
): string {
  const formatted = formatToolCallDisplay(tool, options);
  const glyph = tool.status === 'running' ? '⚙' : tool.status === 'failed' ? '✕' : '✓';
  const full = formatted.detail
    ? `${glyph} ${formatted.label}: ${formatted.detail}`
    : `${glyph} ${formatted.label}`;
  if (full.length <= max) return full;
  return `${full.slice(0, max - 1)}…`;
}
