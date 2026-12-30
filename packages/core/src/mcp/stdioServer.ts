import http from 'node:http';
import { ALL_PROVIDERS } from '@drommedhar/shared';
import readline from 'node:readline';

interface McpRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

const TODO_LIST_ITEMS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['text', 'status'],
    properties: {
      id: { type: 'string' },
      text: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
    },
  },
};

function emptyInputTool(name: string, description: string) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
  };
}

const ORCHESTRATION_TOOLS = [
  emptyInputTool(
    'list_available_models',
    'Check delegation.candidates, open slots, and available multi-PC cluster nodes before spawning. Match roles to model descriptions, saved role hints, allowed efforts and permissions, and live 5h/weekly quotas. For multi-account providers, inspect accounts for independent quotas, resets and model availability. Equally suitable alternatives to the coordinator provider come first.',
  ),
  emptyInputTool(
    'list_cluster_nodes',
    'List all local and paired network PCs running Vexil that can execute subagents in parallel under this main coordinator, including their OS, active worker load, available providers/quotas, and mapped workspaces.',
  ),
  {
    name: 'spawn_subagent',
    description:
      'Delegate an independent assignment to the best eligible model from list_available_models. Prefer another provider for comparable fits. Use minimal permissions and isolate parallel edits in worktrees.',
    inputSchema: {
      type: 'object',
      required: ['role', 'provider', 'model', 'prompt'],
      properties: {
        role: { type: 'string', description: 'Short role title (e.g. Codebase Researcher, Backend Implementer)' },
        provider: { type: 'string', enum: ALL_PROVIDERS },
        model: { type: 'string', description: 'Model ID from list_available_models' },
        effort: {
          type: 'string',
          enum: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
          default: 'default',
        },
        prompt: { type: 'string', description: 'Clear task prompt for the subagent' },
        systemPrompt: { type: 'string', description: 'Optional extra role instructions' },
        permissionMode: {
          type: 'string',
          enum: ['read-only', 'accept-edits', 'ask-in-chat', 'full-auto'],
          default: 'read-only',
        },
        workspaceMode: { type: 'string', enum: ['shared', 'worktree'], default: 'shared' },
        cwd: { type: 'string', description: 'Optional working directory override' },
        targetHost: {
          type: 'string',
          description:
            'Optional machine to run this subagent on: "local" (default), "auto" (spread parallel work across least-loaded paired PCs in the Vexil cluster), or a specific remote PC hostname or hostId from list_cluster_nodes.',
        },
        targetWorkspaceRoot: {
          type: 'string',
          description:
            'Optional explicit workspace directory path on the target remote machine (when omitted, Vexil auto-matches a mapped or same-named workspace on that PC).',
        },
        attachments: {
          type: 'array',
          description: 'Optional workspace files, external files, or image paths to forward to the subagent',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string' },
              kind: { type: 'string', enum: ['workspace_file', 'external_file', 'image'] },
              label: { type: 'string' },
              lineRange: { type: 'string' },
            },
          },
        },
        sharedFolders: {
          type: 'array',
          description:
            'Folders outside the project that the subagent needs. On another PC, Vexil mounts them there next to the shared project and tells the subagent where. Share the narrowest folder that works; use read-write only if files there must change.',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string', description: 'Folder on this PC' },
              access: { type: 'string', enum: ['read-only', 'read-write'], default: 'read-only' },
            },
          },
        },
        todos: {
          type: 'array',
          description: 'Optional initial checklist of concrete steps for the subagent to work through and update live in the UI',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['text'],
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'], default: 'pending' },
                },
              },
            ],
          },
        },
      },
    },
  },
  {
    name: 'wait_for_subagents',
    description:
      'Purely event-driven wait for spawned subagents (no timer polling, never times out prematurely — wakes immediately on completion, failure, or ask_coordinator). Set waitMode="any" to wake when the first subagent finishes, or "all" (default) to wait for all listed subagents. Preferred zero-cost alternative: simply end/yield your turn after spawning subagents and Vexil will automatically wake you when they finish, fail, or ask a question.',
    inputSchema: {
      type: 'object',
      required: ['runIds'],
      properties: {
        runIds: { type: 'array', items: { type: 'string' } },
        waitMode: {
          type: 'string',
          enum: ['all', 'any'],
          default: 'all',
          description:
            '"any" wakes when the first listed subagent finishes; "all" waits for all listed subagents (both wake immediately on failure or subagent questions).',
        },
      },
    },
  },
  {
    name: 'update_subagent',
    description:
      'Forward new information to a running or idle subagent on ANY provider/model. Supports steer (zero-interruption mid-run injection), interrupt_now (immediate interrupt + resume with optional model/effort change), or queue (next boundary).',
    inputSchema: {
      type: 'object',
      required: ['runId', 'message'],
      properties: {
        runId: { type: 'string' },
        message: { type: 'string', description: 'New info or redirect instructions to forward' },
        mode: { type: 'string', enum: ['steer', 'interrupt_now', 'queue'], default: 'steer' },
        provider: {
          type: 'string',
          enum: ALL_PROVIDERS,
          description: 'Optional new provider to switch this subagent onto seamlessly',
        },
        model: { type: 'string', description: 'Optional new model ID on resume or provider switch' },
        effort: {
          type: 'string',
          enum: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description: 'Optional new thinking effort on resume',
        },
        sharedFolders: {
          type: 'array',
          description:
            'More folders outside the project to give this subagent, also while it runs. Also raises a folder to read-write or lowers it to read-only.',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string', description: 'Folder on this PC' },
              access: { type: 'string', enum: ['read-only', 'read-write'], default: 'read-only' },
            },
          },
        },
        attachments: {
          type: 'array',
          description: 'Optional file or image paths to attach to the live update',
          items: {
            type: 'object',
            required: ['path'],
            properties: {
              path: { type: 'string' },
              kind: { type: 'string', enum: ['workspace_file', 'external_file', 'image'] },
              label: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'broadcast_update',
    description:
      'Forward new information simultaneously to selected or all currently running subagents across providers.',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        runIds: {
          oneOf: [
            { type: 'string', enum: ['all_running'] },
            { type: 'array', items: { type: 'string' } },
          ],
          default: 'all_running',
        },
        message: { type: 'string' },
        mode: { type: 'string', enum: ['steer', 'interrupt_now', 'queue'], default: 'steer' },
      },
    },
  },
  {
    name: 'cancel_subagent',
    description: 'Cancel a running subagent and terminate its background process tree.',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string' },
      },
    },
  },
  {
    name: 'update_todo_list',
    description: 'Set or update a subagent task checklist (pass runId) so progress is visible live in the subagent view.',
    inputSchema: {
      type: 'object',
      required: ['runId', 'todos'],
      properties: {
        runId: { type: 'string', description: 'Subagent runId whose checklist to update' },
        todos: TODO_LIST_ITEMS_SCHEMA,
      },
    },
  },
];

const ORCHESTRATOR_QUESTION_TOOLS = [
  {
    name: 'ask_user',
    description:
      'Ask the user one or more structured questions directly inside the Vexil UI with prefilled clickable options (and automatic custom text input). Blocks until the user responds. Optionally set relayToSubagentQuestionId to forward the user answer straight back to a waiting subagent.',
    inputSchema: {
      type: 'object',
      required: ['questions'],
      properties: {
        title: { type: 'string', description: 'Optional card title' },
        relayToSubagentQuestionId: {
          type: 'string',
          description: 'Optional pending subagent question ID to auto-unblock with the user answer',
        },
        questions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['question'],
            properties: {
              id: { type: 'string' },
              question: { type: 'string' },
              allowMultiple: { type: 'boolean', default: false },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['label'],
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string' },
                    recommended: { type: 'boolean' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  emptyInputTool(
    'list_subagent_questions',
    'List pending questions routed from running subagents waiting for Orchestrator triage.',
  ),
  {
    name: 'answer_subagent_question',
    description: 'Answer a pending subagent question directly so the subagent unblocks and continues immediately.',
    inputSchema: {
      type: 'object',
      required: ['questionId', 'answer'],
      properties: {
        questionId: { type: 'string' },
        answer: { type: 'string' },
      },
    },
  },
];

const SUBAGENT_ONLY_TOOLS = [
  {
    name: 'update_todo_list',
    description:
      'Create or update your live progress checklist shown in the Vexil subagent view. Pass the full ordered list of steps with status ("pending", "in_progress", "completed", "blocked") so the user and sibling peers can see your progress and what you are currently working on.',
    inputSchema: {
      type: 'object',
      required: ['todos'],
      properties: {
        todos: TODO_LIST_ITEMS_SCHEMA,
      },
    },
  },
  {
    name: 'list_peers',
    description:
      'List sibling subagents currently active in this workspace (their runId, role, status, model, worktree, and task summary) so you can coordinate directly without waking the Orchestrator.',
    inputSchema: {
      type: 'object',
      properties: {
        includeFinished: {
          type: 'boolean',
          description: 'Also list the 10 most recently started finished siblings (default false)',
        },
      },
    },
  },
  {
    name: 'message_peer',
    description:
      'Send a direct message or question to a sibling subagent without involving the Orchestrator (saves Orchestrator quota). Use for ownership coordination, shared resource handoffs, file boundaries, or quick cross-checks. Set expectReply=true to wait for the peer to answer via reply_to_peer.',
    inputSchema: {
      type: 'object',
      required: ['message'],
      properties: {
        targetRunId: { type: 'string', description: 'Target peer runId from list_peers' },
        targetRole: {
          type: 'string',
          description: 'Alternative to targetRunId: target peer role name (case-insensitive substring match)',
        },
        message: { type: 'string', description: 'Message or coordination question for the peer subagent' },
        expectReply: {
          type: 'boolean',
          default: false,
          description: 'If true, blocks until the target peer calls reply_to_peer (or finishes/times out)',
        },
        timeoutSec: {
          type: 'number',
          default: 180,
          description: 'Timeout in seconds when expectReply is true (default 180)',
        },
      },
    },
  },
  {
    name: 'reply_to_peer',
    description:
      'Reply directly to a sibling subagent question received via a [PEER QUESTION] message (using its requestId) so the asking peer unblocks immediately.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'reply'],
      properties: {
        requestId: { type: 'string', description: 'requestId from the incoming [PEER QUESTION] message' },
        reply: { type: 'string', description: 'Direct answer to send back to your peer subagent' },
      },
    },
  },
  {
    name: 'ask_coordinator',
    description:
      'Route a question (with optional prefilled choices) to the Orchestrator. Only use when sibling peer coordination (list_peers / message_peer) cannot resolve it and a coordinator or user decision is genuinely needed. Blocks until answered.',
    inputSchema: {
      type: 'object',
      required: ['question'],
      properties: {
        question: { type: 'string' },
        context: { type: 'string', description: 'Brief context explaining what decision is needed' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label'],
            properties: {
              label: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
      },
    },
  },
];

const MEMORY_TOOLS = [
  {
    name: 'memory_search',
    description:
      'List or search entries in the combined cross-provider shared memory folder (shared across Codex, Claude Code, and Antigravity).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['workspace', 'global'] },
      },
    },
  },
  {
    name: 'memory_read',
    description: 'Read a specific Markdown entry from the combined shared memory folder.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Relative path from memory_search (e.g. project.md or entries/api-notes.md)' },
        scope: { type: 'string', enum: ['workspace', 'global'], default: 'workspace' },
      },
    },
  },
  {
    name: 'memory_write',
    description:
      'Atomically write or update a Markdown note in the combined shared memory folder so all providers (Codex, Claude Code, Antigravity) share this knowledge.',
    inputSchema: {
      type: 'object',
      required: ['title', 'content'],
      properties: {
        title: { type: 'string' },
        category: {
          type: 'string',
          enum: ['project', 'decisions', 'preferences', 'handoffs', 'entries'],
          default: 'entries',
        },
        content: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string', enum: ['workspace', 'global'], default: 'workspace' },
        filename: { type: 'string', description: 'Optional relative .md filename override' },
      },
    },
  },
  {
    name: 'web_fetch',
    description:
      'Fetch content from an HTTP/HTTPS URL (web pages, wikis, JSON APIs, raw documentation) directly through the Vexil host so any agent or subagent can retrieve web data regardless of CLI sandbox settings.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'The http:// or https:// URL to fetch' },
        raw: {
          type: 'boolean',
          default: false,
          description: 'If true, return raw response body instead of stripping HTML tags to readable text',
        },
        maxChars: {
          type: 'number',
          default: 40000,
          description: 'Maximum number of characters to return (up to 80000)',
        },
      },
    },
  },
];

function sendJson(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function forwardToolCall(
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const controlUrl = process.env.DROMMEDHAR_CONTROL_URL;
  const controlToken = process.env.DROMMEDHAR_CONTROL_TOKEN;
  if (!controlUrl || !controlToken) {
    return { ok: false, error: 'Missing DROMMEDHAR_CONTROL_URL or DROMMEDHAR_CONTROL_TOKEN' };
  }

  const payload = JSON.stringify({
    tool,
    args,
    caller: {
      runId: process.env.DROMMEDHAR_RUN_ID,
      provider: process.env.DROMMEDHAR_PROVIDER,
      model: process.env.DROMMEDHAR_MODEL,
    },
  });

  const url = new URL('/rpc', controlUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        timeout: 0,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${controlToken}`,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(body) as { ok: boolean; result?: unknown; error?: string });
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function handleToolCall(id: string | number, req: McpRequest): void {
  const name = typeof req.params?.name === 'string' ? req.params.name : '';
  const args =
    req.params?.arguments && typeof req.params.arguments === 'object'
      ? (req.params.arguments as Record<string, unknown>)
      : {};

  void forwardToolCall(name, args)
    .then((resp) => {
      if (!resp.ok) {
        sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: resp.error ?? 'Tool execution failed' }],
          },
        });
        return;
      }
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(resp.result, null, 2) }],
        },
      });
    })
    .catch((err: unknown) => {
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      });
    });
}

function main(): void {
  const allowOrchestration = process.env.DROMMEDHAR_ALLOW_ORCHESTRATION === '1';
  const isOrchestrator = process.env.DROMMEDHAR_IS_ORCHESTRATOR === '1' || allowOrchestration;
  const tools = isOrchestrator
    ? [
        ...(allowOrchestration ? ORCHESTRATION_TOOLS : []),
        ...ORCHESTRATOR_QUESTION_TOOLS,
        ...MEMORY_TOOLS,
      ]
    : [...SUBAGENT_ONLY_TOOLS, ...MEMORY_TOOLS];

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req: McpRequest;
    try {
      req = JSON.parse(trimmed) as McpRequest;
    } catch {
      return;
    }

    if (req.id === undefined) {
      // Notification (e.g. notifications/initialized) — no response needed.
      return;
    }

    const id = req.id;

    if (req.method === 'initialize') {
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'vexil', version: '0.1.0' },
        },
      });
      return;
    }

    if (req.method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }

    if (req.method === 'tools/call') {
      handleToolCall(id, req);
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  });
}

main();
