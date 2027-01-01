import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createToolDisplayOptions,
  DEFAULT_ORCHESTRATOR_POLICY,
  DEFAULT_USAGE_CAP_POLICY,
  evaluateSpawnAgainstPolicy,
  formatToolCallDisplay,
  isEffortAllowedByPolicy,
  isModelAllowedByPolicy,
  resolveValidEffort,
  type ApprovalRequest,
  type AttachmentRef,
  type ClusterNodeInfo,
  type EffortLevel,
  type LiveUpdateMode,
  type LiveUpdateRecord,
  type LiveUpdateSource,
  type OrchestratorPolicy,
  type PendingSubagentQuestion,
  type PendingUserQuestion,
  type PermissionMode,
  type ProviderId,
  type SharedFolderGrant,
  type SpawnSubagentRequest,
  type SubagentPreset,
  type SubagentRun,
  type SubagentTodoItem,
  type UsageCapPolicy,
  type UserQuestionItem,
  type UserQuestionOption,
} from '@drommedhar/shared';
import type { SharedMemoryManager } from '../memory/sharedMemoryManager.js';
import type { LiveRunHandle, ProviderAdapter, ProviderDiscoveryResult, StreamedRunEvent } from '../providers/base.js';
import { sessionOwner } from '../providers/accounts.js';
import type { QuotaAggregator } from '../quota/quotaAggregator.js';
import {
  localActiveWorkers,
  formatPolicyForPrompt,
  formatPolicyStatusForPrompt,
  policyFingerprint,
} from './delegation.js';
import {
  extractLatestStepLine,
  findEarliestResetIso,
  isRateLimitErrorMessage,
  pickFallbackModel,
} from './usageCapRecovery.js';
import type { WorktreeManager } from './worktreeManager.js';
import type { ClusterExecutor, RemoteClusterRunHandle, SharedFolderPlan } from './clusterTypes.js';

export interface McpBridgeConnectionInfo {
  scriptPath: string;
  controlUrl: string;
  controlToken: string;
}

export interface StreamDeltaPayload {
  runId: string;
  isOrchestrator: boolean;
  kind: 'text' | 'thought';
  delta: string;
  latestStep?: string;
}

export interface SubagentManagerOptions {
  adapters: Record<ProviderId, ProviderAdapter>;
  quotaAggregator: QuotaAggregator;
  memoryManager: SharedMemoryManager;
  worktreeManager: WorktreeManager;
  defaultCwd: string;
  clusterExecutor?: ClusterExecutor;
  /** Answers a tool call made by a subagent that this coordinator runs on another PC. */
  callToolForRemoteAgent?: (tool: string, args: Record<string, unknown>, runId: string) => Promise<unknown>;
  getMcpBridgeInfo?: () => McpBridgeConnectionInfo | undefined;
  getPolicy?: () => OrchestratorPolicy;
  getPresets?: () => SubagentPreset[];
  getUsageCapPolicy?: () => UsageCapPolicy;
  getOrchestratorTarget?: () => { provider: ProviderId; model?: string } | undefined;
  onStreamDelta?: (payload: StreamDeltaPayload) => void;
  onSubagentQuestion?: (question: PendingSubagentQuestion, wokeWaiter: boolean) => void;
  getQuestionMode?: () => 'interactive' | 'unattended' | 'waiting';
  onDeferredQuestion?: (question: PendingUserQuestion) => void;
  onSubagentTerminal?: (run: SubagentRun) => void;
  onBeforeChildSpawn?: (parentRunId: string) => void;
  onSubagentQuotaBlocked?: (info: { provider: ProviderId; model: string; reason: string }) => void;
  onNotice?: (message: string) => void;
  quotaPollIntervalMs?: number;
}

/** Sends selected tools of a run hosted for another PC back to the coordinator that started it. */
export interface ToolRelay {
  tools: ReadonlySet<string>;
  call: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
}

interface PendingApprovalEntry {
  request: ApprovalRequest;
  respond: (approved: boolean) => Promise<void>;
}

export interface UserQuestionAnswerInput {
  itemId: string;
  selectedOptions: string[];
  customAnswer?: string;
}

interface PendingUserQuestionEntry {
  question: PendingUserQuestion;
  relayToSubagentQuestionId?: string;
  resolve: (answers?: UserQuestionAnswerInput[]) => void;
  reject: (err: Error) => void;
}

interface PendingSubagentQuestionEntry {
  record: PendingSubagentQuestion;
  resolve: (res: { answeredBy: 'coordinator' | 'user'; answer: string }) => void;
  reject: (err: Error) => void;
}

interface PendingPeerRequestEntry {
  requestId: string;
  fromRunId: string;
  toRunId: string;
  resolve: (res: {
    delivered: boolean;
    answered: boolean;
    targetRunId: string;
    targetRole: string;
    reply?: string;
    reason?: string;
  }) => void;
}

/** Full policy is repeated at least this often in case a provider compacted its history silently. */
const FULL_POLICY_EVERY_TURNS = 10;

function responseStyle(policy: OrchestratorPolicy, resumed: boolean): string {
  if (policy.cavemanEnabled === false) {
    return resumed ? 'Resume normal prose unless the user requests another style.' : '';
  }
  return 'Use the caveman skill if available for this turn unless the user requests another style. Keep prose terse, technical details exact, and warnings clear. Leave code and requested deliverables in their intended style.';
}

const LIVE_STATUSES: ReadonlySet<SubagentRun['status']> = new Set([
  'queued',
  'running',
  'waiting_approval',
  'waiting_for_quota',
]);
const MAX_FINISHED_PEERS = 10;
/** How long a run waits for its PC to come back, for example from an update. */
const REMOTE_RETURN_TIMEOUT_MS = 20 * 60_000;
const REMOTE_RETRY_MS = 5000;

export class SubagentManager {
  /** Orchestrator sessions whose history holds the full policy block, and how many turns ago it was sent. */
  private readonly policySessions = new Map<string, { fingerprint: string; turnsSince: number }>();
  private readonly compactedRunIds = new Set<string>();
  private readonly runs = new Map<string, SubagentRun>();
  private readonly checklistCheckpoint = new WeakMap<SubagentRun, number>();
  private readonly handles = new Map<string, LiveRunHandle>();
  private readonly remoteHandles = new Map<string, RemoteClusterRunHandle>();
  private readonly toolRelays = new Map<string, ToolRelay>();
  private readonly extraDirs = new Map<string, string[]>();
  private readonly completionPromises = new Map<string, Promise<SubagentRun>>();
  private readonly remoteCompletions = new Map<string, (run: SubagentRun) => void>();
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly pendingUserQuestions = new Map<string, PendingUserQuestionEntry>();
  private readonly pendingSubagentQuestions = new Map<string, PendingSubagentQuestionEntry>();
  private readonly pendingPeerRequests = new Map<string, PendingPeerRequestEntry>();
  private readonly reportedTerminalRunIds = new Set<string>();
  private readonly subagentQuestionWaiters = new Set<() => boolean>();
  private readonly runStateWaiters = new Set<(run: SubagentRun) => void>();
  private readonly waitingRunIds = new Set<string>();
  private readonly quotaWaitAborters = new Map<string, () => void>();
  private readonly pendingProviderSwitches = new Map<
    string,
    {
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      message: string;
      attachments?: AttachmentRef[];
    }
  >();
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(private readonly options: SubagentManagerOptions) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRuns(): SubagentRun[] {
    return Array.from(this.runs.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  getRun(runId: string): SubagentRun | undefined {
    return this.runs.get(runId);
  }

  getClusterNodes(): ClusterNodeInfo[] {
    return this.options.clusterExecutor?.listNodes() ?? [];
  }

  getToolRelay(runId: string): ToolRelay | undefined {
    return this.toolRelays.get(runId);
  }

  /** Folders outside the working directory that the run may use, here or mounted from another PC. */
  private grantedDirs(run: SubagentRun): string[] {
    return [
      ...(this.extraDirs.get(run.id) ?? []),
      ...(run.hostId ? [] : (run.sharedFolders ?? []).map((f) => f.path)),
    ];
  }

  /** Checks folders the orchestrator wants to share and resolves them to real paths. */
  private async resolveSharedFolders(
    grants: readonly SharedFolderGrant[] | undefined,
    permissionMode: PermissionMode,
  ): Promise<SharedFolderGrant[] | undefined> {
    if (!grants?.length) return undefined;
    const home = await fs.realpath(os.homedir());
    const workspace = await fs.realpath(this.options.defaultCwd);
    const repo = await this.options.worktreeManager.isGitRepo(workspace);
    const project = repo ? await fs.realpath(repo) : workspace;
    const out: SharedFolderGrant[] = [];
    for (const { path: raw, access } of grants) {
      const wanted = path.resolve(workspace, raw.replace(/^~(?=$|[\\/])/, os.homedir()));
      const folder = await fs.realpath(wanted).catch(() => undefined);
      if (!folder || !(await fs.stat(folder)).isDirectory()) {
        throw new Error(`Shared folder ${raw} is not an existing folder on this PC.`);
      }
      if (isPathInside(folder, home)) {
        throw new Error(`Shared folder ${raw} contains the whole home folder. Share the specific folder that is needed.`);
      }
      if (access === 'read-write') {
        if (permissionMode === 'read-only') {
          throw new Error(`Shared folder ${raw} cannot be read-write for a read-only subagent.`);
        }
        if (isPathInside(folder, project) || isPathInside(project, folder)) {
          throw new Error(`Shared folder ${raw} overlaps the project, which has its own write rules. Share it read-only.`);
        }
      }
      out.push({ path: folder, access });
    }
    return out;
  }

  setToolRelay(runId: string, relay: ToolRelay): void {
    this.toolRelays.set(runId, relay);
  }

  getRemoteHandle(runId: string): RemoteClusterRunHandle | undefined {
    return this.remoteHandles.get(runId);
  }

  async getWorktreeDiffForRun(runId: string): Promise<{ diff: string; isRemote: boolean; hostname?: string }> {
    const remote = this.remoteHandles.get(runId);
    if (remote && !remote.sharedFolder) {
      const diff = await remote.getDiff();
      return { diff, isRemote: true, hostname: remote.hostname };
    }
    const run = this.runs.get(runId);
    if (!run?.worktreePath) {
      throw new Error('This subagent does not have an isolated worktree.');
    }
    const diff = await this.options.worktreeManager.getDiff(run.worktreePath);
    return { diff, isRemote: false };
  }

  async applyWorktreeForRun(
    runId: string,
    destination: 'local' | 'remote' = 'local',
  ): Promise<{ appliedFiles: string[]; destination: 'local' | 'remote'; hostname?: string }> {
    const remote = this.remoteHandles.get(runId);
    if (remote && !remote.sharedFolder) {
      if (destination === 'remote') {
        const res = await remote.applyOnRemote();
        return { appliedFiles: res.appliedFiles, destination: 'remote', hostname: remote.hostname };
      }
      const bundle = await remote.exportPatchBundle();
      try {
        const res = await this.options.worktreeManager.applyPatchBundle(this.options.defaultCwd, bundle);
        return { appliedFiles: res.appliedFiles, destination: 'local', hostname: remote.hostname };
      } finally {
        if (bundle.tempDir) await fs.rm(bundle.tempDir, { recursive: true, force: true });
      }
    }
    const res = await this.options.worktreeManager.applyToMainWorkspace(runId);
    return { appliedFiles: res.appliedFiles, destination: 'local' };
  }

  setRunTurnMessageId(runId: string, turnMessageId: string): void {
    const run = this.runs.get(runId);
    if (run) {
      run.turnMessageId = turnMessageId;
    }
  }

  isRunWaiting(runId: string): boolean {
    if (this.waitingRunIds.has(runId)) return true;
    const run = this.runs.get(runId);
    if (run && (run.status === 'waiting_approval' || run.status === 'waiting_for_quota')) {
      return true;
    }
    return Array.from(this.pendingUserQuestions.values()).some(
      (entry) => entry.question.runId === runId,
    );
  }

  getPendingApprovals(): ApprovalRequest[] {
    return Array.from(this.pendingApprovals.values()).map((entry) => entry.request);
  }

  getPendingUserQuestions(): PendingUserQuestion[] {
    return Array.from(this.pendingUserQuestions.values()).map((entry) => entry.question);
  }

  getPendingSubagentQuestions(): PendingSubagentQuestion[] {
    return Array.from(this.pendingSubagentQuestions.values())
      .map((entry) => entry.record)
      .filter((r) => r.status !== 'answered');
  }

  isRunReported(runId: string): boolean {
    return this.reportedTerminalRunIds.has(runId);
  }

  /** Brings back runs of an earlier helper process. Active ones continue with `resumeRun`. */
  async restoreRuns(stored: ReadonlyArray<{ run: SubagentRun; reported: boolean }>): Promise<void> {
    for (const { run, reported } of stored) {
      if (this.runs.has(run.id)) continue;
      this.runs.set(run.id, run);
      if (reported) this.reportedTerminalRunIds.add(run.id);
      if (run.worktreePath && (!run.hostId || run.sharedFolder)) {
        await this.options.worktreeManager.reattachWorktree(run.id, run.worktreePath, this.options.defaultCwd);
      }
    }
    this.emit();
  }

  /**
   * Continues a run whose agent process is gone, under the same id and in the same worktree.
   * A run on another PC waits in the background until that PC is reachable.
   */
  async resumeRun(run: SubagentRun, message?: string): Promise<SubagentRun> {
    this.runs.set(run.id, run);
    this.reportedTerminalRunIds.delete(run.id);
    if (run.hostId) {
      this.resumeRemoteRun(run, message);
      return run;
    }
    try {
      return await this.spawnSubagent(
        {
          ...resumeRequest(run, Boolean(run.sessionId), message),
          cwd: run.worktreePath ? this.options.defaultCwd : run.cwd,
          targetHost: 'local',
        },
        { resumeRun: run, resumeSessionId: run.sessionId, existingWorktreePath: run.worktreePath },
      );
    } catch (err) {
      run.status = 'failed';
      run.error = `Could not continue after the restart: ${err instanceof Error ? err.message : String(err)}`;
      run.latestStep = `✕ ${run.error.slice(0, 90)}`;
      run.finishedAt = new Date().toISOString();
      this.emit();
      throw err;
    }
  }

  private resumeRemoteRun(run: SubagentRun, message: string | undefined): void {
    const hostname = run.hostname ?? run.hostId!;
    this.remoteHandles.delete(run.id);
    Object.assign(run, {
      status: 'queued',
      finishedAt: undefined,
      error: undefined,
      latestStep: `Waiting for ${hostname} to continue…`,
    });
    if (!this.remoteCompletions.has(run.id)) this.expectRemoteCompletion(run.id);
    this.emit();

    const request: SpawnSubagentRequest = {
      // Only the other PC knows whether the agent's session can continue there.
      ...resumeRequest(run, false, message),
      targetHost: run.hostId,
      cwd: run.sharedFolder && !run.worktreePath ? run.cwd : undefined,
      targetWorkspaceRoot: run.sharedFolder ? undefined : run.remoteWorkspaceRoot,
    };
    const waiting = () => !this.disposed && this.runs.get(run.id) === run && run.status === 'queued';
    void (async () => {
      const deadline = Date.now() + REMOTE_RETURN_TIMEOUT_MS;
      for (;;) {
        try {
          await this.spawnSubagent(request, { resumeRun: run, existingWorktreePath: run.worktreePath });
          return;
        } catch (err) {
          if (!waiting()) return;
          if (Date.now() >= deadline) {
            const reason = err instanceof Error ? err.message : String(err);
            run.status = 'failed';
            run.error = `Could not continue on ${hostname}: ${reason}`;
            run.latestStep = `✕ ${run.error.slice(0, 90)}`;
            run.finishedAt = new Date().toISOString();
            this.settleRemoteRun(run);
            return;
          }
        }
        await new Promise<void>((resolve) => setTimeout(resolve, REMOTE_RETRY_MS).unref());
        if (!waiting()) return;
      }
    })();
  }

  private settleRemoteRun(run: SubagentRun): void {
    this.notifyRunTerminal(run);
    this.emit();
    this.remoteCompletions.get(run.id)?.(run);
    this.remoteCompletions.delete(run.id);
  }

  unmarkRunReported(runId: string): void {
    this.reportedTerminalRunIds.delete(runId);
  }

  markRunReported(runId: string): void {
    this.reportedTerminalRunIds.add(runId);
  }

  /** Live siblings; finished ones are opt-in and capped because the result stays in the caller's context. */
  listPeers(callerRunId?: string, includeFinished = false): Array<{
    runId: string;
    role: string;
    hostname?: string;
    provider: ProviderId;
    model: string;
    status: SubagentRun['status'];
    worktreePath?: string;
    latestStep?: string;
    currentTodo?: string;
    todoProgress?: string;
    taskPreview: string;
  }> {
    const caller = callerRunId ? this.runs.get(callerRunId) : undefined;
    const convId = caller?.conversationId;
    let finished = 0;
    return this.getRuns()
      .filter((r) => {
        if (r.role === 'Orchestrator') return false;
        if (callerRunId && r.id === callerRunId) return false;
        if (convId && r.conversationId && r.conversationId !== convId) return false;
        return LIVE_STATUSES.has(r.status) || (includeFinished && ++finished <= MAX_FINISHED_PEERS);
      })
      .map((r) => {
        const doneCount = r.todos.filter((t) => t.status === 'completed').length;
        const activeTodo = r.todos.find((t) => t.status === 'in_progress')?.text;
        return {
          runId: r.id,
          role: r.role,
          hostname: r.hostname,
          provider: r.provider,
          model: r.model,
          status: r.status,
          worktreePath: r.worktreePath,
          latestStep: r.latestStep?.slice(0, 160),
          currentTodo: activeTodo,
          todoProgress: r.todos.length > 0 ? `${doneCount}/${r.todos.length}` : undefined,
          taskPreview: r.prompt.replace(/\s+/g, ' ').trim().slice(0, 180),
        };
      });
  }

  /** Include at most one reminder per stale checklist in an existing tool reply. */
  takeChecklistReminder(runId: string): string | undefined {
    const run = this.runs.get(runId);
    if (!run || run.role === 'Orchestrator' || run.status !== 'running') return;
    const checkpoint = this.checklistCheckpoint.get(run) ?? 0;
    if (run.toolCalls.length - checkpoint < 12) return;
    this.checklistCheckpoint.set(run, Infinity);
    return 'Sync update_todo_list now if progress changed. Use completedThrough for sequential steps.';
  }

  advanceChecklist(runId: string, count: number) {
    const todos = this.runs.get(runId)?.todos;
    if (!todos?.length || !Number.isInteger(count) || count < 0 || count > todos.length) {
      throw new Error('Supply todos first, then completedThrough from 0 to the number of steps.');
    }
    if (todos.some(item => item.status === 'blocked')) {
      throw new Error('Send the full todos list to update a blocked checklist.');
    }
    const { completed, total, inProgress } = this.updateSubagentTodos(runId, todos.map((item, index) => ({
      ...item,
      status: index < count ? 'completed' : index === count ? 'in_progress' : 'pending',
    })));
    return { completed, total, inProgress };
  }

  updateSubagentTodos(
    runId: string,
    todos: SubagentTodoItem[],
  ): {
    runId: string;
    total: number;
    completed: number;
    inProgress?: string;
    blocked: number;
    todos: SubagentTodoItem[];
  } {
    const run = this.runs.get(runId);
    if (!run) {
      throw new Error(`Subagent run not found: ${runId}`);
    }
    this.checklistCheckpoint.set(run, run.toolCalls.length);
    run.todos = todos.map((item, idx) => ({
      id: item.id || `todo-${idx + 1}`,
      text: item.text.trim(),
      status: item.status,
    }));
    const completed = run.todos.filter((t) => t.status === 'completed').length;
    const blocked = run.todos.filter((t) => t.status === 'blocked').length;
    const active = run.todos.find((t) => t.status === 'in_progress');
    if (run.status === 'running') {
      if (active) {
        run.latestStep = `☑ [${completed}/${run.todos.length}] ${active.text.slice(0, 80)}`;
      } else if (run.todos.length > 0) {
        run.latestStep = `☑ [${completed}/${run.todos.length}] checklist updated`;
      }
    }
    this.emit();
    return {
      runId,
      total: run.todos.length,
      completed,
      inProgress: active?.text,
      blocked,
      todos: run.todos,
    };
  }

  async messagePeer(params: {
    fromRunId: string;
    targetRunId?: string;
    targetRole?: string;
    message: string;
    expectReply?: boolean;
    timeoutSec?: number;
  }): Promise<{
    delivered: boolean;
    answered?: boolean;
    targetRunId: string;
    targetRole: string;
    deliveryStatus?: LiveUpdateRecord['status'];
    reply?: string;
    reason?: string;
    error?: string;
  }> {
    const sender = this.runs.get(params.fromRunId);
    const senderRole = sender?.role ?? 'Subagent';
    const peers = this.getRuns().filter(
      (r) =>
        r.role !== 'Orchestrator' &&
        r.id !== params.fromRunId &&
        (!sender?.conversationId || !r.conversationId || r.conversationId === sender.conversationId),
    );

    let target: SubagentRun | undefined;
    if (params.targetRunId) {
      target = this.runs.get(params.targetRunId);
      if (target && (target.role === 'Orchestrator' || target.id === params.fromRunId)) {
        throw new Error('message_peer can only target another sibling subagent, not yourself or the Orchestrator.');
      }
    } else if (params.targetRole) {
      const needle = params.targetRole.trim().toLowerCase();
      const isLive = (r: SubagentRun) => LIVE_STATUSES.has(r.status);
      const sorted = [...peers].sort((a, b) => Number(isLive(b)) - Number(isLive(a)));
      target =
        sorted.find((r) => r.role.toLowerCase() === needle) ??
        sorted.find((r) => r.role.toLowerCase().includes(needle));
    }

    if (!target) {
      throw new Error(
        `No matching sibling subagent found for ${params.targetRunId ?? params.targetRole ?? '(unspecified target)'}. Call list_peers first to inspect available sibling runIds and roles.`,
      );
    }

    if (!params.expectReply) {
      const formatted = `[PEER MESSAGE from ${senderRole} (runId=${params.fromRunId})]\n${params.message}`;
      const rec = await this.updateSubagent({
        runId: target.id,
        message: formatted,
        mode: 'steer',
        source: 'peer',
      });
      return {
        delivered: rec.status !== 'failed',
        targetRunId: target.id,
        targetRole: target.role,
        deliveryStatus: rec.status,
        error: rec.error,
      };
    }

    const requestId = `peer-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const formatted = [
      `[PEER QUESTION from ${senderRole} (runId=${params.fromRunId}, requestId=${requestId})]`,
      params.message,
      '',
      `Respond directly to ${senderRole} by calling \`reply_to_peer\` with requestId="${requestId}" and your answer. Do NOT escalate to the Orchestrator unless a user or top-level architectural decision is required.`,
    ].join('\n');

    const timeoutMs = Math.max(10, params.timeoutSec ?? 180) * 1000;
    const waitPromise = new Promise<{
      delivered: boolean;
      answered: boolean;
      targetRunId: string;
      targetRole: string;
      reply?: string;
      reason?: string;
    }>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingPeerRequests.delete(requestId)) return;
        resolve({
          delivered: true,
          answered: false,
          targetRunId: target.id,
          targetRole: target.role,
          reason: `Peer "${target.role}" did not reply within ${Math.round(timeoutMs / 1000)}s.`,
        });
      }, timeoutMs);

      this.pendingPeerRequests.set(requestId, {
        requestId,
        fromRunId: params.fromRunId,
        toRunId: target.id,
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
      });
    });

    const rec = await this.updateSubagent({
      runId: target.id,
      message: formatted,
      mode: 'steer',
      source: 'peer',
    });

    if (rec.status === 'failed') {
      this.pendingPeerRequests.delete(requestId);
      return {
        delivered: false,
        answered: false,
        targetRunId: target.id,
        targetRole: target.role,
        deliveryStatus: rec.status,
        error: rec.error,
      };
    }

    if (sender && sender.status === 'running') {
      sender.latestStep = `Waiting for peer ${target.role}…`;
      this.emit();
    }

    const result = await waitPromise;
    if (sender && sender.status === 'running') {
      sender.latestStep = result.answered
        ? `Received reply from ${target.role} — continuing…`
        : `Peer ${target.role} did not reply — continuing…`;
      this.emit();
    }
    return { ...result, deliveryStatus: rec.status };
  }

  replyToPeer(
    requestId: string,
    reply: string,
    responderRunId: string,
  ): { replied: boolean; requestId: string; toRunId: string; toRole: string } {
    const entry = this.pendingPeerRequests.get(requestId);
    if (!entry) {
      throw new Error(`No pending peer question found with requestId "${requestId}".`);
    }
    this.pendingPeerRequests.delete(requestId);
    const responder = this.runs.get(responderRunId);
    const requester = this.runs.get(entry.fromRunId);
    entry.resolve({
      delivered: true,
      answered: true,
      targetRunId: responderRunId,
      targetRole: responder?.role ?? 'Subagent',
      reply,
    });
    this.emit();
    return {
      replied: true,
      requestId,
      toRunId: entry.fromRunId,
      toRole: requester?.role ?? 'Subagent',
    };
  }

  deferPendingQuestions(): void {
    for (const [id, entry] of this.pendingUserQuestions) {
      this.pendingUserQuestions.delete(id);
      this.options.onDeferredQuestion?.(entry.question);
      entry.resolve();
    }
    this.emit();
  }

  async askUser(params: {
    runId: string;
    title?: string;
    questions: UserQuestionItem[];
    relayToSubagentQuestionId?: string;
  }): Promise<{
    questionId: string;
    deferred?: boolean;
    instruction?: string;
    answers: Array<{
      itemId: string;
      question: string;
      selectedOptions: string[];
      customAnswer?: string;
      summary: string;
    }>;
  }> {
    const mode = this.options.getQuestionMode?.();
    if (this.pendingUserQuestions.size || mode === 'waiting') {
      throw new Error('Wait for the current user answer before asking another question.');
    }
    if (!params.questions.length) {
      throw new Error('Ask at least one question.');
    }
    const ids = params.questions.map((q, idx) => q.id || `item-${idx + 1}`);
    if (new Set(ids).size !== ids.length) throw new Error('Use a unique id for each question in a card.');
    const run = this.runs.get(params.runId);
    const id = `q-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;

    let forwardedFromSubagent: PendingUserQuestion['forwardedFromSubagent'];
    if (params.relayToSubagentQuestionId) {
      const subEntry = this.pendingSubagentQuestions.get(params.relayToSubagentQuestionId);
      if (subEntry) {
        subEntry.record.status = 'escalated_to_user';
        const subRun = this.runs.get(subEntry.record.runId);
        if (subRun && subRun.status === 'running') {
          subRun.latestStep = 'Waiting for your answer (via Orchestrator)…';
        }
        forwardedFromSubagent = {
          questionId: subEntry.record.id,
          runId: subEntry.record.runId,
          role: subEntry.record.role,
          provider: subEntry.record.provider,
          model: subEntry.record.model,
        };
      }
    }

    const normalizedQuestions: UserQuestionItem[] = params.questions.map((q, idx) => ({
      id: ids[idx]!,
      question: q.question,
      options: q.options ?? [],
      allowMultiple: q.allowMultiple,
    }));

    const question: PendingUserQuestion = {
      id,
      runId: params.runId,
      role: run?.role ?? 'Orchestrator',
      provider: run?.provider ?? 'codex',
      model: run?.model ?? 'unknown',
      title: params.title,
      questions: normalizedQuestions,
      forwardedFromSubagent,
      createdAt: new Date().toISOString(),
    };

    const rawAnswers = await new Promise<UserQuestionAnswerInput[] | undefined>((resolve, reject) => {
      if (mode === 'unattended') {
        this.options.onDeferredQuestion?.(question);
        resolve(undefined);
        return;
      }
      if (run) run.latestStep = '❓ Waiting for your answer…';
      this.pendingUserQuestions.set(id, {
        question,
        relayToSubagentQuestionId: params.relayToSubagentQuestionId,
        resolve,
        reject,
      });
      this.emit();
    });

    if (!rawAnswers) {
      const instruction = 'Unattended. Question saved for later. No user approval was given. Choose a safe reversible default if possible, otherwise skip the dependent work. Continue independent work and report assumptions.';
      if (params.relayToSubagentQuestionId) {
        this.answerSubagentQuestion(params.relayToSubagentQuestionId, instruction, 'coordinator');
      }
      if (run) run.latestStep = 'Question saved for later';
      this.emit();
      return { questionId: id, deferred: true, instruction, answers: [] };
    }
    if (run && run.status === 'running') {
      run.latestStep = 'Processing your answer…';
      this.emit();
    }

    const formatted = normalizedQuestions.map((item) => {
      const ans = rawAnswers.find((a) => a.itemId === item.id);
      const selected = ans?.selectedOptions ?? [];
      const custom = ans?.customAnswer?.trim();
      const parts = [...selected];
      if (custom) parts.push(custom);
      return {
        itemId: item.id,
        question: item.question,
        selectedOptions: selected,
        customAnswer: custom || undefined,
        summary: parts.join(' | ') || '(no answer provided)',
      };
    });

    if (params.relayToSubagentQuestionId) {
      const combined = formatted.map((f) => f.summary).join('\n');
      this.answerSubagentQuestion(params.relayToSubagentQuestionId, combined, 'user');
    }

    return { questionId: id, answers: formatted };
  }

  answerUserQuestion(questionId: string, answers: UserQuestionAnswerInput[]): boolean {
    const entry = this.pendingUserQuestions.get(questionId);
    if (!entry) return false;
    if (!entry.question.questions.every(item => answers.some(answer =>
      answer.itemId === item.id && (answer.customAnswer?.trim() || answer.selectedOptions.some(s => s.trim())),
    ))) return false;
    this.pendingUserQuestions.delete(questionId);
    entry.resolve(answers);
    this.emit();
    return true;
  }

  async askCoordinator(params: {
    runId: string;
    question: string;
    context?: string;
    options?: UserQuestionOption[];
  }): Promise<{ answeredBy: 'coordinator' | 'user'; answer: string }> {
    if (this.getPendingSubagentQuestions().some(q => q.runId === params.runId)) {
      throw new Error('Wait for the coordinator to answer your current question first.');
    }
    const run = this.runs.get(params.runId);
    const parentRunId = run?.parentRunId;

    const id = `sq-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const record: PendingSubagentQuestion = {
      id,
      runId: params.runId,
      parentRunId,
      role: run?.role ?? 'Subagent',
      provider: run?.provider ?? 'codex',
      model: run?.model ?? 'unknown',
      question: params.question,
      context: params.context,
      options: params.options ?? [],
      status: 'waiting_coordinator',
      createdAt: new Date().toISOString(),
    };

    if (run) {
      run.latestStep = 'Waiting for Orchestrator…';
    }

    const resultPromise = new Promise<{ answeredBy: 'coordinator' | 'user'; answer: string }>(
      (resolve, reject) => {
        this.pendingSubagentQuestions.set(id, { record, resolve, reject });
        this.emit();
        // Wake up any orchestrator currently blocked in waitForSubagents.
        let wokeWaiter = false;
        for (const wake of this.subagentQuestionWaiters) {
          if (wake()) wokeWaiter = true;
        }
        this.options.onSubagentQuestion?.(record, wokeWaiter);
      },
    );

    const res = await resultPromise;
    if (run && run.status === 'running') {
      run.latestStep = `Received answer from ${res.answeredBy === 'coordinator' ? 'Orchestrator' : 'user'} — continuing…`;
      this.emit();
    }
    return res;
  }

  answerSubagentQuestion(
    questionId: string,
    answer: string,
    answeredBy: 'coordinator' | 'user' = 'coordinator',
  ): boolean {
    const entry = this.pendingSubagentQuestions.get(questionId);
    if (!entry) return false;
    entry.record.status = 'answered';
    entry.record.answer = answer;
    entry.record.answeredBy = answeredBy;
    this.pendingSubagentQuestions.delete(questionId);
    entry.resolve({ answeredBy, answer });
    this.emit();
    return true;
  }

  failSubagentQuestion(questionId: string, reason: string): boolean {
    const entry = this.pendingSubagentQuestions.get(questionId);
    if (!entry) return false;
    this.pendingSubagentQuestions.delete(questionId);
    entry.reject(new Error(reason));
    this.emit();
    return true;
  }

  async spawnSubagent(
    req: SpawnSubagentRequest,
    extra?: {
      isOrchestrator?: boolean;
      resumeSessionId?: string;
      enforcePolicy?: boolean;
      existingWorktreePath?: string;
      /** Earlier run that this one continues: same id, history and worktree. */
      resumeRun?: SubagentRun;
      /** More directories the agent's tools may access. */
      addDirs?: string[];
    },
  ): Promise<SubagentRun> {
    // First, because choosing a PC and taking its slot must not be interrupted.
    if (req.sharedFolders?.length) {
      const sharedFolders = await this.resolveSharedFolders(req.sharedFolders, req.permissionMode ?? 'read-only');
      req = { ...req, sharedFolders };
    }
    const state = this.options.quotaAggregator.getState();
    const policy = this.options.getPolicy?.() ?? DEFAULT_ORCHESTRATOR_POLICY;
    const capPolicy = this.options.getUsageCapPolicy?.() ?? DEFAULT_USAGE_CAP_POLICY;
    const presets = this.options.getPresets?.() ?? [];
    // The role name grants orchestrator rights and is exempt from worker limits.
    if (!extra?.isOrchestrator && req.role === 'Orchestrator') req = { ...req, role: 'Subagent' };
    if (req.parentRunId && !extra?.isOrchestrator) {
      this.options.onBeforeChildSpawn?.(req.parentRunId);
    }
    const parentRun = req.parentRunId ? this.runs.get(req.parentRunId) : undefined;

    // Multi-PC Cluster Routing: if a remote paired node is selected for this subagent,
    // dispatch execution onto that network PC while keeping full visibility & control under this coordinator.
    if (!extra?.isOrchestrator && this.options.clusterExecutor) {
      const localActiveCount = localActiveWorkers(this.runs.values()).length;
      const remoteNode = this.options.clusterExecutor.resolveTargetNode(
        req,
        localActiveCount,
        policy.maxConcurrentSubagents,
      );
      if (remoteNode && !remoteNode.isLocal) {
        return this.spawnRemoteClusterSubagent(remoteNode, req, parentRun, policy, extra);
      }
    }

    const orchestratorTarget = extra?.isOrchestrator
      ? undefined
      : parentRun?.role === 'Orchestrator'
        ? { provider: parentRun.provider, model: parentRun.model }
        : this.options.getOrchestratorTarget?.();

    let effectiveReq = req;
    let resumeSessionId = extra?.resumeSessionId;
    let fallbackNotice: string | undefined;
    let preflightWaitForQuota = false;

    const initialProviderSnap = state.quotas[effectiveReq.provider];
    const initialModel = state.models.find(
      (m) => m.provider === effectiveReq.provider && m.id === effectiveReq.model,
    );
    const isHardUnavailable =
      initialProviderSnap &&
      (initialProviderSnap.availability === 'cli_missing' ||
        initialProviderSnap.availability === 'unauthenticated');
    const isQuotaCapped =
      initialProviderSnap?.availability === 'rate_limited' ||
      Boolean(initialModel && !initialModel.isAvailable);

    if (isHardUnavailable) {
      throw new Error(
        `Provider ${effectiveReq.provider} is currently unavailable: ${initialProviderSnap.unavailableReason ?? initialProviderSnap.availability}`,
      );
    }

    if (isQuotaCapped) {
      const capReason =
        initialModel?.unavailableReason ??
        initialProviderSnap?.unavailableReason ??
        'usage cap reached';

      if (capPolicy.behavior === 'fallback_model') {
        const fallback = pickFallbackModel({
          failedProvider: effectiveReq.provider,
          failedModel: effectiveReq.model,
          requestedEffort: effectiveReq.effort ?? 'default',
          capPolicy,
          orchestratorPolicy: policy,
          enforcePolicy: Boolean(extra?.enforcePolicy),
          presets,
          quotas: state.quotas,
          models: state.models,
          orchestratorTarget,
        });
        if (!fallback) {
          const msg = `Model ${effectiveReq.provider}/${effectiveReq.model} hit usage cap (${capReason}), and no other available provider/model is free for fallback.`;
          if (!extra?.isOrchestrator) {
            this.options.onSubagentQuotaBlocked?.({
              provider: effectiveReq.provider,
              model: effectiveReq.model,
              reason: msg,
            });
          }
          throw new Error(msg);
        }
        const origLabel = `${effectiveReq.provider}/${effectiveReq.model}`;
        if (fallback.model.provider !== effectiveReq.provider) {
          resumeSessionId = undefined;
        }
        effectiveReq = {
          ...effectiveReq,
          provider: fallback.model.provider,
          model: fallback.model.id,
          effort: fallback.effort,
        };
        fallbackNotice = `Auto-switched from ${origLabel} to ${fallback.model.displayName} (${fallback.model.provider}) due to usage cap`;
        this.options.onNotice?.(fallbackNotice);
      } else if (capPolicy.behavior === 'wait_for_reset') {
        preflightWaitForQuota = true;
      } else {
        const msg = `Model ${initialModel?.displayName ?? effectiveReq.model} is currently unavailable: ${capReason}`;
        if (!extra?.isOrchestrator) {
          this.options.onSubagentQuotaBlocked?.({
            provider: effectiveReq.provider,
            model: effectiveReq.model,
            reason: msg,
          });
        }
        throw new Error(msg);
      }
    }

    if (extra?.enforcePolicy) {
      const activeSubagentCount = localActiveWorkers(this.runs.values()).length;
      const check = evaluateSpawnAgainstPolicy({
        policy,
        request: effectiveReq,
        activeSubagentCount,
        presets,
        quotas: state.quotas,
        models: state.models,
        orchestratorTarget,
      });
      if (!check.allowed && !preflightWaitForQuota) {
        if (
          !extra?.isOrchestrator &&
          check.reason &&
          /quota|exhausted|rate[\s_-]?limit|reserve|below policy floor/i.test(check.reason)
        ) {
          this.options.onSubagentQuotaBlocked?.({
            provider: effectiveReq.provider,
            model: effectiveReq.model,
            reason: check.reason,
          });
        }
        throw new Error(`Orchestrator policy blocked subagent spawn: ${check.reason}`);
      }
      if (check.enforcedWorkspaceMode && check.enforcedWorkspaceMode !== effectiveReq.workspaceMode) {
        effectiveReq = { ...effectiveReq, workspaceMode: check.enforcedWorkspaceMode };
      }
    }

    const resolvedModelDesc = state.models.find(
      (m) => m.provider === effectiveReq.provider && m.id === effectiveReq.model,
    );
    const normalizedEffort = resolvedModelDesc
      ? resolveValidEffort(resolvedModelDesc, effectiveReq.effort ?? 'default')
      : (effectiveReq.effort ?? 'default');
    effectiveReq = { ...effectiveReq, effort: normalizedEffort };

    const previous = extra?.resumeRun;
    const runId = previous?.id ?? newRunId();
    const baseCwd = effectiveReq.cwd || this.options.defaultCwd;
    let effectiveCwd = baseCwd;
    let worktreePath: string | undefined;

    if (extra?.existingWorktreePath) {
      const reattached = await this.options.worktreeManager.reattachWorktree(
        runId,
        extra.existingWorktreePath,
        baseCwd,
      );
      if (reattached) {
        effectiveCwd = reattached.worktreePath;
        worktreePath = reattached.worktreePath;
      } else if (previous) {
        // Without this, the agent would continue in the main checkout.
        throw new Error(`Worktree ${extra.existingWorktreePath} no longer exists.`);
      }
    } else if (effectiveReq.workspaceMode === 'worktree' && effectiveReq.permissionMode !== 'read-only') {
      const wt = await this.options.worktreeManager.createWorktree(baseCwd, runId);
      if (wt) {
        effectiveCwd = wt.worktreePath;
        worktreePath = wt.worktreePath;
      }
    }

    const restrictToCoordination = Boolean(
      extra?.isOrchestrator &&
        policy.allowSubagents &&
        (policy.orchestratorDelegationOnly ?? true),
    );
    const effectivePermissionMode: PermissionMode = restrictToCoordination
      ? 'read-only'
      : (effectiveReq.permissionMode ?? 'read-only');

    const run = continueRun(previous, {
      id: runId,
      parentRunId: effectiveReq.parentRunId,
      sharedFolders: effectiveReq.sharedFolders,
      conversationId: effectiveReq.conversationId ?? parentRun?.conversationId,
      turnMessageId:
        parentRun?.role === 'Orchestrator'
          ? (parentRun.turnMessageId ?? effectiveReq.turnMessageId)
          : effectiveReq.turnMessageId,
      role: effectiveReq.role,
      provider: effectiveReq.provider,
      model: effectiveReq.model,
      effort: effectiveReq.effort ?? 'default',
      permissionMode: effectivePermissionMode,
      workspaceMode: worktreePath ? 'worktree' : 'shared',
      cwd: effectiveCwd,
      worktreePath,
      sessionId: resumeSessionId,
      status: preflightWaitForQuota ? 'waiting_for_quota' : 'running',
      prompt: effectiveReq.prompt,
      attachments: effectiveReq.attachments,
      startedAt: new Date().toISOString(),
      outputText: '',
      thoughtsText: '',
      latestStep: preflightWaitForQuota
        ? `⏳ Waiting for ${effectiveReq.provider} quota reset…`
        : fallbackNotice
          ? `Switched to ${effectiveReq.provider}/${effectiveReq.model}…`
          : 'Starting…',
      fallbackNotice,
      toolCalls: [],
      updates: [],
      todos: (effectiveReq.todos ?? []).map((item, idx) => ({
        id: item.id || `todo-${idx + 1}`,
        text: item.text.trim(),
        status: item.status ?? 'pending',
      })),
    });
    const earlierOutput = run.outputText;

    this.runs.set(runId, run);
    if (extra?.addDirs) this.extraDirs.set(runId, extra.addDirs);
    this.emit();

    const memoryBriefing = await this.options.memoryManager.buildContextBriefing();
    const policySummary = extra?.isOrchestrator
      ? formatPolicyForPrompt(
          policy,
          state,
          presets,
          effectiveReq.provider,
          this.runs.values(),
          effectiveReq.model,
          this.getClusterNodes(),
          resumeSessionId ? sessionOwner(resumeSessionId).name : undefined,
        )
      : undefined;
    const questionRule = this.options.getQuestionMode?.() === 'unattended'
      ? 'UNATTENDED: Decide safe reversible choices yourself. Save unresolved decisions via ask_user, skip dependent work and continue. Never assume approval.'
      : 'Use Vexil ask_user for EVERY user question, never prose or native tools. Group related questions in one card and wait for its reply.';
    const fileRule = 'Link every file and image with its absolute path using [name](<full path>).';
    const roleHeader = extra?.isOrchestrator
      ? [
          'You are the Main Orchestrator of Vexil.',
          ...(policy.allowSubagents
            ? [
                restrictToCoordination
                  ? 'STRICT ORCHESTRATOR RULE — ORCHESTRATE, DO NOT DO WORK YOURSELF: Your ONLY job is to plan, coordinate, delegate work to subagents, triage worker questions, and answer the user. NEVER write/edit code or files, NEVER run builds/tests/linters/merges/installers/servers/long-running commands, and NEVER do deep multi-file investigation or debugging yourself — ALL actual work goes to subagents via `spawn_subagent` (or steering an existing worker via `update_subagent`). Doing work yourself blocks your turn and leaves both the user and waiting workers unanswered. Keep your own actions strictly fast (<5s coordination, memory reads/writes, brief handoff inspection) and yield immediately once work is dispatched.'
                  : 'ORCHESTRATOR ROLE — DELEGATE WORK TO AGENTS: Your primary job is to coordinate and delegate actual work (edits, builds, tests, merges, debugging, deep research) to subagents via `spawn_subagent` so you stay free and responsive to the user and waiting workers. Never trap yourself in long-running commands or multi-step implementation loops.',
              ]
            : []),
          questionRule,
          'Provide concise options and mark your recommendation when useful.',
          'SUBAGENT QUESTIONS: Subagents route all questions to you first via `ask_coordinator` — they are never shown directly to the user. Whenever you receive pending subagent questions (via `wait_for_subagents`, `list_subagent_questions`, a live steer, or a routed prompt), respond promptly: (1) answer directly via `answer_subagent_question` if you already know from memory/context, (2) if answering requires non-trivial investigation, running commands/builds/tests, or making changes, delegate that work to a subagent (or tell the worker/peer how to proceed) rather than doing long work yourself — only do a quick memory/file lookup directly before calling `answer_subagent_question`, or (3) forward the question to the user via `ask_user` (passing `relayToSubagentQuestionId` to automatically forward the user answer back to the waiting subagent).',
          ...(policy.allowSubagents
            ? [
                'QUOTA EFFICIENCY (EVENT-DRIVEN COORDINATION — NO POLLING): You run on a high-effort model, so minimize unnecessary turns. NEVER poll subagents with sleep loops, shell checks, or repeated status calls. Preferred pattern: (a) END/YIELD your turn cleanly after spawning or updating long-running subagents — Vexil is event-driven and automatically wakes you when all workers complete, immediately if any worker fails, or if a worker calls `ask_coordinator` — OR (b) call `wait_for_subagents` (purely event-driven, no timeout; pass `waitMode: "any"` to wake on the first completion).',
                'PEER COORDINATION: Sibling subagents can talk directly to each other using `list_peers`, `message_peer`, and `reply_to_peer`. Tell cooperating subagents to resolve routine ownership, handoffs, or shared-resource coordination directly with their peers before escalating to you.',
                'SUBAGENT CHECKLISTS: When spawning a subagent for a multi-step assignment, you may pass an initial `todos` array to `spawn_subagent` (or let the subagent create and update its own checklist via `update_todo_list`) so the user can see live progress in the subagent view.',
                'After handling pending subagent questions during a wait, yield cleanly (preferred) or call `wait_for_subagents` if subagents are still running.',
                'The <orchestrator_policy> block below is the authoritative live policy enforced by the harness (excluding you, the Orchestrator itself). You can also call `list_available_models` at any time for live 5h/weekly quota percentages.',
              ]
            : []),
          policySummary,
        ]
          .filter(Boolean)
          .join('\n')
      : [
          `You are a subagent with role "${effectiveReq.role}" running inside Vexil.`,
          'You have direct access to the `vexil` MCP tools (`update_todo_list`, `list_peers`, `message_peer`, `reply_to_peer`, `web_fetch`, `memory_search`, `memory_read`, `memory_write`, `ask_coordinator`).',
          'Sync your checklist at each milestone and before handoff. For sequential steps send only the finished count via update_todo_list({completedThrough: N}). Never mark unverified work done.',
          run.todos.length > 0
            ? `Assigned checklist\n${run.todos.map((t, i) => `${i + 1}. [${t.status}] ${t.text}`).join('\n')}`
            : 'Start multi-step work with a concise checklist via update_todo_list. Mark the current step in_progress and blockers blocked.',
          'PEER COORDINATION (PREFER DIRECT OVER ORCHESTRATOR): Before calling `ask_coordinator` for ownership questions, shared-resource handoffs, file boundaries, or quick status checks with another agent, call `list_peers` and message your sibling subagent directly with `message_peer` (`expectReply: true` to get an immediate direct answer). When you receive a `[PEER QUESTION]` with a `requestId`, answer it promptly via `reply_to_peer` so your peer unblocks immediately without wasting Orchestrator quota.',
          'WEB ACCESS: If you need external web pages, wikis, docs, or JSON APIs, you can fetch them directly with `web_fetch` (or your native web tools) without waiting on the Orchestrator.',
          effectiveReq.permissionMode === 'read-only'
            ? 'PERMISSION SCOPE: read-only — do not modify repository files; you may read files, fetch web resources, and save shared memory notes.'
            : '',
          'Only call `ask_coordinator` when sibling peers cannot resolve the blocker and a coordinator or user decision is genuinely needed.',
          'Leave spawning to the coordinator. If another provider could help with a specialized follow-up or independent verification, include a concrete handoff in your result.',
          'Persist important findings or handoff notes via `memory_write` so agents on other providers can use them.',
          'If you receive a `[LIVE UPDATE]` or `[PEER MESSAGE]` while working, incorporate the new information immediately.',
        ]
          .filter(Boolean)
          .join('\n');

    const fullSystemPrompt = [
      roleHeader,
      fileRule,
      responseStyle(policy, false),
      effectiveReq.systemPrompt,
      localFoldersNote(effectiveReq.sharedFolders),
      memoryBriefing,
    ]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join('\n\n');

    // On resumed orchestrator turns, providers do not re-apply developer/system instructions,
    // so prepend the live <orchestrator_policy> block to ensure policy edits take effect immediately.
    const attachmentsBlock = formatAttachmentsBlock(effectiveReq.attachments);
    const promptWithAttachments = attachmentsBlock
      ? `${attachmentsBlock}\n\n${effectiveReq.prompt}`
      : effectiveReq.prompt;

    // Once a session's history holds the unchanged block, a short status is enough.
    let effectivePrompt = promptWithAttachments;
    let recordPolicy: ((finished: SubagentRun) => void) | undefined;
    if (extra?.isOrchestrator && resumeSessionId && policySummary) {
      const sessionId = resumeSessionId;
      const fingerprint = policyFingerprint(
        policy, presets, effectiveReq.provider, effectiveReq.model, this.getClusterNodes(),
      );
      const known = this.policySessions.get(sessionId);
      const sendFull =
        known?.fingerprint !== fingerprint || known.turnsSince >= FULL_POLICY_EVERY_TURNS - 1;
      const policyBlock = sendFull
        ? policySummary
        : formatPolicyStatusForPrompt(
            policy,
            state,
            presets,
            effectiveReq.provider,
            this.runs.values(),
            effectiveReq.model,
            sessionOwner(sessionId).name,
            this.getClusterNodes(),
          );
      effectivePrompt = `${policyBlock}\n${questionRule} ${fileRule}\n\n[USER MESSAGE]\n${promptWithAttachments}`;
      recordPolicy = (finished) => {
        const intact =
          finished.status === 'completed' &&
          finished.sessionId === sessionId &&
          !this.compactedRunIds.has(finished.id);
        if (intact) {
          this.policySessions.set(sessionId, {
            fingerprint,
            turnsSince: sendFull ? 0 : known.turnsSince + 1,
          });
        } else {
          this.policySessions.delete(sessionId);
        }
        this.compactedRunIds.delete(finished.id);
      };
    }

    const addDirs = mergeAddDirs(
      [...this.options.memoryManager.getAllActiveDirs(), ...this.grantedDirs(run)],
      effectiveReq.attachments,
      effectiveCwd,
    );

    const completionPromise = this.executeRunLifecycle({
      run,
      initialPrompt: effectivePrompt,
      basePromptWithAttachments: previous
        ? [attachmentsBlock, previous.prompt].filter(Boolean).join('\n\n')
        : promptWithAttachments,
      earlierOutput,
      systemPrompt: fullSystemPrompt,
      addDirs,
      attachments: effectiveReq.attachments,
      isOrchestrator: Boolean(extra?.isOrchestrator),
      restrictToCoordination,
      enforcePolicy: Boolean(extra?.enforcePolicy),
      preflightWaitForQuota,
      policy,
      presets,
    }).then((finished) => {
      recordPolicy?.(finished);
      return finished;
    });

    this.completionPromises.set(runId, completionPromise);
    return run;
  }

  private async spawnRemoteClusterSubagent(
    node: ClusterNodeInfo,
    req: SpawnSubagentRequest,
    parentRun: SubagentRun | undefined,
    policy: OrchestratorPolicy,
    extra?: { enforcePolicy?: boolean; existingWorktreePath?: string; resumeRun?: SubagentRun },
  ): Promise<SubagentRun> {
    if (extra?.enforcePolicy && !policy.allowSubagents) {
      throw new Error('Orchestrator policy blocked subagent spawn: subagents are disabled.');
    }
    const perm: PermissionMode = req.permissionMode ?? 'read-only';
    if (extra?.enforcePolicy && !policy.allowedPermissionModes.includes(perm)) {
      throw new Error(`Orchestrator policy blocked permissionMode "${perm}".`);
    }
    const enforcedWorkspaceMode =
      extra?.enforcePolicy && policy.requireWorktreeForWrites && perm !== 'read-only'
        ? 'worktree'
        : (req.workspaceMode ?? 'shared');

    const previous = extra?.resumeRun;
    const resumeRemoteRunId = previous?.remoteRunId;
    const runId = previous?.id ?? newRunId();
    const targetWorkspaceRoot = req.targetWorkspaceRoot || node.mappedWorkspaceRoot;

    const run = continueRun(previous, {
      id: runId,
      parentRunId: req.parentRunId,
      conversationId: req.conversationId ?? parentRun?.conversationId,
      turnMessageId:
        parentRun?.role === 'Orchestrator'
          ? (parentRun.turnMessageId ?? req.turnMessageId)
          : req.turnMessageId,
      role: req.role,
      provider: req.provider,
      model: req.model,
      effort: req.effort ?? 'default',
      permissionMode: perm,
      workspaceMode: enforcedWorkspaceMode,
      cwd: targetWorkspaceRoot ?? this.options.defaultCwd,
      hostId: node.hostId,
      hostname: node.hostname,
      hostPlatform: node.platform,
      remoteWorkspaceRoot: targetWorkspaceRoot,
      sharedFolders: req.sharedFolders,
      status: 'running',
      prompt: req.prompt,
      attachments: req.attachments,
      startedAt: new Date().toISOString(),
      outputText: '',
      thoughtsText: '',
      latestStep: `Dispatching to ${node.hostname}…`,
      toolCalls: [],
      updates: [],
      todos: (req.todos ?? []).map((item, idx) => ({
        id: item.id || `todo-${idx + 1}`,
        text: item.text.trim(),
        status: item.status ?? 'pending',
      })),
    });
    // The other PC reports only what the continued run does there.
    const earlier = { outputText: run.outputText, thoughtsText: run.thoughtsText, toolCalls: run.toolCalls };
    const withEarlier = (text: string, before: string) => (before && text ? `${before}\n${text}` : before + text);

    this.runs.set(runId, run);
    this.emit();

    if (!this.remoteCompletions.has(runId)) this.expectRemoteCompletion(runId);
    // Set once the run works in this PC's folder, where paths reported by the other PC mean nothing.
    let inSharedFolder = false;

    const effectiveReq: SpawnSubagentRequest = {
      ...req,
      permissionMode: perm,
      workspaceMode: enforcedWorkspaceMode,
      targetHost: node.hostId,
      targetWorkspaceRoot,
    };

    try {
      const handle = await this.options.clusterExecutor!.spawnRemoteSubagent(
        node,
        runId,
        effectiveReq,
        {
          onRunUpdate: (patch) => {
            if (patch.status !== undefined && run.status !== 'cancelled') run.status = patch.status;
            if (patch.provider !== undefined) run.provider = patch.provider;
            if (patch.model !== undefined) run.model = patch.model;
            if (patch.effort !== undefined) run.effort = patch.effort;
            if (patch.outputText !== undefined) run.outputText = withEarlier(patch.outputText, earlier.outputText);
            if (patch.thoughtsText !== undefined) run.thoughtsText = withEarlier(patch.thoughtsText, earlier.thoughtsText);
            if (patch.latestStep !== undefined) run.latestStep = patch.latestStep;
            if (patch.lastActivityKind !== undefined) run.lastActivityKind = patch.lastActivityKind;
            if (patch.thoughtsUpdatedAt !== undefined) run.thoughtsUpdatedAt = patch.thoughtsUpdatedAt;
            if (patch.toolCalls !== undefined) run.toolCalls = [...earlier.toolCalls, ...patch.toolCalls];
            if (patch.todos !== undefined) run.todos = patch.todos;
            if (!inSharedFolder) {
              if (patch.changedFiles !== undefined) run.changedFiles = patch.changedFiles;
              if (patch.worktreePath !== undefined) run.worktreePath = patch.worktreePath;
              if (patch.cwd !== undefined) run.cwd = patch.cwd;
            }
            if (patch.fallbackNotice !== undefined) run.fallbackNotice = patch.fallbackNotice;
            if (patch.error !== undefined) run.error = patch.error;
            this.emit();
          },
          onStreamDelta: (kind, delta, latestStep) => {
            if (kind === 'text') {
              run.outputText += delta;
            } else {
              run.thoughtsText += delta;
            }
            if (delta.trim().length > 0) {
              run.lastActivityKind = kind;
              if (kind === 'thought') {
                run.thoughtsUpdatedAt = new Date().toISOString();
              }
            }
            if (latestStep) run.latestStep = latestStep;
            if (this.options.onStreamDelta) {
              this.options.onStreamDelta({
                runId,
                isOrchestrator: false,
                kind,
                delta,
                latestStep,
              });
            } else {
              this.emit();
            }
          },
          onApprovalRequest: (approval, respond) => {
            run.status = 'waiting_approval';
            run.latestStep = `⚠ [${node.hostname}] Waiting approval: ${approval.summary.slice(0, 70)}`;
            this.pendingApprovals.set(approval.id, {
              request: { ...approval, runId },
              respond,
            });
            this.emit();
          },
          onSubagentQuestion: (question, deliverAnswer) => {
            void this.askCoordinator({
              runId,
              question: `[From ${node.hostname}] ${question.question}`,
              context: question.context,
              options: question.options,
            })
              .then((res) => deliverAnswer(res.answer, res.answeredBy))
              .catch(() => {});
          },
          onToolCall: async (tool, args) => {
            if (!this.options.callToolForRemoteAgent) throw new Error(`Tool ${tool} is unavailable.`);
            return this.options.callToolForRemoteAgent(tool, args, runId);
          },
          onTerminal: (finalPatch) => {
            if (finalPatch.outputText !== undefined) run.outputText = withEarlier(finalPatch.outputText, earlier.outputText);
            if (finalPatch.thoughtsText !== undefined) run.thoughtsText = withEarlier(finalPatch.thoughtsText, earlier.thoughtsText);
            if (finalPatch.toolCalls !== undefined) run.toolCalls = [...earlier.toolCalls, ...finalPatch.toolCalls];
            if (finalPatch.todos !== undefined) run.todos = finalPatch.todos;
            if (!inSharedFolder) {
              if (finalPatch.changedFiles !== undefined) run.changedFiles = finalPatch.changedFiles;
              if (finalPatch.worktreePath !== undefined) run.worktreePath = finalPatch.worktreePath;
            }
            if (finalPatch.error !== undefined) run.error = finalPatch.error;
            run.status = finalPatch.status;
            run.finishedAt = finalPatch.finishedAt ?? new Date().toISOString();
            run.latestStep =
              finalPatch.latestStep ??
              (run.status === 'completed'
                ? `Completed on ${node.hostname}`
                : run.status === 'cancelled'
                  ? `Cancelled on ${node.hostname}`
                  : `Failed on ${node.hostname}`);
            this.markPendingUpdatesAcknowledged(run);
            const finish = () => this.settleRemoteRun(run);
            if (inSharedFolder && run.worktreePath) {
              void this.options.worktreeManager
                .getChangedFiles(run.worktreePath)
                .then((files) => { run.changedFiles = files; })
                .catch(() => {})
                .then(finish);
            } else {
              finish();
            }
          },
          onConnectionLost: () => {
            if (this.disposed || !LIVE_STATUSES.has(run.status)) return;
            for (const [id, { request }] of this.pendingApprovals) {
              if (request.runId === runId) this.pendingApprovals.delete(id);
            }
            this.resumeRemoteRun(run, undefined);
          },
        },
        node.shareWorkspace && !req.targetWorkspaceRoot
          ? this.planSharedFolder(run, req, enforcedWorkspaceMode, extra?.existingWorktreePath, () => {
              inSharedFolder = true;
            })
          : undefined,
        resumeRemoteRunId,
      );

      run.remoteRunId = handle.remoteRunId;
      if (handle.sharedFolder) {
        run.remoteWorkspaceRoot = undefined;
      } else if (handle.remoteWorkspaceRoot) {
        run.remoteWorkspaceRoot = handle.remoteWorkspaceRoot;
        run.cwd = handle.remoteWorkspaceRoot;
      }
      this.remoteHandles.set(runId, handle);
      if ((run.status as SubagentRun['status']) === 'cancelled') await handle.cancel().catch(() => {});
      this.emit();
      return run;
    } catch (err: unknown) {
      if (previous) {
        // The caller tries again until the PC is back.
        if (run.status !== 'cancelled') {
          run.status = 'queued';
          run.latestStep = `Waiting for ${node.hostname} to continue…`;
        }
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      run.status = 'failed';
      run.error = `Remote spawn on ${node.hostname} failed: ${message}`;
      run.latestStep = `✕ ${node.hostname}: ${message.slice(0, 80)}`;
      run.finishedAt = new Date().toISOString();
      if (inSharedFolder && run.worktreePath && !extra?.existingWorktreePath) {
        await this.options.worktreeManager.removeWorktree(runId).catch(() => {});
        run.worktreePath = undefined;
      }
      this.settleRemoteRun(run);
      throw err;
    }
  }

  private expectRemoteCompletion(runId: string): void {
    this.completionPromises.set(
      runId,
      new Promise<SubagentRun>((resolve) => this.remoteCompletions.set(runId, resolve)),
    );
  }

  private planSharedFolder(
    run: SubagentRun,
    req: SpawnSubagentRequest,
    workspaceMode: 'shared' | 'worktree',
    existingWorktreePath: string | undefined,
    onShared: () => void,
  ): SharedFolderPlan {
    const { worktreeManager, defaultCwd } = this.options;
    let root = '';
    let cwd = '';
    return {
      root: async () => {
        const workspace = await fs.realpath(defaultCwd);
        const repo = await worktreeManager.isGitRepo(workspace);
        const repoRoot = repo ? await fs.realpath(repo) : undefined;
        // git needs the whole repository. A repository around the home folder would expose far too much.
        root = repoRoot && repoRoot !== (await fs.realpath(os.homedir())) ? repoRoot : workspace;
        cwd = await fs.realpath(path.resolve(workspace, req.cwd ?? '.'));
        if (!isPathInside(root, cwd)) {
          throw new Error(`Working directory ${cwd} is outside the shared project folder ${root}.`);
        }
        return root;
      },
      prepare: async () => {
        let writablePaths: string[] = [];
        if (run.permissionMode !== 'read-only') {
          const worktree = existingWorktreePath
            ? await worktreeManager.reattachWorktree(run.id, existingWorktreePath, cwd)
            : workspaceMode === 'worktree'
              ? await worktreeManager.createWorktree(cwd, run.id)
              : undefined;
          if (existingWorktreePath && !worktree) throw new Error(`Worktree ${existingWorktreePath} no longer exists.`);
          if (worktree) {
            const worktreePath = await fs.realpath(worktree.worktreePath);
            run.worktreePath = worktreePath;
            onShared();
            if (!isPathInside(root, worktreePath)) {
              throw new Error(`Worktree ${worktreePath} is outside the shared project folder ${root}.`);
            }
            await worktreeManager.makePortable(worktreePath);
            cwd = worktreePath;
            writablePaths = [worktreePath, path.join(root, '.git')];
          } else {
            run.workspaceMode = 'shared';
            writablePaths = [root];
          }
        }
        onShared();
        run.sharedFolder = true;
        run.cwd = cwd;
        run.remoteWorkspaceRoot = undefined;
        this.emit();
        const memoryBriefing = await this.options.memoryManager.buildContextBriefing();
        return { cwd, writablePaths, memoryBriefing };
      },
    };
  }

  private async executeRunLifecycle(ctx: {
    run: SubagentRun;
    initialPrompt: string;
    basePromptWithAttachments: string;
    /** Output of the run before it was continued. */
    earlierOutput: string;
    systemPrompt: string;
    addDirs: string[];
    attachments?: AttachmentRef[];
    isOrchestrator: boolean;
    restrictToCoordination: boolean;
    enforcePolicy: boolean;
    preflightWaitForQuota: boolean;
    policy: OrchestratorPolicy;
    presets: SubagentPreset[];
  }): Promise<SubagentRun> {
    const { run } = ctx;
    let promptToSend = ctx.initialPrompt;
    let resumeId = run.sessionId;
    let fallbackHops = 0;
    const allowAccount = ctx.enforcePolicy
      ? ({ snapshot, models }: ProviderDiscoveryResult) => evaluateSpawnAgainstPolicy({
          policy: ctx.policy,
          request: run,
          activeSubagentCount: 0,
          presets: ctx.presets,
          quotas: { ...this.options.quotaAggregator.getState().quotas, [run.provider]: snapshot },
          models,
          orchestratorTarget: this.options.getOrchestratorTarget?.(),
        }).allowed
      : undefined;
    const attemptedAccounts = new Set<string>();
    let accountName: string | undefined;
    let quotaWaits = 0;

    if (ctx.preflightWaitForQuota) {
      const capPolicy = this.options.getUsageCapPolicy?.() ?? DEFAULT_USAGE_CAP_POLICY;
      const resumed = await this.waitForQuotaReset(run, capPolicy.maxWaitMinutes);
      if (!resumed) {
        return run;
      }
      quotaWaits += 1;
    }

    const consumePendingProviderSwitch = (): boolean => {
      const pending = this.pendingProviderSwitches.get(run.id);
      if (!pending) return false;
      this.pendingProviderSwitches.delete(run.id);
      accountName = undefined;
      attemptedAccounts.clear();
      const prevLabel = `${run.provider}/${run.model}`;
      const changedProvider = pending.provider !== run.provider;
      run.provider = pending.provider;
      run.model = pending.model;
      run.effort = pending.effort;
      run.error = undefined;
      run.status = 'running';
      if (changedProvider) {
        run.sessionId = undefined;
        resumeId = undefined;
      }
      if (pending.attachments && pending.attachments.length > 0) {
        ctx.attachments = [...(ctx.attachments ?? []), ...pending.attachments];
        ctx.addDirs = mergeAddDirs(ctx.addDirs, pending.attachments, run.cwd);
      }
      ctx.addDirs = mergeAddDirs([...ctx.addDirs, ...this.grantedDirs(run)], undefined, run.cwd);
      run.fallbackNotice = `Switched from ${prevLabel} to ${run.provider}/${run.model}`;
      run.latestStep = `Switched to ${run.provider}/${run.model}…`;
      promptToSend = `[PROVIDER/MODEL SWITCH HANDOFF]\nYou are taking over this task from ${prevLabel}. Continue seamlessly from the progress so far and incorporate the live update below.\n\nOriginal task:\n${ctx.basePromptWithAttachments}${
        run.outputText.trim().length > 0
          ? `\n\nProgress produced so far:\n${run.outputText.slice(-3000)}`
          : ''
      }\n\n[LIVE UPDATE]\n${pending.message}`;
      this.emit();
      return true;
    };

    while (true) {
      if (run.status === 'cancelled') {
        return run;
      }
      // A turn that was still being prepared must not start an agent that nobody stops any more.
      if (this.disposed) {
        run.status = 'cancelled';
        run.finishedAt = new Date().toISOString();
        return run;
      }

      consumePendingProviderSwitch();

      const mcpInfo = this.options.getMcpBridgeInfo?.();
      const adapter = this.options.adapters[run.provider];
      run.accountName = undefined;
      const onEvent = (event: StreamedRunEvent): void => {
        this.handleStreamEvent(run.id, event);
      };

      try {
        const handle = await adapter.startRun({
          runId: run.id,
          model: run.model,
          effort: run.effort,
          prompt: resumeId ? `${responseStyle(ctx.policy, true)}\n${promptToSend}` : promptToSend,
          systemPrompt: ctx.systemPrompt,
          cwd: run.cwd,
          addDirs: ctx.addDirs,
          attachments: ctx.attachments,
          permissionMode: run.permissionMode,
          restrictToCoordination: ctx.restrictToCoordination,
          resumeSessionId: resumeId,
          accountName,
          allowAccount,
          onAccountSelected: (name) => { run.accountName = name; },
          mcpServerScriptPath: mcpInfo?.scriptPath,
          mcpServerEnv: mcpInfo
            ? {
                DROMMEDHAR_CONTROL_URL: mcpInfo.controlUrl,
                DROMMEDHAR_CONTROL_TOKEN: mcpInfo.controlToken,
                DROMMEDHAR_RUN_ID: run.id,
                DROMMEDHAR_PROVIDER: run.provider,
                DROMMEDHAR_MODEL: run.model,
                DROMMEDHAR_IS_ORCHESTRATOR: ctx.isOrchestrator ? '1' : '0',
                DROMMEDHAR_ALLOW_ORCHESTRATION:
                  ctx.isOrchestrator && ctx.policy.allowSubagents ? '1' : '0',
              }
            : undefined,
          onEvent,
        });

        this.handles.set(run.id, handle);
        if (this.disposed) void this.cancelSubagent(run.id);
        const res = await handle.waitForCompletion();
        this.handles.delete(run.id);

        if (consumePendingProviderSwitch()) {
          continue;
        }

        if (res.sessionId) run.sessionId = res.sessionId;
        if (run.outputText === ctx.earlierOutput && res.outputText) {
          run.outputText = [ctx.earlierOutput, res.outputText].filter(Boolean).join('\n');
        }

        // Check if the run silently ended with a mid-run rate-limit error event
        if (run.error && isRateLimitErrorMessage(run.error)) {
          throw new Error(run.error);
        }

        if (run.status === 'running' || run.status === 'waiting_approval') {
          run.status = 'completed';
          run.latestStep = 'Completed';
        }
        run.lastActivityKind = undefined;
        run.finishedAt = new Date().toISOString();
        if (run.worktreePath) {
          run.changedFiles = await this.options.worktreeManager.getChangedFiles(run.worktreePath);
        }
        this.markPendingUpdatesAcknowledged(run);
        this.notifyRunTerminal(run);
        this.emit();
        return run;
      } catch (err: unknown) {
        this.handles.delete(run.id);
        if (consumePendingProviderSwitch()) {
          continue;
        }
        if (this.runs.get(run.id)?.status === 'cancelled') {
          return run;
        }

        const errMessage = err instanceof Error ? err.message : String(err);
        const capPolicy = this.options.getUsageCapPolicy?.() ?? DEFAULT_USAGE_CAP_POLICY;

        if (isRateLimitErrorMessage(errMessage) && capPolicy.behavior !== 'fail') {
          try {
            await this.options.quotaAggregator.refreshAll({ allowProbe: false });
          } catch {
            // Keep existing quota state if refresh fails transiently
          }

          if (capPolicy.behavior === 'fallback_model' && run.accountName) {
            attemptedAccounts.add(run.accountName);
            accountName = adapter.nextAccount?.(run.model, attemptedAccounts, allowAccount);
            if (accountName) {
              resumeId = undefined;
              run.sessionId = undefined;
              run.error = undefined;
              run.status = 'running';
              run.fallbackNotice = `Usage cap on ${run.provider} account ${run.accountName}. Continuing on ${accountName}.`;
              run.latestStep = run.fallbackNotice;
              this.options.onNotice?.(run.fallbackNotice);
              promptToSend = ctx.basePromptWithAttachments;
              if (run.outputText.trim()) {
                promptToSend += `\n\n[HANDOFF AFTER USAGE CAP] Continue from this progress:\n${run.outputText.slice(-3000)}`;
              }
              this.emit();
              continue;
            }
          }
          if (capPolicy.behavior === 'fallback_model' && fallbackHops < 2) {
            const latestState = this.options.quotaAggregator.getState();
            const fallback = pickFallbackModel({
              failedProvider: run.provider,
              failedModel: run.model,
              requestedEffort: run.effort,
              capPolicy,
              orchestratorPolicy: ctx.policy,
              enforcePolicy: ctx.enforcePolicy,
              presets: ctx.presets,
              quotas: latestState.quotas,
              models: latestState.models,
              orchestratorTarget: ctx.isOrchestrator
                ? undefined
                : this.options.getOrchestratorTarget?.(),
            });
            if (fallback) {
              attemptedAccounts.clear();
              accountName = undefined;
              fallbackHops += 1;
              const prevLabel = `${run.provider}/${run.model}`;
              const changedProvider = fallback.model.provider !== run.provider;
              run.provider = fallback.model.provider;
              run.model = fallback.model.id;
              run.effort = fallback.effort;
              run.error = undefined;
              run.status = 'running';
              if (changedProvider) {
                run.sessionId = undefined;
                resumeId = undefined;
              }
              const notice = `Auto-switched from ${prevLabel} to ${fallback.model.displayName} (${fallback.model.provider}) after mid-run usage cap`;
              run.fallbackNotice = notice;
              run.latestStep = `Switched to ${fallback.model.displayName} (usage cap)`;
              this.options.onNotice?.(notice);
              if (run.outputText.trim().length > 0) {
                promptToSend = `[HANDOFF AFTER USAGE CAP]\nThe previous model (${prevLabel}) hit its usage cap mid-run. Continue and finish the task seamlessly.\n\nOriginal request:\n${ctx.basePromptWithAttachments}\n\nProgress produced so far:\n${run.outputText.slice(-3000)}`;
              } else {
                promptToSend = ctx.basePromptWithAttachments;
              }
              this.emit();
              continue;
            }
          }

          if (capPolicy.behavior === 'wait_for_reset' && quotaWaits < 2) {
            quotaWaits += 1;
            const resumed = await this.waitForQuotaReset(run, capPolicy.maxWaitMinutes);
            if (resumed) {
              run.error = undefined;
              resumeId = run.sessionId;
              promptToSend = resumeId
                ? 'Your previous turn was paused due to a usage limit that has now reset. Please continue and complete the task.'
                : ctx.basePromptWithAttachments;
              continue;
            }
            return run;
          }
        }

        run.status = 'failed';
        run.error = errMessage;
        run.latestStep = `✕ ${errMessage.slice(0, 90)}`;
        run.finishedAt = new Date().toISOString();
        this.notifyRunTerminal(run);
        this.emit();
        return run;
      }
    }
  }

  private async waitForQuotaReset(run: SubagentRun, maxWaitMinutes: number): Promise<boolean> {
    const deadlineMs = Date.now() + Math.max(1, maxWaitMinutes) * 60_000;
    const pollIntervalMs = this.options.quotaPollIntervalMs ?? 30_000;

    run.status = 'waiting_for_quota';
    const updateWaitingLabel = () => {
      const state = this.options.quotaAggregator.getState();
      const resetIso = findEarliestResetIso(state.quotas[run.provider], run.model, state.models);
      if (resetIso) {
        const diffMin = Math.max(1, Math.ceil((Date.parse(resetIso) - Date.now()) / 60_000));
        run.latestStep = `⏳ Waiting for ${run.provider} quota reset (~${diffMin}m remaining)…`;
      } else {
        run.latestStep = `⏳ Waiting for ${run.provider} quota to become available…`;
      }
    };
    updateWaitingLabel();
    this.options.onNotice?.(
      `${run.role} (${run.provider}/${run.model}) hit usage cap — waiting up to ${maxWaitMinutes}m for reset.`,
    );
    this.emit();

    while (run.status === 'waiting_for_quota') {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        run.status = 'failed';
        run.error = `Timed out waiting ${maxWaitMinutes}m for ${run.provider} quota reset.`;
        run.latestStep = `✕ Timed out waiting for ${run.provider} quota`;
        run.finishedAt = new Date().toISOString();
        this.notifyRunTerminal(run);
        this.emit();
        return false;
      }

      const sleepMs = Math.min(pollIntervalMs, remainingMs);
      const aborted = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.quotaWaitAborters.delete(run.id);
          resolve(false);
        }, sleepMs);
        this.quotaWaitAborters.set(run.id, () => {
          clearTimeout(timer);
          this.quotaWaitAborters.delete(run.id);
          resolve(true);
        });
      });

      if (aborted || run.status !== 'waiting_for_quota') {
        if (this.pendingProviderSwitches.has(run.id)) {
          run.status = 'running';
          return true;
        }
        return false;
      }

      try {
        await this.options.quotaAggregator.refreshProvider(run.provider, { allowProbe: false });
      } catch {
        // Keep waiting until next poll or deadline
      }

      const state = this.options.quotaAggregator.getState();
      const snap = state.quotas[run.provider];
      const modelDesc = state.models.find((m) => m.provider === run.provider && m.id === run.model);
      const providerReady =
        snap && (snap.availability === 'available' || snap.availability === 'partially_available');
      const modelReady = !modelDesc || modelDesc.isAvailable;

      const sessionReady = !run.sessionId ||
        (this.options.adapters[run.provider].sessionReady?.(run.sessionId, run.model) ?? true);
      if (providerReady && modelReady && sessionReady) {
        run.status = 'running';
        run.latestStep = `Quota restored on ${run.provider} — resuming…`;
        this.options.onNotice?.(`Quota restored for ${run.provider}/${run.model} — resuming ${run.role}.`);
        this.emit();
        return true;
      }

      updateWaitingLabel();
      this.emit();
    }

    return false;
  }

  async updateSubagent(params: {
    runId: string;
    message: string;
    mode: LiveUpdateMode;
    source: LiveUpdateSource;
    newProvider?: ProviderId;
    newModel?: string;
    newEffort?: EffortLevel;
    attachments?: AttachmentRef[];
    /** Folders outside the project to share from now on. */
    sharedFolders?: SharedFolderGrant[];
    enforcePolicy?: boolean;
  }): Promise<LiveUpdateRecord> {
    const run = this.runs.get(params.runId);
    if (!run) {
      throw new Error(`Subagent run not found: ${params.runId}`);
    }

    const latestState = this.options.quotaAggregator.getState();
    let targetProvider: ProviderId = params.newProvider ?? run.provider;
    const targetModel: string = params.newModel ?? run.model;

    // Auto-resolve provider if caller passed a model ID belonging to another provider
    if (params.newModel && !params.newProvider) {
      const sameProviderMatch = latestState.models.find(
        (m) => m.provider === run.provider && m.id === params.newModel,
      );
      if (!sameProviderMatch) {
        const otherProviderMatch = latestState.models.find((m) => m.id === params.newModel);
        if (otherProviderMatch) {
          targetProvider = otherProviderMatch.provider;
        }
      }
    }

    const targetModelDesc = latestState.models.find(
      (m) => m.provider === targetProvider && m.id === targetModel,
    );
    const requestedEffort = params.newEffort ?? (params.newModel ? targetModelDesc?.defaultEffort ?? run.effort : run.effort);
    const normalizedNewEffort: EffortLevel | undefined =
      params.newEffort !== undefined || params.newModel !== undefined || targetProvider !== run.provider
        ? targetModelDesc
          ? resolveValidEffort(targetModelDesc, requestedEffort)
          : requestedEffort
        : undefined;

    if (params.enforcePolicy) {
      const policy = this.options.getPolicy?.() ?? DEFAULT_ORCHESTRATOR_POLICY;
      const presets = this.options.getPresets?.() ?? [];
      if (params.newModel || targetProvider !== run.provider) {
        const modelCheck = isModelAllowedByPolicy(policy, targetProvider, targetModel, presets);
        if (!modelCheck.allowed) {
          throw new Error(`Orchestrator policy blocked model switch: ${modelCheck.reason}`);
        }
      }
      if (normalizedNewEffort && !isEffortAllowedByPolicy(normalizedNewEffort, policy.maxEffort)) {
        throw new Error(
          `Orchestrator policy blocked effort "${normalizedNewEffort}" (maxEffort is "${policy.maxEffort}").`,
        );
      }
    }

    const sharedFolders = await this.resolveSharedFolders(params.sharedFolders, run.permissionMode);
    const recordFolders = () => {
      if (!sharedFolders) return;
      const paths = new Set(sharedFolders.map((f) => f.path));
      run.sharedFolders = [...(run.sharedFolders ?? []).filter((f) => !paths.has(f.path)), ...sharedFolders];
    };

    const record: LiveUpdateRecord = {
      updateId: `upd-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      runId: params.runId,
      message: params.message,
      mode: params.mode,
      source: params.source,
      status: 'queued',
      requestedAt: new Date().toISOString(),
      newModel: params.newModel,
      newEffort: normalizedNewEffort,
      attachments: params.attachments,
    };

    run.updates.push(record);
    this.emit();

    const attBlock = formatAttachmentsBlock(params.attachments);
    let fullUpdateMessage = attBlock ? `${attBlock}\n\n${params.message}` : params.message;

    const remoteHandle = this.remoteHandles.get(params.runId);
    if (run.hostId && !remoteHandle?.isConnected()) {
      // The PC or this helper restarted since: start the run there again, with this message.
      if (run.status === 'queued') {
        record.status = 'failed';
        record.error = `${run.role} is waiting for ${run.hostname ?? 'its PC'} to come back and cannot accept updates until then.`;
      } else {
        recordFolders();
        if (params.newProvider) run.provider = params.newProvider;
        if (params.newModel) run.model = params.newModel;
        if (normalizedNewEffort) run.effort = normalizedNewEffort;
        if (params.attachments?.length) run.attachments = [...(run.attachments ?? []), ...params.attachments];
        await this.resumeRun(run, fullUpdateMessage);
        record.status = 'delivered_next_turn';
        record.deliveredAt = new Date().toISOString();
      }
      this.emit();
      return record;
    }

    // Forward live updates for remote cluster subagents directly to their worker PC
    if (remoteHandle) {
      const finished = LIVE_STATUSES.has(run.status)
        ? undefined
        : { status: run.status, finishedAt: run.finishedAt, latestStep: run.latestStep, error: run.error };
      if (finished) {
        // The other PC resumes the finished session, so this run is live again.
        this.reportedTerminalRunIds.delete(run.id);
        Object.assign(run, { status: 'running', finishedAt: undefined, error: undefined });
        run.latestStep = `Resuming on ${remoteHandle.hostname}…`;
        this.expectRemoteCompletion(run.id);
        this.emit();
      }
      const undoResume = () => {
        if (!finished || !this.remoteCompletions.has(run.id)) return;
        Object.assign(run, finished);
        this.remoteCompletions.get(run.id)!(run);
        this.remoteCompletions.delete(run.id);
      };
      try {
        const delivery = await remoteHandle.update({
          message: fullUpdateMessage,
          mode: params.mode,
          newProvider: params.newProvider,
          newModel: params.newModel,
          newEffort: normalizedNewEffort,
          attachments: params.attachments,
          sharedFolders,
        });
        record.status = delivery;
        if (delivery === 'failed') {
          undoResume();
          record.error = `${remoteHandle.hostname} could not deliver the update.`;
          this.emit();
          return record;
        }
        record.deliveredAt = new Date().toISOString();
        recordFolders();
        if (params.newProvider) run.provider = params.newProvider;
        if (params.newModel) run.model = params.newModel;
        if (normalizedNewEffort) run.effort = normalizedNewEffort;
        this.emit();
        return record;
      } catch (err: unknown) {
        undoResume();
        record.status = 'failed';
        record.error = err instanceof Error ? err.message : String(err);
        this.emit();
        return record;
      }
    }

    recordFolders();
    if (sharedFolders) fullUpdateMessage = `${localFoldersNote(sharedFolders)}\n\n${fullUpdateMessage}`;

    const isCrossProviderSwitch = targetProvider !== run.provider;

    // Cross-provider switch while running or waiting_for_quota: swap provider seamlessly in-place.
    if (isCrossProviderSwitch && (this.handles.has(params.runId) || run.status === 'waiting_for_quota')) {
      this.pendingProviderSwitches.set(run.id, {
        provider: targetProvider,
        model: targetModel,
        effort: normalizedNewEffort ?? targetModelDesc?.defaultEffort ?? 'default',
        message: fullUpdateMessage,
        attachments: params.attachments,
      });

      const abortWait = this.quotaWaitAborters.get(run.id);
      if (abortWait) {
        abortWait();
      }
      const existingHandle = this.handles.get(params.runId);
      if (existingHandle) {
        await existingHandle.cancel();
      }
      record.status = 'interrupted_and_resumed';
      record.deliveredAt = new Date().toISOString();
      this.emit();
      return record;
    }

    const handle = this.handles.get(params.runId);
    if (handle) {
      try {
        const delivery = await handle.sendLiveUpdate({
          message: fullUpdateMessage,
          mode: params.mode,
          newModel: params.newModel,
          newEffort: normalizedNewEffort,
          attachments: params.attachments,
        });
        record.status = delivery;
        record.deliveredAt = new Date().toISOString();
        if (params.newModel) run.model = params.newModel;
        if (normalizedNewEffort) run.effort = normalizedNewEffort;
        this.emit();
        return record;
      } catch (err: unknown) {
        record.status = 'failed';
        record.error = err instanceof Error ? err.message : String(err);
        this.emit();
        return record;
      }
    }

    if (run.status === 'waiting_for_quota') {
      record.status = 'failed';
      record.error = `${run.role} is paused waiting for ${run.provider} quota reset and cannot accept live updates until it resumes.`;
      this.emit();
      return record;
    }

    if (run.status === 'cancelled' || run.status === 'failed') {
      record.status = 'failed';
      record.error = `${run.role} already ${run.status} before the update could be delivered.`;
      this.emit();
      return record;
    }

    // If the subagent already finished, seamlessly resume (same provider) or hand off (cross-provider)!
    if (run.sessionId || isCrossProviderSwitch) {
      try {
        const prevLabel = `${run.provider}/${run.model}`;
        this.reportedTerminalRunIds.delete(run.id);
        run.status = 'running';
        run.finishedAt = undefined;
        run.error = undefined;
        run.provider = targetProvider;
        run.model = targetModel;
        if (normalizedNewEffort) run.effort = normalizedNewEffort;
        if (isCrossProviderSwitch) {
          run.sessionId = undefined;
          run.fallbackNotice = `Switched from ${prevLabel} to ${run.provider}/${run.model}`;
        }
        this.emit();

        const adapter = this.options.adapters[run.provider];
        const mcpInfo = this.options.getMcpBridgeInfo?.();
        const resumePrompt = isCrossProviderSwitch
          ? `[PROVIDER/MODEL SWITCH HANDOFF]\nYou are continuing this task previously handled by ${prevLabel}.\n\nOriginal task:\n${run.prompt}${
              run.outputText.trim().length > 0
                ? `\n\nPrevious output:\n${run.outputText.slice(-3000)}`
                : ''
            }\n\n[LIVE UPDATE]\n${fullUpdateMessage}`
          : `[LIVE UPDATE]\n${fullUpdateMessage}`;
        const resumedHandle = await adapter.startRun({
          runId: run.id,
          model: run.model,
          effort: run.effort,
          prompt: `${responseStyle(this.options.getPolicy?.() ?? DEFAULT_ORCHESTRATOR_POLICY, true)}\n${resumePrompt}`,
          cwd: run.cwd,
          addDirs: mergeAddDirs(
            [...this.options.memoryManager.getAllActiveDirs(), ...this.grantedDirs(run)],
            params.attachments,
            run.cwd,
          ),
          attachments: params.attachments,
          permissionMode: run.permissionMode,
          resumeSessionId: isCrossProviderSwitch ? undefined : run.sessionId,
          mcpServerScriptPath: mcpInfo?.scriptPath,
          mcpServerEnv: mcpInfo
            ? {
                DROMMEDHAR_CONTROL_URL: mcpInfo.controlUrl,
                DROMMEDHAR_CONTROL_TOKEN: mcpInfo.controlToken,
                DROMMEDHAR_RUN_ID: run.id,
                DROMMEDHAR_PROVIDER: run.provider,
                DROMMEDHAR_MODEL: run.model,
                DROMMEDHAR_IS_ORCHESTRATOR: run.role === 'Orchestrator' ? '1' : '0',
                DROMMEDHAR_ALLOW_ORCHESTRATION: '0',
              }
            : undefined,
          onEvent: (event) => this.handleStreamEvent(run.id, event),
        });

        this.handles.set(run.id, resumedHandle);
        if (this.disposed) void this.cancelSubagent(run.id);
        record.status = 'delivered_next_turn';
        record.deliveredAt = new Date().toISOString();
        this.emit();

        const completionPromise = resumedHandle
          .waitForCompletion()
          .then(async (res) => {
            if (run.status === 'cancelled') {
              this.handles.delete(run.id);
              return run;
            }
            if (res.sessionId) run.sessionId = res.sessionId;
            if (res.outputText && !run.outputText.endsWith(res.outputText)) {
              run.outputText = run.outputText
                ? `${run.outputText}\n${res.outputText}`
                : res.outputText;
            }
            run.status = 'completed';
            run.latestStep = 'Completed';
            run.finishedAt = new Date().toISOString();
            if (run.worktreePath) {
              run.changedFiles = await this.options.worktreeManager.getChangedFiles(run.worktreePath);
            }
            this.markPendingUpdatesAcknowledged(run);
            this.handles.delete(run.id);
            this.notifyRunTerminal(run);
            this.emit();
            return run;
          })
          .catch((err: unknown) => {
            this.handles.delete(run.id);
            if (run.status !== 'cancelled') {
              const errMessage = err instanceof Error ? err.message : String(err);
              run.status = 'failed';
              run.error = errMessage;
              run.latestStep = `✕ ${errMessage.slice(0, 90)}`;
              run.finishedAt = new Date().toISOString();
              this.notifyRunTerminal(run);
              this.emit();
            }
            return run;
          });
        this.completionPromises.set(run.id, completionPromise);
        return record;
      } catch (err: unknown) {
        record.status = 'failed';
        record.error = err instanceof Error ? err.message : String(err);
        run.status = 'failed';
        run.error = record.error;
        run.finishedAt = new Date().toISOString();
        this.notifyRunTerminal(run);
        this.emit();
        return record;
      }
    }

    record.status = 'failed';
    record.error = 'Subagent is not running and has no resumable session ID.';
    this.emit();
    return record;
  }

  async broadcastUpdate(params: {
    runIds: 'all_running' | string[];
    message: string;
    mode: LiveUpdateMode;
    source: LiveUpdateSource;
  }): Promise<LiveUpdateRecord[]> {
    const targetIds =
      params.runIds === 'all_running'
        ? Array.from(this.runs.values())
            .filter((r) => r.status === 'running' || r.status === 'waiting_approval')
            .map((r) => r.id)
        : params.runIds;

    return Promise.all(
      targetIds.map((runId) =>
        this.updateSubagent({
          runId,
          message: params.message,
          mode: params.mode,
          source: params.source,
        }),
      ),
    );
  }

  async waitForCompletion(runId: string): Promise<void> {
    await this.completionPromises.get(runId);
  }

  async waitForSubagents(
    runIds: readonly string[],
    timeoutSec = 0,
    options?: {
      wakeOnSubagentQuestion?: boolean;
      wakeOnFailure?: boolean;
      waitMode?: 'all' | 'any';
      callerRunId?: string;
    },
  ): Promise<{
    wokeForSubagentQuestions: boolean;
    wakeReason: 'completed' | 'any_finished' | 'failure' | 'question' | 'timeout';
    pendingSubagentQuestions: PendingSubagentQuestion[];
    runs: Array<{
      runId: string;
      role: string;
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      status: SubagentRun['status'];
      outputText: string;
      changedFiles?: string[];
      error?: string;
    }>;
  }> {
    const waitMode = options?.waitMode ?? 'all';
    const wakeOnFailure = options?.wakeOnFailure ?? true;
    const watchedIds = new Set(runIds);
    const isTerminal = (status: SubagentRun['status']) =>
      status === 'completed' || status === 'failed' || status === 'cancelled';

    const relevantPendingQuestions = () =>
      this.getPendingSubagentQuestions().filter((q) => q.status === 'waiting_coordinator');

    const buildResult = (
      wakeReason: 'completed' | 'any_finished' | 'failure' | 'question' | 'timeout',
    ) => {
      const matchedRuns = runIds
        .map((id) => this.runs.get(id))
        .filter((r): r is SubagentRun => r !== undefined);
      for (const r of matchedRuns) {
        if (isTerminal(r.status)) {
          this.reportedTerminalRunIds.add(r.id);
        }
      }
      return {
        wokeForSubagentQuestions: wakeReason === 'question',
        wakeReason,
        pendingSubagentQuestions: relevantPendingQuestions(),
        runs: matchedRuns.map((r) => ({
          runId: r.id,
          role: r.role,
          provider: r.provider,
          model: r.model,
          effort: r.effort,
          hostId: r.hostId,
          hostname: r.hostname,
          status: r.status,
          outputText: r.outputText,
          changedFiles: r.changedFiles,
          error: r.error,
        })),
      };
    };

    if (options?.wakeOnSubagentQuestion && relevantPendingQuestions().length > 0) {
      return buildResult('question');
    }

    const existingWatched = runIds
      .map((id) => this.runs.get(id))
      .filter((r): r is SubagentRun => r !== undefined);

    if (existingWatched.every((r) => isTerminal(r.status))) {
      return buildResult('completed');
    }

    if (waitMode === 'any' && existingWatched.some((r) => isTerminal(r.status))) {
      const hasFailure = existingWatched.some((r) => r.status === 'failed');
      return buildResult(hasFailure ? 'failure' : 'any_finished');
    }

    if (wakeOnFailure && existingWatched.some((r) => r.status === 'failed')) {
      return buildResult('failure');
    }

    type WakeReason = 'completed' | 'any_finished' | 'failure' | 'question' | 'timeout';
    const racers: Array<Promise<WakeReason>> = [];
    const cleanups: Array<() => void> = [];

    const runEventPromise = new Promise<WakeReason>((resolve) => {
      const onTerminal = (changedRun: SubagentRun) => {
        if (!watchedIds.has(changedRun.id)) return;
        const current = runIds
          .map((id) => this.runs.get(id))
          .filter((r): r is SubagentRun => r !== undefined);
        if (current.every((r) => isTerminal(r.status))) {
          resolve(current.some((r) => r.status === 'failed') ? 'failure' : 'completed');
          return;
        }
        if (wakeOnFailure && changedRun.status === 'failed') {
          resolve('failure');
          return;
        }
        if (waitMode === 'any' && isTerminal(changedRun.status)) {
          resolve('any_finished');
        }
      };
      this.runStateWaiters.add(onTerminal);
      cleanups.push(() => this.runStateWaiters.delete(onTerminal));
    });
    racers.push(runEventPromise);

    if (timeoutSec > 0) {
      const timeoutPromise = new Promise<WakeReason>((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), timeoutSec * 1000);
        cleanups.push(() => clearTimeout(timer));
      });
      racers.push(timeoutPromise);
    }

    if (options?.wakeOnSubagentQuestion) {
      const questionWake = new Promise<WakeReason>((resolve) => {
        const onWake = (): boolean => {
          if (relevantPendingQuestions().length > 0) {
            this.subagentQuestionWaiters.delete(onWake);
            resolve('question');
            return true;
          }
          return false;
        };
        this.subagentQuestionWaiters.add(onWake);
        cleanups.push(() => this.subagentQuestionWaiters.delete(onWake));
      });
      racers.push(questionWake);
    }

    const callerRunId = options?.callerRunId;
    if (callerRunId) {
      this.waitingRunIds.add(callerRunId);
      this.emit();
    }

    try {
      const outcome = await Promise.race(racers);
      return buildResult(outcome);
    } finally {
      for (const cleanup of cleanups) {
        cleanup();
      }
      if (callerRunId) {
        this.waitingRunIds.delete(callerRunId);
        this.emit();
      }
    }
  }

  private notifyRunTerminal(run: SubagentRun): void {
    // Unblock any peer subagent waiting for a reply from this run so it never hangs.
    for (const [reqId, pending] of this.pendingPeerRequests.entries()) {
      if (pending.toRunId === run.id) {
        this.pendingPeerRequests.delete(reqId);
        pending.resolve({
          delivered: true,
          answered: false,
          targetRunId: run.id,
          targetRole: run.role,
          reason: `Peer "${run.role}" finished (${run.status}) without sending an explicit reply.`,
        });
      }
    }
    for (const waiter of Array.from(this.runStateWaiters)) {
      waiter(run);
    }
    if (run.role !== 'Orchestrator') {
      this.options.onSubagentTerminal?.(run);
    }
  }

  async cancelSubagent(runId: string): Promise<void> {
    this.pendingProviderSwitches.delete(runId);
    const run = this.runs.get(runId);
    const abortWait = this.quotaWaitAborters.get(runId);
    if (abortWait) {
      abortWait();
    }
    const cancelledSubQuestionIds = new Set<string>();
    for (const [qId, sq] of this.pendingSubagentQuestions.entries()) {
      if (sq.record.runId === runId) {
        cancelledSubQuestionIds.add(qId);
        this.pendingSubagentQuestions.delete(qId);
        sq.reject(new Error('Subagent was cancelled'));
      }
    }
    for (const [qId, uq] of this.pendingUserQuestions.entries()) {
      if (
        uq.question.runId === runId ||
        (uq.relayToSubagentQuestionId && cancelledSubQuestionIds.has(uq.relayToSubagentQuestionId))
      ) {
        if (
          uq.question.runId === runId &&
          uq.relayToSubagentQuestionId &&
          !cancelledSubQuestionIds.has(uq.relayToSubagentQuestionId)
        ) {
          const relayed = this.pendingSubagentQuestions.get(uq.relayToSubagentQuestionId);
          if (relayed && relayed.record.status === 'escalated_to_user') {
            relayed.record.status = 'waiting_coordinator';
          }
        }
        this.pendingUserQuestions.delete(qId);
        uq.reject(new Error('Run was cancelled'));
      }
    }
    const shouldMarkCancelled = Boolean(
      run &&
        LIVE_STATUSES.has(run.status),
    );
    if (shouldMarkCancelled && run) {
      run.status = 'cancelled';
      run.latestStep = 'Cancelled';
      run.finishedAt = new Date().toISOString();
    }
    const handle = this.handles.get(runId);
    if (handle) {
      await handle.cancel();
      this.handles.delete(runId);
    }
    const remoteHandle = this.remoteHandles.get(runId);
    if (remoteHandle) {
      try {
        await remoteHandle.cancel();
      } catch {
        // Ignore remote cancel network errors during local cancellation.
      }
    }
    if (shouldMarkCancelled && run) {
      if (run.hostId && !remoteHandle) this.settleRemoteRun(run);
      else {
        this.notifyRunTerminal(run);
        this.emit();
      }
    }
  }

  async respondApproval(approvalId: string, approved: boolean): Promise<void> {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return;
    this.pendingApprovals.delete(approvalId);
    const run = this.runs.get(entry.request.runId);
    if (run && run.status === 'waiting_approval') {
      run.status = 'running';
    }
    this.emit();
    await entry.respond(approved);
  }

  private handleStreamEvent(runId: string, event: StreamedRunEvent): void {
    const run = this.runs.get(runId);
    if (!run) return;
    const isOrchestrator = run.role === 'Orchestrator';

    switch (event.type) {
      case 'session_init':
        run.sessionId = event.sessionId;
        if (run.latestStep === 'Starting…') {
          run.latestStep = 'Thinking…';
        }
        break;
      case 'text_delta':
      case 'thought_delta': {
        const isText = event.type === 'text_delta';
        const field = isText ? 'outputText' : 'thoughtsText';
        run[field] += event.text;
        const hasVisibleChars = event.text.trim().length > 0;
        if (hasVisibleChars) {
          run.lastActivityKind = isText ? 'text' : 'thought';
          if (!isText) {
            run.thoughtsUpdatedAt = new Date().toISOString();
          }
          const step = extractLatestStepLine(run[field]);
          if (step) run.latestStep = `${isText ? '✍' : '💭'} ${step}`;
        }
        if (isText) this.markPendingUpdatesAcknowledged(run);
        if (this.options.onStreamDelta) {
          this.options.onStreamDelta({
            runId,
            isOrchestrator,
            kind: isText ? 'text' : 'thought',
            delta: event.text,
            latestStep: hasVisibleChars ? run.latestStep : undefined,
          });
          return;
        }
        break;
      }
      case 'plan_updated':
        if (!isOrchestrator) this.updateSubagentTodos(runId, event.todos);
        return;
      case 'tool_start': {
        run.toolCalls.push(event.toolCall);
        run.lastActivityKind = 'tool';
        const display = formatToolCallDisplay(
          event.toolCall,
          createToolDisplayOptions(this.runs.values()),
        );
        run.latestStep = display.detail
          ? `⚙ ${display.label}: ${display.detail.slice(0, 95)}`
          : `⚙ ${display.label}`;
        break;
      }
      case 'tool_result': {
        run.lastActivityKind = 'tool';
        const existing = run.toolCalls.find((t) => t.id === event.toolId);
        if (existing) {
          existing.status = event.status;
          existing.resultPreview = event.resultPreview;
          existing.finishedAt = new Date().toISOString();
          const display = formatToolCallDisplay(
            existing,
            createToolDisplayOptions(this.runs.values()),
          );
          run.latestStep = `${event.status === 'failed' ? '✕' : '✓'} ${display.label}`;
        }
        break;
      }
      case 'approval_request':
        run.status = 'waiting_approval';
        run.latestStep = `⚠ Waiting approval: ${event.summary.slice(0, 80)}`;
        this.pendingApprovals.set(event.approvalId, {
          request: {
            id: event.approvalId,
            runId,
            provider: run.provider,
            toolName: event.toolName,
            summary: event.summary,
            argsPreview: event.argsPreview,
            createdAt: new Date().toISOString(),
          },
          respond: event.respond,
        });
        break;
      case 'error':
        run.error = event.message;
        run.latestStep = `✕ ${event.message.slice(0, 90)}`;
        break;
      case 'context_compacted':
        if (isOrchestrator) this.compactedRunIds.add(runId);
        break;
      case 'rate_limit_update':
      case 'turn_completed':
        break;
    }

    this.emit();
  }

  private markPendingUpdatesAcknowledged(run: SubagentRun): void {
    for (const upd of run.updates) {
      if (
        upd.status === 'injected_mid_turn' ||
        upd.status === 'interrupted_and_resumed' ||
        upd.status === 'delivered_next_turn'
      ) {
        upd.status = 'acknowledged';
      }
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    for (const abort of this.quotaWaitAborters.values()) {
      abort();
    }
    this.quotaWaitAborters.clear();
    for (const q of this.pendingUserQuestions.values()) {
      q.reject(new Error('Harness disposed'));
    }
    this.pendingUserQuestions.clear();
    for (const sq of this.pendingSubagentQuestions.values()) {
      sq.reject(new Error('Harness disposed'));
    }
    this.pendingSubagentQuestions.clear();
    for (const pr of this.pendingPeerRequests.values()) {
      pr.resolve({
        delivered: false,
        answered: false,
        targetRunId: pr.toRunId,
        targetRole: 'Subagent',
        reason: 'Harness disposed',
      });
    }
    this.pendingPeerRequests.clear();
    const ids = Array.from(new Set([...this.handles.keys(), ...this.remoteHandles.keys()]));
    await Promise.all(ids.map((id) => this.cancelSubagent(id)));
    this.remoteHandles.clear();
    this.pendingApprovals.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function newRunId(): string {
  return `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

/** A continued run stays the same object and keeps its task and history. */
function continueRun(previous: SubagentRun | undefined, fresh: SubagentRun): SubagentRun {
  if (!previous) return fresh;
  const { prompt, attachments, startedAt, outputText, thoughtsText, toolCalls, updates, parentRunId } = previous;
  return Object.assign(previous, fresh, {
    prompt, attachments, startedAt, outputText, thoughtsText, updates, parentRunId,
    toolCalls: toolCalls.map((call) => (call.status === 'running' ? { ...call, status: 'failed' as const } : call)),
    finishedAt: undefined,
    error: undefined,
  });
}

function resumeRequest(run: SubagentRun, sessionContinues: boolean, message?: string): SpawnSubagentRequest {
  const place = run.worktreePath ?? run.cwd;
  const checklist = run.todos.length > 0
    ? `Current checklist:\n${run.todos.map((t, i) => `${i + 1}. [${t.status}] ${t.text}`).join('\n')}`
    : '';
  const output = run.outputText.trim().slice(-3500);
  const parts = sessionContinues
    ? [`Vexil restarted and continues your session. Your folder (${place}), files and checklist are intact. Continue where you left off without redoing completed work.`]
    : [
        `Vexil restarted and hands your task back to you. Your folder (${place}) and files are intact. Check what is already done there and continue without redoing it.`,
        `Original task:\n${run.prompt}`,
        output && `Your progress before the restart:\n${output}`,
      ];
  return {
    role: run.role,
    provider: run.provider,
    model: run.model,
    effort: run.effort,
    prompt: ['[VEXIL HOT-UPDATE RESUME]', ...parts, checklist, message && `[LIVE UPDATE]\n${message}`]
      .filter(Boolean)
      .join('\n\n'),
    permissionMode: run.permissionMode,
    workspaceMode: run.workspaceMode,
    parentRunId: undefined,
    conversationId: run.conversationId,
    turnMessageId: run.turnMessageId,
    attachments: run.attachments,
    todos: run.todos,
    sharedFolders: run.sharedFolders,
  };
}

function localFoldersNote(folders: readonly SharedFolderGrant[] | undefined): string {
  if (!folders?.length) return '';
  return `The Orchestrator gave you access to these folders outside the project:\n${folders.map((f) => `- ${f.path} (${f.access})`).join('\n')}`;
}

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function formatAttachmentsBlock(attachments?: readonly AttachmentRef[]): string | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  const lines = [
    '<attached_references>',
    'The user attached the following files/images. Inspect them directly as needed (and pass their paths via `attachments` when delegating to subagents):',
  ];
  for (const att of attachments) {
    const loc = att.lineRange ? `${att.path} (${att.lineRange})` : att.path;
    const tag =
      att.kind === 'image'
        ? `image (${att.mimeType ?? 'image/png'})`
        : att.kind === 'external_file'
          ? 'external file'
          : 'workspace file';
    lines.push(`- [${tag}] ${att.label}: ${loc}`);
  }
  lines.push('</attached_references>');
  return lines.join('\n');
}

function mergeAddDirs(
  baseDirs: readonly string[],
  attachments: readonly AttachmentRef[] | undefined,
  cwd: string,
): string[] {
  const normalizedCwd = path.resolve(cwd).toLowerCase();
  const seen = new Set<string>(baseDirs.map((d) => path.resolve(d)));

  for (const att of attachments ?? []) {
    if (!att.path) continue;
    const dir = path.dirname(path.resolve(att.path));
    if (!dir.toLowerCase().startsWith(normalizedCwd)) {
      seen.add(dir);
    }
  }
  return Array.from(seen);
}
