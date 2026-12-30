import React from 'react';
import {
  EFFORT_LABELS,
  PROVIDER_DISPLAY_NAMES,
  formatToolCallDisplay,
  type ChatMessage,
  type OrchestratorActivity,
  type ToolDisplayOptions,
} from '@drommedhar/shared';
import { AttachmentStrip } from './AttachmentStrip.js';
import {
  CheckIcon,
  ProviderIcon,
  SparklesIcon,
  SpinnerIcon,
  SteerIcon,
  TerminalIcon,
  UserIcon,
  VexilLogo,
  XIcon,
} from './Icons.js';
import { LazyDetails } from './LazyDetails.js';
import { MarkdownContent } from './MarkdownContent.js';
import { previewLatestLine, previewLatestToolCall } from './previewHelpers.js';

interface ChatMessageItemProps {
  msg: ChatMessage;
  /** Only for the streaming message, so that activity does not re-render the others. */
  activity?: OrchestratorActivity;
  elapsedSec: number;
  toolDisplayOpts: ToolDisplayOptions;
}

export const ChatMessageItem = React.memo(function ChatMessageItem({
  msg,
  activity,
  elapsedSec,
  toolDisplayOpts,
}: ChatMessageItemProps) {
  const isThinkingLive = Boolean(
    msg.isStreaming && msg.thoughts && activity?.phase === 'thinking',
  );
  if (msg.isSteer && msg.steerStatus === 'accepted') {
    const preview = msg.content.replace(/\s+/g, ' ').trim();
    const deliveryLabel = msg.steerDelivery
      ? msg.steerDelivery.replace(/_/g, ' ')
      : 'accepted';
    return (
      <LazyDetails
        className="dh-msg user is-steer steer-accepted"
        summary={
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
        }
      >
        {() => (
          <>
            <div className="vx-steer-expanded">
              {msg.attachments && msg.attachments.length > 0 && (
                <AttachmentStrip attachments={msg.attachments} />
              )}
              <div className="dh-msg-body">
                <MarkdownContent text={msg.content} />
              </div>
            </div>
          </>
        )}
      </LazyDetails>
    );
  }
  const steerClass = msg.isSteer
    ? msg.steerStatus === 'rejected'
      ? 'is-steer steer-rejected'
      : 'is-steer'
    : '';
  return (
    <div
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
            <span>{activity?.label}</span>
            {elapsedSec > 0 && <span className="vx-elapsed">{elapsedSec}s</span>}
          </span>
        )}
      </div>

      {msg.thoughts && (() => {
        const latestThought = isThinkingLive
          ? previewLatestLine(msg.thoughts, 110)
          : '';
        return (
          <LazyDetails
            className="dh-thinking-box"
            open={isThinkingLive}
            style={{ marginBottom: 8 }}
            summary={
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
            }
          >
            {() => (
              <>
                <pre className="dh-thinking-body">{msg.thoughts}</pre>
              </>
            )}
          </LazyDetails>
        );
      })()}

      {msg.toolCalls && msg.toolCalls.length > 0 && (() => {
        const latestTool = previewLatestToolCall(
          msg.toolCalls,
          110,
          toolDisplayOpts,
        );
        return (
          <LazyDetails
            className="dh-details vx-tool-box"
            style={{ marginBottom: 8 }}
            summary={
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
            }
          >
            {() => (
              <>
                {msg.toolCalls?.map((t) => {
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

      {msg.attachments && msg.attachments.length > 0 && (
        <AttachmentStrip attachments={msg.attachments} />
      )}

      <div className="dh-msg-body">
        {msg.content ? (
          <MarkdownContent text={msg.content} />
        ) : msg.isStreaming ? (
          <span style={{ color: 'var(--dh-muted)', fontStyle: 'italic' }}>
            {activity?.label}
            {activity?.detail ? ` — ${activity?.detail}` : ''}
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
            {activity?.latestStep ||
              (activity?.detail
                ? `${activity?.label} — ${activity?.detail}`
                : activity?.label)}
          </span>
          {elapsedSec > 0 && (
            <span className="dh-latest-step-time">{elapsedSec}s</span>
          )}
        </div>
      )}
    </div>
  );
});
