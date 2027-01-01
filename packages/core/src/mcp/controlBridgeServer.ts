import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import {
  DEFAULT_ORCHESTRATOR_POLICY,
  getModelRemainingQuota,
  isModelAllowedByPolicy,
  type AttachmentRef,
  type EffortLevel,
  type LiveUpdateMode,
  type MemoryCategory,
  type MemoryScope,
  type OrchestratorPolicy,
  type PermissionMode,
  type ProviderId,
  type SubagentPreset,
  type SubagentTodoItem,
  type SubagentTodoStatus,
  type UserQuestionOption,
  type SharedFolderGrant,
  type WorkspaceMode,
  SharedFolderGrantSchema,
} from '@drommedhar/shared';
import type { SharedMemoryManager } from '../memory/sharedMemoryManager.js';
import { accountQuotaForAgent, delegationOptions, formatCandidateRunwaySummary } from '../orchestration/delegation.js';
import type { SubagentManager } from '../orchestration/subagentManager.js';
import type { QuotaAggregator } from '../quota/quotaAggregator.js';

export interface ControlBridgeDeps {
  quotaAggregator: QuotaAggregator;
  subagentManager: SubagentManager;
  memoryManager: SharedMemoryManager;
  getPolicy?: () => OrchestratorPolicy;
  getPresets?: () => SubagentPreset[];
  onMemoryChanged?: () => void;
  onNoSubagentModelsAvailable?: (reason: string) => void;
}

export class ControlBridgeServer {
  private server: http.Server | undefined;
  private port = 0;
  private readonly token = crypto.randomBytes(24).toString('hex');

  constructor(private readonly deps: ControlBridgeDeps) {}

  get controlUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get controlToken(): string {
    return this.token;
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.server) {
      return { url: this.controlUrl, token: this.token };
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // Allow pure event-driven long waits (wait_for_subagents, ask_user, message_peer) without 5m HTTP timeouts.
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.keepAliveTimeout = 0;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });

    this.server = server;
    return { url: this.controlUrl, token: this.token };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${this.token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/rpc') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    let raw = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      raw += chunk;
    }

    try {
      const body = JSON.parse(raw) as {
        tool: string;
        args?: Record<string, unknown>;
        caller?: { runId?: string; provider?: ProviderId; model?: string };
      };
      const result = await this.dispatchTool(body.tool, body.args ?? {}, body.caller);
      const reminder = body.caller?.runId
        ? this.deps.subagentManager.takeChecklistReminder(body.caller.runId) : undefined;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result, reminder }));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: message }));
    }
  }

  /** Runs a tool for one of this coordinator's subagents that executes on another PC. */
  async callForRemoteAgent(tool: string, args: Record<string, unknown>, runId: string): Promise<unknown> {
    const run = this.deps.subagentManager.getRun(runId);
    if (!run?.hostId || !REMOTE_AGENT_TOOLS.has(tool)) {
      throw new Error(`Tool ${tool} is not available to remote subagents.`);
    }
    return this.dispatchTool(tool, args, { runId, provider: run.provider, model: run.model });
  }

  private async dispatchTool(
    tool: string,
    args: Record<string, unknown>,
    caller?: { runId?: string; provider?: ProviderId; model?: string },
  ): Promise<unknown> {
    const relay = caller?.runId ? this.deps.subagentManager.getToolRelay(caller.runId) : undefined;
    if (relay?.tools.has(tool)) return relay.call(tool, args);

    switch (tool) {
      case 'list_cluster_nodes': {
        return {
          nodes: this.deps.subagentManager.getClusterNodes(),
        };
      }

      case 'list_available_models': {
        const state = this.deps.quotaAggregator.getState();
        const policy = this.deps.getPolicy?.() ?? DEFAULT_ORCHESTRATOR_POLICY;
        const presets = this.deps.getPresets?.() ?? [];
        const clusterNodes = this.deps.subagentManager.getClusterNodes();
        const delegation = delegationOptions(
          policy,
          state,
          presets,
          caller?.provider,
          this.deps.subagentManager.getRuns(),
          caller?.model,
          clusterNodes,
        );
        if (delegation.slots + delegation.remoteSlots > 0 && delegation.candidates.length === 0) {
          this.deps.onNoSubagentModelsAvailable?.(
            'list_available_models returned 0 eligible subagent models (quota exhausted or unavailable).',
          );
        }
        return {
          orchestratorPolicy: policy,
          activeAccount: caller?.runId ? this.deps.subagentManager.getRun(caller.runId)?.accountName : undefined,
          clusterNodes,
          delegation,
          providers: Object.values(state.quotas).map((q) => {
            const availableBuckets = q.buckets
              .filter((b) => b.status !== 'exhausted')
              .map((b) => b.label);
            const exhaustedBuckets = q.buckets
              .filter((b) => b.status === 'exhausted')
              .map((b) => b.label);
            const isPartial = q.availability === 'partially_available';
            return {
              provider: q.provider,
              accounts: q.accounts?.map(accountQuotaForAgent),
              availability: q.availability,
              unavailableReason: isPartial ? undefined : q.unavailableReason,
              availabilityNote: isPartial
                ? `Only some model groups are exhausted (${exhaustedBuckets.join(', ')}); models in ${availableBuckets.join(', ')} are fully available.`
                : undefined,
              availableBuckets,
              exhaustedBuckets,
              allowedByPolicy: policy.allowedProviders.includes(q.provider),
              buckets: q.buckets.map((b) => ({
                id: b.id,
                label: b.label,
                status: b.status,
                matchedModelIds: b.matchedModelIds,
                remaining5hPercent: b.window5h?.remainingPercent,
                resets5hAt: b.window5h?.resetsAt,
                remainingWeeklyPercent: b.windowWeekly?.remainingPercent,
                resetsWeeklyAt: b.windowWeekly?.resetsAt,
                unavailableReason: b.unavailableReason,
              })),
            };
          }),
          models: state.models.map((m) => {
            const check = isModelAllowedByPolicy(policy, m.provider, m.id, presets);
            const quota = getModelRemainingQuota(m.provider, m.id, state.quotas, state.models);
            return {
              ...m,
              nextAccount: state.quotas[m.provider].accounts?.find((a) => a.nextForModels.includes(m.id))?.name,
              bucketLabel: quota.bucketLabel,
              remaining5hPercent: quota.remaining5hPercent,
              remainingWeeklyPercent: quota.remainingWeeklyPercent,
              resets5hAt: quota.resets5hAt,
              resetsWeeklyAt: quota.resetsWeeklyAt,
              burnRatePerHour: quota.burnRatePerHour,
              effectiveRunwayMinutes: quota.effectiveRunwayMinutes,
              limitingWindow: quota.limitingWindow,
              lastsUntilReset: quota.lastsUntilReset,
              runwaySummary: formatCandidateRunwaySummary(quota),
              allowedForOrchestrator: check.allowed && m.isAvailable,
              policyBlockedReason: check.reason ?? m.unavailableReason,
            };
          }),
        };
      }

      case 'spawn_subagent': {
        const attachments = parseToolAttachments(args.attachments);
        const parentRun = caller?.runId
          ? this.deps.subagentManager.getRun(caller.runId)
          : undefined;
        if (caller?.runId && parentRun?.role !== 'Orchestrator') {
          throw new Error('Only the Orchestrator can start subagents.');
        }
        const run = await this.deps.subagentManager.spawnSubagent(
          {
            role: String(args.role ?? 'Subagent'),
            provider: args.provider as ProviderId,
            model: String(args.model),
            effort: (args.effort as EffortLevel | undefined) ?? 'default',
            prompt: String(args.prompt),
            systemPrompt: typeof args.systemPrompt === 'string' ? args.systemPrompt : undefined,
            permissionMode: (args.permissionMode as PermissionMode | undefined) ?? 'read-only',
            workspaceMode: (args.workspaceMode as WorkspaceMode | undefined) ?? 'shared',
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            targetHost: typeof args.targetHost === 'string' ? args.targetHost : undefined,
            targetWorkspaceRoot:
              typeof args.targetWorkspaceRoot === 'string' ? args.targetWorkspaceRoot : undefined,
            parentRunId: caller?.runId,
            conversationId: parentRun?.conversationId,
            turnMessageId: parentRun?.turnMessageId,
            attachments,
            todos: parseTodoItems(args.todos),
            sharedFolders: parseSharedFolders(args.sharedFolders),
          },
          { enforcePolicy: true },
        );
        return {
          runId: run.id,
          status: run.status,
          provider: run.provider,
          model: run.model,
          effort: run.effort,
          hostId: run.hostId,
          hostname: run.hostname ?? 'local',
          worktreePath: run.worktreePath,
        };
      }

      case 'wait_for_subagents': {
        const runIds = Array.isArray(args.runIds)
          ? args.runIds.map(String)
          : typeof args.runId === 'string'
            ? [args.runId]
            : [];
        const waitMode = args.waitMode === 'any' || args.waitMode === 'all' ? args.waitMode : 'all';
        // Always wait purely on events (timeoutSec = 0) so LLMs cannot regress into timer-polling loops.
        return this.deps.subagentManager.waitForSubagents(runIds, 0, {
          wakeOnSubagentQuestion: true,
          wakeOnFailure: true,
          waitMode,
          callerRunId: caller?.runId,
        });
      }

      case 'ask_user': {
        const callerRun = caller?.runId ? this.deps.subagentManager.getRun(caller.runId) : undefined;
        if (callerRun && callerRun.role !== 'Orchestrator') {
          throw new Error(
            'Subagents cannot call ask_user directly; call ask_coordinator so the Orchestrator can triage first.',
          );
        }
        const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
        const questions = rawQuestions
          .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
          .map((q, idx) => ({
            id: typeof q.id === 'string' && q.id.trim() ? q.id : `q-${idx + 1}`,
            question: String(q.question ?? ''),
            allowMultiple: Boolean(q.allowMultiple),
            options: parseQuestionOptions(q.options),
          }))
          .filter((q) => q.question.trim().length > 0);

        if (questions.length === 0) {
          throw new Error('ask_user requires at least one question.');
        }

        return this.deps.subagentManager.askUser({
          runId: caller?.runId ?? 'orchestrator',
          title: typeof args.title === 'string' ? args.title : undefined,
          questions,
          relayToSubagentQuestionId:
            typeof args.relayToSubagentQuestionId === 'string'
              ? args.relayToSubagentQuestionId
              : undefined,
        });
      }

      case 'list_subagent_questions': {
        return {
          pendingSubagentQuestions: this.deps.subagentManager.getPendingSubagentQuestions(),
        };
      }

      case 'answer_subagent_question': {
        const qId = String(args.questionId ?? '');
        const answer = String(args.answer ?? '');
        const ok = this.deps.subagentManager.answerSubagentQuestion(qId, answer, 'coordinator');
        if (!ok) {
          throw new Error(`No pending subagent question found with id "${qId}".`);
        }
        return { answered: true, questionId: qId };
      }

      case 'ask_coordinator': {
        const question = String(args.question ?? '').trim();
        if (!question) throw new Error('ask_coordinator requires a non-empty question.');
        return this.deps.subagentManager.askCoordinator({
          runId: caller?.runId ?? 'subagent',
          question,
          context: typeof args.context === 'string' ? args.context : undefined,
          options: parseQuestionOptions(args.options),
        });
      }

      case 'list_peers': {
        return {
          peers: this.deps.subagentManager.listPeers(caller?.runId, args.includeFinished === true),
        };
      }

      case 'message_peer': {
        const message = String(args.message ?? '').trim();
        if (!message) throw new Error('message_peer requires a non-empty message.');
        return this.deps.subagentManager.messagePeer({
          fromRunId: caller?.runId ?? 'subagent',
          targetRunId: typeof args.targetRunId === 'string' ? args.targetRunId : undefined,
          targetRole: typeof args.targetRole === 'string' ? args.targetRole : undefined,
          message,
          expectReply: Boolean(args.expectReply),
          timeoutSec: typeof args.timeoutSec === 'number' ? args.timeoutSec : undefined,
        });
      }

      case 'reply_to_peer': {
        const requestId = String(args.requestId ?? '').trim();
        const reply = String(args.reply ?? '').trim();
        if (!requestId || !reply) {
          throw new Error('reply_to_peer requires both requestId and reply.');
        }
        return this.deps.subagentManager.replyToPeer(
          requestId,
          reply,
          caller?.runId ?? 'subagent',
        );
      }

      case 'update_todo_list': {
        const targetRunId =
          typeof args.runId === 'string' && args.runId.trim()
            ? args.runId.trim()
            : caller?.runId ?? '';
        const todos = parseTodoItems(args.todos);
        if (!targetRunId) {
          throw new Error('update_todo_list requires a valid runId.');
        }
        if (!todos && typeof args.completedThrough === 'number' && targetRunId === caller?.runId) {
          return this.deps.subagentManager.advanceChecklist(targetRunId, args.completedThrough);
        }
        if (!todos) {
          throw new Error('update_todo_list requires a todos array.');
        }
        return this.deps.subagentManager.updateSubagentTodos(targetRunId, todos);
      }

      case 'update_subagent': {
        const sharedFolders = parseSharedFolders(args.sharedFolders);
        if (sharedFolders && caller?.runId &&
            this.deps.subagentManager.getRun(caller.runId)?.role !== 'Orchestrator') {
          throw new Error('Only the Orchestrator can share folders.');
        }
        return this.deps.subagentManager.updateSubagent({
          runId: String(args.runId),
          message: String(args.message),
          mode: (args.mode as LiveUpdateMode | undefined) ?? 'steer',
          source: 'orchestrator',
          newProvider: args.provider as ProviderId | undefined,
          newModel: typeof args.model === 'string' ? args.model : undefined,
          newEffort: args.effort as EffortLevel | undefined,
          attachments: parseToolAttachments(args.attachments),
          sharedFolders,
          enforcePolicy: true,
        });
      }

      case 'broadcast_update': {
        const runIds =
          args.runIds === 'all_running'
            ? 'all_running'
            : Array.isArray(args.runIds)
              ? args.runIds.map(String)
              : 'all_running';
        return this.deps.subagentManager.broadcastUpdate({
          runIds,
          message: String(args.message),
          mode: (args.mode as LiveUpdateMode | undefined) ?? 'steer',
          source: 'broadcast',
        });
      }

      case 'cancel_subagent': {
        await this.deps.subagentManager.cancelSubagent(String(args.runId));
        return { cancelled: true, runId: String(args.runId) };
      }

      case 'memory_search': {
        const entries = await this.deps.memoryManager.listEntries({
          query: typeof args.query === 'string' ? args.query : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
          scope: args.scope as MemoryScope | undefined,
        });
        return {
          workspaceMemoryDir: this.deps.memoryManager.getWorkspaceDir(),
          globalMemoryDir: this.deps.memoryManager.getGlobalDir(),
          entries,
        };
      }

      case 'memory_read': {
        return this.deps.memoryManager.readEntry(
          String(args.path),
          (args.scope as MemoryScope | undefined) ?? 'workspace',
        );
      }

      case 'memory_write': {
        const validCategories = new Set<MemoryCategory>([
          'project',
          'decisions',
          'preferences',
          'handoffs',
          'entries',
        ]);
        const rawCategory =
          typeof args.category === 'string' ? (args.category.trim().toLowerCase() as MemoryCategory) : 'entries';
        const category: MemoryCategory = validCategories.has(rawCategory) ? rawCategory : 'entries';
        const meta = await this.deps.memoryManager.writeEntry({
          title: String(args.title),
          category,
          content: String(args.content),
          tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
          scope: (args.scope as MemoryScope | undefined) ?? 'workspace',
          authorProvider: caller?.provider ?? 'user',
          authorModel: caller?.model,
          runId: caller?.runId,
          filename: typeof args.filename === 'string' ? args.filename : undefined,
        });
        this.deps.onMemoryChanged?.();
        return meta;
      }

      case 'web_fetch': {
        const rawUrl = String(args.url ?? '').trim();
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          throw new Error(`Invalid URL: "${rawUrl}"`);
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
          throw new Error(`Only http:// and https:// URLs are supported (got ${parsedUrl.protocol}).`);
        }
        const rawMode = Boolean(args.raw);
        const maxChars = Math.max(
          500,
          Math.min(80_000, typeof args.maxChars === 'number' ? Math.floor(args.maxChars) : 40_000),
        );
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20_000);
        try {
          const resp = await fetch(parsedUrl.toString(), {
            signal: controller.signal,
            redirect: 'follow',
            headers: {
              'User-Agent': 'Vexil-Agent-Harness/0.1 (+https://github.com/vexil)',
              Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
            },
          });
          const contentType = resp.headers.get('content-type') ?? '';
          const body = await resp.text();
          const isHtml = contentType.toLowerCase().includes('html');
          const processed = !rawMode && isHtml ? htmlToReadableText(body) : body;
          const truncated = processed.length > maxChars;
          return {
            url: resp.url || parsedUrl.toString(),
            status: resp.status,
            ok: resp.ok,
            contentType,
            truncated,
            totalLength: processed.length,
            content: truncated ? `${processed.slice(0, maxChars)}\n…[truncated]` : processed,
          };
        } finally {
          clearTimeout(timer);
        }
      }

      default:
        throw new Error(`Unknown Vexil MCP tool: ${tool}`);
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

export const PEER_TOOLS = ['list_peers', 'message_peer', 'reply_to_peer'] as const;
export const MEMORY_TOOLS = ['memory_search', 'memory_read', 'memory_write'] as const;
const REMOTE_AGENT_TOOLS: ReadonlySet<string> = new Set([...PEER_TOOLS, ...MEMORY_TOOLS]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function htmlToReadableText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|br|section|article|blockquote|pre)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function parseTodoItems(raw: unknown): SubagentTodoItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const validStatuses = new Set<SubagentTodoStatus>(['pending', 'in_progress', 'completed', 'blocked']);
  const out: SubagentTodoItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item === 'string' && item.trim()) {
      out.push({ id: `todo-${i + 1}`, text: item.trim(), status: 'pending' });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const text = typeof obj.text === 'string' ? obj.text.trim() : '';
      if (!text) continue;
      const rawStatus = typeof obj.status === 'string' ? (obj.status as SubagentTodoStatus) : 'pending';
      out.push({
        id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `todo-${i + 1}`,
        text,
        status: validStatuses.has(rawStatus) ? rawStatus : 'pending',
      });
    }
  }
  return out;
}

function parseQuestionOptions(raw: unknown): UserQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: UserQuestionOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: item.trim() });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      if (!label) continue;
      out.push({
        label,
        description: typeof obj.description === 'string' ? obj.description : undefined,
        recommended: typeof obj.recommended === 'boolean' ? obj.recommended : undefined,
      });
    }
  }
  return out;
}

function parseSharedFolders(raw: unknown): SharedFolderGrant[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const items = (Array.isArray(raw) ? raw : [raw]).map((item) => (typeof item === 'string' ? { path: item } : item));
  const parsed = SharedFolderGrantSchema.array().safeParse(items);
  if (!parsed.success) {
    throw new Error('sharedFolders must be a list of { path, access: "read-only" | "read-write" }.');
  }
  return parsed.data.length > 0 ? parsed.data : undefined;
}

function parseToolAttachments(raw: unknown): AttachmentRef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: AttachmentRef[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      const p = item.trim();
      const isImg = IMAGE_EXTS.has(path.extname(p).toLowerCase());
      out.push({
        id: `att-${crypto.randomBytes(3).toString('hex')}`,
        kind: isImg ? 'image' : 'external_file',
        label: path.basename(p),
        path: p,
      });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      if (typeof obj.path !== 'string' || !obj.path.trim()) continue;
      const p = obj.path.trim();
      const isImg = IMAGE_EXTS.has(path.extname(p).toLowerCase());
      const kind =
        obj.kind === 'workspace_file' || obj.kind === 'external_file' || obj.kind === 'image'
          ? obj.kind
          : isImg
            ? 'image'
            : 'external_file';
      out.push({
        id: `att-${crypto.randomBytes(3).toString('hex')}`,
        kind,
        label: typeof obj.label === 'string' && obj.label.trim() ? obj.label : path.basename(p),
        path: p,
        lineRange: typeof obj.lineRange === 'string' ? obj.lineRange : undefined,
      });
    }
  }
  return out.length > 0 ? out : undefined;
}
