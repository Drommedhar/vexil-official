import React, { useCallback, useEffect, useState } from 'react';
import {
  ALL_PROVIDERS,
  EFFORT_LABELS,
  PROVIDER_DISPLAY_NAMES,
  formatToolCallDisplay,
  modelSupportsEffort,
  type EffortLevel,
  type LiveUpdateMode,
  type ModelDescriptor,
  type ProviderId,
  type SubagentRun,
  type ToolDisplayOptions,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { useToolDisplayOptions } from './useToolDisplayOptions.js';
import { LazyDetails } from './LazyDetails.js';
import { MarkdownContent } from './MarkdownContent.js';
import { AttachmentStrip } from './AttachmentStrip.js';
import { previewFirstLine, previewLatestLine, previewLatestToolCall } from './previewHelpers.js';
import {
  BotLayersIcon,
  BroadcastIcon,
  CheckIcon,
  GitBranchIcon,
  ProviderIcon,
  SparklesIcon,
  SpinnerIcon,
  SteerIcon,
  StopIcon,
  TerminalIcon,
  XIcon,
} from './Icons.js';

interface SubagentDockProps {
  subagents: SubagentRun[];
  models: ModelDescriptor[];
  compact?: boolean;
  hiddenOldCount?: number;
  onShowAll?: () => void;
}

function SubagentStatusControls({
  run,
  isActive,
  iconSize,
  stopIconSize,
}: {
  run: SubagentRun;
  isActive: boolean;
  iconSize: number;
  stopIconSize: number;
}) {
  return (
    <div style={{ display: 'flex', gap: 5, alignItems: 'center', flexShrink: 0 }}>
      <span
        className={`dh-pill vx-status-pill ${run.status === 'completed' ? 'ok' : run.status === 'failed' ? 'err' : isActive ? 'warn' : ''}`}
      >
        {run.status === 'completed' && <CheckIcon size={iconSize} />}
        {run.status === 'failed' && <XIcon size={iconSize} />}
        {isActive && <span className="dh-dot loading" />}
        <span>{run.status.replace(/_/g, ' ')}</span>
      </span>
      {isActive && (
        <button
          type="button"
          className="dh-btn dh-btn-danger dh-btn-icon-only"
          onClick={() => postToHost({ type: 'cancel_subagent', runId: run.id })}
          title="Stop subagent"
          aria-label="Stop subagent"
        >
          <StopIcon size={stopIconSize} />
        </button>
      )}
    </div>
  );
}

const THOUGHT_FRESHNESS_MS = 20_000;

function isThoughtFresh(thoughtsUpdatedAt: string | undefined, nowMs: number): boolean {
  if (!thoughtsUpdatedAt) return false;
  const parsed = Date.parse(thoughtsUpdatedAt);
  return !Number.isNaN(parsed) && nowMs - parsed <= THOUGHT_FRESHNESS_MS;
}

const SubagentCard = React.memo(function SubagentCard({
  run,
  models,
  toolDisplayOpts,
  nowMs,
  compact = false,
  expandedInCompact = false,
  onToggleExpand,
}: {
  run: SubagentRun;
  models: ModelDescriptor[];
  toolDisplayOpts: ToolDisplayOptions;
  nowMs: number;
  compact?: boolean;
  expandedInCompact?: boolean;
  onToggleExpand?: (runId: string) => void;
}) {
  const [updateText, setUpdateText] = useState('');
  const [updateMode, setUpdateMode] = useState<LiveUpdateMode>('steer');
  const [overrideTarget, setOverrideTarget] = useState('');
  const [overrideEffort, setOverrideEffort] = useState<EffortLevel | ''>('');

  const parsedOverride = overrideTarget
    ? (overrideTarget.split('::') as [ProviderId, string])
    : undefined;
  const selectedModelDesc = parsedOverride
    ? models.find((m) => m.provider === parsedOverride[0] && m.id === parsedOverride[1])
    : models.find((m) => m.provider === run.provider && m.id === run.model);
  const selectedSupportsEffort = modelSupportsEffort(selectedModelDesc);
  const isActive =
    run.status === 'running' ||
    run.status === 'waiting_approval' ||
    run.status === 'waiting_for_quota';

  const sendUpdate = () => {
    const trimmed = updateText.trim();
    if (!trimmed) return;
    postToHost({
      type: 'update_subagent',
      runId: run.id,
      message: trimmed,
      mode: updateMode,
      newProvider: parsedOverride?.[0],
      newModel: parsedOverride?.[1],
      newEffort: selectedSupportsEffort && overrideEffort ? overrideEffort : undefined,
    });
    setUpdateText('');
  };

  const todos = run.todos ?? [];
  const completedTodos = todos.filter((t) => t.status === 'completed').length;
  const activeTodo = todos.find((t) => t.status === 'in_progress');
  const blockedTodos = todos.filter((t) => t.status === 'blocked').length;
  const hasRunningTool = run.toolCalls.some((t) => t.status === 'running');
  const isThinkingLive = Boolean(
    isActive &&
      run.thoughtsText &&
      run.lastActivityKind === 'thought' &&
      !hasRunningTool &&
      isThoughtFresh(run.thoughtsUpdatedAt, nowMs),
  );
  const validLatestStep =
    run.latestStep && (!run.latestStep.startsWith('💭') || isThinkingLive)
      ? run.latestStep
      : undefined;

  const compactPreview =
    (hasRunningTool && previewLatestToolCall(run.toolCalls, 90, toolDisplayOpts)) ||
    (isActive && activeTodo?.text) ||
    (isActive && validLatestStep) ||
    previewLatestToolCall(run.toolCalls, 90, toolDisplayOpts) ||
    previewLatestLine(run.outputText, 90) ||
    (isThinkingLive ? previewLatestLine(run.thoughtsText, 90) : '') ||
    run.error ||
    '';

  if (compact && !expandedInCompact) {
    return (
      <div className={`dh-subagent-card vx-subagent-compact ${isActive ? 'running' : ''}`}>
        <button
          type="button"
          className="vx-compact-row-btn"
          onClick={() => onToggleExpand?.(run.id)}
          title={`${run.role} (${run.provider}/${run.model}) — Click to expand`}
        >
          <span className="vx-compact-caret" aria-hidden="true">▸</span>
          <span className={`vx-avatar-sm ${run.provider}`}>
            {isActive ? (
              <SpinnerIcon size={12} />
            ) : (
              <ProviderIcon provider={run.provider} size={12} />
            )}
          </span>
          <strong className="vx-subagent-role">{run.role}</strong>
          {run.hostname && (
            <span className="dh-pill vx-host-badge" title={`Running on remote PC ${run.hostname}`}>
              {run.hostname}
            </span>
          )}
          <span className="dh-pill vx-pill-icon vx-compact-model">
            <span>{run.model}</span>
            {run.effort !== 'default' && (
              <>
                <span className="vx-pill-sep">·</span>
                <span>{EFFORT_LABELS[run.effort]}</span>
              </>
            )}
          </span>
          {todos.length > 0 && (
            <span
              className={`dh-pill vx-todo-progress-pill ${completedTodos === todos.length ? 'ok' : blockedTodos > 0 ? 'err' : ''}`}
              title={`${completedTodos} of ${todos.length} checklist items completed`}
            >
              {completedTodos}/{todos.length}
            </span>
          )}
          {compactPreview && (
            <span className="vx-compact-step">{compactPreview}</span>
          )}
        </button>
        <SubagentStatusControls run={run} isActive={isActive} iconSize={10} stopIconSize={11} />
      </div>
    );
  }

  return (
    <div className={`dh-subagent-card ${isActive ? 'running' : ''}`}>
      <div className="vx-subagent-header">
        <div className="vx-subagent-title-group">
          {compact && onToggleExpand && (
            <button
              type="button"
              className="dh-btn dh-btn-ghost dh-btn-icon-only"
              onClick={() => onToggleExpand?.(run.id)}
              title="Collapse back to one line"
              aria-label="Collapse subagent card"
            >
              <span>▾</span>
            </button>
          )}
          <span className={`vx-avatar-sm ${run.provider}`}>
            {isActive ? (
              <SpinnerIcon size={13} />
            ) : (
              <ProviderIcon provider={run.provider} size={13} />
            )}
          </span>
          <strong className="vx-subagent-role">{run.role}</strong>
          {run.hostname && (
            <span
              className="dh-pill vx-host-badge"
              title={`Executed on remote PC ${run.hostname}${run.sharedFolder ? ' in the shared project folder' : run.remoteWorkspaceRoot ? ` (${run.remoteWorkspaceRoot})` : ''}`}
            >
              PC: {run.hostname}
            </span>
          )}
          {run.sharedFolders && run.sharedFolders.length > 0 && (
            <span
              className="dh-pill"
              title={run.sharedFolders.map((f) => `${f.path} (${f.access})`).join('\n')}
            >
              +{run.sharedFolders.length} {run.sharedFolders.length === 1 ? 'folder' : 'folders'}
            </span>
          )}
          <span className="dh-pill vx-pill-icon">
            <ProviderIcon provider={run.provider} size={11} />
            <span>{run.model}</span>
            {run.effort !== 'default' && (
              <>
                <span className="vx-pill-sep">·</span>
                <span>{EFFORT_LABELS[run.effort]}</span>
              </>
            )}
          </span>
          {run.workspaceMode === 'worktree' && (
            <span className="dh-pill vx-pill-icon" title="Isolated Git worktree">
              <GitBranchIcon size={11} />
              <span>worktree</span>
            </span>
          )}
        </div>
        <SubagentStatusControls run={run} isActive={isActive} iconSize={11} stopIconSize={12} />
      </div>

      {todos.length > 0 && (
        <LazyDetails
          className="dh-details vx-subagent-collapsible vx-todo-box"
          open={isActive}
          summary={
            <summary className="vx-collapsible-summary">
              <span className="vx-collapsible-label">
                Tasks ({completedTodos}/{todos.length})
              </span>
              <span className="vx-todo-bar" aria-hidden="true">
                <span
                  className="vx-todo-bar-fill"
                  style={{ width: `${Math.round((completedTodos / todos.length) * 100)}%` }}
                />
              </span>
              {activeTodo && (
                <span className="vx-collapsible-preview">{activeTodo.text}</span>
              )}
            </summary>
          }
        >
          {() => (
            <>
              <div className="vx-todo-list">
                {todos.map((item) => (
                  <div key={item.id} className={`vx-todo-item status-${item.status}`}>
                    <span className="vx-todo-glyph" aria-hidden="true">
                      {item.status === 'completed' ? (
                        <CheckIcon size={11} className="vx-ico-ok" />
                      ) : item.status === 'in_progress' ? (
                        <SpinnerIcon size={11} className="vx-ico-accent" />
                      ) : item.status === 'blocked' ? (
                        <XIcon size={11} className="vx-ico-err" />
                      ) : (
                        '○'
                      )}
                    </span>
                    <span className="vx-todo-text">{item.text}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </LazyDetails>
      )}

      <LazyDetails
        className="dh-details vx-subagent-collapsible"
        summary={
          <summary className="vx-collapsible-summary">
            <span className="vx-collapsible-label">Prompt</span>
            <span className="vx-collapsible-preview">{previewFirstLine(run.prompt, 110)}</span>
          </summary>
        }
      >
        {() => (
          <>
            <div className="vx-collapsible-body">{run.prompt}</div>
          </>
        )}
      </LazyDetails>
      {run.fallbackNotice && <div className="dh-fallback-badge">↪ {run.fallbackNotice}</div>}
      {run.attachments && run.attachments.length > 0 && (
        <AttachmentStrip attachments={run.attachments} />
      )}

      {run.thoughtsText && (() => {
        const latestThought = isThinkingLive ? previewLatestLine(run.thoughtsText, 110) : '';
        return (
          <LazyDetails
            className="dh-thinking-box"
            summary={
              <summary className="dh-thinking-summary">
                <SparklesIcon size={12} className={isThinkingLive ? 'vx-pulse-ico' : ''} />
                <span className="vx-collapsible-label">
                  {isThinkingLive ? 'Thinking…' : 'Thought process'} (
                  {run.thoughtsText.length} chars)
                </span>
                {latestThought && <span className="vx-collapsible-preview">{latestThought}</span>}
              </summary>
            }
          >
            {() => (
              <>
                <pre className="dh-thinking-body">{run.thoughtsText}</pre>
              </>
            )}
          </LazyDetails>
        );
      })()}

      {run.toolCalls.length > 0 && (() => {
        const latestTool = previewLatestToolCall(run.toolCalls, 110, toolDisplayOpts);
        return (
          <LazyDetails
            className="dh-details vx-tool-box"
            summary={
              <summary className="vx-tool-summary">
                <TerminalIcon size={12} />
                <span className="vx-collapsible-label">
                  Tool activity ({run.toolCallCount ?? run.toolCalls.length}
                  {run.toolCalls.some((t) => t.status === 'running') ? ' · running' : ''})
                </span>
                {latestTool && <span className="vx-collapsible-preview">{latestTool}</span>}
              </summary>
            }
          >
            {() => (
              <>
                {(run.toolCallCount ?? 0) > run.toolCalls.length && (
                  <div className="vx-tool-row">Latest {run.toolCalls.length} calls</div>
                )}
                {run.toolCalls.map((t) => {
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
              </>
            )}
          </LazyDetails>
        );
      })()}

      {run.outputText && (() => {
        const latestOutput = previewLatestLine(run.outputText, 110);
        return (
          <LazyDetails
            className="dh-details vx-subagent-collapsible"
            summary={
              <summary className="vx-collapsible-summary">
                <span className="vx-collapsible-label">Output ({run.outputText.length} chars)</span>
                {latestOutput && <span className="vx-collapsible-preview">{latestOutput}</span>}
              </summary>
            }
          >
            {() => (
              <>
                <div className="dh-subagent-output" style={{ marginTop: 6 }}>
                  <MarkdownContent text={run.outputText} />
                </div>
              </>
            )}
          </LazyDetails>
        );
      })()}
      {run.error && <div style={{ color: 'var(--dh-err)', fontSize: 12 }}>{run.error}</div>}

      {isActive && validLatestStep && (
        <div className="dh-latest-step-line">
          <SpinnerIcon size={12} className="vx-ico-accent" />
          <span className="dh-latest-step-text">{validLatestStep}</span>
        </div>
      )}

      {run.updates.length > 0 && (() => {
        const activeUpdates = run.updates.filter((u) => u.status !== 'acknowledged');
        const acknowledgedUpdates = run.updates.filter((u) => u.status === 'acknowledged');
        const latestAck = acknowledgedUpdates[acknowledgedUpdates.length - 1];
        const latestAckPreview = latestAck ? previewLatestLine(latestAck.message, 100) : '';
        return (
          <div className="vx-update-list">
            {acknowledgedUpdates.length > 0 && (
              <LazyDetails
                className="dh-details vx-subagent-collapsible vx-update-history"
                summary={
                  <summary className="vx-collapsible-summary">
                    <span className="dh-pill ok vx-pill-icon" style={{ flexShrink: 0 }}>
                      <CheckIcon size={10} />
                      <span>
                        {acknowledgedUpdates.length === 1
                          ? '1 steer acknowledged'
                          : `${acknowledgedUpdates.length} steers acknowledged`}
                      </span>
                    </span>
                    {latestAckPreview && (
                      <span className="vx-collapsible-preview">{latestAckPreview}</span>
                    )}
                  </summary>
                }
              >
                {() => (
                  <>
                    <div className="vx-update-history-list">
                      {[...acknowledgedUpdates].reverse().map((upd) => (
                        <div key={upd.updateId} className="vx-update-row">
                          <div className="vx-update-msg">
                            <span className="vx-update-mode">[{upd.mode}]</span> {upd.message}
                          </div>
                          <span className="dh-pill vx-update-status ok">
                            <CheckIcon size={10} />
                            <span>acknowledged</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </LazyDetails>
            )}
            {activeUpdates.map((upd) => (
              <div key={upd.updateId} className="vx-update-row">
                <div className="vx-update-msg">
                  <span className="vx-update-mode">[{upd.mode}]</span> {upd.message}
                  {upd.status === 'failed' && upd.error && (
                    <div style={{ color: 'var(--dh-err)', fontSize: 11, marginTop: 2 }}>
                      {upd.error}
                    </div>
                  )}
                </div>
                <span
                  className={`dh-pill vx-update-status ${upd.status === 'failed' ? 'err' : 'warn'}`}
                >
                  {upd.status === 'failed' && <XIcon size={10} />}
                  <span>{upd.status.replace(/_/g, ' ')}</span>
                </span>
              </div>
            ))}
          </div>
        );
      })()}

      {(run.worktreePath || (run.hostId && run.workspaceMode === 'worktree')) && (
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
            Changed files: {run.changedFiles?.length ?? 0}
          </span>
          <button
            type="button"
            className="dh-btn"
            onClick={() => postToHost({ type: 'open_worktree_diff', runId: run.id })}
          >
            View Diff
          </button>
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            onClick={() =>
              postToHost({ type: 'apply_worktree', runId: run.id, destination: 'local' })
            }
          >
            {run.hostname ? 'Apply to Local Workspace' : 'Apply to Workspace'}
          </button>
          {run.hostname && !run.sharedFolder && (
            <button
              type="button"
              className="dh-btn"
              onClick={() =>
                postToHost({ type: 'apply_worktree', runId: run.id, destination: 'remote' })
              }
            >
              Apply on {run.hostname}
            </button>
          )}
        </div>
      )}

      {(isActive || run.sessionId) && (
        <div className="dh-update-bar">
          <input
            className="dh-input"
            style={{ flex: 1, minWidth: 130 }}
            placeholder={
              isActive
                ? 'Forward new info while running…'
                : 'Send follow-up / resume subagent…'
            }
            value={updateText}
            onChange={(e) => setUpdateText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                sendUpdate();
              }
            }}
          />
          <select
            className="dh-select"
            value={updateMode}
            onChange={(e) => setUpdateMode(e.target.value as LiveUpdateMode)}
          >
            <option value="steer">Steer</option>
            <option value="interrupt_now">Interrupt</option>
            <option value="queue">Queue</option>
          </select>
          <select
            className="dh-select"
            value={overrideTarget}
            onChange={(e) => {
              setOverrideTarget(e.target.value);
              setOverrideEffort('');
            }}
          >
            <option value="">Same model</option>
            {ALL_PROVIDERS.map((provider) => {
              const pModels = models.filter((m) => m.provider === provider);
              if (pModels.length === 0) return null;
              return (
                <optgroup key={provider} label={PROVIDER_DISPLAY_NAMES[provider]}>
                  {pModels.map((m) => (
                    <option
                      key={`${m.provider}::${m.id}`}
                      value={`${m.provider}::${m.id}`}
                      disabled={!m.isAvailable}
                    >
                      {m.displayName}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
          {selectedSupportsEffort && (
            <select
              className="dh-select"
              value={overrideEffort}
              onChange={(e) => setOverrideEffort(e.target.value as EffortLevel | '')}
            >
              <option value="">Same effort</option>
              {(selectedModelDesc?.supportedEfforts ?? ['low', 'medium', 'high']).map((eff) => (
                <option key={eff} value={eff}>
                  {EFFORT_LABELS[eff]}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            onClick={sendUpdate}
            disabled={!updateText.trim()}
          >
            <SteerIcon size={12} />
            <span>Send</span>
          </button>
        </div>
      )}
    </div>
  );
});

export const SubagentDock: React.FC<SubagentDockProps> = ({
  subagents,
  models,
  compact = false,
  hiddenOldCount = 0,
  onShowAll,
}) => {
  const [broadcastText, setBroadcastText] = useState('');
  const [broadcastMode, setBroadcastMode] = useState<LiveUpdateMode>('steer');
  const [expandedInCompact, setExpandedInCompact] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveThinking = subagents.some(
    (s) =>
      (s.status === 'running' || s.status === 'waiting_approval' || s.status === 'waiting_for_quota') &&
      s.lastActivityKind === 'thought',
  );

  useEffect(() => {
    if (!hasActiveThinking) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [hasActiveThinking]);

  const toggleCompactCard = useCallback((id: string) => {
    setExpandedInCompact((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const toolDisplayOpts = useToolDisplayOptions(subagents);

  const runningCount = subagents.filter(
    (s) =>
      s.status === 'running' ||
      s.status === 'waiting_approval' ||
      s.status === 'waiting_for_quota',
  ).length;

  const sendBroadcast = () => {
    const trimmed = broadcastText.trim();
    if (!trimmed) return;
    postToHost({
      type: 'broadcast_update',
      runIds: 'all_running',
      message: trimmed,
      mode: broadcastMode,
    });
    setBroadcastText('');
  };

  if (subagents.length === 0) {
    if (hiddenOldCount > 0) {
      return (
        <div className="dh-empty vx-empty-card">
          <BotLayersIcon size={24} className="vx-empty-icon" />
          <div className="vx-empty-title">All clear for this turn</div>
          <div className="vx-empty-sub">
            {hiddenOldCount} earlier subagent run{hiddenOldCount > 1 ? 's' : ''} hidden from active
            view.
          </div>
          {onShowAll && (
            <button type="button" className="dh-btn" style={{ marginTop: 10 }} onClick={onShowAll}>
              Show all ({hiddenOldCount})
            </button>
          )}
        </div>
      );
    }
    return (
      <div className="dh-empty vx-empty-card">
        <BotLayersIcon size={24} className="vx-empty-icon" />
        <div className="vx-empty-title">No active subagents</div>
        <div className="vx-empty-sub">
          Ask the Orchestrator to delegate tasks across Codex, Claude Code, and Antigravity — or
          click <strong>+ Spawn</strong> above to fan out directly.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: compact ? 5 : 10 }}>
      {runningCount > 0 && (
        <div className="dh-subagent-card vx-broadcast-card">
          <div style={{ fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
            <BroadcastIcon size={14} className="vx-ico-accent" />
            <span>
              Broadcast Live Update to {runningCount} Running Subagent{runningCount > 1 ? 's' : ''}
            </span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              className="dh-input"
              style={{ flex: 1, minWidth: 140 }}
              placeholder="Forward new info to all running models…"
              value={broadcastText}
              onChange={(e) => setBroadcastText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  sendBroadcast();
                }
              }}
            />
            <select
              className="dh-select"
              value={broadcastMode}
              onChange={(e) => setBroadcastMode(e.target.value as LiveUpdateMode)}
            >
              <option value="steer">Steer</option>
              <option value="interrupt_now">Interrupt</option>
              <option value="queue">Queue</option>
            </select>
            <button
              type="button"
              className="dh-btn dh-btn-primary"
              onClick={sendBroadcast}
              disabled={!broadcastText.trim()}
            >
              Broadcast
            </button>
          </div>
        </div>
      )}

      {subagents.map((run) => (
        <SubagentCard
          key={run.id}
          run={run}
          models={models}
          toolDisplayOpts={toolDisplayOpts}
          nowMs={nowMs}
          compact={compact}
          expandedInCompact={Boolean(expandedInCompact[run.id])}
          onToggleExpand={toggleCompactCard}
        />
      ))}
    </div>
  );
};
