import type { HarnessStateSnapshot, HostToWebviewMessage } from '@drommedhar/shared';

type SnapshotMessage = Extract<HostToWebviewMessage, { type: 'state_snapshot' }>;
type DeltaMessage = Extract<HostToWebviewMessage, { type: 'stream_delta' }>;
export type LiveStateMessage = SnapshotMessage | DeltaMessage;

/** Upper bound on how often streamed updates may re-render the UI. */
export const LIVE_STATE_FLUSH_MS = 80;

/** Queues a message; a full snapshot supersedes everything received before it. */
export function enqueueLiveMessage(queue: LiveStateMessage[], msg: LiveStateMessage): void {
  if (msg.type === 'state_snapshot') queue.length = 0;
  queue.push(msg);
}

export function applyLiveMessage(
  prev: HarnessStateSnapshot | null,
  msg: LiveStateMessage,
): HarnessStateSnapshot | null {
  if (msg.type === 'state_snapshot') return msg.state;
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
}
