import crypto from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { HelperOptions, HelperEvent } from './transport.js';
import { workspaceHash } from './transport.js';
import {
  collectWorkspaceFiles,
  filterAndRankWorkspaceFiles,
  resolveWorkspaceAttachment,
  workspaceImageData,
  type WorkspaceFileItem,
} from './workspaceFileSearch.js';
import {
  CLI_PROVIDERS,
  CliProviderIdSchema,
  DEFAULT_CLI_UPDATE_CONFIG,
  DEFAULT_LMSTUDIO_CONFIG,
  createToolDisplayOptions,
  DEFAULT_ORCHESTRATOR_POLICY,
  DEFAULT_USAGE_CAP_POLICY,
  LmStudioConfigSchema,
  PROVIDER_DISPLAY_NAMES,
  formatDurationUntil,
  formatToolCallDisplay,
  resolveValidEffort,
  type AttachmentRef,
  type ChatConversation,
  type ChatConversationMeta,
  type ChatMessage,
  type CliProviderId,
  type ClusterNodeProviderSummary,
  type EffortLevel,
  type HarnessStateSnapshot,
  type LiveUpdateMode,
  type LiveUpdateRecord,
  type LmStudioConfig,
  type LmStudioModelInfo,
  type MemoryEntryMeta,
  type OrchestratorActivity,
  type OrchestratorPolicy,
  type PendingSubagentQuestion,
  type PendingUserQuestion,
  type PermissionMode,
  type ProviderId,
  type QueuedChatMessage,
  type SpawnSubagentRequest,
  type SubagentPreset,
  type SubagentRun,
  type ToolCallRecord,
  type UsageCapPolicy,
  type UsageDisplayMode,
  type UsageReset,
  type WebviewToHostMessage,
} from '@drommedhar/shared';
import {
  AccountPool,
  readProviderAccounts,
  updateProviderAccounts,
  openAccountLogin,
  AntigravityAdapter,
  ClaudeAdapter,
  CliUpdateManager,
  CodexAdapter,
  ColabAdapter,
  ControlBridgeServer,
  ConversationStore,
  LmStudioAdapter,
  MEMORY_TOOLS,
  PEER_TOOLS,
  ProcessRegistry,
  QuotaAggregator,
  activeUsageResets,
  fetchUsageResets,
  isProviderInUse,
  SharedMemoryManager,
  RunStore,
  SubagentManager,
  VexilSelfUpdater,
  WorktreeManager,
  atomicWriteFile,
  buildOrchestratorReserveWarning,
  buildPriorHistoryContext,
  delegationOptions,
  isAgyNoEffortModel,
  isRateLimitErrorMessage,
  refreshConversationMeta,
  type AggregatedProviderState,
  type PatchBundle,
  type ProviderAdapter,
} from '@drommedhar/core';
import { ClusterManager, type InlineClusterAttachment } from './clusterManager.js';
import type { WorkerSpawnOptions } from './remoteGateway.js';

declare const __VEXIL_VERSION__: string | undefined;
const VEXIL_RUNTIME_VERSION =
  typeof __VEXIL_VERSION__ === 'string' ? __VEXIL_VERSION__ : '0.1.42';

const PRESETS_STORAGE_KEY = 'vexil.presets.v1';
const ORCH_CONFIG_STORAGE_KEY = 'vexil.orchestratorConfig.v1';
const ORCH_POLICY_STORAGE_KEY = 'vexil.orchestratorPolicy.v1';
const USAGE_CAP_POLICY_STORAGE_KEY = 'vexil.usageCapPolicy.v1';
const SHOW_HIDDEN_MODELS_KEY = 'vexil.showHiddenModels.v1';
const LMSTUDIO_CONFIG_STORAGE_KEY = 'vexil.lmStudioConfig.v1';
const CLI_UPDATE_CONFIG_STORAGE_KEY = 'vexil.cliUpdateConfig.v1';

/** After a crash, subagents continue by themselves only if they were active this recently. */
const CRASH_RESUME_MS = 30 * 60_000;
const HANDOFF_MAX_AGE_MS = 24 * 60 * 60_000;

const DEFAULT_PRESETS: SubagentPreset[] = [
  {
    id: 'preset-architect-claude',
    name: 'Architect (Claude Opus)',
    role: 'System Architect',
    provider: 'claude',
    model: 'opus',
    effort: 'high',
    permissionMode: 'read-only',
    workspaceMode: 'shared',
  },
  {
    id: 'preset-coder-codex',
    name: 'Implementer (Codex)',
    role: 'Code Implementer',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'high',
    permissionMode: 'accept-edits',
    workspaceMode: 'worktree',
  },
  {
    id: 'preset-researcher-agy',
    name: 'Deep Researcher (Antigravity)',
    role: 'Codebase Researcher',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    effort: 'high',
    permissionMode: 'read-only',
    workspaceMode: 'shared',
  },
];

export class HarnessSession {
  private readonly registry = new ProcessRegistry();
  private readonly colabAdapter = new ColabAdapter();
  private readonly lmStudioAdapter: LmStudioAdapter;
  private readonly lmStudioConfigFile: string;
  private readonly cliUpdateManager: CliUpdateManager;
  private readonly vexilUpdater: VexilSelfUpdater;
  private readonly adapters: Record<ProviderId, ProviderAdapter>;
  private lmStudioCatalog: LmStudioModelInfo[] = [];
  private readonly quotaAggregator: QuotaAggregator;
  private readonly memoryManager: SharedMemoryManager;
  private readonly worktreeManager = new WorktreeManager();
  private readonly clusterManager: ClusterManager;
  private readonly subagentManager: SubagentManager;
  private readonly runStore: RunStore;
  /** Runs that a coordinator on another PC started here. */
  private readonly hostedRunIds = new Set<string>();
  private readonly clusterWorkerListeners = new Map<
    string,
    {
      onDelta: (kind: 'text' | 'thought', delta: string, latestStep?: string) => void;
      onEvent: (event: Record<string, unknown>) => void;
      seenApprovalIds: Set<string>;
      seenQuestionIds: Set<string>;
      terminalEmitted: boolean;
    }
  >();
  private readonly controlBridge: ControlBridgeServer;
  private readonly conversationStore: ConversationStore;

  private activeConversation: ChatConversation;
  private conversationList: ChatConversationMeta[] = [];
  private presets: SubagentPreset[];
  private memoryEntries: MemoryEntryMeta[] = [];
  private usageDisplayMode: UsageDisplayMode;
  private orchestratorConfig: HarnessStateSnapshot['orchestratorConfig'];
  private orchestratorPolicy: OrchestratorPolicy;
  private usageCapPolicy: UsageCapPolicy;
  private showHiddenModels: boolean;
  private activeOrchestratorRunId: string | undefined;
  private activeOrchestratorMsgId: string | undefined;
  private activeOrchestratorSegment:
    | {
        runId: string;
        messageId: string;
        outputStart: number;
        thoughtsStart: number;
        toolStart: number;
        closed: boolean;
      }
    | undefined;
  private closedOrchestratorSegments: Array<{
    runId: string;
    messageId: string;
    toolStart: number;
    toolEnd: number;
  }> = [];
  private lastOrchestratorStreamKind: 'text' | 'thought' | undefined;
  private queuedMessages: QueuedChatMessage[] = [];
  private readonly subagentQuestionAttempts = new Map<string, number>();
  private readonly reserveWarnedRunIds = new Set<string>();
  private persistChain: Promise<void> = Promise.resolve();
  private startingTurn = false;
  private manualStopRequested = false;
  private disposed = false;
  private handingOver = false;
  private pendingForcedSwitch:
    | {
        provider: ProviderId;
        model: string;
        effort: EffortLevel;
        permissionMode: PermissionMode;
        note?: string;
        prevLabel?: string;
        prevProvider?: ProviderId;
        prevPartialOutput?: string;
      }
    | undefined;
  private initialQuotaSyncDone = false;
  private usageResets: UsageReset[] = [];
  private shownMessages?: { conversationId: string; count: number };
  private pollTimer: NodeJS.Timeout | undefined;
  private pushTimer: NodeJS.Timeout | undefined;
  private pushPending = false;
  private cachedRemoteWorkspaceFiles:
    | { fetchedAt: number; files: WorkspaceFileItem[] }
    | undefined;
  private subagentWakeTimer: NodeJS.Timeout | undefined;
  private pendingWakeSubagentIds = new Set<string>();
  private pendingQuotaRecovery:
    | {
        conversationId: string;
        armedAt: string;
        reason: string;
        earliestResetIso?: string;
        probedAfterResetIso?: string;
      }
    | undefined;
  private quotaRecoveryWakeInFlight = false;
  private cleanStopState: HarnessStateSnapshot['cleanStopState'];
  private cleanStopAborted = false;
  private bridgeConnection: { url: string; token: string } | undefined;
  private readonly workspaceRoot: string;

  constructor(
    private readonly options: HelperOptions,
    private readonly publish: (event: HelperEvent) => void,
    /** Minimum gap between published snapshots; 0 publishes every change synchronously. */
    private readonly pushIntervalMs = 0,
  ) {
    const { workspaceRoot, storageDir, memoryDir, usageDisplayMode, cliPaths, preferences } = options;
    this.workspaceRoot = workspaceRoot;
    const resolvedMemoryDir = path.resolve(workspaceRoot, memoryDir);
    this.usageDisplayMode = usageDisplayMode;
    this.orchestratorPolicy = { ...DEFAULT_ORCHESTRATOR_POLICY, ...preferences.orchestratorPolicy };
    this.conversationStore = new ConversationStore(storageDir, this.workspaceRoot);
    this.activeConversation = this.conversationStore.createEmpty();
    const accounts = readProviderAccounts();
    const statusLineScriptPath = path.join(__dirname, 'claude-statusline.js');
    const mcpScriptPath = path.join(__dirname, 'mcp-server.js');

    this.memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: resolvedMemoryDir,
      enableGlobalMemory: options.enableGlobalMemory,
    });

    const codexAdapter = new AccountPool(
      'codex', accounts.codex,
      (_, accountEnv, onQuotaUpdated) => new CodexAdapter({
        explicitCliPath: cliPaths.codex || undefined,
        registry: this.registry,
        accountEnv,
        onQuotaUpdated,
      }),
      (snap) => this.quotaAggregator.applyLiveSnapshot('codex', snap),
      () => this.isCliProviderBusy('codex') ? undefined : readProviderAccounts().codex ?? ['default'],
    );
    const claudeAdapter = new AccountPool(
      'claude', accounts.claude,
      (name, accountEnv, onQuotaUpdated) => new ClaudeAdapter({
        getContextWindow: () => this.orchestratorPolicy.claudeContextWindow,
        explicitCliPath: cliPaths.claude || undefined,
        quotaCacheFile: path.join(storageDir, name === 'default'
          ? 'claude-quota-cache.json' : `claude-quota-cache-${name}.json`),
        statusLineScriptPath,
        registry: this.registry,
        accountEnv,
        onQuotaUpdated,
      }),
      (snap) => this.quotaAggregator.applyLiveSnapshot('claude', snap),
      () => this.isCliProviderBusy('claude') ? undefined : readProviderAccounts().claude ?? ['default'],
    );
    const agyAdapter = new AntigravityAdapter({
      explicitCliPath: cliPaths.antigravity || undefined,
      registry: this.registry,
      onQuotaUpdated: (snap) => this.quotaAggregator.applyLiveSnapshot('antigravity', snap),
    });
    this.lmStudioConfigFile = path.join(storageDir, 'lmstudio-config.json');
    const initialLmConfig: LmStudioConfig = {
      ...DEFAULT_LMSTUDIO_CONFIG,
      ...preferences.lmStudioConfig,
    };
    this.lmStudioAdapter = new LmStudioAdapter({
      initialConfig: initialLmConfig,
      onCatalogUpdated: (catalog) => {
        this.lmStudioCatalog = catalog;
      },
    });

    this.adapters = {
      codex: codexAdapter,
      claude: claudeAdapter,
      antigravity: agyAdapter,
      lmstudio: this.lmStudioAdapter,
      colab: this.colabAdapter,
    };

    this.cliUpdateManager = new CliUpdateManager({
      stateFilePath: path.join(storageDir, 'cli-updates.json'),
      explicitCliPaths: {
        codex: cliPaths.codex || undefined,
        claude: cliPaths.claude || undefined,
        antigravity: cliPaths.antigravity || undefined,
      },
      initialConfig: preferences.cliUpdateConfig ?? DEFAULT_CLI_UPDATE_CONFIG,
      isProviderBusy: (provider) => this.isCliProviderBusy(provider),
      prepareForUpdate: async (provider) => {
        await this.adapters[provider].prepareForCliUpdate?.();
      },
      onProviderUpdated: async (provider, previousVersion, currentVersion) => {
        this.adapters[provider].onCliUpdated?.();
        await this.quotaAggregator.refreshProvider(provider, { allowProbe: false });
        this.toast(
          'info',
          `Updated ${PROVIDER_DISPLAY_NAMES[provider]} CLI: ${previousVersion} → ${currentVersion}`,
        );
      },
      onChange: () => {
        this.pushState();
      },
    });

    this.vexilUpdater = new VexilSelfUpdater({
      storageDir,
      currentVersion: VEXIL_RUNTIME_VERSION,
      onChange: () => {
        this.pushState();
      },
      onNotice: (level, message) => {
        this.toast(level, message);
      },
    });

    this.quotaAggregator = new QuotaAggregator(this.adapters, {
      burnHistoryFilePath: path.join(storageDir, 'quota-burn-history.json'),
      getActiveAgents: () =>
        this.subagentManager
          ? this.subagentManager
              .getRuns()
              .filter(
                (r) =>
                  r.status === 'running' ||
                  r.status === 'queued' ||
                  r.status === 'waiting_approval',
              )
              .map((r) => ({
                provider: r.provider,
                model: r.model,
                effort: r.effort,
              }))
          : [],
    });
    this.usageCapPolicy = preferences.usageCapPolicy ?? DEFAULT_USAGE_CAP_POLICY;
    this.showHiddenModels = preferences.showHiddenModels ?? false;
    this.presets = preferences.presets ?? [...DEFAULT_PRESETS];

    this.clusterManager = new ClusterManager({
      storageDir,
      workspaceRoot: this.workspaceRoot,
      disableDiscovery: Boolean(process.env.VITEST),
      getLocalCapabilities: () => this.getClusterCapabilities(),
      onChange: () => {
        this.pushState();
      },
    });

    this.subagentManager = new SubagentManager({
      adapters: this.adapters,
      quotaAggregator: this.quotaAggregator,
      memoryManager: this.memoryManager,
      worktreeManager: this.worktreeManager,
      defaultCwd: this.workspaceRoot,
      getQuestionMode: () => this.activeConversation.unattended
        ? 'unattended' : this.activeConversation.followUp ? 'waiting' : 'interactive',
      onDeferredQuestion: question => this.saveQuestion(question),
      clusterExecutor: this.clusterManager,
      callToolForRemoteAgent: (tool, args, runId) => this.controlBridge.callForRemoteAgent(tool, args, runId),
      getPolicy: () => this.orchestratorPolicy,
      getPresets: () => this.presets,
      getUsageCapPolicy: () => this.usageCapPolicy,
      getOrchestratorTarget: () => ({
        provider: this.orchestratorConfig.provider,
        model: this.orchestratorConfig.model,
      }),
      onStreamDelta: (delta) => {
        this.handleStreamDelta(delta);
      },
      onSubagentQuestion: (question, wokeWaiter) => {
        if (this.subagentManager.getPendingUserQuestions().length) return;
        if (!wokeWaiter && this.activeOrchestratorRunId && !this.startingTurn) {
          void this.steerActiveOrchestratorForQuestion(question);
          return;
        }
        void this.scheduleSubagentQuestionTriage();
      },
      onSubagentTerminal: (finishedRun) => {
        this.handleSubagentTerminalEvent(finishedRun);
        this.onProviderIdle(finishedRun.provider);
      },
      onBeforeChildSpawn: (parentRunId) => {
        if (
          parentRunId === this.activeOrchestratorRunId &&
          this.activeOrchestratorSegment?.closed
        ) {
          const parent = this.subagentManager.getRun(parentRunId);
          if (parent) {
            this.openNextOrchestratorMessage(parent);
            this.pushState();
          }
        }
      },
      onSubagentQuotaBlocked: ({ reason }) => {
        this.armQuotaRecovery(reason);
      },
      onNotice: (message) => {
        this.toast('info', message);
      },
      getMcpBridgeInfo: () =>
        this.bridgeConnection
          ? {
              scriptPath: mcpScriptPath,
              controlUrl: this.bridgeConnection.url,
              controlToken: this.bridgeConnection.token,
            }
          : undefined,
    });

    this.runStore = new RunStore(path.join(path.dirname(this.getHandoffFilePath()), 'runs'), () =>
      this.subagentManager.getRuns()
        .filter((run) => run.role !== 'Orchestrator')
        .map((run) => ({
          run,
          reported: this.subagentManager.isRunReported(run.id),
          hosted: this.hostedRunIds.has(run.id),
        })));

    this.controlBridge = new ControlBridgeServer({
      quotaAggregator: this.quotaAggregator,
      subagentManager: this.subagentManager,
      memoryManager: this.memoryManager,
      getPolicy: () => this.orchestratorPolicy,
      getPresets: () => this.presets,
      onMemoryChanged: () => {
        void this.reloadMemoryEntries();
      },
      onNoSubagentModelsAvailable: (reason) => {
        this.armQuotaRecovery(reason);
      },
    });

    this.orchestratorConfig = preferences.orchestratorConfig ?? {
      provider: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'read-only',
    };

    this.quotaAggregator.onUpdate((state) => {
      this.syncOrchestratorModelFallback();
      this.checkActiveOrchestratorReserve(state);
      this.checkQuotaRecoveryWake(state);
      this.pushState();
    });
    this.subagentManager.onChange(() => {
      this.syncActiveOrchestratorMessage();
      this.syncClusterWorkerWatchers();
      this.runStore.schedule();
      this.pushState();
    });
  }

  async initialize(): Promise<void> {
    await this.loadPersistedLmStudioConfig();
    await Promise.all([
      this.memoryManager.ensureInitialized(),
      this.quotaAggregator.initialize(),
      this.cliUpdateManager.initialize(),
      this.vexilUpdater.initialize(),
    ]);
    this.bridgeConnection = await this.controlBridge.start();
    if (process.env.VEXIL_DISABLE_NETWORK !== '1' && !process.env.VITEST) {
      void this.clusterManager.start().catch((err) => {
        console.warn('[vexil] ClusterManager failed to start:', err);
      });
    }

    this.conversationList = await this.conversationStore.list();
    const latestMeta = this.conversationList[0];
    if (latestMeta) {
      const loaded = await this.conversationStore.load(latestMeta.id);
      if (loaded) {
        this.activeConversation = loaded;
      }
    }

    await Promise.all([this.quotaAggregator.refreshAll(), this.reloadMemoryEntries()]);
    this.initialQuotaSyncDone = true;
    this.syncOrchestratorModelFallback();
    this.pushState();
    this.cliUpdateManager.startScheduler();
    this.vexilUpdater.startScheduler();
    void this.refreshUsageResets();

    this.pollTimer = setInterval(() => {
      this.runStore.schedule();
      void this.refreshUsageResets();
      let allowProbe = false;
      if (this.pendingQuotaRecovery?.earliestResetIso) {
        const resetMs = Date.parse(this.pendingQuotaRecovery.earliestResetIso);
        if (
          !Number.isNaN(resetMs) &&
          Date.now() >= resetMs &&
          this.pendingQuotaRecovery.probedAfterResetIso !== this.pendingQuotaRecovery.earliestResetIso
        ) {
          this.pendingQuotaRecovery.probedAfterResetIso = this.pendingQuotaRecovery.earliestResetIso;
          allowProbe = true;
        }
      }
      void this.quotaAggregator.refreshAll({ allowProbe });
    }, Math.max(15, this.options.usagePollIntervalSeconds) * 1000);

    await this.restoreSubagents();
  }

  isWaitingForQuotaRecovery(): boolean {
    return Boolean(
      this.pendingQuotaRecovery &&
        this.pendingQuotaRecovery.conversationId === this.activeConversation.meta.id &&
        !this.manualStopRequested,
    );
  }

  private getHandoffFilePath(): string {
    return path.join(
      this.options.storageDir,
      'helpers',
      workspaceHash(this.workspaceRoot),
      'handoff-resume.json',
    );
  }

  async prepareForHotUpdateHandoff(): Promise<{
    workspace: string;
    activeSubagents: number;
    orchestratorBusy: boolean;
    queuedMessages: number;
  }> {
    this.manualStopRequested = true;
    this.handingOver = true;
    const unreportedRunIds = [...this.pendingWakeSubagentIds];
    this.clearPendingSubagentWake();

    const activeOrchRun = this.activeOrchestratorRunId
      ? this.subagentManager.getRun(this.activeOrchestratorRunId)
      : undefined;
    if (activeOrchRun?.sessionId) {
      this.activeConversation.orchestratorSessionByProvider[activeOrchRun.provider] =
        activeOrchRun.sessionId;
    }

    const liveSubagents = this.getLiveSubagents();

    const waitingForQuota = Boolean(
      this.pendingQuotaRecovery &&
        this.pendingQuotaRecovery.conversationId === this.activeConversation.meta.id,
    );
    const quotaReason = this.pendingQuotaRecovery?.reason;

    const handoffPayload: HotUpdateHandoffState = {
      version: 1,
      createdAt: new Date().toISOString(),
      workspaceRoot: this.workspaceRoot,
      conversationId: this.activeConversation.meta.id,
      orchestrator:
        this.startingTurn || Boolean(activeOrchRun)
          ? {
              wasBusy: true,
              provider: activeOrchRun?.provider ?? this.orchestratorConfig.provider,
              model: activeOrchRun?.model ?? this.orchestratorConfig.model,
              effort: activeOrchRun?.effort ?? this.orchestratorConfig.effort,
              permissionMode:
                activeOrchRun?.permissionMode ?? this.orchestratorConfig.permissionMode,
              sessionId:
                activeOrchRun?.sessionId ??
                this.activeConversation.orchestratorSessionByProvider[
                  activeOrchRun?.provider ?? this.orchestratorConfig.provider
                ],
              partialOutput: activeOrchRun?.outputText.slice(-3000) || undefined,
              originalPrompt: activeOrchRun?.prompt.slice(0, 2000) || undefined,
            }
          : { wasBusy: false },
      activeSubagents: liveSubagents.map((r) => ({ previousRunId: r.id })),
      unreportedRunIds,
      queuedMessages: [...this.queuedMessages],
      waitingForQuotaRecovery: waitingForQuota,
      quotaRecoveryReason: quotaReason,
    };

    if (activeOrchRun) {
      this.closeActiveOrchestratorMessage(activeOrchRun);
    }
    await this.persistActiveConversation();

    const handoffPath = this.getHandoffFilePath();
    await fs.mkdir(path.dirname(handoffPath), { recursive: true, mode: 0o700 });
    await atomicWriteFile(handoffPath, JSON.stringify(handoffPayload, null, 2), { mode: 0o600 });

    // From here on, stopping the agents must not look like the end of their runs, neither on disk nor to
    // the PC that started them.
    await this.runStore.close();
    for (const watcher of this.clusterWorkerListeners.values()) watcher.terminalEmitted = true;
    this.clusterWorkerListeners.clear();

    // Stop live child processes cleanly while keeping all Git worktrees and handoff-resume.json intact
    await this.subagentManager.disposeAll();
    this.activeOrchestratorRunId = undefined;

    return {
      workspace: this.workspaceRoot,
      activeSubagents: handoffPayload.activeSubagents.length,
      orchestratorBusy: handoffPayload.orchestrator.wasBusy,
      queuedMessages: handoffPayload.queuedMessages.length,
    };
  }

  /** Brings back the runs of the previous helper and continues those that were active. */
  private async restoreSubagents(): Promise<void> {
    const handoff = await this.readHandoff();
    const stored = await this.runStore.load();
    const known = new Set(stored.map(({ run }) => run.id));
    for (const saved of handoff?.activeSubagents ?? []) {
      // Versions up to 0.1.38 kept active runs only here, including those started by other PCs.
      if (known.has(saved.previousRunId) || !saved.role) continue;
      if (saved.conversationId && !this.conversationList.some((c) => c.id === saved.conversationId)) continue;
      stored.push({ run: runFromOldHandoff(saved, handoff!.createdAt), reported: false, hosted: false, savedAt: handoff!.createdAt });
    }

    const active: SubagentRun[] = [];
    for (const { run, hosted, savedAt } of stored) {
      if (hosted) this.hostedRunIds.add(run.id);
      if (run.finishedAt) continue;
      if (!hosted && (handoff || Date.now() - Date.parse(savedAt) < CRASH_RESUME_MS)) {
        active.push(run);
        continue;
      }
      run.status = hosted ? 'cancelled' : 'failed';
      run.error = hosted ? undefined : 'Interrupted because Vexil stopped. Its folder and files are kept.';
      run.latestStep = hosted ? 'Waiting for the other PC to continue' : 'Interrupted';
      run.finishedAt = savedAt;
    }
    await this.subagentManager.restoreRuns(stored);

    const resumed: SubagentRun[] = [];
    const failed: SubagentRun[] = [];
    await Promise.all(active.map(async (run) => {
      try {
        await this.subagentManager.resumeRun(run);
        resumed.push(run);
      } catch (err) {
        failed.push(run);
        this.subagentManager.markRunReported(run.id);
        console.warn(`[vexil-handoff] Could not resume subagent ${run.role}:`, err);
      }
    }));

    if (handoff) {
      await this.resumeOrchestrator(handoff, resumed, failed);
      return;
    }
    if (active.length > 0) {
      this.toast(
        failed.length ? 'warning' : 'info',
        `Vexil stopped unexpectedly. Continuing ${resumed.length} of ${active.length} subagent(s).`,
      );
      for (const run of failed) this.handleInterruptedRun(run);
    }
    this.pushState();
  }

  private handleInterruptedRun(run: SubagentRun): void {
    this.subagentManager.unmarkRunReported(run.id);
    this.handleSubagentTerminalEvent(run);
  }

  private async readHandoff(): Promise<HotUpdateHandoffState | undefined> {
    try {
      const handoff = JSON.parse(await fs.readFile(this.getHandoffFilePath(), 'utf8')) as HotUpdateHandoffState;
      const ageMs = Date.now() - Date.parse(handoff.createdAt);
      return handoff.version === 1 && ageMs < HANDOFF_MAX_AGE_MS ? handoff : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[vexil-handoff] Cannot read checkpoint:', error);
      }
      return undefined;
    }
  }

  private async resumeOrchestrator(
    handoff: HotUpdateHandoffState,
    resumedRuns: SubagentRun[],
    failed: SubagentRun[],
  ): Promise<void> {
    const handoffPath = this.getHandoffFilePath();
    this.manualStopRequested = false;

    if (handoff.conversationId && handoff.conversationId !== this.activeConversation.meta.id) {
      const loaded = await this.conversationStore.load(handoff.conversationId);
      if (loaded) {
        this.activeConversation = loaded;
      }
    }

    if (Array.isArray(handoff.queuedMessages) && handoff.queuedMessages.length > 0) {
      this.queuedMessages = [...handoff.queuedMessages];
    }

    const currentFailures = failed.filter(
      worker => !worker.conversationId || worker.conversationId === this.activeConversation.meta.id,
    );
    const restartOrchestrator = handoff.orchestrator.wasBusy ||
      (currentFailures.length > 0 && !handoff.waitingForQuotaRecovery);
    const recoveryPath = handoffPath + '.recovery-' + crypto.randomUUID();
    if (failed.length) {
      await fs.copyFile(handoffPath, recoveryPath);
      this.toast('warning', `Could not restart ${failed.length} worker(s). Checkpoint saved at ${recoveryPath}`);
    }
    // Kept while the orchestrator catches up, so a helper stopped again during the update loses nothing.
    if (!restartOrchestrator) await fs.rm(handoffPath, { force: true });

    for (const id of handoff.unreportedRunIds ?? []) {
      const run = this.subagentManager.getRun(id);
      if (run?.finishedAt) this.pendingWakeSubagentIds.add(id);
    }

    if (resumedRuns.length) {
      this.toast('info', `Vexil updated — resumed ${resumedRuns.length} subagent(s).`);
    }

    if (restartOrchestrator) {
      const orch = handoff.orchestrator;
      if (orch.sessionId && orch.provider) {
        this.activeConversation.orchestratorSessionByProvider[orch.provider] = orch.sessionId;
      }
      const resumedList =
        resumedRuns.length > 0
          ? `\n\nActive subagents resumed automatically in their preserved worktrees:\n${resumedRuns
              .map(
                (r) =>
                  `- ${r.role} (runId=${r.id}, ${r.provider}/${r.model}${
                    r.worktreePath ? `, worktree=${r.worktreePath}` : ''
                  })`,
              )
              .join('\n')}`
          : '';
      const orchResumePrompt = [
        '[VEXIL HOT-UPDATE RESUME]',
        'Vexil just updated to the latest version and handed this session back over to you. Your conversation history, shared memory, worktrees, and queues are intact.',
        orch.partialOutput
          ? `Your partial output right before the update:\n${orch.partialOutput}`
          : '',
        resumedList,
        'All run ids are unchanged. Finished subagents are still available, and you can continue them with `update_subagent`.',
        ...currentFailures.map(worker =>
          `Failed to restart ${worker.role} (runId=${worker.id}) in ${worker.worktreePath ?? worker.cwd}. Review the existing work and take over or reassign this task:\n${worker.prompt}\n${worker.outputText.slice(-3500)}`,
        ),
        resumedRuns.length > 0 && !failed.length
          ? 'The subagents above are already running again. Acknowledge briefly and yield cleanly (Vexil will ping you as each subagent stops) unless immediate coordination is needed.'
          : 'Continue seamlessly from where you left off before the update.',
      ]
        .filter(Boolean)
        .join('\n\n');

      const provider = orch.provider ?? this.orchestratorConfig.provider;
      const model = orch.model ?? this.orchestratorConfig.model;
      const effort = orch.effort ?? this.orchestratorConfig.effort;
      const permissionMode = orch.permissionMode ?? this.orchestratorConfig.permissionMode;

      void this.executeOrchestratorTurn({
        promptText: orchResumePrompt,
        provider,
        model,
        effort,
        permissionMode,
        recordUserMessage: false,
      }).then((outcome) => {
        // Another update may already have written a new checkpoint.
        if (this.handingOver) return;
        void fs.rm(handoffPath, { force: true }).catch(error => console.warn('[vexil-handoff] Cleanup failed:', error));
        if (!outcome.completed) this.toast('warning', 'Orchestrator did not finish its turn after the update.');
        this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
      });
      this.pushState();
      return;
    }

    if (handoff.waitingForQuotaRecovery) {
      this.armQuotaRecovery(
        handoff.quotaRecoveryReason ?? 'Restored quota-reset watcher after Vexil hot update.',
      );
    }

    this.pushState();
    if (this.pendingWakeSubagentIds.size > 0) {
      void this.flushSubagentEventWake();
    } else if (this.queuedMessages.length > 0) {
      this.sendNextQueuedMessage();
    }
  }

  health() {
    const agents = this.subagentManager.getRuns()
      .filter(run => ['queued', 'running', 'waiting_approval', 'waiting_for_quota'].includes(run.status))
      .map(({ id, role, status }) => ({ id, role, status }));
    const pending = this.subagentManager.getPendingApprovals().length +
      this.subagentManager.getPendingUserQuestions().length +
      this.subagentManager.getPendingSubagentQuestions().length;
    return {
      type: 'health' as const,
      workspace: this.workspaceRoot,
      pid: process.pid,
      agents,
      pending,
      queued: this.queuedMessages.length,
      busy: Boolean(this.startingTurn || this.activeOrchestratorRunId || agents.length || pending || this.queuedMessages.length),
    };
  }

  async handleWebviewMessage(msg: WebviewToHostMessage, reply = this.publish): Promise<void> {
    try {
      if (this.startingTurn && ['new_conversation', 'clear_chat', 'select_conversation',
        'delete_conversation', 'stop_orchestrator'].includes(msg.type)) {
        this.toast('warning', 'The turn is starting. Retry in a moment.');
        return;
      }
      switch (msg.type) {
        case 'ready':
          this.sendSnapshot(reply);
          return;

        case 'provider_account': {
          if (this.isCliProviderBusy(msg.provider)) {
            this.toast('warning', 'Wait for active runs on this provider to finish before changing accounts.');
            return;
          }
          await updateProviderAccounts(msg);
          if (msg.action === 'login') {
            await this.adapters[msg.provider].prepareForCliUpdate?.();
            const cli = this.quotaAggregator.getState().quotas[msg.provider].cliPath;
            await openAccountLogin(msg, cli || this.options.cliPaths[msg.provider]);
            this.toast('info', 'Finish sign-in on the helper machine, then refresh this provider.');
          } else {
            await this.quotaAggregator.refreshProvider(msg.provider, { allowProbe: false });
          }
          return;
        }

        case 'check_colab_model':
        case 'set_colab_session': {
          const operation = msg.type === 'check_colab_model'
            ? this.colabAdapter.checkModel(msg.model)
            : this.colabAdapter.connect(msg.session);
          await Promise.all([operation, this.quotaAggregator.refreshProvider('colab')]);
          await this.quotaAggregator.refreshProvider('colab');
          return;
        }

        case 'refresh_usage':
          if (msg.provider === 'colab') {
            const { snapshot } = await this.colabAdapter.discover();
            if (snapshot.accountLabel) await this.colabAdapter.connect(snapshot.accountLabel);
          }
          if (msg.provider) {
            await this.quotaAggregator.refreshProvider(msg.provider, {
              allowProbe: msg.allowProbe,
            });
          } else {
            await this.quotaAggregator.refreshAll({ allowProbe: msg.allowProbe });
          }
          return;

        case 'set_usage_display_mode':
          this.usageDisplayMode = msg.mode;
          this.pushState();
          return;

        case 'update_orchestrator_config': {
          const normalizedEffort = this.normalizeOrchestratorEffort(
            msg.provider,
            msg.model,
            msg.effort,
          );
          this.orchestratorConfig = {
            provider: msg.provider,
            model: msg.model,
            effort: normalizedEffort,
            permissionMode: msg.permissionMode,
          };
          this.publish({ type: 'preference', key: ORCH_CONFIG_STORAGE_KEY, value: this.orchestratorConfig });
          this.pushState();
          return;
        }

        case 'update_orchestrator_policy':
          this.orchestratorPolicy = msg.policy;
          this.publish({ type: 'preference', key: ORCH_POLICY_STORAGE_KEY, value: this.orchestratorPolicy });
          this.pushState();
          this.toast('info', 'Updated agent settings.');
          return;

        case 'update_usage_cap_policy':
          this.usageCapPolicy = msg.policy;
          this.publish({ type: 'preference', key: USAGE_CAP_POLICY_STORAGE_KEY, value: this.usageCapPolicy });
          this.pushState();
          this.toast('info', 'Updated usage cap handling preference.');
          return;

        case 'update_lmstudio_config': {
          const prevEnabled = this.lmStudioAdapter.getConfig().enabled;
          this.lmStudioAdapter.setConfig(msg.config);
          const nextCfg = this.lmStudioAdapter.getConfig();
          if (nextCfg.enabled && !prevEnabled && !this.orchestratorPolicy.allowedProviders.includes('lmstudio')) {
            this.orchestratorPolicy = {
              ...this.orchestratorPolicy,
              allowedProviders: [...this.orchestratorPolicy.allowedProviders, 'lmstudio'],
            };
            this.publish({ type: 'preference', key: ORCH_POLICY_STORAGE_KEY, value: this.orchestratorPolicy });
          }
          await this.persistLmStudioConfig(nextCfg);
          await this.quotaAggregator.refreshProvider('lmstudio', { allowProbe: false });
          this.pushState();
          this.toast(
            'info',
            nextCfg.enabled
              ? `LM Studio configured (${nextCfg.baseUrl}).`
              : 'LM Studio integration disabled.',
          );
          return;
        }

        case 'lmstudio_load_model': {
          this.toast('info', `Loading LM Studio model "${msg.modelId}" (unloading other models first)…`);
          const { catalog } = await this.lmStudioAdapter.loadAndSelectModel(msg.modelId);
          this.lmStudioCatalog = catalog;
          const nextCfg = this.lmStudioAdapter.getConfig();
          if (!this.orchestratorPolicy.allowedProviders.includes('lmstudio')) {
            this.orchestratorPolicy = {
              ...this.orchestratorPolicy,
              allowedProviders: [...this.orchestratorPolicy.allowedProviders, 'lmstudio'],
            };
            this.publish({ type: 'preference', key: ORCH_POLICY_STORAGE_KEY, value: this.orchestratorPolicy });
          }
          await this.persistLmStudioConfig(nextCfg);
          await this.quotaAggregator.refreshProvider('lmstudio', { allowProbe: false });
          this.pushState();
          this.toast('info', `LM Studio model "${msg.modelId}" is active and ready.`);
          return;
        }

        case 'update_cli_update_config':
          await this.cliUpdateManager.setConfig(msg.config);
          this.publish({
            type: 'preference',
            key: CLI_UPDATE_CONFIG_STORAGE_KEY,
            value: this.cliUpdateManager.getConfig(),
          });
          this.pushState();
          this.toast(
            'info',
            msg.config.autoUpdateEnabled
              ? `CLI auto-updates enabled (checking every ${msg.config.checkIntervalMinutes} min when idle).`
              : 'CLI auto-updates paused (manual checks still available).',
          );
          return;

        case 'update_vexil_update_config':
          await this.vexilUpdater.updateConfig({
            mode: msg.mode,
            repo: msg.repo,
            checkIntervalMinutes: msg.checkIntervalMinutes,
          });
          this.pushState();
          return;

        case 'check_vexil_update':
          void this.vexilUpdater.checkForUpdate({ allowAutoInstall: false });
          return;

        case 'install_vexil_update':
          void this.vexilUpdater.downloadAndInstall(msg.strategy ?? 'handoff');
          return;

        case 'dismiss_vexil_update':
          await this.vexilUpdater.dismissVersion(msg.version);
          return;

        case 'check_cli_updates': {
          if (msg.provider) {
            const res = await this.cliUpdateManager.checkAndUpdateProvider(msg.provider, {
              force: true,
            });
            const name = PROVIDER_DISPLAY_NAMES[msg.provider];
            if (res.state === 'up_to_date') {
              this.toast('info', `${name} CLI is up to date${res.currentVersion ? ` (${res.currentVersion})` : ''}.`);
            } else if (res.state === 'deferred_busy') {
              this.toast('info', `${name} CLI update deferred until active runs finish.`);
            } else if (res.state === 'error') {
              this.toast('warning', `${name} CLI update failed: ${res.message ?? 'unknown error'}`);
            }
          } else {
            this.toast('info', 'Checking Codex, Claude Code, and Antigravity CLIs for updates…');
            const results = await this.cliUpdateManager.checkAllNow();
            const updated = Object.values(results).filter((r) => r.state === 'updated');
            const deferred = Object.values(results).filter((r) => r.state === 'deferred_busy');
            if (updated.length === 0 && deferred.length === 0) {
              this.toast('info', 'All installed CLIs are up to date.');
            } else if (deferred.length > 0) {
              this.toast(
                'info',
                `Deferred CLI updates for busy providers: ${deferred.map((d) => PROVIDER_DISPLAY_NAMES[d.provider]).join(', ')}.`,
              );
            }
          }
          return;
        }

        case 'set_show_hidden_models':
          this.showHiddenModels = msg.showHidden;
          this.publish({ type: 'preference', key: SHOW_HIDDEN_MODELS_KEY, value: this.showHiddenModels });
          this.pushState();
          return;

        case 'send_chat':
          await this.handleSendChat(msg);
          return;

        case 'steer_orchestrator':
          await this.handleSteerOrchestrator(msg);
          return;

        case 'show_earlier_messages':
          this.shownMessages = {
            conversationId: this.activeConversation.meta.id,
            count: this.shownMessageCount() + SNAPSHOT_MESSAGES,
          };
          this.pushState();
          return;

        case 'remove_queued_message':
          this.queuedMessages = this.queuedMessages.filter((q) => q.id !== msg.id);
          this.pushState();
          return;

        case 'clear_queued_messages':
          this.queuedMessages = [];
          this.pushState();
          return;

        case 'run_queued_now': {
          const idx = this.queuedMessages.findIndex((q) => q.id === msg.id);
          if (idx < 0) return;
          const [picked] = this.queuedMessages.splice(idx, 1);
          this.pushState();
          if (!picked) return;
          if (this.activeOrchestratorRunId) {
            await this.handleSteerOrchestrator({
              type: 'steer_orchestrator',
              text: picked.text,
              attachments: picked.attachments,
            });
          } else {
            await this.handleSendChat({
              type: 'send_chat',
              text: picked.text,
              provider: picked.provider,
              model: picked.model,
              effort: picked.effort,
              permissionMode: picked.permissionMode,
              attachments: picked.attachments,
            });
          }
          return;
        }

        case 'stop_orchestrator':
          this.manualStopRequested = true;
          this.pendingForcedSwitch = undefined;
          this.pendingQuotaRecovery = undefined;
          this.clearPendingSubagentWake();
          if (this.cleanStopState?.active) {
            this.cleanStopAborted = true;
            this.cleanStopState = undefined;
            const liveChildren = this.getLiveSubagents();
            await Promise.all(liveChildren.map((c) => this.subagentManager.cancelSubagent(c.id)));
          }
          if (this.activeOrchestratorRunId) {
            await this.subagentManager.cancelSubagent(this.activeOrchestratorRunId);
            this.activeOrchestratorRunId = undefined;
          }
          this.pushState();
          return;

        case 'clean_stop_session':
          void this.handleCleanStopSession(msg);
          return;

        case 'force_switch_orchestrator':
          await this.handleForceSwitchOrchestrator(msg);
          return;

        case 'clear_chat':
        case 'new_conversation':
          await this.startNewConversation();
          return;

        case 'select_conversation':
          await this.selectConversation(msg.conversationId);
          return;

        case 'rename_conversation': {
          const updated = await this.conversationStore.rename(msg.conversationId, msg.title);
          if (updated && updated.meta.id === this.activeConversation.meta.id) {
            this.activeConversation.meta.title = updated.meta.title;
          }
          this.conversationList = await this.conversationStore.list();
          this.pushState();
          return;
        }

        case 'delete_conversation':
          await this.deleteConversation(msg.conversationId);
          return;

        case 'spawn_subagent': {
          const latestMsgId =
            this.activeConversation.messages[this.activeConversation.messages.length - 1]?.id;
          await this.subagentManager.spawnSubagent({
            ...msg.request,
            conversationId: msg.request.conversationId ?? this.activeConversation.meta.id,
            turnMessageId: msg.request.turnMessageId ?? latestMsgId,
          });
          this.toast('info', `Spawned ${msg.request.role} (${msg.request.provider}/${msg.request.model})`);
          return;
        }

        case 'fanout_subagents': {
          const latestMsgId =
            this.activeConversation.messages[this.activeConversation.messages.length - 1]?.id;
          const results = await Promise.allSettled(
            msg.requests.map((req) =>
              this.subagentManager.spawnSubagent({
                ...req,
                conversationId: req.conversationId ?? this.activeConversation.meta.id,
                turnMessageId: req.turnMessageId ?? latestMsgId,
              }),
            ),
          );
          const okCount = results.filter((r) => r.status === 'fulfilled').length;
          const failMsgs = results
            .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
            .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
          if (okCount > 0) {
            this.toast('info', `Dispatched ${okCount} parallel subagent(s).`);
          }
          if (failMsgs.length > 0) {
            this.toast('warning', `Some subagents failed to start: ${failMsgs.join(' | ')}`);
          }
          return;
        }

        case 'update_subagent': {
          const rec = await this.subagentManager.updateSubagent({
            runId: msg.runId,
            message: msg.message,
            mode: msg.mode,
            source: 'user',
            newProvider: msg.newProvider,
            newModel: msg.newModel,
            newEffort: msg.newEffort,
            attachments: msg.attachments,
          });
          if (rec.status === 'failed') {
            this.toast('error', `Update failed: ${rec.error ?? 'unknown error'}`);
          } else {
            this.toast('info', `Update forwarded (${rec.status.replace(/_/g, ' ')})`);
          }
          return;
        }

        case 'broadcast_update': {
          const recs = await this.subagentManager.broadcastUpdate({
            runIds: msg.runIds,
            message: msg.message,
            mode: msg.mode,
            source: 'broadcast',
          });
          this.toast('info', `Broadcast update sent to ${recs.length} running subagent(s).`);
          return;
        }

        case 'cancel_subagent':
          if (msg.runId === this.activeOrchestratorRunId) this.manualStopRequested = true;
          await this.subagentManager.cancelSubagent(msg.runId);
          return;

        case 'respond_approval':
          await this.subagentManager.respondApproval(msg.approvalId, msg.approved);
          return;

        case 'set_unattended':
          this.activeConversation.unattended = msg.enabled;
          if (msg.enabled) {
            const followUp = this.activeConversation.followUp;
            delete this.activeConversation.followUp;
            if (followUp) this.saveQuestion(followUp);
            this.subagentManager.deferPendingQuestions();
            if (followUp) this.drainAfterOrchestratorTurn(this.activeConversation.meta.id);
          }
          await this.persistActiveConversation();
          this.pushState();
          return;

        case 'answer_user_question':
          if (!this.subagentManager.answerUserQuestion(msg.questionId, msg.answers)) {
            await this.answerStoredQuestion(msg);
          }
          return;

        case 'open_worktree_diff':
          await this.handleOpenWorktreeDiff(msg.runId, reply);
          return;

        case 'apply_worktree': {
          const res = await this.subagentManager.applyWorktreeForRun(
            msg.runId,
            msg.destination ?? 'local',
          );
          const loc =
            res.destination === 'remote' && res.hostname
              ? `on ${res.hostname}`
              : res.hostname
                ? `from ${res.hostname} to local workspace`
                : 'to workspace';
          this.toast(
            'info',
            res.appliedFiles.length > 0
              ? `Applied ${res.appliedFiles.length} file(s) ${loc}.`
              : 'No file changes in worktree to apply.',
          );
          return;
        }

        case 'update_cluster_config': {
          await this.clusterManager.updateConfig(msg.config);
          this.pushState();
          this.toast('info', 'Updated multi-PC cluster configuration.');
          return;
        }

        case 'refresh_cluster_nodes': {
          await this.clusterManager.refreshNodes();
          this.pushState();
          return;
        }

        case 'save_preset': {
          const idx = this.presets.findIndex((p) => p.id === msg.preset.id);
          if (idx >= 0) {
            this.presets[idx] = msg.preset;
          } else {
            this.presets.push(msg.preset);
          }
          this.publish({ type: 'preference', key: PRESETS_STORAGE_KEY, value: this.presets });
          this.pushState();
          return;
        }

        case 'delete_preset':
          this.presets = this.presets.filter((p) => p.id !== msg.presetId);
          this.publish({ type: 'preference', key: PRESETS_STORAGE_KEY, value: this.presets });
          this.pushState();
          return;

        case 'memory_refresh':
          this.memoryEntries = await this.memoryManager.listEntries({
            query: msg.query,
            scope: msg.scope,
          });
          this.pushState();
          return;

        case 'memory_write':
          await this.memoryManager.writeEntry(msg.input);
          await this.reloadMemoryEntries();
          this.toast('info', `Saved memory note "${msg.input.title}".`);
          return;

        case 'memory_import_existing': {
          const imported = await this.memoryManager.importExistingContextFiles(this.workspaceRoot);
          await this.reloadMemoryEntries();
          this.toast(
            'info',
            imported.length > 0
              ? `Imported ${imported.length} file(s) into combined memory.`
              : 'No CLAUDE.md, AGENTS.md, or GEMINI.md files found to import.',
          );
          return;
        }

        case 'preview_workspace_image':
          reply({
            type: 'workspace_image',
            requestId: msg.requestId,
            dataUrl: await workspaceImageData(this.workspaceRoot, msg.path),
          });
          return;

        case 'search_workspace_files': {
          const files = await this.getCachedWorkspaceFiles();
          const scored = filterAndRankWorkspaceFiles(files, msg.query, 20);
          reply({
            type: 'workspace_file_suggestions',
            requestId: msg.requestId,
            items: scored,
          });
          return;
        }

        case 'attach_by_path': {
          const att = await this.buildSessionAttachmentFromPath(msg.path);
          reply({
            type: 'attachments_added',
            target: msg.target,
            attachments: [att],
          });
          return;
        }

        case 'save_pasted_image': {
          const att = await this.saveSessionPastedImage(msg);
          if (att) {
            reply({
              type: 'attachments_added',
              target: msg.target,
              attachments: [att],
            });
          }
          return;
        }

      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.toast('error', message);
    }
  }

  private async getCachedWorkspaceFiles(): Promise<WorkspaceFileItem[]> {
    const now = Date.now();
    if (
      this.cachedRemoteWorkspaceFiles &&
      now - this.cachedRemoteWorkspaceFiles.fetchedAt <= 20_000
    ) {
      return this.cachedRemoteWorkspaceFiles.files;
    }
    const files = await collectWorkspaceFiles([
      { name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot },
    ]);
    this.cachedRemoteWorkspaceFiles = { fetchedAt: Date.now(), files };
    return files;
  }

  private async buildSessionAttachmentFromPath(rawPath: string): Promise<AttachmentRef> {
    const abs = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(this.workspaceRoot, rawPath);
    const ext = path.extname(abs).toLowerCase();
    const isImage = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']).has(ext);
    const { insideWorkspace, label } = resolveWorkspaceAttachment(abs, [
      { name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot },
    ]);
    const mimeType = isImage
      ? ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png'
      : undefined;
    let sizeBytes: number | undefined;
    let previewDataUrl: string | undefined;
    try {
      const stat = await fs.stat(abs);
      sizeBytes = stat.size;
      if (isImage && stat.size <= 250_000) {
        const buf = await fs.readFile(abs);
        previewDataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      }
    } catch {
      // Ignore stat errors.
    }
    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: isImage ? 'image' : insideWorkspace ? 'workspace_file' : 'external_file',
      label,
      path: abs,
      mimeType,
      previewDataUrl,
      sizeBytes,
    };
  }

  private async saveSessionPastedImage(
    msg: Extract<WebviewToHostMessage, { type: 'save_pasted_image' }>,
  ): Promise<AttachmentRef | undefined> {
    const match = /^data:([^;]+);base64,(.+)$/.exec(msg.dataUrl);
    if (!match || !match[2]) {
      this.toast('error', 'Invalid pasted image payload.');
      return undefined;
    }
    const mimeType = msg.mimeType || match[1] || 'image/png';
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('webp')
        ? 'webp'
        : mimeType.includes('gif')
          ? 'gif'
          : 'png';
    const attachmentsDir = path.join(this.options.storageDir, 'attachments');
    await fs.mkdir(attachmentsDir, { recursive: true });
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19)}-${crypto.randomBytes(4).toString('hex')}`;
    const cleanedName = msg.filename?.replace(/[^a-zA-Z0-9._-]/g, '_').trim();
    const rawStem = cleanedName
      ? path.basename(cleanedName, path.extname(cleanedName)) || 'image'
      : 'screenshot';
    const isGeneric = /^(image|blob|paste|pasted|clipboard|screenshot)$/i.test(rawStem);
    const uniqueFileName = `${rawStem}-${stamp}.${ext}`;
    const label = cleanedName && !isGeneric ? cleanedName : uniqueFileName;
    const fullPath = path.join(attachmentsDir, uniqueFileName);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(fullPath, buffer);
    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'image',
      label,
      path: fullPath,
      mimeType,
      previewDataUrl: msg.dataUrl.length <= 350_000 ? msg.dataUrl : undefined,
      sizeBytes: buffer.length,
    };
  }

  async readFileForRemote(rawPath: string): Promise<{ path: string; content: string; truncated: boolean }> {
    const resolved = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(this.workspaceRoot, rawPath);
    const allowedRoots = [
      path.resolve(this.workspaceRoot),
      path.resolve(this.workspaceRoot, this.options.memoryDir),
      path.resolve(this.options.storageDir, 'attachments'),
    ];
    if (this.options.enableGlobalMemory) {
      const globalMem = this.memoryManager.getGlobalDir();
      if (globalMem) allowedRoots.push(path.resolve(globalMem));
    }
    const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const normTarget = norm(resolved);
    const allowed = allowedRoots.some((root) => {
      const nr = norm(root);
      return normTarget === nr || normTarget.startsWith(nr + path.sep);
    });
    if (!allowed) {
      throw new Error('Access denied: path is outside the remote workspace and memory directories.');
    }
    const maxBytes = 512 * 1024;
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) throw new Error('Target is not a file.');
    const handle = await fs.open(resolved, 'r');
    try {
      const toRead = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(toRead);
      await handle.read(buf, 0, toRead, 0);
      return {
        path: resolved,
        content: buf.toString('utf8'),
        truncated: stat.size > maxBytes,
      };
    } finally {
      await handle.close();
    }
  }

  private async handleSteerOrchestrator(
    msg: Extract<WebviewToHostMessage, { type: 'steer_orchestrator' }>,
  ): Promise<void> {
    let text = msg.text.trimEnd();
    let attachments = msg.attachments;

    if (msg.queuedMessageId) {
      const idx = this.queuedMessages.findIndex((q) => q.id === msg.queuedMessageId);
      if (idx >= 0) {
        const [removed] = this.queuedMessages.splice(idx, 1);
        if (removed) {
          if (!text) text = removed.text;
          if (!attachments || attachments.length === 0) attachments = removed.attachments;
        }
      }
    }

    const promptText =
      text ||
      (attachments && attachments.length > 0
        ? 'Please inspect the newly attached file(s) / image(s).'
        : '');
    if (!promptText) {
      this.pushState();
      return;
    }

    // If the orchestrator finished right before the user clicked Steer, send as a normal message
    if (!this.activeOrchestratorRunId) {
      if (this.startingTurn) {
        const rejectedMsg: ChatMessage = {
          id: `msg-${crypto.randomBytes(4).toString('hex')}`,
          role: 'user',
          content: promptText,
          attachments: attachments && attachments.length > 0 ? attachments : undefined,
          isSteer: true,
          steerStatus: 'rejected',
          steerError: 'Orchestrator turn is still starting; retry steering once it is running.',
          createdAt: new Date().toISOString(),
        };
        this.activeConversation.messages.push(rejectedMsg);
        await this.persistActiveConversation();
        this.pushState();
        this.toast('error', `Steer rejected: ${rejectedMsg.steerError}`);
        return;
      }
      await this.handleSendChat({
        type: 'send_chat',
        text: promptText,
        provider: this.orchestratorConfig.provider,
        model: this.orchestratorConfig.model,
        effort: this.orchestratorConfig.effort,
        permissionMode: this.orchestratorConfig.permissionMode,
        attachments,
      });
      return;
    }

    const closedPrev = this.closeActiveOrchestratorMessage();
    const steerUserMsg: ChatMessage = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'user',
      content: promptText,
      attachments: attachments && attachments.length > 0 ? attachments : undefined,
      isSteer: true,
      steerStatus: 'pending',
      createdAt: new Date().toISOString(),
    };

    if (closedPrev) {
      this.activeConversation.messages.push(steerUserMsg);
    } else {
      const activeIdx = this.activeOrchestratorMsgId
        ? this.activeConversation.messages.findIndex((m) => m.id === this.activeOrchestratorMsgId)
        : -1;
      if (activeIdx >= 0) {
        this.activeConversation.messages.splice(activeIdx, 0, steerUserMsg);
      } else {
        this.activeConversation.messages.push(steerUserMsg);
      }
    }
    await this.persistActiveConversation();
    this.pushState();

    try {
      const rec = await this.subagentManager.updateSubagent({
        runId: this.activeOrchestratorRunId,
        message: promptText,
        mode: 'steer',
        source: 'user',
        attachments,
      });
      if (rec.status === 'failed') {
        steerUserMsg.steerStatus = 'rejected';
        steerUserMsg.steerError = rec.error || 'The orchestrator could not accept the live steer.';
        await this.persistActiveConversation();
        this.pushState();
        this.toast('error', `Steer rejected: ${steerUserMsg.steerError}`);
      } else {
        steerUserMsg.steerStatus = 'accepted';
        steerUserMsg.steerDelivery = rec.status;
        await this.persistActiveConversation();
        this.pushState();
        this.toast('info', `Steer accepted (${rec.status.replace(/_/g, ' ')})`);
      }
    } catch (err: unknown) {
      steerUserMsg.steerStatus = 'rejected';
      steerUserMsg.steerError = err instanceof Error ? err.message : String(err);
      await this.persistActiveConversation();
      this.pushState();
      this.toast('error', `Steer rejected: ${steerUserMsg.steerError}`);
    }
  }

  private normalizeOrchestratorEffort(
    provider: ProviderId,
    model: string,
    requested: EffortLevel,
  ): EffortLevel {
    if (provider === 'antigravity' && isAgyNoEffortModel(model)) {
      return 'default';
    }
    const modelDesc = this.quotaAggregator
      .getState()
      .models.find((m) => m.provider === provider && m.id === model);
    return modelDesc ? resolveValidEffort(modelDesc, requested) : requested;
  }

  private async handleForceSwitchOrchestrator(
    msg: Extract<WebviewToHostMessage, { type: 'force_switch_orchestrator' }>,
  ): Promise<void> {
    const targetPermission = msg.permissionMode ?? this.orchestratorConfig.permissionMode;
    const normalizedEffort = this.normalizeOrchestratorEffort(msg.provider, msg.model, msg.effort);
    const prevConfig = this.orchestratorConfig;

    this.orchestratorConfig = {
      provider: msg.provider,
      model: msg.model,
      effort: normalizedEffort,
      permissionMode: targetPermission,
    };
    this.publish({
      type: 'preference',
      key: ORCH_CONFIG_STORAGE_KEY,
      value: this.orchestratorConfig,
    });

    const targetLabel =
      normalizedEffort === 'default'
        ? `${msg.provider}/${msg.model}`
        : `${msg.provider}/${msg.model} (${normalizedEffort})`;

    // Case 1: Orchestrator is actively running or starting a turn — interrupt ONLY the orchestrator
    // (leaving all subagents and pending subagent questions untouched) and immediately hand off.
    if (this.activeOrchestratorRunId || this.startingTurn) {
      const oldRunId = this.activeOrchestratorRunId;
      const oldRun = oldRunId ? this.subagentManager.getRun(oldRunId) : undefined;
      if (oldRun?.sessionId) {
        this.activeConversation.orchestratorSessionByProvider[oldRun.provider] = oldRun.sessionId;
      }
      const prevProvider = oldRun?.provider ?? prevConfig.provider;
      const prevLabel = oldRun
        ? `${oldRun.provider}/${oldRun.model}`
        : `${prevConfig.provider}/${prevConfig.model}`;

      this.pendingForcedSwitch = {
        provider: msg.provider,
        model: msg.model,
        effort: normalizedEffort,
        permissionMode: targetPermission,
        note: msg.note?.trim() || undefined,
        prevLabel,
        prevProvider,
        prevPartialOutput: oldRun?.outputText.slice(-2500) || undefined,
      };
      this.manualStopRequested = false;
      this.pushState();
      this.toast('info', `Switching orchestrator to ${targetLabel}…`);

      if (oldRunId) {
        this.closeActiveOrchestratorMessage(oldRun);
        await this.subagentManager.cancelSubagent(oldRunId);
      }
      return;
    }

    // Case 2: Orchestrator is idle. If there are active subagents, pending questions, an existing
    // conversation, or an explicit note, immediately launch a takeover turn on the new model.
    const liveSubagents = this.getLiveSubagents();
    const pendingQuestions = this.subagentManager
      .getPendingSubagentQuestions()
      .filter((q) => q.status === 'waiting_coordinator');
    const note = msg.note?.trim() || undefined;
    const hasContextToTakeOver =
      liveSubagents.length > 0 ||
      pendingQuestions.length > 0 ||
      this.activeConversation.messages.length > 0 ||
      Boolean(note);

    this.pushState();

    if (!hasContextToTakeOver) {
      this.toast('info', `Orchestrator set to ${targetLabel}.`);
      return;
    }

    const lastAssistant = [...this.activeConversation.messages]
      .reverse()
      .find((m) => m.role === 'assistant');
    const prevProvider = lastAssistant?.provider ?? prevConfig.provider;
    const prevLabel = lastAssistant
      ? `${lastAssistant.provider ?? prevConfig.provider}/${lastAssistant.model ?? prevConfig.model}`
      : `${prevConfig.provider}/${prevConfig.model}`;
    const switchingProvider = prevProvider !== msg.provider;

    this.toast('info', `Handing over orchestrator to ${targetLabel}…`);

    const promptText = this.buildForcedSwitchPrompt({
      prevLabel,
      nextLabel: targetLabel,
      sameProvider: !switchingProvider,
      note,
    });

    const outcome = await this.executeOrchestratorTurn({
      promptText,
      provider: msg.provider,
      model: msg.model,
      effort: normalizedEffort,
      permissionMode: targetPermission,
      recordUserMessage: false,
      freshSession: switchingProvider,
    });
    this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
  }

  private getLiveSubagents() {
    return this.subagentManager
      .getRuns()
      .filter(
        (r) =>
          r.role !== 'Orchestrator' &&
          (r.status === 'running' ||
            r.status === 'queued' ||
            r.status === 'waiting_approval' ||
            r.status === 'waiting_for_quota'),
      );
  }

  private buildForcedSwitchPrompt(params: {
    prevLabel?: string;
    nextLabel: string;
    sameProvider: boolean;
    prevPartialOutput?: string;
    note?: string;
  }): string {
    const liveSubagents = this.getLiveSubagents();
    const pendingQuestions = this.subagentManager
      .getPendingSubagentQuestions()
      .filter((q) => q.status === 'waiting_coordinator');

    const sections: string[] = [
      `[MANUAL ORCHESTRATOR SWITCH] The user manually switched the Main Orchestrator${
        params.prevLabel ? ` from ${params.prevLabel}` : ''
      } to ${params.nextLabel}. Take over immediately as Main Orchestrator without restarting running subagents.`,
    ];

    if (params.note) {
      sections.push(`User instruction for this switch:\n${params.note}`);
    }

    if (params.prevPartialOutput && params.prevPartialOutput.trim().length > 0) {
      sections.push(
        `Partial output produced by the previous orchestrator right before the switch:\n${params.prevPartialOutput.trim()}`,
      );
    }

    if (liveSubagents.length > 0) {
      const lines = liveSubagents.map((s) => {
        const parts = [
          `runId=${s.id}`,
          `role="${s.role}"`,
          `model=${s.provider}/${s.model}`,
          `status=${s.status}`,
        ];
        if (s.latestStep) parts.push(`step="${s.latestStep}"`);
        if (s.worktreePath) parts.push(`worktree="${s.worktreePath}"`);
        return `- ${parts.join(' · ')}`;
      });
      sections.push(
        `Currently active Vexil subagents (still running — do NOT recreate them; coordinate via wait_for_subagents / update_subagent):\n${lines.join('\n')}`,
      );
    }

    if (pendingQuestions.length > 0) {
      const qLines = pendingQuestions.map(
        (q) =>
          `- questionId=${q.id} · subagent=${q.role} (${q.runId}): ${q.question}${
            q.context ? ` [context: ${q.context}]` : ''
          }`,
      );
      sections.push(
        `Pending subagent questions waiting for your decision (handle via answer_subagent_question or ask_user with relayToSubagentQuestionId):\n${qLines.join('\n')}`,
      );
    }

    sections.push(
      params.sameProvider
        ? 'Continue smoothly from where the previous turn left off.'
        : 'Review the conversation history, shared memory, and active subagent state above, then continue coordinating seamlessly.',
    );

    return sections.join('\n\n');
  }

  private sendNextQueuedMessage(): void {
    const next = this.queuedMessages.shift();
    if (!next) return;
    this.pushState();
    void this.handleSendChat({
      type: 'send_chat',
      text: next.text,
      provider: next.provider,
      model: next.model,
      effort: next.effort,
      permissionMode: next.permissionMode,
      attachments: next.attachments,
    });
  }

  private saveQuestion(question: PendingUserQuestion): void {
    const saved = this.activeConversation.savedQuestions ?? [];
    this.activeConversation.savedQuestions = [...saved, question];
    this.persistActiveConversationInBackground();
  }

  private async answerStoredQuestion(
    msg: Extract<WebviewToHostMessage, { type: 'answer_user_question' }>,
  ): Promise<void> {
    const chat = this.activeConversation;
    const question = chat.followUp ?? chat.savedQuestions?.[0];
    if (!question || question.id !== msg.questionId || this.subagentManager.getPendingUserQuestions().length) return;
    const replies: string[] = [];
    for (const item of question.questions) {
      const answer = msg.answers.find(a => a.itemId === item.id);
      if (!answer) return;
      const summary = [...answer.selectedOptions, answer.customAnswer].filter(Boolean).join(' | ').trim();
      if (!summary) return;
      replies.push(`Answer to “${item.question}”\n${summary}`);
    }
    if (chat.followUp) delete chat.followUp;
    else chat.savedQuestions = chat.savedQuestions?.slice(1);
    await this.handleSendChat({
      type: 'send_chat', ...this.orchestratorConfig,
      text: replies.join('\n\n'),
    });
  }

  private captureFollowUp(run: SubagentRun): void {
    if (run.status !== 'completed' || run.error || this.activeConversation.followUp) return;
    const questions: PendingUserQuestion['questions'] = [];
    const lines = run.outputText.trim().split(/\n+|(?<=[.!?]) +(?=[A-Z])/);
    for (const line of lines.reverse()) {
      const text = line.trim().replace(/^(?:[-*] |\d+[.)] )?(?:\*\*)?/, '').replace(/\*\*$/, '');
      const explicit = /^Question:\s*(.+)$/i.exec(text)?.[1];
      if (!explicit && !/^(?:should I|shall I|would you|do you|can you|could you|which|what|how would you|are you|may I)\b.{1,500}\?$/i.test(text)) break;
      questions.unshift({ id: `reply-${questions.length}`, question: explicit ?? text, options: [] });
    }
    if (!questions.length) return;
    const question: PendingUserQuestion = {
      id: `follow-up-${run.id}`, runId: run.id, role: run.role, model: run.model,
      provider: run.provider, createdAt: new Date().toISOString(),
      questions,
    };
    if (this.activeConversation.unattended) this.saveQuestion(question);
    else this.activeConversation.followUp = question;
  }

  private async handleSendChat(
    msg: Extract<WebviewToHostMessage, { type: 'send_chat' }>,
  ): Promise<void> {
    const normalizedEffort = this.normalizeOrchestratorEffort(msg.provider, msg.model, msg.effort);
    this.orchestratorConfig = {
      provider: msg.provider,
      model: msg.model,
      effort: normalizedEffort,
      permissionMode: msg.permissionMode,
    };

    const promptText =
      msg.text.trimEnd() ||
      (msg.attachments && msg.attachments.length > 0
        ? 'Please inspect the attached file(s) / image(s).'
        : '');
    if (!promptText) return;

    // Handle new messages while Orchestrator is actively working: Queue (default) or Steer live
    if (this.startingTurn || this.activeOrchestratorRunId) {
      if (!this.startingTurn && msg.busyMode === 'steer') {
        await this.handleSteerOrchestrator({
          type: 'steer_orchestrator',
          text: promptText,
          attachments: msg.attachments,
        });
        return;
      }

      const queued: QueuedChatMessage = {
        id: `qmsg-${crypto.randomBytes(4).toString('hex')}`,
        text: promptText,
        provider: msg.provider,
        model: msg.model,
        effort: normalizedEffort,
        permissionMode: msg.permissionMode,
        attachments: msg.attachments && msg.attachments.length > 0 ? msg.attachments : undefined,
        queuedAt: new Date().toISOString(),
      };
      this.queuedMessages.push(queued);
      this.pushState();
      this.toast(
        'info',
        `Message queued (#${this.queuedMessages.length}) — will send when current turn finishes.`,
      );
      return;
    }

    const outcome = await this.executeOrchestratorTurn({
      promptText,
      provider: msg.provider,
      model: msg.model,
      effort: normalizedEffort,
      permissionMode: msg.permissionMode,
      attachments: msg.attachments,
      recordUserMessage: true,
    });
    this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
  }

  private clearPendingSubagentWake(): void {
    if (this.subagentWakeTimer) {
      clearTimeout(this.subagentWakeTimer);
      this.subagentWakeTimer = undefined;
    }
    this.pendingWakeSubagentIds.clear();
  }

  private async handleCleanStopSession(
    msg: Extract<WebviewToHostMessage, { type: 'clean_stop_session' }>,
  ): Promise<void> {
    if (this.cleanStopState?.active) {
      this.toast('info', 'Clean stop is already in progress…');
      return;
    }

    const liveSubagents = this.getLiveSubagents();
    const orchRunning = Boolean(this.activeOrchestratorRunId || this.startingTurn);
    if (liveSubagents.length === 0 && !orchRunning && this.activeConversation.messages.length === 0) {
      this.toast('info', 'Nothing active to cleanly stop.');
      return;
    }

    this.cleanStopAborted = false;
    this.pendingForcedSwitch = undefined;
    this.queuedMessages = [];
    this.clearPendingSubagentWake();

    const userNote = msg.note?.trim();
    const trackedSubagentIds = liveSubagents.map((s) => s.id);
    this.cleanStopState = {
      active: true,
      phase: trackedSubagentIds.length > 0 ? 'stopping_subagents' : 'stopping_orchestrator',
      remainingSubagentIds: [...trackedSubagentIds],
      startedAt: new Date().toISOString(),
    };
    this.pushState();

    try {
      if (trackedSubagentIds.length > 0) {
        this.toast(
          'info',
          `Clean stop started — asking ${trackedSubagentIds.length} subagent${trackedSubagentIds.length > 1 ? 's' : ''} to save handoffs and finish cleanly…`,
        );

        const subagentStopPrompt = [
          '[CLEAN STOP REQUESTED BY USER]',
          'The user is cleanly stopping this entire session. Wrap up immediately and exit cleanly:',
          '1. Do NOT start any new work, edits, or long builds/tests.',
          '2. Release any shared lock/slot/process you hold and leave the working tree in a clean, coherent state.',
          '3. Update your checklist via `update_todo_list` so completed and remaining items are accurate.',
          '4. Save a concise handoff note via `memory_write` (`category: "handoffs"`, tags `["clean-stop", "handoff"]`) with your branch/worktree, exact progress, changed files, blockers, and the exact next step to resume.',
          '5. Reply with a brief summary including the handoff path and finish your turn immediately.',
          ...(userNote ? [`\nUser note: ${userNote}`] : []),
        ].join('\n');

        await this.subagentManager.broadcastUpdate({
          runIds: trackedSubagentIds,
          message: subagentStopPrompt,
          mode: 'steer',
          source: 'user',
        });

        if (this.activeOrchestratorRunId) {
          void this.subagentManager.updateSubagent({
            runId: this.activeOrchestratorRunId,
            message:
              '[CLEAN STOP IN PROGRESS] The user triggered a clean stop of the session. All active subagents have been instructed to write handoffs and exit. Do NOT spawn any new subagents — wait for them to finish cleanly, then you will write the final session handoff and stop.',
            mode: 'steer',
            source: 'user',
          });
        }

        await Promise.allSettled(
          trackedSubagentIds.map(async (id) => {
            await this.subagentManager.waitForCompletion(id);
            this.subagentManager.markRunReported(id);
            if (this.cleanStopState) {
              this.cleanStopState = {
                ...this.cleanStopState,
                remainingSubagentIds: this.cleanStopState.remainingSubagentIds.filter(
                  (rem) => rem !== id,
                ),
              };
              this.pushState();
            }
          }),
        );
      }

      if (this.cleanStopAborted) return;

      this.cleanStopState = {
        active: true,
        phase: 'stopping_orchestrator',
        remainingSubagentIds: [],
        startedAt: this.cleanStopState?.startedAt ?? new Date().toISOString(),
      };
      this.pushState();
      this.toast('info', 'Subagents stopped cleanly — Orchestrator writing final handoff…');

      const stoppedSubagents = trackedSubagentIds
        .map((id) => this.subagentManager.getRun(id))
        .filter((r): r is SubagentRun => Boolean(r));
      const finalHandoffPrompt = buildCleanStopOrchestratorPrompt(stoppedSubagents, userNote);

      if (this.activeOrchestratorRunId) {
        const activeOrchId = this.activeOrchestratorRunId;
        await this.subagentManager.updateSubagent({
          runId: activeOrchId,
          message: finalHandoffPrompt,
          mode: 'steer',
          source: 'user',
        });
        await this.subagentManager.waitForCompletion(activeOrchId);
      } else if (!this.startingTurn) {
        const cfg = this.orchestratorConfig;
        await this.executeOrchestratorTurn({
          promptText: finalHandoffPrompt,
          provider: cfg.provider,
          model: cfg.model,
          effort: cfg.effort,
          permissionMode: cfg.permissionMode,
          recordUserMessage: false,
        });
      }

      if (!this.cleanStopAborted) {
        this.manualStopRequested = true;
        this.toast('info', 'Clean stop complete — all handoffs saved and session stopped cleanly.');
      }
    } finally {
      this.cleanStopState = undefined;
      this.pendingQuotaRecovery = undefined;
      this.clearPendingSubagentWake();
      this.pushState();
    }
  }

  private handleSubagentTerminalEvent(finishedRun: SubagentRun): void {
    if (this.manualStopRequested || this.cleanStopState?.active) return;
    if (finishedRun.role === 'Orchestrator') return;
    if (
      finishedRun.status !== 'completed' &&
      finishedRun.status !== 'failed' &&
      finishedRun.status !== 'cancelled'
    ) {
      return;
    }
    if (finishedRun.conversationId && finishedRun.conversationId !== this.activeConversation.meta.id) {
      return;
    }
    if (this.subagentManager.isRunReported(finishedRun.id)) return;

    this.pendingWakeSubagentIds.add(finishedRun.id);

    // If the orchestrator is currently busy (e.g. inside wait_for_subagents or finishing a turn),
    // drainAfterOrchestratorTurn will immediately ping it with any unreported stopped subagents
    // as soon as the turn ends.
    if (this.activeOrchestratorRunId || this.startingTurn) return;

    if (this.subagentWakeTimer) {
      clearTimeout(this.subagentWakeTimer);
    }
    // Always ping the idle Orchestrator whenever any subagent stops (completed, failed, or cancelled)
    // after a short coalescing window so simultaneous stops batch cleanly into a single ping.
    const delayMs = this.options.usagePollIntervalSeconds > 3000 ? 120 : 1200;
    this.subagentWakeTimer = setTimeout(() => {
      this.subagentWakeTimer = undefined;
      void this.flushSubagentEventWake();
    }, delayMs);
  }

  private async flushSubagentEventWake(): Promise<void> {
    if (this.activeConversation.followUp) return;
    if (this.manualStopRequested || this.activeOrchestratorRunId || this.startingTurn) return;

    const runsToReport: SubagentRun[] = [];
    for (const id of Array.from(this.pendingWakeSubagentIds)) {
      this.pendingWakeSubagentIds.delete(id);
      if (this.subagentManager.isRunReported(id)) continue;
      const run = this.subagentManager.getRun(id);
      if (!run || run.role === 'Orchestrator') continue;
      if (run.conversationId && run.conversationId !== this.activeConversation.meta.id) continue;
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        this.subagentManager.markRunReported(run.id);
        runsToReport.push(run);
      }
    }
    if (runsToReport.length === 0) return;

    const stillActive = this.getLiveSubagents().filter(
      (r) => !r.conversationId || r.conversationId === this.activeConversation.meta.id,
    );
    const cfg = this.orchestratorConfig;
    const outcome = await this.executeOrchestratorTurn({
      promptText: formatSubagentCompletionEventPrompt(runsToReport, stillActive),
      provider: cfg.provider,
      model: cfg.model,
      effort: cfg.effort,
      permissionMode: cfg.permissionMode,
      recordUserMessage: false,
    });
    this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
  }

  private async steerActiveOrchestratorForQuestion(
    question: PendingSubagentQuestion,
  ): Promise<void> {
    const activeRunId = this.activeOrchestratorRunId;
    if (!activeRunId || this.startingTurn) return;
    try {
      await this.subagentManager.updateSubagent({
        runId: activeRunId,
        message: formatSubagentQuestionTriagePrompt([question], false),
        mode: 'steer',
        source: 'peer',
      });
    } catch {
      // If live steering isn't possible right now, drainAfterOrchestratorTurn will triage once the turn ends.
    }
  }

  private async scheduleSubagentQuestionTriage(): Promise<void> {
    if (this.activeConversation.followUp) return;
    if (this.startingTurn || this.activeOrchestratorRunId) return;
    const pending = this.subagentManager
      .getPendingSubagentQuestions()
      .filter((q) => q.status === 'waiting_coordinator');
    if (pending.length === 0) return;

    await this.handleSubagentQuestionsTurn(pending);
  }

  private async handleSubagentQuestionsTurn(
    questions: readonly PendingSubagentQuestion[],
  ): Promise<void> {
    if (questions.length === 0 || this.startingTurn || this.activeOrchestratorRunId) return;

    let isRetry = false;
    for (const q of questions) {
      const nextAttempt = (this.subagentQuestionAttempts.get(q.id) ?? 0) + 1;
      this.subagentQuestionAttempts.set(q.id, nextAttempt);
      if (nextAttempt > 1) isRetry = true;
    }

    const cfg = this.orchestratorConfig;
    const outcome = await this.executeOrchestratorTurn({
      promptText: formatSubagentQuestionTriagePrompt(questions, isRetry),
      provider: cfg.provider,
      model: cfg.model,
      effort: cfg.effort,
      permissionMode: cfg.permissionMode,
      recordUserMessage: false,
    });

    const stillWaiting = new Set(
      this.subagentManager
        .getPendingSubagentQuestions()
        .filter((q) => q.status === 'waiting_coordinator')
        .map((q) => q.id),
    );

    if (outcome.switched) {
      // A forced orchestrator switch took over — keep pending questions alive for the new orchestrator.
      for (const q of questions) {
        if (stillWaiting.has(q.id)) {
          this.subagentQuestionAttempts.set(
            q.id,
            Math.max(0, (this.subagentQuestionAttempts.get(q.id) ?? 1) - 1),
          );
        }
      }
      this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
      return;
    }

    for (const q of questions) {
      if (!stillWaiting.has(q.id)) {
        this.subagentQuestionAttempts.delete(q.id);
        continue;
      }
      const attempts = this.subagentQuestionAttempts.get(q.id) ?? 0;
      if (!outcome.completed || this.manualStopRequested || attempts >= 2) {
        const reason = outcome.error
          ? `Orchestrator failed while triaging question: ${outcome.error}`
          : this.manualStopRequested
            ? 'Orchestrator was stopped before answering.'
            : 'Orchestrator finished without answering or forwarding the question.';
        this.subagentManager.failSubagentQuestion(q.id, reason);
        this.subagentQuestionAttempts.delete(q.id);
        this.toast('warning', `Could not resolve question from ${q.role}: ${reason}`);
      }
    }

    this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
  }

  private async executeOrchestratorTurn(params: {
    promptText: string;
    provider: ProviderId;
    model: string;
    effort: EffortLevel;
    permissionMode: PermissionMode;
    attachments?: AttachmentRef[];
    recordUserMessage: boolean;
    freshSession?: boolean;
  }): Promise<{ completed: boolean; switched?: boolean; error?: string; convIdAtStart: string }> {
    const normalizedEffort = this.normalizeOrchestratorEffort(
      params.provider,
      params.model,
      params.effort,
    );
    this.startingTurn = true;
    this.manualStopRequested = false;
    const convIdAtStart = this.activeConversation.meta.id;

    const priorMessages = [...this.activeConversation.messages];
    const assistantMsg: ChatMessage = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'assistant',
      content: '',
      thoughts: '',
      provider: params.provider,
      model: params.model,
      effort: normalizedEffort,
      createdAt: new Date().toISOString(),
      isStreaming: true,
    };

    if (params.recordUserMessage) {
      delete this.activeConversation.followUp;
      const userMsg: ChatMessage = {
        id: `msg-${crypto.randomBytes(4).toString('hex')}`,
        role: 'user',
        content: params.promptText,
        attachments:
          params.attachments && params.attachments.length > 0 ? params.attachments : undefined,
        createdAt: new Date().toISOString(),
      };
      this.activeConversation.messages.push(userMsg, assistantMsg);
    } else {
      this.activeConversation.messages.push(assistantMsg);
    }

    if (params.freshSession) {
      delete this.activeConversation.orchestratorSessionByProvider[params.provider];
    }
    const existingSessionId = params.freshSession || params.provider === 'colab'
      ? undefined
      : this.activeConversation.orchestratorSessionByProvider[params.provider];
    const priorHistoryBlock = !existingSessionId
      ? buildPriorHistoryContext(priorMessages)
      : undefined;

    const launchOrchestrator = async (resumeId?: string, extraSystem?: string) =>
      this.subagentManager.spawnSubagent(
        {
          role: 'Orchestrator',
          provider: params.provider,
          model: params.model,
          effort: normalizedEffort,
          prompt: params.promptText,
          systemPrompt: extraSystem,
          permissionMode: params.permissionMode,
          workspaceMode: 'shared',
          cwd: this.workspaceRoot,
          conversationId: this.activeConversation.meta.id,
          turnMessageId: assistantMsg.id,
          attachments: params.attachments,
        },
        {
          isOrchestrator: true,
          resumeSessionId: resumeId,
        },
      );

    try {
      await this.persistActiveConversation();
      this.pushState();
      let run;
      try {
        run = await launchOrchestrator(existingSessionId, priorHistoryBlock);
      } catch (resumeErr: unknown) {
        if (!existingSessionId) throw resumeErr;
        // Saved CLI thread expired or was pruned externally — seamlessly re-hydrate from saved chat history!
        delete this.activeConversation.orchestratorSessionByProvider[params.provider];
        run = await launchOrchestrator(undefined, buildPriorHistoryContext(priorMessages));
      }

      this.startingTurn = false;
      this.activeOrchestratorRunId = run.id;
      this.activeOrchestratorMsgId = assistantMsg.id;
      this.activeOrchestratorSegment = {
        runId: run.id,
        messageId: assistantMsg.id,
        outputStart: 0,
        thoughtsStart: 0,
        toolStart: 0,
        closed: false,
      };
      this.closedOrchestratorSegments = [];
      this.lastOrchestratorStreamKind = undefined;
      const startReserve = buildOrchestratorReserveWarning(
        this.orchestratorPolicy,
        this.quotaAggregator.getState(),
        run.provider,
        run.model,
        run.accountName,
      );
      if (startReserve.triggered) {
        this.reserveWarnedRunIds.add(run.id);
        this.toast(
          'warning',
          `${startReserve.bucketLabel ?? run.provider} is at ${startReserve.remainingPercent}% remaining (within ${this.orchestratorPolicy.orchestratorReserveQuotaPercent}% reserve) — Orchestrator instructed to persist state before exhaustion.`,
        );
      }
      assistantMsg.provider = run.provider;
      assistantMsg.model = run.model;
      assistantMsg.effort = run.effort;
      assistantMsg.subagentIds = [run.id];
      this.pushState();

      // If a forced switch arrived while the turn was still starting, cancel immediately.
      if (this.pendingForcedSwitch) {
        await this.subagentManager.cancelSubagent(run.id);
      }

      await this.subagentManager.waitForCompletion(run.id);
      const finalRun = this.subagentManager.getRun(run.id);
      if (finalRun?.sessionId) {
        this.activeConversation.orchestratorSessionByProvider[finalRun.provider] = finalRun.sessionId;
      }

      if (finalRun) {
        if (this.activeConversation.meta.id === convIdAtStart && !this.queuedMessages.length) {
          this.captureFollowUp(finalRun);
        }
        this.syncClosedSegmentTools(finalRun);
        const seg = this.activeOrchestratorSegment;
        if (seg && !seg.closed) {
          const activeMsg =
            this.activeConversation.messages.find((m) => m.id === seg.messageId) ?? assistantMsg;
          this.applySegmentSlice(activeMsg, finalRun, seg);
          activeMsg.error = finalRun.error;
          activeMsg.isStreaming = false;
        } else if (seg && seg.closed) {
          const hasTrailing =
            finalRun.outputText.length > seg.outputStart ||
            finalRun.thoughtsText.length > seg.thoughtsStart ||
            finalRun.toolCalls.length > seg.toolStart ||
            Boolean(finalRun.error);
          if (hasTrailing) {
            const finalMsg = this.openNextOrchestratorMessage(finalRun);
            finalMsg.error = finalRun.error;
            finalMsg.isStreaming = false;
          }
        }
      } else {
        assistantMsg.isStreaming = false;
      }

      const wasForcedSwitch = Boolean(this.pendingForcedSwitch);
      this.activeOrchestratorRunId = undefined;
      this.activeOrchestratorMsgId = undefined;
      this.activeOrchestratorSegment = undefined;
      this.closedOrchestratorSegments = [];
      this.lastOrchestratorStreamKind = undefined;
      this.reserveWarnedRunIds.delete(run.id);
      await this.persistActiveConversation();
      this.pushState();
      this.onProviderIdle(params.provider);
      this.evaluatePostTurnQuotaBlock(convIdAtStart, finalRun?.error);
      return {
        completed: finalRun?.status === 'completed' && !finalRun.error,
        switched: wasForcedSwitch,
        error: finalRun?.error,
        convIdAtStart,
      };
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      const failedRunId = this.activeOrchestratorRunId;
      const seg = this.activeOrchestratorSegment;
      const targetMsg =
        (seg && !seg.closed
          ? this.activeConversation.messages.find((m) => m.id === seg.messageId)
          : undefined) ?? assistantMsg;
      const wasForcedSwitch = Boolean(this.pendingForcedSwitch);
      this.startingTurn = false;
      targetMsg.error = error;
      targetMsg.isStreaming = false;
      this.activeOrchestratorRunId = undefined;
      this.activeOrchestratorMsgId = undefined;
      this.activeOrchestratorSegment = undefined;
      this.closedOrchestratorSegments = [];
      this.lastOrchestratorStreamKind = undefined;
      if (failedRunId) this.reserveWarnedRunIds.delete(failedRunId);
      await this.persistActiveConversation();
      this.pushState();
      this.onProviderIdle(params.provider);
      this.evaluatePostTurnQuotaBlock(convIdAtStart, error);
      return { completed: false, switched: wasForcedSwitch, error, convIdAtStart };
    }
  }

  private drainAfterOrchestratorTurn(convIdAtStart: string): void {
    const forced = this.pendingForcedSwitch;
    if (forced) {
      this.pendingForcedSwitch = undefined;
      const sameProvider = forced.prevProvider === forced.provider;
      const nextLabel =
        forced.effort === 'default'
          ? `${forced.provider}/${forced.model}`
          : `${forced.provider}/${forced.model} (${forced.effort})`;
      const promptText = this.buildForcedSwitchPrompt({
        prevLabel: forced.prevLabel,
        nextLabel,
        sameProvider,
        prevPartialOutput: forced.prevPartialOutput,
        note: forced.note,
      });
      void this.executeOrchestratorTurn({
        promptText,
        provider: forced.provider,
        model: forced.model,
        effort: forced.effort,
        permissionMode: forced.permissionMode,
        recordUserMessage: false,
        freshSession: !sameProvider,
      }).then((outcome) => {
        this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
      });
      return;
    }

    if (this.manualStopRequested || this.activeConversation.followUp) return;

    const unansweredQuestions = this.subagentManager
      .getPendingSubagentQuestions()
      .filter((q) => q.status === 'waiting_coordinator');
    if (unansweredQuestions.length > 0) {
      void this.scheduleSubagentQuestionTriage();
      return;
    }

    if (
      this.activeConversation.meta.id === convIdAtStart &&
      this.pendingWakeSubagentIds.size > 0
    ) {
      const hasUnreportedStop = Array.from(this.pendingWakeSubagentIds).some((id) => {
        if (this.subagentManager.isRunReported(id)) return false;
        const r = this.subagentManager.getRun(id);
        return Boolean(
          r &&
            (r.status === 'completed' || r.status === 'failed' || r.status === 'cancelled'),
        );
      });
      if (hasUnreportedStop) {
        void this.flushSubagentEventWake();
        return;
      }
      this.pendingWakeSubagentIds.clear();
    }

    if (
      this.activeConversation.meta.id === convIdAtStart &&
      this.queuedMessages.length > 0
    ) {
      this.sendNextQueuedMessage();
    }
  }

  private async resetConversationBeforeSwitch(): Promise<void> {
    this.manualStopRequested = true;
    this.pendingForcedSwitch = undefined;
    this.pendingQuotaRecovery = undefined;
    this.clearPendingSubagentWake();
    this.queuedMessages = [];
    if (this.activeOrchestratorRunId) {
      await this.subagentManager.cancelSubagent(this.activeOrchestratorRunId);
      this.activeOrchestratorRunId = undefined;
    }
    if (this.activeConversation.messages.length > 0) {
      await this.persistActiveConversation();
    }
  }

  private async startNewConversation(): Promise<void> {
    await this.resetConversationBeforeSwitch();
    this.activeConversation = this.conversationStore.createEmpty();
    this.conversationList = await this.conversationStore.list();
    this.pushState();
  }

  private async selectConversation(conversationId: string): Promise<void> {
    if (conversationId === this.activeConversation.meta.id) return;
    await this.resetConversationBeforeSwitch();
    const loaded = await this.conversationStore.load(conversationId);
    if (!loaded) {
      this.toast('warning', 'Conversation not found on disk.');
      return;
    }
    this.activeConversation = loaded;
    this.conversationList = await this.conversationStore.list();
    this.pushState();
  }

  private async deleteConversation(conversationId: string): Promise<void> {
    await this.conversationStore.delete(conversationId);
    this.conversationList = await this.conversationStore.list();

    if (conversationId === this.activeConversation.meta.id) {
      const nextMeta = this.conversationList[0];
      const loaded = nextMeta ? await this.conversationStore.load(nextMeta.id) : undefined;
      this.activeConversation = loaded ?? this.conversationStore.createEmpty();
    }
    this.pushState();
  }

  private persistActiveConversation(): Promise<void> {
    this.activeConversation = refreshConversationMeta(this.activeConversation);
    const snapshot = this.activeConversation;
    const run = this.persistChain
      .catch(() => {
        // Keep persistence queue healthy after any transient failure.
      })
      .then(async () => {
        if (snapshot.messages.length > 0) {
          await this.conversationStore.save(snapshot);
        }
        this.conversationList = await this.conversationStore.list();
      })
      .catch((err: unknown) => {
        // A turn that ends while the session closes has nobody left to report this to.
        if (!this.disposed) throw err;
      });
    this.persistChain = run;
    return run;
  }

  private persistActiveConversationInBackground(): void {
    void this.persistActiveConversation().catch((err: unknown) => {
      console.error('Failed to persist active conversation:', err);
    });
  }

  private handleStreamDelta(delta: {
    runId: string;
    isOrchestrator: boolean;
    kind: 'text' | 'thought';
    delta: string;
    latestStep?: string;
  }): void {
    if (delta.isOrchestrator && delta.runId === this.activeOrchestratorRunId) {
      if (delta.delta.trim().length > 0) {
        this.lastOrchestratorStreamKind = delta.kind;
      }
      const seg = this.activeOrchestratorSegment;
      if (seg?.closed) {
        const run = this.subagentManager.getRun(delta.runId);
        if (run) {
          this.openNextOrchestratorMessage(run);
          this.pushState();
          return;
        }
      }
      const msg = this.activeConversation.messages.find((m) => m.id === this.activeOrchestratorMsgId);
      let chunk = delta.delta;
      if (msg) {
        if (delta.kind === 'text') {
          if (msg.content.length === 0) {
            chunk = chunk.replace(/^\r?\n+/, '');
          }
          msg.content += chunk;
        } else {
          if (!msg.thoughts) {
            chunk = chunk.replace(/^\r?\n+/, '');
          }
          msg.thoughts = (msg.thoughts ?? '') + chunk;
        }
      }
      if (!chunk) return;
      this.publish({
        type: 'stream_delta',
        target: 'orchestrator',
        runId: delta.runId,
        messageId: this.activeOrchestratorMsgId,
        kind: delta.kind,
        delta: chunk,
        latestStep: delta.latestStep,
        activity: this.computeOrchestratorActivity(),
      });
      return;
    }

    const workerWatcher = this.clusterWorkerListeners.get(delta.runId);
    if (workerWatcher) {
      workerWatcher.onDelta(delta.kind, delta.delta, delta.latestStep);
    }

    this.publish({
      type: 'stream_delta',
      target: 'subagent',
      runId: delta.runId,
      kind: delta.kind,
      delta: delta.delta,
      latestStep: delta.latestStep,
      activity: this.activeOrchestratorRunId ? this.computeOrchestratorActivity() : undefined,
    });
  }

  private computeOrchestratorActivity(): OrchestratorActivity {
    if (this.activeConversation.followUp) {
      return {
        phase: 'waiting_for_user',
        label: 'Waiting for your answer',
        detail: this.activeConversation.followUp.questions[0]?.question,
      };
    }
    if (!this.activeOrchestratorRunId) {
      if (
        this.pendingQuotaRecovery &&
        this.pendingQuotaRecovery.conversationId === this.activeConversation.meta.id &&
        !this.manualStopRequested
      ) {
        const countdown = formatDurationUntil(this.pendingQuotaRecovery.earliestResetIso);
        return {
          phase: 'waiting_for_quota',
          label: 'Waiting for subagent quota reset…',
          detail: countdown
            ? `Earliest reset in ${countdown} — will auto-resume Orchestrator`
            : 'Monitoring usage — will auto-resume Orchestrator once a model is available',
          latestStep: countdown ? `⏳ Next quota reset in ~${countdown}` : '⏳ Waiting for usage reset…',
          startedAt: this.pendingQuotaRecovery.armedAt,
        };
      }
      return { phase: 'idle', label: 'Idle' };
    }
    const orchRun = this.subagentManager.getRun(this.activeOrchestratorRunId);

    if (orchRun?.status === 'waiting_for_quota') {
      return {
        phase: 'waiting_for_quota',
        label: 'Waiting for quota reset…',
        detail: orchRun.latestStep,
        latestStep: orchRun.latestStep,
        startedAt: orchRun.startedAt,
      };
    }

    const pendingQs = this.subagentManager.getPendingUserQuestions();
    if (pendingQs.length > 0) {
      return {
        phase: 'waiting_for_user',
        label: 'Waiting for your answer',
        detail: pendingQs[0]?.title ?? pendingQs[0]?.questions[0]?.question,
        latestStep: orchRun?.latestStep ?? '❓ Waiting for your answer…',
        startedAt: orchRun?.startedAt,
      };
    }

    const runningTools = (orchRun?.toolCalls ?? []).filter((t) => t.status === 'running');
    const latestTool = runningTools[runningTools.length - 1];
    const activeChildren = this.subagentManager
      .getRuns()
      .filter(
        (r) =>
          r.role !== 'Orchestrator' &&
          (r.status === 'running' ||
            r.status === 'waiting_approval' ||
            r.status === 'waiting_for_quota'),
      );
    const THOUGHT_FRESHNESS_MS = 20_000;
    const isFreshThought = (run: SubagentRun | undefined): boolean => {
      if (!run || run.lastActivityKind !== 'thought' || !run.thoughtsUpdatedAt) return false;
      const updatedMs = Date.parse(run.thoughtsUpdatedAt);
      return !Number.isNaN(updatedMs) && Date.now() - updatedMs <= THOUGHT_FRESHNESS_MS;
    };
    const validStep = (run: SubagentRun | undefined): string | undefined => {
      if (!run?.latestStep) return undefined;
      if (run.latestStep.startsWith('💭') && !isFreshThought(run)) return undefined;
      return run.latestStep;
    };

    const activeChildLatestStep = activeChildren.find((c) => validStep(c));
    const childStepSummary = activeChildLatestStep
      ? `${activeChildLatestStep.role}: ${validStep(activeChildLatestStep)}`
      : undefined;
    const orchStep = validStep(orchRun);

    if (latestTool) {
      if (latestTool.name.includes('wait_for_subagents')) {
        const names = activeChildren.map((c) => `${c.role} (${c.provider}/${c.model})`);
        return {
          phase: 'waiting_for_agents',
          label:
            activeChildren.length > 0
              ? `Waiting for ${activeChildren.length} subagent${activeChildren.length > 1 ? 's' : ''}`
              : 'Waiting for subagents',
          detail: names.join(' · ') || undefined,
          latestStep: childStepSummary,
          startedAt: latestTool.startedAt,
          waitingRunIds: activeChildren.map((c) => c.id),
        };
      }
      if (latestTool.name.includes('spawn_subagent')) {
        return {
          phase: 'calling_tool',
          label: 'Spawning subagent...',
          detail: latestTool.argsPreview,
          latestStep: orchStep?.startsWith('💭') ? undefined : orchStep,
          startedAt: latestTool.startedAt,
        };
      }
      if (latestTool.name.includes('list_available_models')) {
        return {
          phase: 'calling_tool',
          label: 'Checking available models & quotas...',
          latestStep: orchStep?.startsWith('💭') ? undefined : orchStep,
          startedAt: latestTool.startedAt,
        };
      }
      if (latestTool.name.includes('ask_user')) {
        return {
          phase: 'waiting_for_user',
          label: 'Waiting for your answer',
          latestStep: undefined,
          startedAt: latestTool.startedAt,
        };
      }
      const display = formatToolCallDisplay(
        latestTool,
        createToolDisplayOptions(this.subagentManager.getRuns()),
      );
      return {
        phase: 'calling_tool',
        label: display.isInternal ? display.label : `Running ${display.label}`,
        detail: display.detail,
        latestStep: orchStep?.startsWith('💭') ? undefined : orchStep,
        startedAt: latestTool.startedAt,
      };
    }

    if (orchRun?.lastActivityKind === 'thought' && isFreshThought(orchRun)) {
      return {
        phase: 'thinking',
        label: 'Thinking...',
        latestStep: orchStep,
        startedAt: orchRun.startedAt,
      };
    }

    if (orchRun?.lastActivityKind === 'text' || this.lastOrchestratorStreamKind === 'text') {
      return {
        phase: 'streaming',
        label: 'Writing response...',
        latestStep: orchStep?.startsWith('💭') ? undefined : orchStep,
        startedAt: orchRun?.startedAt,
      };
    }

    if (activeChildren.length > 0) {
      return {
        phase: 'waiting_for_agents',
        label: `Coordinating ${activeChildren.length} active subagent${activeChildren.length > 1 ? 's' : ''}`,
        detail: activeChildren.map((c) => c.role).join(' · '),
        latestStep: childStepSummary ?? orchRun?.latestStep,
        startedAt: orchRun?.startedAt,
        waitingRunIds: activeChildren.map((c) => c.id),
      };
    }

    return {
      phase: 'thinking',
      label: 'Thinking...',
      latestStep: orchRun?.latestStep,
      startedAt: orchRun?.startedAt,
    };
  }

  private isOrchestratorCurrentlyWaiting(run: {
    id: string;
    toolCalls: Array<{ name: string; status: string }>;
  }): boolean {
    if (this.subagentManager.isRunWaiting(run.id)) return true;
    return run.toolCalls.some(
      (t) =>
        t.status === 'running' &&
        (t.name.includes('wait_for_subagents') || t.name.includes('ask_user')),
    );
  }

  private applySegmentSlice(
    msg: ChatMessage,
    run: {
      provider: ProviderId;
      model: string;
      effort: EffortLevel;
      outputText: string;
      thoughtsText: string;
      toolCalls: ChatMessage['toolCalls'];
      error?: string;
    },
    seg: { outputStart: number; thoughtsStart: number; toolStart: number },
  ): void {
    msg.provider = run.provider;
    msg.model = run.model;
    msg.effort = run.effort;
    msg.content = run.outputText.slice(seg.outputStart).replace(/^\r?\n+/, '');
    const slicedThoughts = run.thoughtsText.slice(seg.thoughtsStart).replace(/^\r?\n+/, '');
    msg.thoughts = slicedThoughts || undefined;
    const slicedTools = (run.toolCalls ?? []).slice(seg.toolStart).map((t) => ({ ...t }));
    msg.toolCalls = slicedTools.length > 0 ? slicedTools : undefined;
    msg.error = run.error;
  }

  private syncClosedSegmentTools(run: {
    id: string;
    toolCalls: NonNullable<ChatMessage['toolCalls']>;
  }): void {
    for (const closed of this.closedOrchestratorSegments) {
      if (closed.runId !== run.id) continue;
      const closedMsg = this.activeConversation.messages.find((m) => m.id === closed.messageId);
      if (!closedMsg) continue;
      const sliced = run.toolCalls.slice(closed.toolStart, closed.toolEnd).map((t) => ({ ...t }));
      closedMsg.toolCalls = sliced.length > 0 ? sliced : undefined;
    }
  }

  private closeActiveOrchestratorMessage(runOverride?: ReturnType<SubagentManager['getRun']>): boolean {
    const seg = this.activeOrchestratorSegment;
    if (!seg) return false;
    if (seg.closed) return true;
    const run = runOverride ?? this.subagentManager.getRun(seg.runId);
    const msg = this.activeConversation.messages.find((m) => m.id === seg.messageId);
    if (!run || !msg) return false;

    this.applySegmentSlice(msg, run, seg);
    const hasContent =
      msg.content.trim().length > 0 ||
      Boolean(msg.thoughts?.trim().length) ||
      Boolean(msg.toolCalls && msg.toolCalls.length > 0);
    if (!hasContent) return false;

    msg.isStreaming = false;
    this.closedOrchestratorSegments.push({
      runId: seg.runId,
      messageId: seg.messageId,
      toolStart: seg.toolStart,
      toolEnd: run.toolCalls.length,
    });
    seg.outputStart = run.outputText.length;
    seg.thoughtsStart = run.thoughtsText.length;
    seg.toolStart = run.toolCalls.length;
    seg.closed = true;
    this.lastOrchestratorStreamKind = undefined;
    this.persistActiveConversationInBackground();
    return true;
  }

  private openNextOrchestratorMessage(
    run: NonNullable<ReturnType<SubagentManager['getRun']>>,
  ): ChatMessage {
    const prev = this.activeOrchestratorSegment;
    const nextMsg: ChatMessage = {
      id: `msg-${crypto.randomBytes(4).toString('hex')}`,
      role: 'assistant',
      content: '',
      thoughts: '',
      provider: run.provider,
      model: run.model,
      effort: run.effort,
      subagentIds: [run.id],
      createdAt: new Date().toISOString(),
      isStreaming: true,
    };
    this.activeConversation.messages.push(nextMsg);
    this.activeOrchestratorMsgId = nextMsg.id;
    this.subagentManager.setRunTurnMessageId(run.id, nextMsg.id);
    this.activeOrchestratorSegment = {
      runId: run.id,
      messageId: nextMsg.id,
      outputStart: prev ? prev.outputStart : run.outputText.length,
      thoughtsStart: prev ? prev.thoughtsStart : run.thoughtsText.length,
      toolStart: prev ? prev.toolStart : run.toolCalls.length,
      closed: false,
    };
    this.applySegmentSlice(nextMsg, run, this.activeOrchestratorSegment);
    this.persistActiveConversationInBackground();
    return nextMsg;
  }

  private syncActiveOrchestratorMessage(): void {
    if (!this.activeOrchestratorRunId) return;
    const run = this.subagentManager.getRun(this.activeOrchestratorRunId);
    if (!run) return;

    this.syncClosedSegmentTools(run);

    const seg = this.activeOrchestratorSegment;
    if (!seg || seg.runId !== run.id) return;

    const waiting = this.isOrchestratorCurrentlyWaiting(run);

    if (seg.closed) {
      const hasNewActivity =
        run.outputText.length > seg.outputStart ||
        run.thoughtsText.length > seg.thoughtsStart ||
        run.toolCalls.length > seg.toolStart;
      if (!hasNewActivity) return;

      this.openNextOrchestratorMessage(run);
      if (waiting) {
        this.closeActiveOrchestratorMessage(run);
      }
      return;
    }

    const msg = this.activeConversation.messages.find((m) => m.id === seg.messageId);
    if (!msg) return;

    this.applySegmentSlice(msg, run, seg);
    if (waiting) {
      this.closeActiveOrchestratorMessage(run);
      return;
    }

    msg.isStreaming =
      run.status === 'running' ||
      run.status === 'waiting_approval' ||
      run.status === 'waiting_for_quota';
  }

  private findEarliestQuotaResetIso(state: AggregatedProviderState): string | undefined {
    const allowed = new Set(this.orchestratorPolicy.allowedProviders);
    const resets: string[] = [];
    for (const snap of Object.values(state.quotas)) {
      if (!allowed.has(snap.provider)) continue;
      for (const bucket of snap.buckets) {
        if (bucket.status === 'exhausted' || snap.availability === 'rate_limited') {
          if (bucket.window5h?.resetsAt) resets.push(bucket.window5h.resetsAt);
          if (bucket.windowWeekly?.resetsAt) resets.push(bucket.windowWeekly.resetsAt);
        }
      }
    }
    resets.sort((a, b) => Date.parse(a) - Date.parse(b));
    return resets[0];
  }

  private hasQuotaExhaustedAllowedProvider(state: AggregatedProviderState): boolean {
    for (const provider of this.orchestratorPolicy.allowedProviders) {
      const snap = state.quotas[provider];
      if (!snap) continue;
      if (snap.availability === 'rate_limited') return true;
      if (snap.buckets.some((b) => b.status === 'exhausted')) return true;
      if (
        this.orchestratorPolicy.minRemainingQuotaPercent > 0 &&
        snap.buckets.some(
          (b) =>
            (b.window5h !== undefined &&
              b.window5h.remainingPercent < this.orchestratorPolicy.minRemainingQuotaPercent) ||
            (b.windowWeekly !== undefined &&
              b.windowWeekly.remainingPercent < this.orchestratorPolicy.minRemainingQuotaPercent),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  private armQuotaRecovery(reason: string): void {
    if (this.manualStopRequested || this.cleanStopState?.active) return;
    if (!this.orchestratorPolicy.allowSubagents) return;
    const state = this.quotaAggregator.getState();
    const earliestResetIso = this.findEarliestQuotaResetIso(state);
    const alreadyArmed =
      this.pendingQuotaRecovery?.conversationId === this.activeConversation.meta.id;
    this.pendingQuotaRecovery = {
      conversationId: this.activeConversation.meta.id,
      armedAt: alreadyArmed ? this.pendingQuotaRecovery!.armedAt : new Date().toISOString(),
      reason,
      earliestResetIso,
      probedAfterResetIso: alreadyArmed ? this.pendingQuotaRecovery!.probedAfterResetIso : undefined,
    };
    if (!alreadyArmed) {
      const countdown = formatDurationUntil(earliestResetIso);
      this.toast(
        'warning',
        countdown
          ? `No subagent models available due to quota limits — Vexil will wake the Orchestrator automatically when usage resets (~${countdown}).`
          : 'No subagent models available due to quota limits — Vexil will wake the Orchestrator automatically once usage resets.',
      );
      this.pushState();
    }
  }

  private evaluatePostTurnQuotaBlock(convIdAtStart: string, turnError?: string): void {
    if (this.manualStopRequested || this.cleanStopState?.active) return;
    if (this.activeConversation.meta.id !== convIdAtStart) return;

    if (turnError && isRateLimitErrorMessage(turnError)) {
      this.armQuotaRecovery(`Orchestrator hit usage cap: ${turnError}`);
      return;
    }

    if (!this.orchestratorPolicy.allowSubagents) return;
    const state = this.quotaAggregator.getState();
    const delegation = delegationOptions(
      this.orchestratorPolicy,
      state,
      this.presets,
      this.orchestratorConfig.provider,
      this.subagentManager.getRuns(),
      this.orchestratorConfig.model,
      this.subagentManager.getClusterNodes(),
    );
    if (
      delegation.slots + delegation.remoteSlots > 0 &&
      delegation.candidates.length === 0 &&
      this.hasQuotaExhaustedAllowedProvider(state)
    ) {
      this.armQuotaRecovery('All eligible subagent models were exhausted when Orchestrator paused.');
    }
  }

  private checkQuotaRecoveryWake(state: AggregatedProviderState): void {
    const pending = this.pendingQuotaRecovery;
    if (!pending || this.quotaRecoveryWakeInFlight) return;
    if (this.manualStopRequested || this.cleanStopState?.active) {
      this.pendingQuotaRecovery = undefined;
      return;
    }
    if (pending.conversationId !== this.activeConversation.meta.id) {
      this.pendingQuotaRecovery = undefined;
      return;
    }

    // Keep earliestResetIso fresh while waiting
    pending.earliestResetIso = this.findEarliestQuotaResetIso(state);

    const delegation = delegationOptions(
      this.orchestratorPolicy,
      state,
      this.presets,
      this.orchestratorConfig.provider,
      this.subagentManager.getRuns(),
      this.orchestratorConfig.model,
      this.subagentManager.getClusterNodes(),
    );
    if (delegation.candidates.length === 0) return;

    // Ensure the Orchestrator itself has an available model to run on
    const orchModel =
      state.models.find(
        (m) =>
          m.provider === this.orchestratorConfig.provider &&
          m.id === this.orchestratorConfig.model &&
          m.isAvailable,
      ) ?? state.models.find((m) => m.isAvailable && !m.isHidden);
    if (!orchModel) return;

    const wakePrompt = formatQuotaResetEventPrompt(pending.reason, delegation.candidates);
    this.pendingQuotaRecovery = undefined;

    if (this.activeOrchestratorRunId && !this.startingTurn) {
      const activeRunId = this.activeOrchestratorRunId;
      this.toast(
        'info',
        `Quota restored (${delegation.candidates.length} subagent model(s) available) — notifying Orchestrator.`,
      );
      void this.subagentManager
        .updateSubagent({
          runId: activeRunId,
          message: wakePrompt,
          mode: 'steer',
          source: 'orchestrator',
        })
        .catch(() => {});
      return;
    }

    if (this.startingTurn) return;

    this.quotaRecoveryWakeInFlight = true;
    const provider = orchModel.provider;
    const model = orchModel.id;
    const effort =
      provider === this.orchestratorConfig.provider && model === this.orchestratorConfig.model
        ? this.orchestratorConfig.effort
        : orchModel.defaultEffort;

    this.toast(
      'info',
      `Subagent quota restored (${delegation.candidates.length} model(s) available) — waking Orchestrator to resume.`,
    );
    void this.executeOrchestratorTurn({
      promptText: wakePrompt,
      provider,
      model,
      effort,
      permissionMode: this.orchestratorConfig.permissionMode,
      recordUserMessage: false,
    })
      .then((outcome) => {
        this.quotaRecoveryWakeInFlight = false;
        this.drainAfterOrchestratorTurn(outcome.convIdAtStart);
      })
      .catch(() => {
        this.quotaRecoveryWakeInFlight = false;
      });
  }

  private checkActiveOrchestratorReserve(state: AggregatedProviderState): void {
    const runId = this.activeOrchestratorRunId;
    if (!runId || this.reserveWarnedRunIds.has(runId)) return;
    const orchRun = this.subagentManager.getRun(runId);
    if (!orchRun || orchRun.status !== 'running') return;

    const warn = buildOrchestratorReserveWarning(
      this.orchestratorPolicy,
      state,
      orchRun.provider,
      orchRun.model,
      orchRun.accountName,
    );
    if (!warn.triggered || !warn.text) return;

    this.reserveWarnedRunIds.add(runId);
    this.toast(
      'warning',
      `${warn.bucketLabel ?? orchRun.provider} dropped to ${warn.remainingPercent}% remaining (within ${this.orchestratorPolicy.orchestratorReserveQuotaPercent}% reserve) — steering Orchestrator to save full state before exhaustion.`,
    );
    void this.subagentManager.updateSubagent({
      runId,
      message: warn.text,
      mode: 'steer',
      source: 'orchestrator',
    });
  }

  private syncOrchestratorModelFallback(): void {
    // Until every provider has answered, a missing model only means that its list is still loading.
    if (!this.initialQuotaSyncDone) return;
    const state = this.quotaAggregator.getState();
    const currentSnap = state.quotas[this.orchestratorConfig.provider];
    const currentModel = state.models.find(
      (m) =>
        m.provider === this.orchestratorConfig.provider &&
        m.id === this.orchestratorConfig.model &&
        m.isAvailable,
    );
    if (currentModel) {
      const normalized = resolveValidEffort(currentModel, this.orchestratorConfig.effort);
      if (normalized !== this.orchestratorConfig.effort) {
        this.orchestratorConfig = { ...this.orchestratorConfig, effort: normalized };
      }
      return;
    }

    if (currentSnap?.provider === 'colab' && currentSnap.availability === 'loading') return;

    // If the user explicitly wants to wait for quota reset, keep their selected model
    // when it is merely rate-limited (only auto-switch if CLI is missing/unauthenticated).
    if (
      this.usageCapPolicy.behavior === 'wait_for_reset' &&
      currentSnap &&
      currentSnap.availability !== 'cli_missing' &&
      currentSnap.availability !== 'unauthenticated'
    ) {
      return;
    }

    const firstAvailable = state.models.find((m) => m.isAvailable);
    if (firstAvailable) {
      this.orchestratorConfig = {
        ...this.orchestratorConfig,
        provider: firstAvailable.provider,
        model: firstAvailable.id,
        effort: firstAvailable.defaultEffort,
      };
    }
  }

  private async handleOpenWorktreeDiff(runId: string, reply: (event: HelperEvent) => void): Promise<void> {
    try {
      const { diff, isRemote, hostname } = await this.subagentManager.getWorktreeDiffForRun(runId);
      const content = diff || '# No changes detected in worktree.\n';
      reply({ type: 'diff', content });
      const run = this.subagentManager.getRun(runId);
      reply({
        type: 'diff_content',
        runId,
        title: run ? `${run.role}${hostname ? ` @ ${hostname}` : ''}` : runId,
        content,
        isRemote,
        hostname,
      });
    } catch (err) {
      this.toast('warning', err instanceof Error ? err.message : 'No isolated worktree exists for this subagent.');
    }
  }

  getClusterCapabilities(): {
    providers: ClusterNodeProviderSummary[];
    activeSubagents: number;
    maxConcurrentSubagents: number;
  } {
    const agg = this.quotaAggregator.getState();
    const providers: ClusterNodeProviderSummary[] = Object.values(agg.quotas).map((q) => {
      const availableModels = agg.models
        .filter((m) => m.provider === q.provider && m.isAvailable && !m.isHidden)
        .map((m) => m.id);
      let minRem: number | undefined;
      for (const b of q.buckets) {
        if (b.window5h) {
          minRem = minRem === undefined ? b.window5h.remainingPercent : Math.min(minRem, b.window5h.remainingPercent);
        }
        if (b.windowWeekly) {
          minRem = minRem === undefined ? b.windowWeekly.remainingPercent : Math.min(minRem, b.windowWeekly.remainingPercent);
        }
      }
      return {
        provider: q.provider,
        availability: q.availability,
        availableModels,
        minRemainingPercent: q.provider === 'lmstudio' ? 100 : minRem,
      };
    });
    const activeSubagents = this.subagentManager
      ? this.subagentManager
          .getRuns()
          .filter(
            (r) =>
              r.role !== 'Orchestrator' &&
              !r.hostId &&
              (r.status === 'running' ||
                r.status === 'queued' ||
                r.status === 'waiting_approval' ||
                r.status === 'waiting_for_quota'),
          ).length
      : 0;
    return {
      providers,
      activeSubagents,
      maxConcurrentSubagents: this.orchestratorPolicy.maxConcurrentSubagents,
    };
  }

  async getGitRemoteUrl(): Promise<string | undefined> {
    return this.worktreeManager.getGitRemoteUrl(this.workspaceRoot);
  }

  async spawnClusterWorkerSubagent(
    req: SpawnSubagentRequest,
    inlineAttachments: InlineClusterAttachment[] | undefined,
    onEvent: (event: Record<string, unknown>) => void,
    options: WorkerSpawnOptions = {},
  ): Promise<{ run: SubagentRun; detach: () => void }> {
    const attachments = await this.materializeInlineAttachments(inlineAttachments);
    const localReq: SpawnSubagentRequest = {
      ...req,
      targetHost: 'local',
      targetWorkspaceRoot: undefined,
      cwd: options.sharedCwd ?? this.workspaceRoot,
      attachments: attachments ?? req.attachments,
    };
    const previous = options.resumeRunId ? this.subagentManager.getRun(options.resumeRunId) : undefined;
    let resume: { resumeSessionId?: string; existingWorktreePath?: string } = {};
    if (previous && this.hostedRunIds.has(previous.id)) {
      if (!previous.finishedAt) await this.subagentManager.cancelSubagent(previous.id);
      // The session belongs to its folder. A shared folder may have been mounted at another path.
      const sameFolder = !options.sharedCwd || previous.cwd === options.sharedCwd;
      const worktree = options.sharedCwd ? undefined : previous.worktreePath;
      resume = {
        resumeSessionId: sameFolder && previous.provider === req.provider ? previous.sessionId : undefined,
        existingWorktreePath: worktree && existsSync(worktree) ? worktree : undefined,
      };
    }
    const run = await this.subagentManager.spawnSubagent(localReq, {
      enforcePolicy: false,
      addDirs: options.sharedRoot ? [options.sharedRoot] : undefined,
      ...resume,
    });
    this.hostedRunIds.add(run.id);
    if (options.callCoordinatorTool) {
      // Peers live with the coordinator. In a shared folder, so does the project's memory.
      this.subagentManager.setToolRelay(run.id, {
        tools: new Set<string>(options.sharedCwd ? [...PEER_TOOLS, ...MEMORY_TOOLS] : PEER_TOOLS),
        call: options.callCoordinatorTool,
      });
    }
    const watcher = {
      onDelta: (kind: 'text' | 'thought', delta: string, latestStep?: string) => {
        onEvent({ eventKind: 'delta', kind, delta, latestStep });
      },
      onEvent,
      seenApprovalIds: new Set<string>(),
      seenQuestionIds: new Set<string>(),
      terminalEmitted: false,
    };
    this.clusterWorkerListeners.set(run.id, watcher);
    void this.subagentManager.waitForCompletion(run.id).then(() => {
      const finalRun = this.subagentManager.getRun(run.id);
      if (finalRun && !watcher.terminalEmitted) {
        watcher.terminalEmitted = true;
        onEvent({ eventKind: 'terminal', run: finalRun });
      }
    });
    return {
      run,
      detach: () => {
        this.clusterWorkerListeners.delete(run.id);
      },
    };
  }

  async updateClusterWorkerSubagent(params: {
    remoteRunId: string;
    message: string;
    mode: LiveUpdateMode;
    newProvider?: ProviderId;
    newModel?: string;
    newEffort?: EffortLevel;
    inlineAttachments?: InlineClusterAttachment[];
  }): Promise<LiveUpdateRecord['status']> {
    const attachments = await this.materializeInlineAttachments(params.inlineAttachments);
    const rec = await this.subagentManager.updateSubagent({
      runId: params.remoteRunId,
      message: params.message,
      mode: params.mode,
      source: 'orchestrator',
      newProvider: params.newProvider,
      newModel: params.newModel,
      newEffort: params.newEffort,
      attachments,
    });
    return rec.status;
  }

  async cancelClusterWorkerSubagent(remoteRunId: string): Promise<void> {
    await this.subagentManager.cancelSubagent(remoteRunId);
  }

  async respondClusterWorkerApproval(approvalId: string, approved: boolean): Promise<void> {
    await this.subagentManager.respondApproval(approvalId, approved);
  }

  answerClusterWorkerQuestion(
    questionId: string,
    answer: string,
    answeredBy: 'coordinator' | 'user' = 'coordinator',
  ): boolean {
    return this.subagentManager.answerSubagentQuestion(questionId, answer, answeredBy);
  }

  async getClusterWorkerDiff(remoteRunId: string): Promise<string> {
    const res = await this.subagentManager.getWorktreeDiffForRun(remoteRunId);
    return res.diff;
  }

  async exportClusterWorkerPatchBundle(remoteRunId: string): Promise<PatchBundle> {
    return this.worktreeManager.exportPatchBundle(remoteRunId);
  }

  async applyClusterWorkerWorktree(remoteRunId: string): Promise<{ appliedFiles: string[] }> {
    return this.worktreeManager.applyToMainWorkspace(remoteRunId);
  }

  private async materializeInlineAttachments(
    inline?: InlineClusterAttachment[],
  ): Promise<AttachmentRef[] | undefined> {
    if (!inline || inline.length === 0) return undefined;
    const baseDir = path.join(this.options.storageDir, 'cluster-attachments');
    await fs.mkdir(baseDir, { recursive: true });
    const out: AttachmentRef[] = [];
    for (const item of inline) {
      const safeName = item.name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
      const unique = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}-${safeName}`;
      const fullPath = path.join(baseDir, unique);
      if (item.uploadedPath) {
        await fs.copyFile(item.uploadedPath, fullPath, constants.COPYFILE_FICLONE);
        await fs.rm(item.uploadedPath, { force: true });
      } else {
        await fs.writeFile(fullPath, Buffer.from(item.dataBase64 ?? '', 'base64'));
      }
      out.push({
        id: `att-${crypto.randomBytes(4).toString('hex')}`,
        kind: item.kind,
        label: item.name,
        path: fullPath,
        mimeType: item.mimeType,
        sizeBytes: (await fs.stat(fullPath)).size,
      });
    }
    return out;
  }

  private syncClusterWorkerWatchers(): void {
    if (this.clusterWorkerListeners.size === 0) return;
    const approvals = this.subagentManager.getPendingApprovals();
    const questions = this.subagentManager.getPendingSubagentQuestions();

    for (const [runId, watcher] of this.clusterWorkerListeners.entries()) {
      const run = this.subagentManager.getRun(runId);
      if (!run) continue;

      for (const approval of approvals) {
        if (approval.runId === runId && !watcher.seenApprovalIds.has(approval.id)) {
          watcher.seenApprovalIds.add(approval.id);
          watcher.onEvent({ eventKind: 'approval', approval });
        }
      }
      for (const question of questions) {
        if (
          question.runId === runId &&
          question.status === 'waiting_coordinator' &&
          !watcher.seenQuestionIds.has(question.id)
        ) {
          watcher.seenQuestionIds.add(question.id);
          watcher.onEvent({ eventKind: 'question', question });
        }
      }

      const isTerminal =
        run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled';
      if (isTerminal) {
        if (!watcher.terminalEmitted) {
          watcher.terminalEmitted = true;
          watcher.onEvent({ eventKind: 'terminal', run });
        }
      } else {
        watcher.terminalEmitted = false; // A finished run that was resumed will finish again.
        watcher.onEvent({ eventKind: 'state', run });
      }
    }
  }

  private async loadPersistedLmStudioConfig(): Promise<void> {
    try {
      const raw = await fs.readFile(this.lmStudioConfigFile, 'utf8');
      const parsed = LmStudioConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.lmStudioAdapter.setConfig(parsed.data);
      }
    } catch {
      // No saved LM Studio config yet — keep preferences/default.
    }
  }

  private async persistLmStudioConfig(cfg: LmStudioConfig): Promise<void> {
    this.publish({ type: 'preference', key: LMSTUDIO_CONFIG_STORAGE_KEY, value: cfg });
    try {
      await atomicWriteFile(this.lmStudioConfigFile, JSON.stringify(cfg, null, 2));
    } catch {
      // Best-effort local persistence.
    }
  }

  private async refreshUsageResets(): Promise<void> {
    if (process.env.VEXIL_DISABLE_NETWORK === '1' || process.env.VITEST) return;
    const { quotas } = this.quotaAggregator.getState();
    if (!CLI_PROVIDERS.some((p) => isProviderInUse(quotas[p]))) return;
    const resets = await fetchUsageResets();
    if (resets === this.usageResets) return;
    this.usageResets = resets;
    this.pushState();
  }

  private async reloadMemoryEntries(): Promise<void> {
    this.memoryEntries = await this.memoryManager.listEntries();
    this.pushState();
  }

  private shownMessageCount(): number {
    const { shownMessages } = this;
    return shownMessages?.conversationId === this.activeConversation.meta.id ? shownMessages.count : SNAPSHOT_MESSAGES;
  }

  private buildStateSnapshot(): HarnessStateSnapshot {
    const messages = this.activeConversation.messages.slice(-this.shownMessageCount());
    const agg = this.quotaAggregator.getState();
    const allRuns = this.subagentManager.getRuns();
    // Hide the internal orchestrator run from the Subagent Dock list unless it's not the main chat turn
    const subagents = allRuns.filter((r) => r.role !== 'Orchestrator').map((r) => ({
      ...r,
      toolCalls: snapshotToolCalls(r.toolCalls),
      toolCallCount: r.toolCallCount ?? r.toolCalls.length,
    }));

    const activeOrch = this.activeOrchestratorRunId
      ? this.subagentManager.getRun(this.activeOrchestratorRunId)
      : undefined;

    return {
      quotas: agg.quotas,
      usageResets: activeUsageResets(this.usageResets, agg.quotas),
      models: agg.models,
      colabModelCheck: this.colabAdapter.modelCheck,
      lmStudioConfig: this.lmStudioAdapter.getConfig(),
      lmStudioCatalog: this.lmStudioCatalog.map((m) => ({ ...m })),
      cliUpdateConfig: this.cliUpdateManager.getConfig(),
      cliUpdates: this.cliUpdateManager.getStatuses(),
      vexilUpdateConfig: this.vexilUpdater.getConfig(),
      vexilUpdateStatus: this.vexilUpdater.getStatus(),
      activeConversationId: this.activeConversation.meta.id,
      conversations: [...this.conversationList],
      messages: messages.map((m) => (m.toolCalls ? { ...m, toolCalls: snapshotToolCalls(m.toolCalls) } : m)),
      earlierMessageCount: this.activeConversation.messages.length - messages.length,
      queuedMessages: [...this.queuedMessages],
      subagents,
      presets: [...this.presets],
      pendingApprovals: this.subagentManager.getPendingApprovals(),
      workspaceRoot: this.workspaceRoot,
      unattended: this.activeConversation.unattended,
      savedQuestions: this.activeConversation.savedQuestions,
      pendingQuestions: this.activeConversation.followUp
        ? [this.activeConversation.followUp] : this.subagentManager.getPendingUserQuestions(),
      pendingSubagentQuestions: this.subagentManager.getPendingSubagentQuestions(),
      orchestratorActivity: this.computeOrchestratorActivity(),
      initialQuotaSyncDone: this.initialQuotaSyncDone,
      memoryEntries: [...this.memoryEntries],
      memoryWorkspaceDir: this.memoryManager.getWorkspaceDir(),
      memoryGlobalDir: this.memoryManager.getGlobalDir(),
      usageDisplayMode: this.usageDisplayMode,
      orchestratorConfig: { ...this.orchestratorConfig },
      orchestratorPolicy: { ...this.orchestratorPolicy },
      usageCapPolicy: { ...this.usageCapPolicy },
      clusterConfig: this.clusterManager.getConfig(),
      clusterNodes: this.clusterManager.listNodes(),
      showHiddenModels: this.showHiddenModels,
      isOrchestratorBusy: this.startingTurn || Boolean(this.activeOrchestratorRunId),
      activeOrchestratorRun: activeOrch
        ? {
            runId: activeOrch.id,
            provider: activeOrch.provider,
            model: activeOrch.model,
            effort: activeOrch.effort,
          }
        : undefined,
      cleanStopState: this.cleanStopState
        ? {
            ...this.cleanStopState,
            remainingSubagentIds: [...this.cleanStopState.remainingSubagentIds],
          }
        : undefined,
    };
  }

  /**
   * Snapshots carry the whole session, so bursts of events are coalesced: the first goes out
   * immediately and the rest collapse into one trailing push of the then-current state.
   */
  private pushState(): void {
    if (this.pushTimer) {
      this.pushPending = true;
      return;
    }
    this.sendSnapshot(this.publish);
    if (this.pushIntervalMs <= 0) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      if (!this.pushPending) return;
      this.pushPending = false;
      this.pushState();
    }, this.pushIntervalMs);
  }

  sendSnapshot(send: (event: HelperEvent) => void): void {
    const snapshot = this.buildStateSnapshot();
    const runningSubagents = snapshot.subagents.filter(
      (s) =>
        s.status === 'running' ||
        s.status === 'waiting_approval' ||
        s.status === 'waiting_for_quota',
    ).length;
    send({ type: 'status', quotas: snapshot.quotas, mode: snapshot.usageDisplayMode, running: runningSubagents });
    send({ type: 'state_snapshot', state: snapshot });
  }

  private toast(level: 'info' | 'warning' | 'error', message: string): void {
    this.publish({ type: 'toast', level, message });
  }

  private onProviderIdle(provider: ProviderId): void {
    const cli = CliProviderIdSchema.safeParse(provider);
    if (cli.success) this.cliUpdateManager.onProviderIdle(cli.data);
    if (provider === 'colab') void this.quotaAggregator.refreshProvider(provider);
  }

  private isCliProviderBusy(provider: CliProviderId): boolean {
    if (this.startingTurn && this.orchestratorConfig.provider === provider) {
      return true;
    }
    if (!this.subagentManager) return false;
    return this.subagentManager
      .getRuns()
      .some(
        (r) =>
          r.provider === provider &&
          (r.status === 'running' ||
            r.status === 'queued' ||
            r.status === 'waiting_approval' ||
            r.status === 'waiting_for_quota'),
      );
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const savedRuns = this.runStore.close();
    this.manualStopRequested = true;
    this.pendingForcedSwitch = undefined;
    this.cliUpdateManager.stopScheduler();
    this.vexilUpdater.stopScheduler();
    this.clearPendingSubagentWake();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    clearTimeout(this.pushTimer);
    this.subagentQuestionAttempts.clear();
    this.clusterWorkerListeners.clear();
    this.clusterManager.dispose();
    const stopped = this.subagentManager.disposeAll();
    this.quotaAggregator.dispose();
    await Promise.all([
      savedRuns,
      this.persistChain,
      stopped,
      this.controlBridge.stop(),
      ...Object.values(this.adapters).map(a => a.dispose()),
      this.registry.disposeAll(),
    ]);
  }
}

/** Only the id since 0.1.39, which stores the runs themselves; older versions wrote all fields. */
type HotUpdateHandoffSubagent = { previousRunId: string } & Partial<Pick<SubagentRun,
  'role' | 'provider' | 'model' | 'effort' | 'permissionMode' | 'workspaceMode' | 'cwd' | 'worktreePath' |
  'sessionId' | 'prompt' | 'attachments' | 'todos' | 'hostId' | 'hostname' | 'remoteWorkspaceRoot' |
  'conversationId' | 'turnMessageId'>> & { outputTail?: string };

function runFromOldHandoff({ previousRunId, outputTail, ...saved }: HotUpdateHandoffSubagent, createdAt: string): SubagentRun {
  return {
    ...(saved as SubagentRun),
    id: previousRunId,
    todos: saved.todos ?? [],
    status: 'running',
    startedAt: createdAt,
    outputText: outputTail ?? '',
    thoughtsText: '',
    toolCalls: [],
    updates: [],
    // Its worktree was in the shared folder exactly when it lies on this PC.
    sharedFolder: saved.hostId && saved.worktreePath && existsSync(saved.worktreePath) ? true : undefined,
  };
}

interface HotUpdateHandoffState {
  version: 1;
  createdAt: string;
  workspaceRoot: string;
  conversationId: string;
  orchestrator: {
    wasBusy: boolean;
    provider?: ProviderId;
    model?: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    sessionId?: string;
    partialOutput?: string;
    originalPrompt?: string;
  };
  activeSubagents: HotUpdateHandoffSubagent[];
  /** Finished runs whose result the orchestrator has not seen yet. */
  unreportedRunIds?: string[];
  queuedMessages: QueuedChatMessage[];
  waitingForQuotaRecovery: boolean;
  quotaRecoveryReason?: string;
}

function formatSubagentQuestionTriagePrompt(
  questions: readonly PendingSubagentQuestion[],
  isRetry: boolean,
): string {
  const header = isRetry
    ? '[SUBAGENT QUESTION REMINDER] One or more pending subagent questions are still unresolved. You MUST resolve every question below before finishing this turn.'
    : '[SUBAGENT QUESTION ROUTED TO ORCHESTRATOR] A running subagent asked a question that has been routed to you first instead of being shown to the user.';

  const instructions = [
    'Decide how to handle each question promptly without blocking on long work:',
    '1. If you already know the answer from the conversation, workspace context, or shared memory, call `answer_subagent_question` with `questionId` and `answer`.',
    '2. If answering requires non-trivial investigation, running commands/builds/tests, or making changes, delegate that work to a subagent (or tell the asking worker / a peer subagent how to proceed) — NEVER run long-running commands or edits yourself. Only do a quick (<5s) memory or handoff check directly before calling `answer_subagent_question`.',
    '3. If a user decision or preference is genuinely required, forward the question to the user via `ask_user` with `relayToSubagentQuestionId` set to `questionId` so the user answer is automatically delivered back to the subagent.',
  ].join('\n');

  const items = questions.map((q) => {
    const lines = [
      `- questionId: ${q.id}`,
      `  subagent: ${q.role} (${q.provider}/${q.model}, runId: ${q.runId})`,
      `  question: ${q.question}`,
    ];
    if (q.context) {
      lines.push(`  context: ${q.context}`);
    }
    if (q.options.length > 0) {
      const optText = q.options
        .map((o) => (o.description ? `${o.label} (${o.description})` : o.label))
        .join(', ');
      lines.push(`  suggestedOptions: ${optText}`);
    }
    return lines.join('\n');
  });

  return `${header}\n\n${instructions}\n\nPending subagent question(s):\n${items.join('\n\n')}`;
}

function formatSubagentCompletionEventPrompt(
  finishedRuns: readonly SubagentRun[],
  stillRunning: readonly SubagentRun[],
): string {
  const sections: string[] = [
    `[SUBAGENT STOPPED EVENT] ${finishedRuns.length} subagent${finishedRuns.length > 1 ? 's' : ''} stopped and triggered an event-driven ping:`,
  ];

  for (const run of finishedRuns) {
    const hostTag = run.hostname ? `, host=${run.hostname}` : '';
    const lines = [
      `- ${run.role} (runId=${run.id}, ${run.provider}/${run.model}${hostTag}, status=${run.status})`,
    ];
    if (run.todos.length > 0) {
      const done = run.todos.filter((t) => t.status === 'completed').length;
      lines.push(`  checklist: ${done}/${run.todos.length} completed`);
    }
    if (run.changedFiles && run.changedFiles.length > 0) {
      lines.push(`  changedFiles: ${run.changedFiles.slice(0, 12).join(', ')}`);
    }
    if (run.error) {
      lines.push(`  error: ${run.error}`);
    }
    if (run.outputText.trim()) {
      lines.push(`  outputTail:\n${run.outputText.trim().slice(-1200)}`);
    } else {
      lines.push(
        '  output: (none — this subagent stopped without producing text output; check changed files/memory or decide whether to retry/reassign)',
      );
    }
    sections.push(lines.join('\n'));
  }

  if (stillRunning.length > 0) {
    const runningLines = stillRunning.map(
      (r) => `- ${r.role} (runId=${r.id}, ${r.provider}/${r.model}${r.hostname ? `, host=${r.hostname}` : ''}, status=${r.status}${r.latestStep ? `, step="${r.latestStep}"` : ''})`,
    );
    sections.push(`Still running:\n${runningLines.join('\n')}`);
  }

  sections.push(
    'Check whether you want to act on the stopped subagent(s) above (e.g. inspect/merge results, retry or reassign if one failed, was cancelled, or returned no output, steer remaining workers, or spawn follow-up work — do NOT run merges, builds, tests, or edits yourself). If other subagents are still running and no action is needed yet, reply briefly and yield cleanly — Vexil will ping you again whenever another subagent stops or asks a question.',
  );
  return sections.join('\n\n');
}

const SNAPSHOT_MESSAGES = 50;
const SNAPSHOT_TOOL_CALLS = 50;
const SNAPSHOT_ARGS_CHARS = 300;

/**
 * Snapshots repeat the whole session several times a second, and long sessions collect thousands of tool
 * calls. They carry what the UI displays: the latest calls, shortened, without results.
 */
function snapshotToolCalls(calls: readonly ToolCallRecord[]): ToolCallRecord[] {
  const start = calls.length - SNAPSHOT_TOOL_CALLS;
  return calls
    .filter((call, i) => i >= start || call.status === 'running')
    .map(({ resultPreview: _, ...call }) => ({ ...call, argsPreview: call.argsPreview.slice(0, SNAPSHOT_ARGS_CHARS) }));
}

function formatQuotaResetEventPrompt(
  previousReason: string,
  candidates: ReturnType<typeof delegationOptions>['candidates'],
): string {
  const lines: string[] = [
    '[QUOTA RESET / SUBAGENT MODELS AVAILABLE EVENT]',
    'Usage quota has reset and subagent models are available again.',
    `Previous pause reason: ${previousReason}`,
    '',
    'Newly available subagent models:',
  ];

  for (const c of candidates.slice(0, 12)) {
    const parts: string[] = [];
    if (c.isLocal) {
      parts.push('local · unlimited');
    } else {
      if (c.remaining5hPercent !== undefined) parts.push(`5h: ${Math.round(c.remaining5hPercent)}%`);
      if (c.remainingWeeklyPercent !== undefined) parts.push(`7d: ${Math.round(c.remainingWeeklyPercent)}%`);
    }
    const meta = parts.length > 0 ? ` (${parts.join(', ')})` : '';
    lines.push(`- ${c.provider}/${c.model}${meta}`);
  }

  lines.push(
    '',
    'Review the paused job / shared memory handoffs and resume delegating work to subagents via `spawn_subagent` (or report to the user if nothing further is needed).',
  );
  return lines.join('\n');
}

function buildCleanStopOrchestratorPrompt(
  stoppedSubagents: readonly SubagentRun[],
  userNote?: string,
): string {
  const sections: string[] = [
    '[CLEAN STOP — FINAL ORCHESTRATOR HANDOFF]',
    'The user requested a clean stop of the entire session. All subagents have now stopped.',
    'Do NOT spawn any new subagents or start new tasks.',
    '1. Consolidate the current state and write a master takeover/handoff note via `memory_write` (`category: "handoffs"`, tags `["clean-stop", "handoff"]`) covering: overall status, every subagent handoff/branch/worktree, any remaining work, and the exact prompt to resume cleanly.',
    '2. Reply to the user with a concise summary including the saved handoff file path, then stop cleanly.',
  ];

  if (userNote) {
    sections.push(`User note: ${userNote}`);
  }

  if (stoppedSubagents.length > 0) {
    const lines = stoppedSubagents.map((r) => {
      const done = r.todos.filter((t) => t.status === 'completed').length;
      const todoTag = r.todos.length > 0 ? `, checklist=${done}/${r.todos.length}` : '';
      const wtTag = r.worktreePath ? `, worktree="${r.worktreePath}"` : '';
      const tail = r.outputText.trim() ? `\n    outputTail: ${r.outputText.trim().slice(-400)}` : '';
      return `- ${r.role} (${r.provider}/${r.model}, status=${r.status}${todoTag}${wtTag})${tail}`;
    });
    sections.push(`Subagents that just stopped:\n${lines.join('\n')}`);
  }

  return sections.join('\n\n');
}

