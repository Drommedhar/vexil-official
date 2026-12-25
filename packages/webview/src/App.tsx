import React, { useEffect, useRef, useState } from 'react';
import {
  EFFORT_LABELS,
  PROVIDER_DISPLAY_NAMES,
  createToolDisplayOptions,
  formatToolCallDisplay,
  modelSupportsEffort,
  type AttachmentRef,
  type EffortLevel,
  type HarnessStateSnapshot,
  type HostToWebviewMessage,
  type PermissionMode,
  type ProviderId,
  type RemoteStateSnapshot,
  type StandaloneWorkspaceState,
} from '@drommedhar/shared';
import { isStandaloneMode, postToHost } from './vscodeApi.js';
import { UsageHud } from './components/UsageHud.js';
import { HostSwitcher } from './components/HostSwitcher.js';
import { WorkspaceBar } from './components/WorkspaceBar.js';
import { DiffViewerModal, type DiffModalData } from './components/DiffViewerModal.js';
import { SubagentDock } from './components/SubagentDock.js';
import { ManualDispatchModal } from './components/ManualDispatchModal.js';
import { MemoryDrawer } from './components/MemoryDrawer.js';
import { MarkdownContent } from './components/MarkdownContent.js';
import { HistoryDrawer } from './components/HistoryDrawer.js';
import { AttachButtons, AttachmentStrip, handleImageTransfer } from './components/AttachmentStrip.js';
import { AtMentionTextarea } from './components/AtMentionTextarea.js';
import { UnifiedModelPicker } from './components/UnifiedModelPicker.js';
import { SettingsView } from './components/SettingsView.js';
import { QuestionCard } from './components/QuestionCard.js';
import { RunwayBadge } from './components/RunwayBadge.js';
import { previewLatestLine, previewLatestToolCall } from './components/previewHelpers.js';
import {
  ArrowDownIcon,
  BotLayersIcon,
  CheckIcon,
  GaugeIcon,
  HistoryIcon,
  MemoryIcon,
  PaperclipIcon,
  PlayIcon,
  PlusIcon,
  ProviderIcon,
  QueueIcon,
  SendIcon,
  SettingsIcon,
  SparklesIcon,
  SpinnerIcon,
  SteerIcon,
  StopIcon,
  TerminalIcon,
  UserIcon,
  VexilLogo,
  WorkspaceIcon,
  XIcon,
} from './components/Icons.js';

type ActiveView = 'workspace' | 'memory' | 'history' | 'settings';

export const App: React.FC = () => {
  const [state, setState] = useState<HarnessStateSnapshot | null>(null);
  const [remoteState, setRemoteState] = useState<RemoteStateSnapshot | null>(null);
  const [standaloneWorkspace, setStandaloneWorkspace] = useState<StandaloneWorkspaceState | null>(null);
  const [diffModal, setDiffModal] = useState<DiffModalData | null>(null);
  const [showUpdatePopover, setShowUpdatePopover] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [splashPathInput, setSplashPathInput] = useState('');
  const [activeView, setActiveView] = useState<ActiveView>('workspace');
  const [showSpawnPanel, setShowSpawnPanel] = useState(false);
  const [input, setInput] = useState('');
  const [composerAttachments, setComposerAttachments] = useState<AttachmentRef[]>([]);
  const [dispatchAttachments, setDispatchAttachments] = useState<AttachmentRef[]>([]);
  const [toast, setToast] = useState<{ level: 'info' | 'warning' | 'error'; message: string } | null>(
    null,
  );
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [subagentScope, setSubagentScope] = useState<'relevant' | 'all'>('relevant');
  const [compactSubagents, setCompactSubagents] = useState(false);
  const [showQuickSwitch, setShowQuickSwitch] = useState(false);
  const [quickSwitchProvider, setQuickSwitchProvider] = useState<ProviderId>('codex');
  const [quickSwitchModel, setQuickSwitchModel] = useState<string>('');
  const [quickSwitchEffort, setQuickSwitchEffort] = useState<EffortLevel>('high');
  const [quickSwitchNote, setQuickSwitchNote] = useState('');

  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'state_snapshot') {
        setState(msg.state);
      } else if (msg.type === 'remote_state') {
        setRemoteState(msg.remote);
      } else if (msg.type === 'standalone_workspace_state') {
        setStandaloneWorkspace(msg.workspace);
      } else if (msg.type === 'diff_content') {
        if (isStandaloneMode()) {
          setDiffModal({
            runId: msg.runId,
            title: msg.title,
            content: msg.content,
            isRemote: msg.isRemote,
            hostname: msg.hostname,
          });
        }
      } else if (msg.type === 'stream_delta') {
        setState((prev) => {
          if (!prev) return prev;
          if (msg.target === 'orchestrator') {
            const messages = prev.messages.map((m) => {
              if (m.id !== msg.messageId) return m;
              if (msg.kind === 'text') {
                return { ...m, content: m.content + msg.delta, isStreaming: true };
              }
              return { ...m, thoughts: (m.thoughts ?? '') + msg.delta, isStreaming: true };
            });
            return {
              ...prev,
              messages,
              orchestratorActivity: msg.activity
                ? {
                    ...msg.activity,
                    latestStep: msg.latestStep ?? msg.activity.latestStep,
                  }
                : msg.latestStep
                  ? { ...prev.orchestratorActivity, latestStep: msg.latestStep }
                  : prev.orchestratorActivity,
            };
          }
          const subagents = prev.subagents.map((s) => {
            if (s.id !== msg.runId) return s;
            const latestStep = msg.latestStep ?? s.latestStep;
            const hasChars = msg.delta.trim().length > 0;
            if (msg.kind === 'text') {
              return {
                ...s,
                outputText: s.outputText + msg.delta,
                latestStep,
                lastActivityKind: hasChars ? ('text' as const) : s.lastActivityKind,
              };
            }
            return {
              ...s,
              thoughtsText: s.thoughtsText + msg.delta,
              latestStep,
              lastActivityKind: hasChars ? ('thought' as const) : s.lastActivityKind,
              thoughtsUpdatedAt: hasChars ? new Date().toISOString() : s.thoughtsUpdatedAt,
            };
          });
          return {
            ...prev,
            subagents,
            orchestratorActivity: msg.activity ?? prev.orchestratorActivity,
          };
        });
      } else if (msg.type === 'toast') {
        setToast({ level: msg.level, message: msg.message });
      } else if (msg.type === 'attachments_added') {
        const setter =
          msg.target === 'dispatch' ? setDispatchAttachments : setComposerAttachments;
        setter((prev) => {
          const existingPaths = new Set(prev.map((a) => `${a.path}|${a.lineRange ?? ''}`));
          const additions = msg.attachments.filter(
            (a) => !existingPaths.has(`${a.path}|${a.lineRange ?? ''}`),
          );
          return [...prev, ...additions];
        });
      }
    };

    window.addEventListener('message', onMessage);
    postToHost({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Global drag-and-drop support for files & images (especially useful in Standalone App)
  useEffect(() => {
    let dragDepth = 0;
    const onDragEnter = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        dragDepth += 1;
        setIsDragOver(true);
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
      }
    };
    const onDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setIsDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      dragDepth = 0;
      setIsDragOver(false);
      if (e.defaultPrevented) return;
      handleImageTransfer(e, showSpawnPanel ? 'dispatch' : 'composer');
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [showSpawnPanel]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  // Live elapsed timer for Orchestrator activity pill
  useEffect(() => {
    if (!state?.isOrchestratorBusy) {
      setElapsedSec(0);
      return;
    }
    const startedMs = state.orchestratorActivity.startedAt
      ? Date.parse(state.orchestratorActivity.startedAt)
      : Date.now();
    const tick = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedMs) / 1000)));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [state?.isOrchestratorBusy, state?.orchestratorActivity.startedAt]);

  // Smart auto-scroll: keeps chat pinned to bottom during streaming & new questions/messages
  const lastMsg = state?.messages[state.messages.length - 1];
  const scrollTrigger = `${state?.messages.length ?? 0}|${lastMsg?.content.length ?? 0}|${lastMsg?.thoughts?.length ?? 0}|${state?.pendingQuestions.length ?? 0}|${state?.pendingApprovals.length ?? 0}|${state?.orchestratorActivity.phase ?? ''}|${state?.orchestratorActivity.latestStep ?? ''}`;

  useEffect(() => {
    if (!pinnedToBottom || activeView !== 'workspace') return;
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollTrigger, pinnedToBottom, activeView]);

  const chatVisible = Boolean(state) && activeView === 'workspace';
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !chatVisible || !pinnedToBottom) return;
    const observer = new ResizeObserver(() => { el.scrollTop = el.scrollHeight; });
    observer.observe(el);
    return () => observer.disconnect();
  }, [chatVisible, pinnedToBottom]);

  const handleChatScroll = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distanceFromBottom < 48);
  };

  const jumpToBottom = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setPinnedToBottom(true);
  };

  if (!state) {
    const needsStandaloneFolder =
      standaloneWorkspace?.isStandalone &&
      !standaloneWorkspace.workspaceRoot &&
      remoteState?.activeTarget.mode !== 'remote';
    return (
      <div className="dh-empty vx-splash">
        <VexilLogo size={36} className="vx-ico-accent vx-pulse-ico" />
        <div className="vx-empty-title">
          {needsStandaloneFolder
            ? 'Open a Workspace Folder'
            : remoteState?.activeTarget.mode === 'remote'
              ? `Connecting to ${remoteState.activeTarget.hostname}…`
              : 'Starting Vexil…'}
        </div>
        {needsStandaloneFolder && (
          <div className="vx-standalone-splash-card">
            <p style={{ margin: 0, fontSize: 12, color: 'var(--dh-muted)', textAlign: 'center' }}>
              Pick a local project folder to run Vexil standalone, or connect to another PC on your network.
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="dh-btn dh-btn-primary"
                onClick={() =>
                  postToHost({ type: 'standalone_pick_workspace_folder', mode: 'switch' })
                }
              >
                <WorkspaceIcon size={13} />
                <span>Choose Workspace Folder…</span>
              </button>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const trimmed = splashPathInput.trim();
                if (!trimmed) return;
                postToHost({ type: 'standalone_set_workspace', workspaceRoot: trimmed });
                setSplashPathInput('');
              }}
              className="vx-host-pair-row"
            >
              <input
                type="text"
                className="dh-input"
                placeholder="Or paste folder path (e.g. D:\git\MyProject)…"
                value={splashPathInput}
                onChange={(e) => setSplashPathInput(e.target.value)}
              />
              <button type="submit" className="dh-btn" disabled={!splashPathInput.trim()}>
                Open
              </button>
            </form>
            {standaloneWorkspace.recentWorkspaces.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, width: '100%' }}>
                <div className="vx-host-section-label">Recent Workspaces</div>
                {standaloneWorkspace.recentWorkspaces.slice(0, 6).map((recent) => (
                  <button
                    key={recent}
                    type="button"
                    className="dh-btn"
                    style={{ justifyContent: 'flex-start', textAlign: 'left', overflow: 'hidden' }}
                    onClick={() =>
                      postToHost({ type: 'standalone_set_workspace', workspaceRoot: recent })
                    }
                    title={recent}
                  >
                    <WorkspaceIcon size={12} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {recent}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {remoteState?.activeTarget.error && (
          <div style={{ fontSize: 12, color: 'var(--dh-warn)', maxWidth: 420, textAlign: 'center' }}>
            {remoteState.activeTarget.error}
          </div>
        )}
        {remoteState && (
          <div style={{ marginTop: 12 }}>
            <HostSwitcher remoteState={remoteState} />
          </div>
        )}
      </div>
    );
  }

  const orch = state.orchestratorConfig;
  const visibleModels = state.models.filter((m) => state.showHiddenModels || !m.isHidden);
  const selectedModel =
    visibleModels.find((m) => m.provider === orch.provider && m.id === orch.model) ??
    visibleModels.find((m) => m.provider === orch.provider) ??
    visibleModels[0];
  const supportedEfforts = selectedModel?.supportedEfforts ?? [
    'default',
    'low',
    'medium',
    'high',
  ];
  const selectedSupportsEffort = modelSupportsEffort(selectedModel);
  const effectiveSelectedEffort: EffortLevel = selectedSupportsEffort ? orch.effort : 'default';
  const activeRun = state.activeOrchestratorRun;
  const composerModelId = selectedModel?.id ?? orch.model;
  const composerProvider = selectedModel?.provider ?? orch.provider;
  const pickerDiffersFromActiveRun = Boolean(
    activeRun &&
      (activeRun.provider !== composerProvider ||
        activeRun.model !== composerModelId ||
        activeRun.effort !== effectiveSelectedEffort),
  );
  const runningSubagents = state.subagents.filter(
    (s) =>
      s.status === 'running' ||
      s.status === 'waiting_approval' ||
      s.status === 'waiting_for_quota',
  ).length;
  const toolDisplayOpts = createToolDisplayOptions(state.subagents);

  // Relevant subagents for split workspace: currently live/working OR belonging strictly to the latest message turn
  const latestNonSteerUserMsg = [...state.messages]
    .reverse()
    .find((m) => m.role === 'user' && !m.isSteer);
  const latestAssistantMsg = [...state.messages].reverse().find((m) => m.role === 'assistant');
  const assistantMatchesLatestTurn = Boolean(
    latestAssistantMsg &&
      (!latestNonSteerUserMsg || latestAssistantMsg.createdAt >= latestNonSteerUserMsg.createdAt),
  );
  const latestTurnIds = new Set(
    (assistantMatchesLatestTurn
      ? [latestAssistantMsg?.id, latestNonSteerUserMsg?.id]
      : [latestNonSteerUserMsg?.id]
    ).filter((id): id is string => Boolean(id)),
  );
  const latestOrchRunIds = new Set(
    assistantMatchesLatestTurn ? (latestAssistantMsg?.subagentIds ?? []) : [],
  );
  const pendingQuestionRunIds = new Set(state.pendingSubagentQuestions.map((q) => q.runId));

  const relevantSubagents = state.subagents.filter((s) => {
    const isLive =
      s.status === 'running' ||
      s.status === 'queued' ||
      s.status === 'waiting_approval' ||
      s.status === 'waiting_for_quota' ||
      pendingQuestionRunIds.has(s.id);
    if (isLive) return true;

    if (s.conversationId !== state.activeConversationId) return false;
    if (state.messages.length === 0) return !s.turnMessageId;

    if (s.turnMessageId) return latestTurnIds.has(s.turnMessageId);
    if (s.parentRunId && latestOrchRunIds.has(s.parentRunId)) return true;
    return false;
  });

  const displayedSubagents = subagentScope === 'relevant' ? relevantSubagents : state.subagents;
  const selectedProviderSnap = selectedModel ? state.quotas[selectedModel.provider] : undefined;
  const isHardProviderUnavailable =
    selectedProviderSnap?.availability === 'cli_missing' ||
    selectedProviderSnap?.availability === 'unauthenticated';
  const sendBlockedByCap =
    selectedModel &&
    !selectedModel.isAvailable &&
    (isHardProviderUnavailable || state.usageCapPolicy.behavior === 'fail');

  const updateOrchConfig = (patch: Partial<HarnessStateSnapshot['orchestratorConfig']>) => {
    postToHost({
      type: 'update_orchestrator_config',
      provider: patch.provider ?? orch.provider,
      model: patch.model ?? orch.model,
      effort: patch.effort ?? orch.effort,
      permissionMode: patch.permissionMode ?? orch.permissionMode,
    });
  };

  const openQuickSwitch = () => {
    if (showQuickSwitch) {
      setShowQuickSwitch(false);
      return;
    }
    const baseProvider = composerProvider;
    const baseModel = composerModelId;
    const baseEffort = effectiveSelectedEffort;
    setQuickSwitchProvider(baseProvider);
    setQuickSwitchModel(baseModel);
    setQuickSwitchEffort(baseEffort);
    setQuickSwitchNote('');
    setShowQuickSwitch(true);
  };

  const triggerForceSwitch = (
    provider: ProviderId,
    modelId: string,
    effort: EffortLevel,
    note?: string,
  ) => {
    const targetDesc = visibleModels.find((m) => m.provider === provider && m.id === modelId);
    const cleanEffort: EffortLevel = modelSupportsEffort(targetDesc) ? effort : 'default';
    postToHost({
      type: 'force_switch_orchestrator',
      provider,
      model: modelId,
      effort: cleanEffort,
      permissionMode: orch.permissionMode,
      note: note?.trim() || undefined,
    });
    setShowQuickSwitch(false);
    setQuickSwitchNote('');
    setPinnedToBottom(true);
  };

  const triggerComposerForceSwitch = () => {
    const note = input.trim();
    if (note) setInput('');
    triggerForceSwitch(composerProvider, composerModelId, effectiveSelectedEffort, note || undefined);
  };

  const latestAssistantDiffers = Boolean(
    latestAssistantMsg &&
      (latestAssistantMsg.provider !== composerProvider ||
        latestAssistantMsg.model !== composerModelId ||
        (latestAssistantMsg.effort ?? 'default') !== effectiveSelectedEffort),
  );
  const canIdleTakeover =
    !state.isOrchestratorBusy &&
    (runningSubagents > 0 || state.pendingSubagentQuestions.length > 0 || state.messages.length > 0) &&
    (latestAssistantDiffers || runningSubagents > 0 || state.pendingSubagentQuestions.length > 0);
  const quickSwitchModelDesc =
    visibleModels.find((m) => m.provider === quickSwitchProvider && m.id === quickSwitchModel) ??
    visibleModels.find((m) => m.provider === quickSwitchProvider) ??
    visibleModels[0];
  const quickSwitchSupportsEffort = modelSupportsEffort(quickSwitchModelDesc);

  const handleSend = (busyMode: 'queue' | 'steer' = 'queue') => {
    const trimmed = input.trimEnd();
    if (!trimmed && composerAttachments.length === 0) return;
    const modelId = selectedModel?.id ?? orch.model;
    const providerId = selectedModel?.provider ?? orch.provider;

    if (state.isOrchestratorBusy && busyMode === 'steer') {
      postToHost({
        type: 'steer_orchestrator',
        text: trimmed,
        attachments: composerAttachments.length > 0 ? [...composerAttachments] : undefined,
      });
    } else {
      postToHost({
        type: 'send_chat',
        text: trimmed,
        provider: providerId,
        model: modelId,
        effort: orch.effort,
        permissionMode: orch.permissionMode,
        attachments: composerAttachments.length > 0 ? [...composerAttachments] : undefined,
        busyMode,
      });
    }

    setInput('');
    setComposerAttachments([]);
    setPinnedToBottom(true);
    setActiveView('workspace');
  };

  const activity = state.orchestratorActivity;

  return (
    <div className="dh-app">
      {/* Unified Header: Brand + Hoverable Usage Pills + Clean View Navigation */}
      <header className="dh-topbar">
        <div className="vx-topbar-left">
          <div className="vx-brand" title="Vexil — Multi-Provider AI Agent Harness">
            <VexilLogo size={18} className="vx-brand-logo" />
            <span className="vx-brand-name">Vexil</span>
          </div>
          <WorkspaceBar workspace={standaloneWorkspace} />
          <HostSwitcher remoteState={remoteState} />
          <UsageHud quotas={state.quotas} displayMode={state.usageDisplayMode} />
          {state.vexilUpdateStatus &&
            ((state.vexilUpdateStatus.state === 'update_available' &&
              state.vexilUpdateStatus.latestVersion &&
              state.vexilUpdateStatus.latestVersion !== state.vexilUpdateStatus.dismissedVersion) ||
              state.vexilUpdateStatus.state === 'downloading' ||
              state.vexilUpdateStatus.state === 'installing') && (
              <div className="vx-update-pill-wrap">
                <button
                  type="button"
                  className="vx-update-pill"
                  onClick={() => setShowUpdatePopover((v) => !v)}
                  title={`Vexil v${state.vexilUpdateStatus.latestVersion} available — click to update`}
                >
                  {state.vexilUpdateStatus.state === 'downloading' ? (
                    <>
                      <SpinnerIcon size={11} />
                      <span>Downloading {state.vexilUpdateStatus.downloadProgressPercent ?? 0}%</span>
                    </>
                  ) : state.vexilUpdateStatus.state === 'installing' ? (
                    <>
                      <SpinnerIcon size={11} />
                      <span>Updating…</span>
                    </>
                  ) : (
                    <>
                      <span className="vx-update-dot" />
                      <span>Update v{state.vexilUpdateStatus.latestVersion}</span>
                    </>
                  )}
                </button>
                {showUpdatePopover && state.vexilUpdateStatus.state === 'update_available' && (
                  <div className="vx-update-popover">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                      <strong>Vexil v{state.vexilUpdateStatus.latestVersion} Ready</strong>
                      <button
                        type="button"
                        className="dh-btn dh-btn-ghost"
                        onClick={() => setShowUpdatePopover(false)}
                        aria-label="Close"
                      >
                        <XIcon size={12} />
                      </button>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
                      Current: v{state.vexilUpdateStatus.currentVersion} · Hot Update checkpoints &amp;
                      resumes active agents automatically.
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                      <button
                        type="button"
                        className="dh-btn dh-btn-primary"
                        onClick={() => {
                          setShowUpdatePopover(false);
                          postToHost({ type: 'install_vexil_update', strategy: 'handoff' });
                        }}
                      >
                        Hot Update Now
                      </button>
                      <button
                        type="button"
                        className="dh-btn"
                        onClick={() => {
                          setShowUpdatePopover(false);
                          postToHost({ type: 'install_vexil_update', strategy: 'wait' });
                        }}
                      >
                        When Idle
                      </button>
                      <button
                        type="button"
                        className="dh-btn"
                        onClick={() => {
                          setShowUpdatePopover(false);
                          if (state.vexilUpdateStatus?.latestVersion) {
                            postToHost({
                              type: 'dismiss_vexil_update',
                              version: state.vexilUpdateStatus.latestVersion,
                            });
                          }
                        }}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>

        <nav className="dh-nav-row" aria-label="Main navigation">
          <div className="vx-nav-segmented">
            <button
              type="button"
              className={`vx-nav-tab ${activeView === 'workspace' ? 'active' : ''}`}
              onClick={() => setActiveView('workspace')}
            >
              <WorkspaceIcon size={13} />
              <span>Workspace</span>
              {runningSubagents > 0 && (
                <span className="vx-nav-badge live">{runningSubagents}</span>
              )}
            </button>
            <button
              type="button"
              className={`vx-nav-tab ${activeView === 'memory' ? 'active' : ''}`}
              onClick={() => setActiveView('memory')}
            >
              <MemoryIcon size={13} />
              <span>Memory</span>
              {state.memoryEntries.length > 0 && (
                <span className="vx-nav-badge">{state.memoryEntries.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`vx-nav-tab ${activeView === 'history' ? 'active' : ''}`}
              onClick={() => setActiveView('history')}
            >
              <HistoryIcon size={13} />
              <span>History</span>
              {state.conversations.length > 0 && (
                <span className="vx-nav-badge">{state.conversations.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`vx-nav-tab ${activeView === 'settings' ? 'active' : ''}`}
              onClick={() => setActiveView('settings')}
            >
              <SettingsIcon size={13} />
              <span>Settings</span>
            </button>
          </div>
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            onClick={() => {
              postToHost({ type: 'new_conversation' });
              setActiveView('workspace');
            }}
            title="Start a new chat (current chat is preserved in History)"
          >
            <PlusIcon size={13} />
            <span>New</span>
          </button>
        </nav>
      </header>

      {remoteState?.activeTarget.mode === 'remote' && (
        <div className="vx-remote-banner">
          <span>
            Remote host: <strong>{remoteState.activeTarget.hostname}</strong> ·{' '}
            <code>{remoteState.activeTarget.workspaceRoot}</code> — agents execute on{' '}
            {remoteState.activeTarget.hostname}
            {!remoteState.activeTarget.connected ? ' (reconnecting…)' : ''}
          </span>
          <button
            type="button"
            className="dh-btn"
            onClick={() => postToHost({ type: 'remote_select_target', mode: 'local' })}
          >
            Back to Local
          </button>
        </div>
      )}

      {/* Main Content Area */}
      {activeView === 'settings' ? (
        <SettingsView
          policy={state.orchestratorPolicy}
          usageCapPolicy={state.usageCapPolicy}
          lmStudioConfig={state.lmStudioConfig}
          lmStudioCatalog={state.lmStudioCatalog}
          cliUpdateConfig={state.cliUpdateConfig}
          cliUpdates={state.cliUpdates}
          models={state.models}
          quotas={state.quotas}
          presets={state.presets}
          usageDisplayMode={state.usageDisplayMode}
          showHiddenModels={state.showHiddenModels}
          localNetwork={remoteState?.localNetwork}
          clusterConfig={state.clusterConfig}
          clusterNodes={state.clusterNodes}
          vexilUpdateConfig={state.vexilUpdateConfig}
          vexilUpdateStatus={state.vexilUpdateStatus}
        />
      ) : activeView === 'memory' ? (
        <div className="dh-page-scroll">
          <MemoryDrawer
            entries={state.memoryEntries}
            workspaceDir={state.memoryWorkspaceDir}
            globalDir={state.memoryGlobalDir}
            onClose={() => setActiveView('workspace')}
          />
        </div>
      ) : activeView === 'history' ? (
        <div className="dh-page-scroll">
          <HistoryDrawer
            conversations={state.conversations}
            activeConversationId={state.activeConversationId}
            onClose={() => setActiveView('workspace')}
          />
        </div>
      ) : (
        /* Side-by-Side Split Editor Workspace: Left = Main Chat, Right = Subagent Tasks */
        <div className="dh-split-workspace">
          {/* LEFT PANE: Main Orchestrator Chat */}
          <section className="dh-chat-pane">
            <div className="dh-chat-scroll" ref={chatScrollRef} onScroll={handleChatScroll}>
              {state.messages.length === 0 ? (
                <div className="vx-welcome">
                  <div className="vx-welcome-badge">
                    <VexilLogo size={26} />
                  </div>
                  <h2 className="vx-welcome-title">Vexil Agent Harness</h2>
                  <p className="vx-welcome-sub">
                    Coordinate <strong>Codex</strong>, <strong>Claude Code</strong>, and{' '}
                    <strong>Antigravity</strong> in one workspace — with live quotas, shared memory,
                    and real-time subagent steering.
                  </p>
                  <div className="vx-welcome-grid">
                    <div className="vx-welcome-card">
                      <div className="vx-welcome-card-head">
                        <BotLayersIcon size={15} className="vx-ico-accent" />
                        <strong>Multi-Provider Fan-Out</strong>
                      </div>
                      <p>
                        Delegate tasks across providers with exact model, thinking effort, and Git
                        worktree isolation.
                      </p>
                    </div>
                    <div className="vx-welcome-card">
                      <div className="vx-welcome-card-head">
                        <GaugeIcon size={15} className="vx-ico-accent" />
                        <strong>Live Quotas &amp; Recovery</strong>
                      </div>
                      <p>
                        Hover any provider badge above for 5h/7d split buckets. Auto-fallback or
                        wait-for-reset on caps.
                      </p>
                    </div>
                    <div className="vx-welcome-card">
                      <div className="vx-welcome-card-head">
                        <SteerIcon size={15} className="vx-ico-accent" />
                        <strong>Queue &amp; Live Steer</strong>
                      </div>
                      <p>
                        Keep typing while an agent works — <code>Enter</code> queues your next turn,{' '}
                        <code>Ctrl+Enter</code> steers live.
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                state.messages.map((msg) => {
                  const isThinkingLive = Boolean(
                    msg.isStreaming && msg.thoughts && activity.phase === 'thinking',
                  );
                  if (msg.isSteer && msg.steerStatus === 'accepted') {
                    const preview = msg.content.replace(/\s+/g, ' ').trim();
                    const deliveryLabel = msg.steerDelivery
                      ? msg.steerDelivery.replace(/_/g, ' ')
                      : 'accepted';
                    return (
                      <details
                        key={msg.id}
                        className="dh-msg user is-steer steer-accepted"
                      >
                        <summary className="vx-steer-summary">
                          <span className="vx-msg-author">
                            <span className="vx-avatar-sm steer-ok">
                              <CheckIcon size={12} />
                            </span>
                            <strong>You</strong>
                            <span
                              className="dh-pill ok vx-pill-icon"
                              title={`Live steer ${deliveryLabel}`}
                            >
                              <CheckIcon size={10} />
                              <span>Steer accepted</span>
                            </span>
                          </span>
                          <span className="vx-steer-preview" title={preview}>
                            {preview}
                          </span>
                        </summary>
                        <div className="vx-steer-expanded">
                          {msg.attachments && msg.attachments.length > 0 && (
                            <AttachmentStrip attachments={msg.attachments} />
                          )}
                          <div className="dh-msg-body">
                            <MarkdownContent text={msg.content} />
                          </div>
                        </div>
                      </details>
                    );
                  }
                  const steerClass = msg.isSteer
                    ? msg.steerStatus === 'rejected'
                      ? 'is-steer steer-rejected'
                      : 'is-steer'
                    : '';
                  return (
                    <div
                      key={msg.id}
                      className={`dh-msg ${msg.role} ${steerClass} ${msg.isStreaming ? 'is-streaming' : ''}`}
                    >
                      <div className="dh-msg-header">
                        <span className="vx-msg-author">
                          <span
                            className={`vx-avatar-sm ${msg.role === 'user' ? (msg.steerStatus === 'rejected' ? 'steer-err' : 'user') : msg.provider ?? 'antigravity'}`}
                          >
                            {msg.role === 'user' ? (
                              msg.steerStatus === 'rejected' ? (
                                <XIcon size={12} />
                              ) : msg.isSteer ? (
                                <SteerIcon size={12} />
                              ) : (
                                <UserIcon size={12} />
                              )
                            ) : msg.provider ? (
                              <ProviderIcon provider={msg.provider} size={12} />
                            ) : (
                              <VexilLogo size={12} />
                            )}
                          </span>
                          <strong>{msg.role === 'user' ? 'You' : 'Orchestrator'}</strong>
                          {msg.isSteer && msg.steerStatus === 'rejected' ? (
                            <span className="dh-pill err vx-pill-icon">
                              <XIcon size={10} />
                              <span>Steer rejected</span>
                            </span>
                          ) : msg.isSteer && msg.steerStatus === 'pending' ? (
                            <span className="dh-pill warn vx-pill-icon">
                              <SpinnerIcon size={10} />
                              <span>Steering…</span>
                            </span>
                          ) : msg.isSteer ? (
                            <span className="dh-pill warn vx-pill-icon">
                              <SteerIcon size={10} />
                              <span>Steered live</span>
                            </span>
                          ) : null}
                          {msg.provider && (
                            <span className="vx-msg-model-meta">
                              {PROVIDER_DISPLAY_NAMES[msg.provider]} · {msg.model}
                              {msg.effort && msg.effort !== 'default'
                                ? ` · ${EFFORT_LABELS[msg.effort]}`
                                : ''}
                            </span>
                          )}
                        </span>
                        {msg.isStreaming && (
                          <span className="dh-activity-inline">
                            <SpinnerIcon size={12} className="vx-ico-accent" />
                            <span>{activity.label}</span>
                            {elapsedSec > 0 && <span className="vx-elapsed">{elapsedSec}s</span>}
                          </span>
                        )}
                      </div>

                      {msg.thoughts && (() => {
                        const latestThought = isThinkingLive
                          ? previewLatestLine(msg.thoughts, 110)
                          : '';
                        return (
                          <details
                            className="dh-thinking-box"
                            open={isThinkingLive}
                            style={{ marginBottom: 8 }}
                          >
                            <summary className="dh-thinking-summary">
                              <SparklesIcon
                                size={12}
                                className={isThinkingLive ? 'vx-pulse-ico' : ''}
                              />
                              <span className="vx-collapsible-label">
                                {isThinkingLive ? 'Thinking…' : 'Thought process'} (
                                {msg.thoughts.length} chars)
                              </span>
                              {latestThought && (
                                <span className="vx-collapsible-preview">{latestThought}</span>
                              )}
                            </summary>
                            <pre className="dh-thinking-body">{msg.thoughts}</pre>
                          </details>
                        );
                      })()}

                      {msg.toolCalls && msg.toolCalls.length > 0 && (() => {
                        const latestTool = previewLatestToolCall(
                          msg.toolCalls,
                          110,
                          toolDisplayOpts,
                        );
                        return (
                          <details className="dh-details vx-tool-box" style={{ marginBottom: 8 }}>
                            <summary className="vx-tool-summary">
                              <TerminalIcon size={12} />
                              <span className="vx-collapsible-label">
                                Tool activity ({msg.toolCalls.length}
                                {msg.toolCalls.some((t) => t.status === 'running')
                                  ? ' · running'
                                  : ''}
                                )
                              </span>
                              {latestTool && (
                                <span className="vx-collapsible-preview">{latestTool}</span>
                              )}
                            </summary>
                            {msg.toolCalls.map((t) => {
                              const formatted = formatToolCallDisplay(t, toolDisplayOpts);
                              return (
                                <div key={t.id} className="vx-tool-row">
                                  {t.status === 'running' ? (
                                    <SpinnerIcon size={11} />
                                  ) : t.status === 'failed' ? (
                                    <XIcon size={11} className="vx-ico-err" />
                                  ) : (
                                    <CheckIcon size={11} className="vx-ico-ok" />
                                  )}
                                  {formatted.isInternal ? (
                                    <strong>{formatted.label}</strong>
                                  ) : (
                                    <code>{formatted.label}</code>
                                  )}
                                  {formatted.detail && (
                                    <span className="vx-tool-args">{formatted.detail}</span>
                                  )}
                                </div>
                              );
                            })}
                          </details>
                        );
                      })()}

                      {msg.attachments && msg.attachments.length > 0 && (
                        <AttachmentStrip attachments={msg.attachments} />
                      )}

                      <div className="dh-msg-body">
                        {msg.content ? (
                          <MarkdownContent text={msg.content} />
                        ) : msg.isStreaming ? (
                          <span style={{ color: 'var(--dh-muted)', fontStyle: 'italic' }}>
                            {activity.label}
                            {activity.detail ? ` — ${activity.detail}` : ''}
                          </span>
                        ) : (
                          ''
                        )}
                      </div>

                      {msg.isSteer && msg.steerStatus === 'rejected' && (
                        <div className="vx-error-inline" style={{ marginTop: 6 }}>
                          <XIcon size={13} />
                          <span>
                            Steer rejected:{' '}
                            {msg.steerError || 'The orchestrator could not accept this live steer.'}
                          </span>
                        </div>
                      )}

                      {msg.error && (
                        <div className="vx-error-inline">
                          <XIcon size={13} />
                          <span>{msg.error}</span>
                        </div>
                      )}

                      {msg.isStreaming && (
                        <div className="dh-latest-step-line">
                          <SpinnerIcon size={12} className="vx-ico-accent" />
                          <span className="dh-latest-step-text">
                            {activity.latestStep ||
                              (activity.detail
                                ? `${activity.label} — ${activity.detail}`
                                : activity.label)}
                          </span>
                          {elapsedSec > 0 && (
                            <span className="dh-latest-step-time">{elapsedSec}s</span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              {/* Interactive Model Questions (Orchestrator or Escalated from Subagent) */}
              {state.pendingQuestions.map((q) => (
                <QuestionCard key={q.id} question={q} />
              ))}

              {/* Tool Approvals */}
              {state.pendingApprovals.map((app) => (
                <div key={app.id} className="dh-usage-card" style={{ borderColor: 'var(--dh-warn)' }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>
                    Approval Needed ({PROVIDER_DISPLAY_NAMES[app.provider]} · {app.toolName})
                  </div>
                  <div style={{ fontSize: 12, marginTop: 2 }}>{app.summary}</div>
                  <pre className="dh-pre">{app.argsPreview}</pre>
                  <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                    <button
                      type="button"
                      className="dh-btn dh-btn-primary"
                      onClick={() =>
                        postToHost({ type: 'respond_approval', approvalId: app.id, approved: true })
                      }
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className="dh-btn dh-btn-danger"
                      onClick={() =>
                        postToHost({ type: 'respond_approval', approvalId: app.id, approved: false })
                      }
                    >
                      Deny
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {!pinnedToBottom && (
              <button type="button" className="dh-jump-bottom" onClick={jumpToBottom}>
                <ArrowDownIcon size={13} />
                <span>Jump to latest</span>
              </button>
            )}

            {/* Live Session / Clean Stop / Orchestrator Activity Strip right above composer */}
            {(state.isOrchestratorBusy || runningSubagents > 0 || state.cleanStopState?.active) && (
              <div
                className={`dh-activity-banner ${state.cleanStopState?.active ? 'vx-clean-stop-banner' : ''}`}
              >
                <SpinnerIcon size={13} className="vx-ico-accent" />
                {state.cleanStopState?.active ? (
                  <>
                    <strong>
                      {state.cleanStopState.phase === 'stopping_subagents'
                        ? `Clean stopping — waiting for ${state.cleanStopState.remainingSubagentIds.length} subagent${state.cleanStopState.remainingSubagentIds.length === 1 ? '' : 's'} to write handoffs…`
                        : 'Clean stopping — Orchestrator writing final session handoff…'}
                    </strong>
                    <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <button
                        type="button"
                        className="dh-btn dh-btn-danger"
                        onClick={() => postToHost({ type: 'stop_orchestrator' })}
                        title="Abort clean stop and force-kill active orchestrator & subagents immediately"
                      >
                        <StopIcon size={11} />
                        <span>Force Stop</span>
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <strong>
                      {state.isOrchestratorBusy
                        ? activity.label
                        : `${runningSubagents} subagent${runningSubagents === 1 ? '' : 's'} running`}
                    </strong>
                    {activeRun && (
                      <span className="dh-pill vx-pill-icon">
                        <ProviderIcon provider={activeRun.provider} size={10} />
                        <span>
                          {activeRun.model}
                          {activeRun.effort !== 'default'
                            ? ` · ${EFFORT_LABELS[activeRun.effort]}`
                            : ''}
                        </span>
                      </span>
                    )}
                    {state.isOrchestratorBusy && (activity.latestStep || activity.detail) && (
                      <span className="dh-activity-detail">
                        {activity.latestStep ?? activity.detail}
                      </span>
                    )}
                    <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {elapsedSec > 0 && state.isOrchestratorBusy && (
                        <span style={{ color: 'var(--dh-muted)', fontSize: 11 }}>
                          {elapsedSec}s
                        </span>
                      )}
                      {state.isOrchestratorBusy && (
                        <button
                          type="button"
                          className={`dh-btn vx-btn-switch ${showQuickSwitch ? 'active' : ''}`}
                          onClick={openQuickSwitch}
                          title="Force-switch the running orchestrator to another provider, model, or effort immediately without stopping subagents"
                        >
                          <span>⇄ Switch model</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="dh-btn vx-btn-clean-stop"
                        onClick={() => {
                          const note = input.trim();
                          if (note) setInput('');
                          postToHost({
                            type: 'clean_stop_session',
                            note: note || undefined,
                          });
                        }}
                        title="Gracefully stop all running subagents with handoff notes, then have the Orchestrator write a final session handoff and stop cleanly"
                      >
                        <span>Clean Stop</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Instant Force-Switch Bar */}
            {showQuickSwitch && (
              <div className="vx-quick-switch-bar">
                <div className="vx-quick-switch-row">
                  <strong style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>
                    Force-switch orchestrator:
                  </strong>
                  <UnifiedModelPicker
                    models={visibleModels}
                    quotas={state.quotas}
                    selectedProvider={quickSwitchProvider}
                    selectedModelId={quickSwitchModelDesc?.id ?? quickSwitchModel}
                    popupDirection="up"
                    compact
                    onSelect={(provider, model) => {
                      setQuickSwitchProvider(provider);
                      setQuickSwitchModel(model.id);
                      setQuickSwitchEffort(model.defaultEffort);
                    }}
                  />
                  {quickSwitchSupportsEffort ? (
                    <select
                      className="dh-select"
                      value={quickSwitchEffort}
                      onChange={(e) => setQuickSwitchEffort(e.target.value as EffortLevel)}
                      title="Target reasoning effort"
                    >
                      {(quickSwitchModelDesc?.supportedEfforts ?? ['low', 'medium', 'high']).map(
                        (eff) => (
                          <option key={eff} value={eff}>
                            Effort: {EFFORT_LABELS[eff]}
                          </option>
                        ),
                      )}
                    </select>
                  ) : (
                    <span
                      className="dh-pill vx-effort-fixed"
                      title="This model does not accept an --effort flag"
                    >
                      Effort: Auto
                    </span>
                  )}
                  <button
                    type="button"
                    className="dh-btn dh-btn-primary"
                    disabled={!quickSwitchModelDesc || !quickSwitchModelDesc.isAvailable}
                    onClick={() =>
                      quickSwitchModelDesc &&
                      triggerForceSwitch(
                        quickSwitchModelDesc.provider,
                        quickSwitchModelDesc.id,
                        quickSwitchEffort,
                        quickSwitchNote,
                      )
                    }
                    title="Interrupt only the orchestrator (subagents keep running) and hand over immediately"
                  >
                    <span>Switch Now</span>
                  </button>
                  <button
                    type="button"
                    className="dh-btn dh-btn-ghost dh-btn-icon-only"
                    onClick={() => setShowQuickSwitch(false)}
                    aria-label="Close force-switch bar"
                  >
                    <XIcon size={12} />
                  </button>
                </div>
                <input
                  className="dh-input"
                  style={{ width: '100%' }}
                  placeholder="Optional handoff note for the new orchestrator (Enter to switch immediately)…"
                  value={quickSwitchNote}
                  onChange={(e) => setQuickSwitchNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && quickSwitchModelDesc && quickSwitchModelDesc.isAvailable) {
                      e.preventDefault();
                      triggerForceSwitch(
                        quickSwitchModelDesc.provider,
                        quickSwitchModelDesc.id,
                        quickSwitchEffort,
                        quickSwitchNote,
                      );
                    } else if (e.key === 'Escape') {
                      setShowQuickSwitch(false);
                    }
                  }}
                />
              </div>
            )}

            {/* Queued Messages Tray */}
            {state.queuedMessages.length > 0 && (
              <div className="vx-queue-tray">
                <div className="vx-queue-tray-header">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <QueueIcon size={13} className="vx-ico-accent" />
                    <strong>
                      Queued for next turn ({state.queuedMessages.length})
                    </strong>
                  </span>
                  <button
                    type="button"
                    className="dh-btn dh-btn-ghost"
                    onClick={() => postToHost({ type: 'clear_queued_messages' })}
                  >
                    Clear all
                  </button>
                </div>
                <div className="vx-queue-list">
                  {state.queuedMessages.map((qm, idx) => (
                    <div key={qm.id} className="vx-queue-item">
                      <span className="vx-queue-idx">#{idx + 1}</span>
                      <span className="vx-queue-text" title={qm.text}>
                        {qm.text}
                      </span>
                      {qm.attachments && qm.attachments.length > 0 && (
                        <span className="dh-pill vx-pill-icon">
                          <PaperclipIcon size={10} />
                          <span>{qm.attachments.length}</span>
                        </span>
                      )}
                      <button
                        type="button"
                        className="dh-btn vx-btn-steer"
                        title={
                          state.isOrchestratorBusy
                            ? 'Inject this message immediately into the active run'
                            : 'Send this queued message now'
                        }
                        onClick={() =>
                          state.isOrchestratorBusy
                            ? postToHost({
                                type: 'steer_orchestrator',
                                text: qm.text,
                                attachments: qm.attachments,
                                queuedMessageId: qm.id,
                              })
                            : postToHost({ type: 'run_queued_now', id: qm.id })
                        }
                      >
                        {state.isOrchestratorBusy ? (
                          <>
                            <SteerIcon size={11} />
                            <span>Steer now</span>
                          </>
                        ) : (
                          <>
                            <PlayIcon size={11} />
                            <span>Run now</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        className="dh-btn dh-btn-ghost dh-btn-icon-only"
                        title="Remove from queue"
                        aria-label="Remove queued message"
                        onClick={() => postToHost({ type: 'remove_queued_message', id: qm.id })}
                      >
                        <XIcon size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Clean Composer with Unified Single Model Picker */}
            <div className="dh-composer">
              <div className="dh-composer-bar">
                <UnifiedModelPicker
                  models={visibleModels}
                  quotas={state.quotas}
                  selectedProvider={orch.provider}
                  selectedModelId={selectedModel?.id ?? orch.model}
                  popupDirection="up"
                  onSelect={(provider, model) =>
                    updateOrchConfig({
                      provider,
                      model: model.id,
                      effort: model.defaultEffort,
                    })
                  }
                />

                {selectedSupportsEffort ? (
                  <select
                    className="dh-select"
                    value={orch.effort}
                    onChange={(e) => updateOrchConfig({ effort: e.target.value as EffortLevel })}
                    title="Thinking / Reasoning Effort"
                  >
                    {supportedEfforts.map((eff) => (
                      <option key={eff} value={eff}>
                        Effort: {EFFORT_LABELS[eff]}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span
                    className="dh-pill vx-effort-fixed"
                    title="This model manages effort automatically and does not accept an --effort flag"
                  >
                    Effort: Auto
                  </span>
                )}

                <RunwayBadge
                  provider={orch.provider}
                  modelId={selectedModel?.id ?? orch.model}
                  effort={orch.effort}
                  quotas={state.quotas}
                  models={visibleModels}
                />

                {state.orchestratorPolicy.allowSubagents &&
                (state.orchestratorPolicy.orchestratorDelegationOnly ?? true) ? (
                  <button
                    type="button"
                    className="dh-btn"
                    onClick={() => setActiveView('settings')}
                    title="Strict Orchestrator Mode is active: the Orchestrator runs read-only and delegates all implementation, builds, and commands to subagents so it stays responsive to you and workers. Click to change in Settings."
                  >
                    <span>Orchestrate only</span>
                  </button>
                ) : (
                  <select
                    className="dh-select"
                    value={orch.permissionMode}
                    onChange={(e) =>
                      updateOrchConfig({ permissionMode: e.target.value as PermissionMode })
                    }
                    title="Orchestrator Permission Policy"
                  >
                    <option value="read-only">Read-only</option>
                    <option value="accept-edits">Accept edits</option>
                    <option value="ask-in-chat">Ask in chat</option>
                    <option value="full-auto">Full auto</option>
                  </select>
                )}

                {(pickerDiffersFromActiveRun || (!state.isOrchestratorBusy && canIdleTakeover)) && (
                  <button
                    type="button"
                    className={`dh-btn vx-btn-switch ${pickerDiffersFromActiveRun ? 'active' : ''}`}
                    disabled={Boolean(sendBlockedByCap)}
                    onClick={triggerComposerForceSwitch}
                    title={
                      pickerDiffersFromActiveRun
                        ? 'Immediately switch the running orchestrator to the selected model & effort without stopping subagents'
                        : 'Immediately hand over coordination and active subagents to the selected model & effort'
                    }
                  >
                    <span>
                      {pickerDiffersFromActiveRun ? '⇄ Force Switch Now' : '⇄ Switch & Takeover'}
                    </span>
                  </button>
                )}
              </div>

              <AttachButtons target="composer" />
              <AttachmentStrip
                attachments={composerAttachments}
                onRemove={(id) =>
                  setComposerAttachments((prev) => prev.filter((a) => a.id !== id))
                }
              />

              <div className="dh-composer-row">
                <AtMentionTextarea
                  value={input}
                  onChange={setInput}
                  target="composer"
                  onSubmit={() => handleSend('queue')}
                  onCtrlSubmit={() => handleSend(state.isOrchestratorBusy ? 'steer' : 'queue')}
                  placeholder={
                    state.isOrchestratorBusy
                      ? 'Agent is working — Enter queues for next turn · Ctrl+Enter steers live…'
                      : 'Ask the Orchestrator…  @ files · Shift+Enter newline · Tab indent'
                  }
                />
                {state.isOrchestratorBusy ? (
                  <div className="vx-composer-busy-actions">
                    <button
                      type="button"
                      className="dh-btn dh-btn-primary"
                      disabled={!input.trim() && composerAttachments.length === 0}
                      onClick={() => handleSend('queue')}
                      title="Queue message to run automatically when current turn finishes (Enter)"
                    >
                      <QueueIcon size={13} />
                      <span>Queue</span>
                    </button>
                    <button
                      type="button"
                      className="dh-btn vx-btn-steer"
                      disabled={!input.trim() && composerAttachments.length === 0}
                      onClick={() => handleSend('steer')}
                      title="Inject live into the running agent right now (Ctrl+Enter)"
                    >
                      <SteerIcon size={13} />
                      <span>Steer</span>
                    </button>
                    <button
                      type="button"
                      className="dh-btn dh-btn-danger dh-btn-icon-only"
                      onClick={() => postToHost({ type: 'stop_orchestrator' })}
                      title="Stop current agent turn"
                      aria-label="Stop current agent turn"
                    >
                      <StopIcon size={13} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="dh-btn dh-btn-primary vx-send-btn"
                    disabled={
                      (!input.trim() && composerAttachments.length === 0) ||
                      Boolean(sendBlockedByCap)
                    }
                    onClick={() => handleSend('queue')}
                  >
                    <SendIcon size={13} />
                    <span>Send</span>
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* RIGHT PANE: Subagent Tasks & Live Coordination */}
          <aside className="dh-subagent-pane">
            <div className="dh-pane-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <BotLayersIcon size={15} className="vx-ico-accent" />
                <strong>Subagent Tasks</strong>
                <div className="dh-scope-toggle" role="tablist" aria-label="Filter subagents">
                  <button
                    type="button"
                    className={`dh-scope-btn ${subagentScope === 'relevant' ? 'active' : ''}`}
                    onClick={() => setSubagentScope('relevant')}
                    title="Show live/working subagents and those relevant to the current message"
                  >
                    Relevant ({relevantSubagents.length})
                  </button>
                  <button
                    type="button"
                    className={`dh-scope-btn ${subagentScope === 'all' ? 'active' : ''}`}
                    onClick={() => setSubagentScope('all')}
                    title="Show all subagents from this session"
                  >
                    All ({state.subagents.length})
                  </button>
                </div>
                {runningSubagents > 0 && (
                  <span className="dh-pill warn vx-pill-icon">
                    <span className="dh-dot loading" />
                    <span>{runningSubagents} live</span>
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className={`dh-btn ${compactSubagents ? 'active' : ''}`}
                  onClick={() => setCompactSubagents((v) => !v)}
                  title={
                    compactSubagents
                      ? 'Expand subagents back to full cards'
                      : 'Collapse subagents into a compact one-line list'
                  }
                >
                  <span>{compactSubagents ? 'Expand' : 'Compact'}</span>
                </button>
                <button
                  type="button"
                  className={`dh-btn ${showSpawnPanel ? 'active' : 'dh-btn-primary'}`}
                  onClick={() => setShowSpawnPanel((v) => !v)}
                >
                  {showSpawnPanel ? (
                    <>
                      <XIcon size={12} />
                      <span>Close</span>
                    </>
                  ) : (
                    <>
                      <PlusIcon size={12} />
                      <span>Spawn</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="dh-subagent-scroll">
              {showSpawnPanel && (
                <ManualDispatchModal
                  models={visibleModels}
                  quotas={state.quotas}
                  presets={state.presets}
                  clusterNodes={state.clusterNodes}
                  attachments={dispatchAttachments}
                  onRemoveAttachment={(id) =>
                    setDispatchAttachments((prev) => prev.filter((a) => a.id !== id))
                  }
                  onClearAttachments={() => setDispatchAttachments([])}
                  onClose={() => setShowSpawnPanel(false)}
                />
              )}

              <SubagentDock
                subagents={displayedSubagents}
                models={visibleModels}
                compact={compactSubagents}
                hiddenOldCount={
                  subagentScope === 'relevant'
                    ? Math.max(0, state.subagents.length - relevantSubagents.length)
                    : 0
                }
                onShowAll={() => setSubagentScope('all')}
              />
            </div>
          </aside>
        </div>
      )}

      {isDragOver && (
        <div className="vx-drop-overlay">
          <div className="vx-drop-overlay-card">
            <strong>Drop files or images to attach</strong>
            <span>Files and screenshots are added directly to your prompt.</span>
          </div>
        </div>
      )}

      <DiffViewerModal diff={diffModal} onClose={() => setDiffModal(null)} />

      {toast && <div className={`dh-toast ${toast.level}`}>{toast.message}</div>}
    </div>
  );
};
