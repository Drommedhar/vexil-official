import { describe, expect, it } from 'vitest';
import type { HarnessStateSnapshot } from '@drommedhar/shared';
import {
  applyLiveMessage,
  enqueueLiveMessage,
  reuseUnchanged,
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
  it('keeps unchanged objects across snapshots, also when the list moves on', () => {
    const state = (messages: object[], extra: object = {}) => ({ messages, ...extra });
    const before = state([{ id: 'a', n: [1] }, { id: 'b', n: [2] }, { id: 'c', text: 'x' }], { gone: 1 });
    const after = reuseUnchanged(before, state([{ id: 'b', n: [2] }, { id: 'c', text: 'xy' }, { id: 'd' }]));
    expect(after).toEqual({ messages: [{ id: 'b', n: [2] }, { id: 'c', text: 'xy' }, { id: 'd' }] });
    expect(after.messages[0]).toBe(before.messages[1]);
    expect(after.messages[1]).not.toBe(before.messages[2]);
    expect(reuseUnchanged(after, structuredClone(after))).toBe(after);
  });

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
