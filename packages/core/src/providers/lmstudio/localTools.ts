import { workerChecklistTool } from '../../mcp/checklistTool.js';
import { askUserTool } from '../../mcp/questionTool.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { ALL_PROVIDERS, type PermissionMode } from '@drommedhar/shared';
import type { OpenAiToolDefinition } from './lmStudioClient.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.pnpm-store',
  '.venv',
  '__pycache__',
  'dist',
  'build',
  'bin',
  'obj',
  '.next',
  '.turbo',
  '.cache',
]);

const MAX_READ_BYTES = 32 * 1024;
const MAX_READ_LINES = 400;
const MAX_CMD_OUTPUT = 16 * 1024;

export interface LocalToolExecutionContext {
  cwd: string;
  addDirs?: readonly string[];
  permissionMode: PermissionMode;
  mcpServerEnv?: Record<string, string>;
  requestApproval: (params: {
    toolName: string;
    summary: string;
    argsPreview: string;
  }) => Promise<boolean>;
}

const READ_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the workspace (up to 400 lines per call). Use startLine/endLine for large files.',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace or allowed absolute path' },
          startLine: { type: 'integer', description: '1-based start line (optional)' },
          endLine: { type: 'integer', description: '1-based inclusive end line (optional)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and subdirectories inside a workspace directory (depth up to 2).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path relative to workspace root (default ".")' },
          maxDepth: { type: 'integer', description: 'Recursion depth 1..3 (default 2)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Find workspace files whose path matches a case-insensitive substring or simple wildcard.',
      parameters: {
        type: 'object',
        required: ['pattern'],
        properties: {
          pattern: { type: 'string', description: 'Filename or path substring (e.g. "quota", "*.test.ts")' },
          path: { type: 'string', description: 'Optional subdirectory to search within' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grep_search',
      description: 'Search text across workspace files and return matching file:line excerpts.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Search string or regex pattern' },
          path: { type: 'string', description: 'Optional relative directory or file path' },
          isRegex: { type: 'boolean', description: 'Treat query as regular expression (default false)' },
        },
      },
    },
  },
];

const WRITE_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a text file inside the workspace.',
      parameters: {
        type: 'object',
        required: ['path', 'content'],
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace' },
          content: { type: 'string', description: 'Full file contents to write' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact substring in an existing workspace file.',
      parameters: {
        type: 'object',
        required: ['path', 'target', 'replacement'],
        properties: {
          path: { type: 'string', description: 'Relative path inside workspace' },
          target: { type: 'string', description: 'Exact existing text to replace' },
          replacement: { type: 'string', description: 'Replacement text' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Execute a shell command inside the workspace directory and return stdout/stderr.',
      parameters: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string', description: 'Command string to execute' },
          timeoutSec: { type: 'integer', description: 'Timeout in seconds (default 60, max 300)' },
        },
      },
    },
  },
];

function bridgeTool({ name, description, inputSchema }: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}): OpenAiToolDefinition {
  return { type: 'function', function: { name, description, parameters: inputSchema } };
}

const VEXIL_BRIDGE_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description: 'Search or list shared Vexil memory notes (project, decisions, preferences, handoffs, entries).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional keyword search query' },
          tags: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: ['workspace', 'global'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_read',
      description: 'Read a shared Vexil memory note by relative path (e.g. "handoffs/my-note.md").',
      parameters: {
        type: 'object',
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Relative path from memory_search (e.g. "decisions/auth.md")' },
          scope: { type: 'string', enum: ['workspace', 'global'], default: 'workspace' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'memory_write',
      description:
        'Write a shared memory/handoff note visible to the Orchestrator and all other agents. Works even in read-only mode.',
      parameters: {
        type: 'object',
        required: ['title', 'content'],
        properties: {
          title: { type: 'string', description: 'Short descriptive title for the memory note' },
          category: {
            type: 'string',
            enum: ['project', 'decisions', 'preferences', 'handoffs', 'entries'],
            default: 'entries',
            description: 'Memory folder category',
          },
          content: { type: 'string', description: 'Markdown content to store in shared memory' },
          tags: { type: 'array', items: { type: 'string' } },
          scope: { type: 'string', enum: ['workspace', 'global'], default: 'workspace' },
          filename: { type: 'string', description: 'Optional explicit filename (without path)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a public http(s) web page, docs URL, or JSON API and return readable text.',
      parameters: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string' },
          raw: { type: 'boolean' },
          maxChars: { type: 'integer' },
        },
      },
    },
  },
  bridgeTool(workerChecklistTool),
  {
    type: 'function',
    function: {
      name: 'list_peers',
      description: 'List sibling subagents currently active in this workspace.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'message_peer',
      description: 'Send a direct coordination message to a sibling subagent.',
      parameters: {
        type: 'object',
        required: ['message'],
        properties: {
          targetRunId: { type: 'string' },
          targetRole: { type: 'string' },
          message: { type: 'string' },
          expectReply: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reply_to_peer',
      description: 'Reply to a pending direct message from a sibling subagent.',
      parameters: {
        type: 'object',
        required: ['requestId', 'reply'],
        properties: {
          requestId: { type: 'string', description: 'The peer requestId from [PEER QUESTION]' },
          reply: { type: 'string', description: 'Direct answer for the waiting peer subagent' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_coordinator',
      description: 'Ask the Orchestrator a clarifying question when blocked.',
      parameters: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string' },
          context: { type: 'string' },
        },
      },
    },
  },
];

const VEXIL_ORCHESTRATOR_BRIDGE_TOOLS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_available_models',
      description: 'List available providers, models, quotas, and cluster nodes.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_cluster_nodes',
      description: 'List local and paired LAN PCs available for parallel subagent execution.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spawn_subagent',
      description: 'Spawn a subagent on a chosen provider/model (and optional targetHost in cluster).',
      parameters: {
        type: 'object',
        required: ['role', 'provider', 'model', 'prompt'],
        properties: {
          role: { type: 'string' },
          provider: { type: 'string', enum: ALL_PROVIDERS },
          model: { type: 'string' },
          effort: { type: 'string' },
          prompt: { type: 'string' },
          permissionMode: { type: 'string', enum: ['read-only', 'accept-edits', 'ask-in-chat', 'full-auto'] },
          workspaceMode: { type: 'string', enum: ['shared', 'worktree'] },
          targetHost: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait_for_subagents',
      description: 'Event-driven wait for spawned subagents to finish, fail, or ask a question.',
      parameters: {
        type: 'object',
        required: ['runIds'],
        properties: {
          runIds: { type: 'array', items: { type: 'string' } },
          waitMode: { type: 'string', enum: ['all', 'any'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_subagent',
      description: 'Steer or resume a subagent with new instructions.',
      parameters: {
        type: 'object',
        required: ['runId', 'message'],
        properties: {
          runId: { type: 'string' },
          message: { type: 'string' },
          mode: { type: 'string', enum: ['steer', 'interrupt_now', 'queue'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_subagent',
      description: 'Cancel a running subagent.',
      parameters: {
        type: 'object',
        required: ['runId'],
        properties: { runId: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'answer_subagent_question',
      description: 'Answer a pending subagent question.',
      parameters: {
        type: 'object',
        required: ['questionId', 'answer'],
        properties: {
          questionId: { type: 'string' },
          answer: { type: 'string' },
        },
      },
    },
  },
];

const VEXIL_BRIDGE_TOOL_NAMES = new Set([
  ...VEXIL_BRIDGE_TOOLS.map((t) => t.function.name),
  ...VEXIL_ORCHESTRATOR_BRIDGE_TOOLS.map((t) => t.function.name),
  askUserTool.name,
  'memory_list',
]);

function resolveBridgeEnv(env?: Record<string, string>): {
  url: string;
  token: string;
  runId?: string;
  provider?: string;
  model?: string;
  isOrchestrator: boolean;
  allowOrchestration: boolean;
} | undefined {
  if (!env) return undefined;
  const url = env.DROMMEDHAR_CONTROL_URL || env.VEXIL_CONTROL_URL;
  const token = env.DROMMEDHAR_CONTROL_TOKEN || env.VEXIL_CONTROL_TOKEN;
  if (!url || !token) return undefined;
  return {
    url,
    token,
    runId: env.DROMMEDHAR_RUN_ID || env.VEXIL_CALLER_RUN_ID,
    provider: env.DROMMEDHAR_PROVIDER || 'lmstudio',
    model: env.DROMMEDHAR_MODEL,
    isOrchestrator: env.DROMMEDHAR_IS_ORCHESTRATOR === '1',
    allowOrchestration: env.DROMMEDHAR_ALLOW_ORCHESTRATION === '1',
  };
}

export function buildLocalToolsForContext(ctx: LocalToolExecutionContext): OpenAiToolDefinition[] {
  const tools: OpenAiToolDefinition[] = [...READ_TOOLS];
  if (ctx.permissionMode !== 'read-only') {
    tools.push(...WRITE_TOOLS);
  }
  const bridge = resolveBridgeEnv(ctx.mcpServerEnv);
  if (bridge) {
    if (bridge.isOrchestrator) {
      tools.push(...VEXIL_BRIDGE_TOOLS.filter(t => t.function.name !== 'ask_coordinator'));
      tools.push(bridgeTool(askUserTool));
    } else {
      tools.push(...VEXIL_BRIDGE_TOOLS);
    }
    if (bridge.isOrchestrator && bridge.allowOrchestration) {
      tools.push(...VEXIL_ORCHESTRATOR_BRIDGE_TOOLS);
    }
  }
  return tools;
}

function isInsideRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSandboxedPath(
  rawPath: string,
  cwd: string,
  allowWrite: boolean,
  addDirs?: readonly string[],
): string {
  const resolved = path.resolve(cwd, rawPath || '.');
  if (isInsideRoot(resolved, cwd)) return resolved;
  if (!allowWrite && addDirs) {
    for (const dir of addDirs) {
      if (isInsideRoot(resolved, dir)) return resolved;
    }
  }
  throw new Error(`Access denied: "${rawPath}" is outside allowed workspace "${cwd}".`);
}

async function walkWorkspaceFiles(
  rootDir: string,
  maxFiles: number,
  maxDepth = 12,
): Promise<string[]> {
  const results: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0 && results.length < maxFiles) {
    const next = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(next.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || next.depth >= maxDepth) continue;
        queue.push({ dir: path.join(next.dir, entry.name), depth: next.depth + 1 });
      } else if (entry.isFile()) {
        results.push(path.join(next.dir, entry.name));
      }
    }
  }
  return results;
}

const VALID_MEMORY_CATEGORIES = new Set([
  'project',
  'decisions',
  'preferences',
  'handoffs',
  'entries',
]);

function normalizeBridgeCall(
  rawTool: string,
  rawArgs: Record<string, unknown>,
): { tool: string; args: Record<string, unknown> } {
  if (rawTool === 'memory_list') {
    return { tool: 'memory_search', args: rawArgs };
  }
  if (rawTool === 'memory_read') {
    const pathVal =
      typeof rawArgs.path === 'string' && rawArgs.path.trim()
        ? rawArgs.path
        : typeof rawArgs.relativePath === 'string' && rawArgs.relativePath.trim()
          ? rawArgs.relativePath
          : typeof rawArgs.id === 'string'
            ? rawArgs.id
            : '';
    return { tool: 'memory_read', args: { ...rawArgs, path: pathVal } };
  }
  if (rawTool === 'memory_write') {
    const rawCat = typeof rawArgs.category === 'string' ? rawArgs.category.trim().toLowerCase() : '';
    const category = VALID_MEMORY_CATEGORIES.has(rawCat) ? rawCat : 'entries';
    return {
      tool: 'memory_write',
      args: {
        ...rawArgs,
        category,
        tags: Array.isArray(rawArgs.tags) ? rawArgs.tags : [],
        scope: rawArgs.scope === 'global' ? 'global' : 'workspace',
      },
    };
  }
  if (rawTool === 'reply_to_peer') {
    return {
      tool: 'reply_to_peer',
      args: {
        requestId: rawArgs.requestId ?? rawArgs.messageId,
        reply: rawArgs.reply ?? rawArgs.answer,
      },
    };
  }
  return { tool: rawTool, args: rawArgs };
}

function callControlBridgeRpc(
  bridge: NonNullable<ReturnType<typeof resolveBridgeEnv>>,
  rawTool: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  const { tool, args } = normalizeBridgeCall(rawTool, rawArgs);
  return new Promise((resolve, reject) => {
    const url = new URL('/rpc', bridge.url);
    const body = JSON.stringify({
      tool,
      args,
      caller: {
        runId: bridge.runId,
        provider: bridge.provider,
        model: bridge.model,
      },
    });
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridge.token}`,
        },
        timeout: 0,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer | string) => {
          chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 0) >= 400) {
            reject(new Error(text || `Control bridge HTTP ${res.statusCode}`));
            return;
          }
          try {
            const parsed = JSON.parse(text) as { ok?: boolean; result?: unknown; error?: string; reminder?: string };
            if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
              if (!parsed.ok) {
                reject(new Error(parsed.error || `Tool ${tool} failed`));
                return;
              }
              const output = JSON.stringify(parsed.result ?? { ok: true }, null, 2);
              resolve(parsed.reminder ? output + '\n' + parsed.reminder : output);
              return;
            }
          } catch {
            // Fall back to raw text response.
          }
          resolve(text);
        });
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function runShellCommand(command: string, cwd: string, timeoutSec: number): Promise<string> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : '/bin/sh';
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command]
      : ['-c', command];
    execFile(
      shell,
      shellArgs,
      {
        cwd,
        timeout: Math.max(5, Math.min(300, timeoutSec)) * 1000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const combined = [
          stdout?.trim() ? `STDOUT:\n${stdout.trim()}` : '',
          stderr?.trim() ? `STDERR:\n${stderr.trim()}` : '',
          err ? `EXIT: ${err.code ?? err.message}` : 'EXIT: 0',
        ]
          .filter(Boolean)
          .join('\n\n');
        resolve(
          combined.length > MAX_CMD_OUTPUT
            ? `${combined.slice(0, MAX_CMD_OUTPUT)}\n… (truncated)`
            : combined,
        );
      },
    );
  });
}

export async function executeLocalTool(
  name: string,
  args: Record<string, unknown>,
  ctx: LocalToolExecutionContext,
): Promise<string> {
  const bridge = resolveBridgeEnv(ctx.mcpServerEnv);
  if (VEXIL_BRIDGE_TOOL_NAMES.has(name) && bridge) {
    return callControlBridgeRpc(bridge, name, args);
  }

  switch (name) {
    case 'read_file': {
      const target = resolveSandboxedPath(String(args.path ?? ''), ctx.cwd, false, ctx.addDirs);
      const raw = await fs.readFile(target, 'utf8');
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine) || 1);
      const requestedEnd = Number(args.endLine) || start + MAX_READ_LINES - 1;
      const end = Math.min(lines.length, start + MAX_READ_LINES - 1, requestedEnd);
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');
      const clipped =
        numbered.length > MAX_READ_BYTES
          ? `${numbered.slice(0, MAX_READ_BYTES)}\n… (truncated at 32KB)`
          : numbered;
      return `File: ${path.relative(ctx.cwd, target) || target} (lines ${start}-${end} of ${lines.length})\n${clipped}`;
    }

    case 'list_directory': {
      const dir = resolveSandboxedPath(String(args.path ?? '.'), ctx.cwd, false, ctx.addDirs);
      const maxDepth = Math.max(1, Math.min(3, Number(args.maxDepth) || 2));
      const lines: string[] = [];
      const visit = async (current: string, depth: number) => {
        if (lines.length >= 200) return;
        const entries = await fs.readdir(current, { withFileTypes: true });
        entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (lines.length >= 200) break;
          if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
          const rel = path.relative(ctx.cwd, path.join(current, entry.name)).replace(/\\/g, '/');
          lines.push(entry.isDirectory() ? `${rel}/` : rel);
          if (entry.isDirectory() && depth < maxDepth) {
            await visit(path.join(current, entry.name), depth + 1);
          }
        }
      };
      await visit(dir, 1);
      return lines.length > 0 ? lines.join('\n') : '(empty directory)';
    }

    case 'search_files': {
      const base = resolveSandboxedPath(String(args.path ?? '.'), ctx.cwd, false, ctx.addDirs);
      const pattern = String(args.pattern ?? '').trim().toLowerCase();
      const files = await walkWorkspaceFiles(base, 4000);
      const regex = pattern.includes('*')
        ? new RegExp(pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i')
        : undefined;
      const matches = files
        .map((f) => path.relative(ctx.cwd, f).replace(/\\/g, '/'))
        .filter((rel) => (regex ? regex.test(rel) : rel.toLowerCase().includes(pattern)))
        .slice(0, 80);
      return matches.length > 0 ? matches.join('\n') : `No files matched "${pattern}".`;
    }

    case 'grep_search': {
      const base = resolveSandboxedPath(String(args.path ?? '.'), ctx.cwd, false, ctx.addDirs);
      const query = String(args.query ?? '');
      if (!query) return 'Empty query.';
      const matcher = args.isRegex ? new RegExp(query, 'i') : undefined;
      const needle = query.toLowerCase();
      const stat = await fs.stat(base);
      const files = stat.isFile() ? [base] : await walkWorkspaceFiles(base, 1500);
      const hits: string[] = [];

      for (const file of files) {
        if (hits.length >= 60) break;
        let text: string;
        try {
          const fileStat = await fs.stat(file);
          if (fileStat.size > 512 * 1024) continue;
          text = await fs.readFile(file, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\0')) continue;
        const lines = text.split(/\r?\n/);
        const rel = path.relative(ctx.cwd, file).replace(/\\/g, '/');
        for (let i = 0; i < lines.length && hits.length < 60; i++) {
          const line = lines[i]!;
          const matched = matcher ? matcher.test(line) : line.toLowerCase().includes(needle);
          if (matched) {
            hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
          }
        }
      }
      return hits.length > 0 ? hits.join('\n') : `No matches found for "${query}".`;
    }

    case 'write_file': {
      if (ctx.permissionMode === 'read-only') {
        throw new Error(
          'write_file is disabled in read-only mode. To save notes to shared memory, call the memory_write tool instead.',
        );
      }
      const relPath = String(args.path ?? '');
      const target = resolveSandboxedPath(relPath, ctx.cwd, true);
      if (ctx.permissionMode === 'ask-in-chat') {
        const ok = await ctx.requestApproval({
          toolName: 'write_file',
          summary: `Write file ${relPath}`,
          argsPreview: `${relPath} (${String(args.content ?? '').length} chars)`,
        });
        if (!ok) return 'Rejected by user.';
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, String(args.content ?? ''), 'utf8');
      return `Wrote ${relPath} (${String(args.content ?? '').length} chars).`;
    }

    case 'edit_file': {
      if (ctx.permissionMode === 'read-only') {
        throw new Error('edit_file is disabled in read-only mode.');
      }
      const relPath = String(args.path ?? '');
      const target = resolveSandboxedPath(relPath, ctx.cwd, true);
      const findText = String(args.target ?? '');
      const replacement = String(args.replacement ?? '');
      if (!findText) throw new Error('target text must not be empty.');
      const existing = await fs.readFile(target, 'utf8');
      if (!existing.includes(findText)) {
        throw new Error(`Target snippet not found in ${relPath}.`);
      }
      if (ctx.permissionMode === 'ask-in-chat') {
        const ok = await ctx.requestApproval({
          toolName: 'edit_file',
          summary: `Edit file ${relPath}`,
          argsPreview: `Replace ${findText.length} chars with ${replacement.length} chars`,
        });
        if (!ok) return 'Rejected by user.';
      }
      await fs.writeFile(target, existing.replace(findText, replacement), 'utf8');
      return `Edited ${relPath} successfully.`;
    }

    case 'run_command': {
      if (ctx.permissionMode === 'read-only') {
        throw new Error('run_command is disabled in read-only mode.');
      }
      const command = String(args.command ?? '').trim();
      if (!command) throw new Error('command is required.');
      if (ctx.permissionMode === 'ask-in-chat' || ctx.permissionMode === 'accept-edits') {
        const ok = await ctx.requestApproval({
          toolName: 'run_command',
          summary: `Run local command`,
          argsPreview: command.slice(0, 220),
        });
        if (!ok) return 'Command rejected by user.';
      }
      return runShellCommand(command, ctx.cwd, Number(args.timeoutSec) || 60);
    }

    default:
      throw new Error(`Unknown local tool: ${name}`);
  }
}
