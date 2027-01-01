import { nativePlan } from '../nativePlan.js';
import { AssistantText } from '../assistantText.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AttachmentRef,
  EffortLevel,
  ModelDescriptor,
  PermissionMode,
  ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import {
  execCapture,
  resolveBinary,
  resolveNodeRuntime,
  type ProcessRegistry,
} from '../../process/processRegistry.js';
import type {
  LiveRunHandle,
  ProviderAdapter,
  ProviderDiscoveryResult,
  StartRunOptions,
} from '../base.js';
import { JsonRpcStdioClient } from './jsonRpcClient.js';
import {
  parseCodexModels,
  parseCodexRateLimits,
  type CodexGetAccountRateLimitsResponseRaw,
  type CodexModelListResponseRaw,
  type CodexModelRaw,
} from './quotaParser.js';

interface CodexThreadStartResult {
  thread: { id: string };
}

interface CodexTurnStartResult {
  turn: { id: string };
}

interface CodexAccountReadResult {
  account?: {
    email?: string | null;
    planType?: string | null;
    type?: string;
  } | null;
  requiresOpenaiAuth?: boolean;
}

interface ActiveThreadState {
  runId: string;
  threadId: string;
  client: JsonRpcStdioClient;
  activeTurnId?: string;
  output: AssistantText;
  queuedUpdates: Array<{ message: string; newModel?: string; newEffort?: EffortLevel }>;
  onEvent: StartRunOptions['onEvent'];
  resolveCompletion: (res: { outputText: string; sessionId?: string }) => void;
  rejectCompletion: (err: Error) => void;
  completed: boolean;
  cwd: string;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  restrictToCoordination?: boolean;
}

export interface CodexAdapterOptions {
  accountEnv?: NodeJS.ProcessEnv;
  explicitCliPath?: string;
  registry?: ProcessRegistry;
  onQuotaUpdated?: (snapshot: ProviderQuotaSnapshot) => void;
}

function buildCodexUserInput(
  text: string,
  attachments?: readonly AttachmentRef[],
): Array<{ type: 'text'; text: string } | { type: 'localImage'; path: string }> {
  const input: Array<{ type: 'text'; text: string } | { type: 'localImage'; path: string }> = [
    { type: 'text', text },
  ];
  for (const att of attachments ?? []) {
    if (att.kind === 'image' && att.path) {
      input.push({ type: 'localImage', path: att.path });
    }
  }
  return input;
}

type CodexSandboxPolicy =
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'workspaceWrite'; networkAccess: boolean; writableRoots?: string[] }
  | { type: 'dangerFullAccess' };

function mapCodexPolicies(
  mode: PermissionMode,
  extraRoots?: readonly string[],
): {
  approvalPolicy: 'on-request' | 'never';
  threadSandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  sandboxPolicy: CodexSandboxPolicy;
} {
  const writableRoots = extraRoots && extraRoots.length > 0 ? [...extraRoots] : undefined;
  switch (mode) {
    case 'read-only':
      return {
        approvalPolicy: 'never',
        threadSandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: true },
      };
    case 'full-auto':
      return {
        approvalPolicy: 'never',
        threadSandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    case 'accept-edits':
      return {
        approvalPolicy: 'never',
        threadSandbox: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          networkAccess: true,
          ...(writableRoots ? { writableRoots } : {}),
        },
      };
    case 'ask-in-chat':
    default:
      return {
        approvalPolicy: 'on-request',
        threadSandbox: 'workspace-write',
        sandboxPolicy: {
          type: 'workspaceWrite',
          networkAccess: true,
          ...(writableRoots ? { writableRoots } : {}),
        },
      };
  }
}

async function findNewestCodexBinary(explicitPath?: string): Promise<string | undefined> {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolveBinary('codex', explicitPath);
  }

  const candidates: string[] = [];
  const pathBin = await resolveBinary('codex');
  if (pathBin) candidates.push(pathBin);

  // Also check VS Code's installed OpenAI Codex extension bundled binary (often newer than PATH).
  const extRoot = path.join(os.homedir(), '.vscode', 'extensions');
  try {
    const dirs = await fs.readdir(extRoot, { withFileTypes: true });
    const codexDirs = dirs
      .filter((d) => d.isDirectory() && d.name.startsWith('openai.chatgpt-'))
      .map((d) => d.name)
      .sort()
      .reverse();

    const archSubdir =
      process.platform === 'win32'
        ? path.join('bin', 'windows-x86_64', 'codex.exe')
        : process.platform === 'darwin'
          ? path.join('bin', process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64', 'codex')
          : path.join('bin', 'linux-x86_64', 'codex');

    for (const dirName of codexDirs.slice(0, 3)) {
      const candidate = path.join(extRoot, dirName, archSubdir);
      try {
        await fs.access(candidate);
        candidates.push(candidate);
      } catch {
        // Not present in this extension folder.
      }
    }
  } catch {
    // ~/.vscode/extensions may not exist.
  }

  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  // Pick the candidate with the highest semver from `--version`.
  let bestPath = candidates[0]!;
  let bestVersion = [0, 0, 0];

  for (const cand of candidates) {
    const ver = await execCapture(cand, ['--version'], { timeoutMs: 4000 });
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(ver.stdout);
    if (!match) continue;
    const tuple = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (
      tuple[0]! > bestVersion[0]! ||
      (tuple[0] === bestVersion[0] && tuple[1]! > bestVersion[1]!) ||
      (tuple[0] === bestVersion[0] && tuple[1] === bestVersion[1] && tuple[2]! > bestVersion[2]!)
    ) {
      bestVersion = tuple;
      bestPath = cand;
    }
  }

  return bestPath;
}

export class CodexAdapter implements ProviderAdapter {
  readonly provider = 'codex' as const;
  private rpc: JsonRpcStdioClient | undefined;
  private resolvedCliPath: string | undefined;
  private cliVersion: string | undefined;
  private cachedModels: ModelDescriptor[] = [];
  private accountLabel: string | undefined;
  private readonly threads = new Map<string, ActiveThreadState>();
  private readonly pendingRuns = new Set<Promise<unknown>>();
  private readonly unsubByClient = new WeakMap<JsonRpcStdioClient, () => void>();

  constructor(private readonly options: CodexAdapterOptions = {}) {}

  private async ensureClient(run?: StartRunOptions): Promise<JsonRpcStdioClient> {
    this.resolvedCliPath ??= await findNewestCodexBinary(this.options.explicitCliPath);
    if (!this.resolvedCliPath) throw new Error('Codex CLI not found in PATH');

    // Codex holds the thread writer after turn/completed. Only discovery can share a server.
    if (run) {
      const mcp = run.mcpServerScriptPath
        ? { scriptPath: run.mcpServerScriptPath, env: run.mcpServerEnv }
        : undefined;
      return this.createAndInitClient(this.resolvedCliPath, mcp);
    }
    if (!this.rpc?.isRunning) {
      await this.disposeRpc();
      this.rpc = await this.createAndInitClient(this.resolvedCliPath);
    }
    return this.rpc;
  }

  private async createAndInitClient(
    cliPath: string,
    mcp?: { scriptPath: string; env?: Record<string, string> },
  ): Promise<JsonRpcStdioClient> {
    const args: string[] = [
      'app-server',
      '--stdio',
      '-c',
      'sandbox_workspace_write.network_access=true',
      '-c',
      'web_search="live"',
    ];
    if (mcp) {
      const nodeRuntime = await resolveNodeRuntime();
      const mergedEnv = { ...nodeRuntime.extraEnv, ...mcp.env };
      args.push(
        '-c',
        `mcp_servers.vexil.command=${JSON.stringify(nodeRuntime.command)}`,
        '-c',
        `mcp_servers.vexil.args=${JSON.stringify([mcp.scriptPath])}`,
        '-c',
        'mcp_servers.vexil.tool_timeout_sec=3600',
        '-c',
        'mcp_servers.vexil.startup_timeout_sec=30',
      );
      // With approvalPolicy=never, Codex rejects prompts before our elicitation handler runs.
      for (const tool of [
        'list_available_models', 'list_cluster_nodes', 'spawn_subagent', 'wait_for_subagents',
        'ask_user', 'ask_coordinator', 'answer_subagent_question', 'update_todo_list',
      ]) {
        args.push('-c', `mcp_servers.vexil.tools.${tool}.approval_mode="approve"`);
      }
      for (const [k, v] of Object.entries(mergedEnv)) {
        args.push('-c', `mcp_servers.vexil.env.${k}=${JSON.stringify(v)}`);
      }
    }

    const client = new JsonRpcStdioClient(cliPath, args, this.options.registry, this.options.accountEnv);
    this.attachHandlers(client);
    try {
      await client.ensureStarted({ name: 'vexil', version: '0.1.0' });
      return client;
    } catch (error) {
      await client.dispose();
      throw error;
    }
  }

  private attachHandlers(client: JsonRpcStdioClient): void {
    this.unsubByClient.get(client)?.();
    const unsub = client.onNotification((method, params) => {
      this.handleNotification(method, params);
    });
    this.unsubByClient.set(client, unsub);

    client.setServerRequestHandler(async (method, params) => {
      const payload = (params ?? {}) as Record<string, unknown>;
      const threadId = typeof payload.threadId === 'string' ? payload.threadId : undefined;
      const state = threadId ? this.threads.get(threadId) : undefined;

      if (method === 'mcpServer/elicitation/request') {
        const serverName = typeof payload.serverName === 'string' ? payload.serverName : '';
        if (serverName === 'vexil' || !state || state.permissionMode === 'full-auto') {
          return { action: 'accept' };
        }
        const approvalId = `codex-mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const summary =
          typeof payload.message === 'string'
            ? payload.message
            : `Approve MCP tool call on ${serverName || 'MCP server'}`;
        return new Promise<{ action: 'accept' | 'decline' }>((resolve) => {
          state.onEvent({
            type: 'approval_request',
            approvalId,
            toolName: `MCP (${serverName || 'tool'})`,
            summary,
            argsPreview: JSON.stringify(payload, null, 2).slice(0, 800),
            respond: async (approved) => {
              resolve({ action: approved ? 'accept' : 'decline' });
            },
          });
        });
      }

      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        if (state?.restrictToCoordination && method === 'item/fileChange/requestApproval') {
          return { decision: 'decline' };
        }
        if (!state || state.permissionMode === 'full-auto') {
          return { decision: 'accept' };
        }
        if (state.permissionMode === 'accept-edits' && method === 'item/fileChange/requestApproval') {
          return { decision: 'accept' };
        }

        const approvalId = `codex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const toolName =
          method === 'item/commandExecution/requestApproval' ? 'Command Execution' : 'File Change';
        const summary =
          typeof payload.reason === 'string'
            ? payload.reason
            : typeof payload.command === 'string'
              ? payload.command
              : toolName;

        return new Promise<{ decision: 'accept' | 'decline' }>((resolve) => {
          state.onEvent({
            type: 'approval_request',
            approvalId,
            toolName,
            summary,
            argsPreview: JSON.stringify(payload, null, 2).slice(0, 800),
            respond: async (approved) => {
              resolve({ decision: approved ? 'accept' : 'decline' });
            },
          });
        });
      }

      return {};
    });
  }

  async discover(): Promise<ProviderDiscoveryResult> {
    this.resolvedCliPath = await findNewestCodexBinary(this.options.explicitCliPath);
    if (!this.resolvedCliPath) {
      return {
        snapshot: {
          provider: 'codex',
          availability: 'cli_missing',
          unavailableReason: 'Codex CLI (`codex`) not found in PATH',
          remediationHint: 'Install OpenAI Codex CLI or set `vexil.cliPaths.codex` in settings.',
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    }

    if (!this.cliVersion) {
      const ver = await execCapture(this.resolvedCliPath, ['--version'], { timeoutMs: 5000 });
      this.cliVersion = ver.stdout.trim() || undefined;
    }

    try {
      const client = await this.ensureClient();
      const accountRes = await client.request<CodexAccountReadResult>('account/read', {
        refreshToken: true,
      });
      if (accountRes.requiresOpenaiAuth && !accountRes.account) {
        return {
          snapshot: {
            provider: 'codex',
            availability: 'unauthenticated',
            unavailableReason: 'Codex is not signed in',
            remediationHint: 'Run `codex login` in a terminal to sign in with your ChatGPT subscription.',
            cliPath: this.resolvedCliPath,
            cliVersion: this.cliVersion,
            buckets: [],
            fetchedAt: new Date().toISOString(),
            source: 'live',
            isStale: false,
          },
          models: [],
        };
      }
      this.accountLabel = accountRes.account?.email ?? undefined;

      const fetchAllModels = async (): Promise<CodexModelRaw[]> => {
        const collected: CodexModelRaw[] = [];
        let cursor: string | null | undefined = undefined;
        for (let page = 0; page < 10; page++) {
          const res: CodexModelListResponseRaw = await client.request<CodexModelListResponseRaw>(
            'model/list',
            { includeHidden: true, ...(cursor ? { cursor } : {}) },
          );
          if (Array.isArray(res.data)) {
            collected.push(...res.data);
          }
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }
        return collected;
      };

      const [allRawModels, rateRes] = await Promise.all([
        fetchAllModels(),
        client.request<CodexGetAccountRateLimitsResponseRaw>('account/rateLimits/read', {}),
      ]);

      const models = parseCodexModels({ data: allRawModels }, { includeHidden: true });
      this.cachedModels = models;
      const snapshot = parseCodexRateLimits(rateRes, models, {
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
        accountLabel: this.accountLabel,
      });

      return { snapshot, models };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const isAuthErr = /unauth|login|sign in|401/i.test(message);
      return {
        snapshot: {
          provider: 'codex',
          availability: isAuthErr ? 'unauthenticated' : 'error',
          unavailableReason: message,
          remediationHint: isAuthErr ? 'Run `codex login` in a terminal.' : undefined,
          cliPath: this.resolvedCliPath,
          cliVersion: this.cliVersion,
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: this.cachedModels,
      };
    }
  }

  async startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    const client = await this.ensureClient(options);
    try {
      return await this.startThread(client, options);
    } catch (error) {
      await client.dispose();
      throw error;
    }
  }

  private async startThread(client: JsonRpcStdioClient, options: StartRunOptions): Promise<LiveRunHandle> {
    const effectivePermissionMode: PermissionMode = options.restrictToCoordination
      ? 'read-only'
      : options.permissionMode;
    const { approvalPolicy, threadSandbox } = mapCodexPolicies(effectivePermissionMode);

    let threadId = options.resumeSessionId;
    if (threadId) {
      await client.request('thread/resume', { threadId });
    } else {
      const started = await client.request<CodexThreadStartResult>('thread/start', {
        cwd: options.cwd,
        model: options.model,
        approvalPolicy,
        sandbox: threadSandbox,
        ...(options.systemPrompt ? { developerInstructions: options.systemPrompt } : {}),
      });
      threadId = started.thread.id;
    }

    options.onEvent({ type: 'session_init', sessionId: threadId });

    let resolveCompletion!: (res: { outputText: string; sessionId?: string }) => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<{ outputText: string; sessionId?: string }>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );

    const state: ActiveThreadState = {
      runId: options.runId,
      threadId,
      client,
      output: new AssistantText(options.onEvent),
      queuedUpdates: [],
      onEvent: options.onEvent,
      resolveCompletion,
      rejectCompletion,
      completed: false,
      cwd: options.cwd,
      model: options.model,
      effort: options.effort,
      permissionMode: effectivePermissionMode,
      restrictToCoordination: options.restrictToCoordination,
    };
    this.threads.set(threadId, state);

    const startTurn = async (
      text: string,
      overrideModel?: string,
      overrideEffort?: EffortLevel,
      attachments?: readonly AttachmentRef[],
    ): Promise<void> => {
      if (overrideModel) state.model = overrideModel;
      if (overrideEffort) state.effort = overrideEffort;
      const policies = mapCodexPolicies(state.permissionMode, options.addDirs);

      const turnRes = await client.request<CodexTurnStartResult>('turn/start', {
        threadId: state.threadId,
        input: buildCodexUserInput(text, attachments),
        model: state.model,
        effort: state.effort === 'default' ? null : state.effort,
        approvalPolicy: policies.approvalPolicy,
        sandboxPolicy: policies.sandboxPolicy,
        cwd: state.cwd,
        summary: 'concise',
      });
      state.activeTurnId = turnRes.turn.id;
    };

    try {
      await startTurn(options.prompt, undefined, undefined, options.attachments);
    } catch (err: unknown) {
      this.threads.delete(threadId);
      throw err;
    }

    const finished = completionPromise.finally(async () => {
      this.unsubByClient.get(client)?.();
      this.unsubByClient.delete(client);
      try {
        await client.dispose();
      } finally {
        this.pendingRuns.delete(finished);
      }
    });
    this.pendingRuns.add(finished);

    return {
      provider: 'codex',
      runId: options.runId,
      getSessionId: () => state.threadId,
      isTurnActive: () => Boolean(state.activeTurnId) && !state.completed,
      sendLiveUpdate: async ({ message, mode, newModel, newEffort, attachments }) => {
        const formatted = `[LIVE UPDATE]\n${message}`;
        const activeTurnId = state.activeTurnId;

        if (mode === 'queue' && activeTurnId) {
          state.queuedUpdates.push({ message: formatted, newModel, newEffort });
          return 'delivered_next_turn';
        }

        if (mode === 'steer' && activeTurnId && !newModel && !newEffort) {
          try {
            await client.request('turn/steer', {
              threadId: state.threadId,
              expectedTurnId: activeTurnId,
              input: buildCodexUserInput(formatted, attachments),
            });
            return 'injected_mid_turn';
          } catch {
            // Turn finished right before steer landed — seamlessly deliver as next turn.
            await startTurn(formatted, newModel, newEffort, attachments);
            return 'delivered_next_turn';
          }
        }

        if (activeTurnId) {
          try {
            await client.request('turn/interrupt', {
              threadId: state.threadId,
              turnId: activeTurnId,
            });
          } catch {
            // Turn may have already ended.
          }
          state.activeTurnId = undefined;
          await startTurn(
            `${formatted}\n\nIncorporate this update immediately and continue from your progress so far.`,
            newModel,
            newEffort,
            attachments,
          );
          return 'interrupted_and_resumed';
        }

        await startTurn(formatted, newModel, newEffort, attachments);
        return 'delivered_next_turn';
      },
      cancel: async () => {
        if (state.completed) {
          await finished;
          return;
        }
        const turnId = state.activeTurnId;
        state.completed = true;
        state.activeTurnId = undefined;
        if (turnId) {
          try {
            await client.request('turn/interrupt', { threadId: state.threadId, turnId });
          } catch {
            // Ignore interrupt errors on shutdown.
          }
        }
        this.threads.delete(state.threadId);
        state.resolveCompletion({ outputText: state.output.text, sessionId: state.threadId });
        await finished;
      },
      waitForCompletion: () => finished,
    };
  }

  private handleNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === 'account/rateLimits/updated') {
      const rateLimits = p.rateLimits as CodexGetAccountRateLimitsResponseRaw['rateLimits'] | undefined;
      if (rateLimits) {
        const snapshot = parseCodexRateLimits(
          { rateLimits },
          this.cachedModels,
          {
            cliPath: this.resolvedCliPath,
            cliVersion: this.cliVersion,
            accountLabel: this.accountLabel,
          },
        );
        this.options.onQuotaUpdated?.(snapshot);
      }
      return;
    }

    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined;
    if (!threadId) return;
    const state = this.threads.get(threadId);
    if (!state) return;

    if (method === 'turn/plan/updated') {
      const todos = nativePlan(p.plan);
      if (todos) state.onEvent({ type: 'plan_updated', todos });
      return;
    }

    if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
      state.output.append(p.delta, p.itemId);
      return;
    }

    if (
      (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') &&
      typeof p.delta === 'string'
    ) {
      state.onEvent({ type: 'thought_delta', text: p.delta });
      return;
    }

    if (method === 'item/started' && p.item && typeof p.item === 'object') {
      const item = p.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'agentMessage') state.output.startBlock();
      if (itemType === 'commandExecution' || itemType === 'mcpToolCall' || itemType === 'fileChange') {
        const id = typeof item.id === 'string' ? item.id : `tool-${Date.now()}`;
        const name =
          typeof item.tool === 'string'
            ? item.tool
            : itemType === 'commandExecution'
              ? 'shell'
              : itemType;
        const preview =
          typeof item.command === 'string'
            ? item.command
            : JSON.stringify(item.arguments ?? item.changes ?? '').slice(0, 200);
        state.onEvent({
          type: 'tool_start',
          toolCall: {
            id,
            name,
            argsPreview: preview,
            status: 'running',
            startedAt: new Date().toISOString(),
          },
        });
      }
      return;
    }

    if (
      method === 'thread/compacted' ||
      (method === 'item/completed' && (p.item as { type?: string } | undefined)?.type === 'contextCompaction')
    ) {
      state.onEvent({ type: 'context_compacted' });
      return;
    }

    if (method === 'item/completed' && p.item && typeof p.item === 'object') {
      const item = p.item as Record<string, unknown>;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'commandExecution' || itemType === 'mcpToolCall' || itemType === 'fileChange') {
        const id = typeof item.id === 'string' ? item.id : '';
        const failed = item.status === 'failed' || item.status === 'declined';
        const preview =
          typeof item.aggregatedOutput === 'string'
            ? item.aggregatedOutput.slice(0, 300)
            : typeof item.status === 'string'
              ? item.status
              : 'done';
        if (id) {
          state.onEvent({
            type: 'tool_result',
            toolId: id,
            status: failed ? 'failed' : 'completed',
            resultPreview: preview,
          });
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = (p.turn ?? {}) as Record<string, unknown>;
      const turnId = typeof turn.id === 'string' ? turn.id : undefined;
      if (turnId && state.activeTurnId && turnId !== state.activeTurnId) {
        return;
      }

      const status = typeof turn.status === 'string' ? turn.status : 'completed';
      if (status === 'interrupted') {
        // Interrupted deliberately for interrupt_now or cancel — do not prematurely finish.
        return;
      }

      state.activeTurnId = undefined;

      const nextQueued = state.queuedUpdates.shift();
      if (nextQueued && state.client.isRunning) {
        const policies = mapCodexPolicies(state.permissionMode);
        void state.client
          .request<CodexTurnStartResult>('turn/start', {
            threadId: state.threadId,
            input: [{ type: 'text', text: nextQueued.message }],
            model: nextQueued.newModel ?? state.model,
            effort:
              (nextQueued.newEffort ?? state.effort) === 'default'
                ? null
                : (nextQueued.newEffort ?? state.effort),
            approvalPolicy: policies.approvalPolicy,
            sandboxPolicy: policies.sandboxPolicy,
            cwd: state.cwd,
            summary: 'concise',
          })
          .then((res) => {
            state.activeTurnId = res.turn.id;
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            state.completed = true;
            this.threads.delete(threadId);
            state.onEvent({ type: 'error', message: msg });
            state.rejectCompletion(new Error(msg));
          });
        return;
      }

      if (status === 'failed') {
        const errObj = turn.error as { message?: string } | undefined;
        const msg = errObj?.message ?? 'Codex turn failed';
        state.completed = true;
        this.threads.delete(threadId);
        state.onEvent({ type: 'error', message: msg });
        state.rejectCompletion(new Error(msg));
        return;
      }

      state.completed = true;
      this.threads.delete(threadId);
      state.onEvent({ type: 'turn_completed', finalText: state.output.text });
      state.resolveCompletion({ outputText: state.output.text, sessionId: state.threadId });
    }
  }

  private async disposeRpc(): Promise<void> {
    if (this.rpc) {
      this.unsubByClient.get(this.rpc)?.();
      this.unsubByClient.delete(this.rpc);
      await this.rpc.dispose();
      this.rpc = undefined;
    }
  }

  async prepareForCliUpdate(): Promise<void> {
    const hasActive = Array.from(this.threads.values()).some((t) => !t.completed);
    if (!hasActive) {
      await this.disposeRpc();
    }
  }

  onCliUpdated(): void {
    this.resolvedCliPath = undefined;
    this.cliVersion = undefined;
  }

  async dispose(): Promise<void> {
    for (const state of this.threads.values()) {
      if (!state.completed) {
        state.completed = true;
        state.resolveCompletion({ outputText: state.output.text, sessionId: state.threadId });
      }
    }
    this.threads.clear();
    await Promise.allSettled(this.pendingRuns);
    await this.disposeRpc();
  }
}
