import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ConversationStore } from '@drommedhar/core';
import type { ChatMessage } from '@drommedhar/shared';
import { HarnessSession } from '../src/harnessSession.js';
import type { HelperEvent } from '../src/transport.js';

it('coalesces bursts of state pushes into a leading and a trailing current snapshot', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-push-'));
  const events: HelperEvent[] = [];
  const session = new HarnessSession(
    {
      workspaceRoot: root,
      storageDir: path.join(root, 'storage'),
      memoryDir: '.vexil/memory',
      enableGlobalMemory: false,
      usageDisplayMode: 'used',
      usagePollIntervalSeconds: 3600,
      cliPaths: {},
      preferences: {},
    },
    (ev) => events.push(ev),
    100,
  );
  const hiddenFlags = () =>
    events.flatMap((ev) => (ev.type === 'state_snapshot' ? [ev.state.showHiddenModels] : []));

  try {
    for (const showHidden of [false, false, false, true]) {
      await session.handleWebviewMessage({ type: 'set_show_hidden_models', showHidden });
    }
    expect(hiddenFlags()).toEqual([false]);
    await new Promise((r) => setTimeout(r, 300));
    expect(hiddenFlags()).toEqual([false, true]);
  } finally {
    session.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

it('keeps snapshots of long conversations small and loads earlier messages on request', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-push-'));
  const storageDir = path.join(root, 'storage');
  const store = new ConversationStore(storageDir, root);
  const conversation = store.createEmpty();
  conversation.messages = Array.from({ length: 120 }, (_, i): ChatMessage => ({
    id: `m${i}`, role: 'assistant', content: String(i), createdAt: new Date(i).toISOString(),
    toolCalls: Array.from({ length: 60 }, (_, c) => ({
      id: `t${c}`, name: 'Bash', argsPreview: 'x'.repeat(1000), resultPreview: 'y'.repeat(1000),
      status: c === 0 ? 'running' : 'completed', startedAt: '',
    })),
  }));
  await store.save(conversation);

  const events: HelperEvent[] = [];
  const session = new HarnessSession(
    {
      workspaceRoot: root, storageDir, memoryDir: '.vexil/memory', enableGlobalMemory: false,
      usageDisplayMode: 'used', usagePollIntervalSeconds: 3600, cliPaths: {}, preferences: {},
    },
    (ev) => events.push(ev),
  );
  const latest = () => events.flatMap((ev) => (ev.type === 'state_snapshot' ? [ev.state] : [])).at(-1)!;
  try {
    await session.handleWebviewMessage({ type: 'select_conversation', conversationId: conversation.meta.id });
    expect(latest()).toMatchObject({ earlierMessageCount: 70 });
    expect(latest().messages.map((m) => m.id)).toEqual(Array.from({ length: 50 }, (_, i) => `m${i + 70}`));
    const calls = latest().messages[0]!.toolCalls!;
    expect(calls.map((c) => c.id)).toEqual(['t0', ...Array.from({ length: 50 }, (_, i) => `t${i + 10}`)]);
    expect(calls[0]!.argsPreview).toHaveLength(300);
    expect(calls[0]).not.toHaveProperty('resultPreview');

    await session.handleWebviewMessage({ type: 'show_earlier_messages' });
    await session.handleWebviewMessage({ type: 'show_earlier_messages' });
    expect(latest().messages).toHaveLength(120);
    expect(latest().earlierMessageCount).toBe(0);
    // The stored conversation stays complete.
    const stored = (await store.load(conversation.meta.id))!.messages[0]!.toolCalls!;
    expect(stored).toHaveLength(60);
    expect(stored[1]!.resultPreview).toHaveLength(1000);
  } finally {
    session.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
