import { describe, expect, it } from 'vitest';
import type { HarnessStateSnapshot } from '@drommedhar/shared';
import {
  applyLiveMessage,
  enqueueLiveMessage,
  type LiveStateMessage,
} from '../src/liveState.js';

const snapshot = (content: string): LiveStateMessage => ({
  type: 'state_snapshot',
  state: {
    messages: [{ id: 'm1', role: 'assistant', content }],
    subagents: [{ id: 'r1', outputText: '', thoughtsText: '' }],
  } as unknown as HarnessStateSnapshot,
});
const delta = (text: string): LiveStateMessage => ({
  type: 'stream_delta',
  target: 'orchestrator',
  runId: 'o1',
  messageId: 'm1',
  kind: 'text',
  delta: text,
});

describe('live state batching', () => {
  it('drops messages a newer snapshot supersedes and applies later deltas in order', () => {
    const queue: LiveStateMessage[] = [];
    for (const msg of [snapshot('old'), delta('lost'), snapshot('new'), delta(' a'), delta(' b')]) {
      enqueueLiveMessage(queue, msg);
    }
    expect(queue).toHaveLength(3);
    const state = queue.reduce(applyLiveMessage, null as HarnessStateSnapshot | null);
    expect(state?.messages[0]?.content).toBe('new a b');
  });

  it('ignores deltas received before any snapshot', () => {
    expect(applyLiveMessage(null, delta('x'))).toBeNull();
  });
});
