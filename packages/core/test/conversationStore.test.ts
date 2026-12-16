import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConversationStore, buildPriorHistoryContext } from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('ConversationStore persistence & continuation', () => {
  it('persists, reloads, renames, deletes conversations and preserves provider session IDs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'drommedhar-conv-'));
    tempDirs.push(tmp);

    const store = new ConversationStore(tmp, 'd:/git/SampleRepo');
    const conv = store.createEmpty();
    conv.messages.push(
      {
        id: 'm1',
        role: 'user',
        content: 'Refactor the auth middleware to support JWT refresh',
        createdAt: '2026-12-12T15:00:00Z',
      },
      {
        id: 'm2',
        role: 'assistant',
        content: 'I will inspect the auth module and delegate tests.',
        provider: 'claude',
        model: 'opus',
        createdAt: '2026-12-12T15:00:10Z',
      },
    );
    conv.orchestratorSessionByProvider.claude = 'claude-sess-123';
    conv.orchestratorSessionByProvider.codex = 'codex-thread-456';

    await store.save(conv);

    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.title).toContain('Refactor the auth middleware');
    expect(list[0]?.lastProvider).toBe('claude');

    const loaded = await store.load(conv.meta.id);
    expect(loaded?.messages).toHaveLength(2);
    expect(loaded?.orchestratorSessionByProvider.claude).toBe('claude-sess-123');
    expect(loaded?.orchestratorSessionByProvider.codex).toBe('codex-thread-456');

    const historyBlock = buildPriorHistoryContext(loaded!.messages);
    expect(historyBlock).toContain('<prior_conversation_history>');
    expect(historyBlock).toContain('Refactor the auth middleware');

    await store.rename(conv.meta.id, 'JWT Auth Refactor');
    const renamed = await store.load(conv.meta.id);
    expect(renamed?.meta.title).toBe('JWT Auth Refactor');

    await store.delete(conv.meta.id);
    expect(await store.list()).toHaveLength(0);
  });

  it('handles rapid concurrent save() and list() calls on the same conversation without EPERM or leftover tmp files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'drommedhar-conv-race-'));
    tempDirs.push(tmp);

    const store = new ConversationStore(tmp, 'd:/git/RaceRepo');
    const conv = store.createEmpty('Concurrent Test');

    await Promise.all(
      Array.from({ length: 25 }, (_, i) => {
        const snapshot = {
          ...conv,
          messages: [
            ...conv.messages,
            {
              id: `m-${i}`,
              role: 'assistant' as const,
              content: `Segment ${i}`,
              createdAt: new Date(1_797_331_565_000 + i).toISOString(),
            },
          ],
        };
        return Promise.all([store.save(snapshot), store.list()]);
      }),
    );

    const loaded = await store.load(conv.meta.id);
    expect(loaded).toBeDefined();
    expect(loaded?.meta.title).toBe('Concurrent Test');

    const files = await fs.readdir(store.storageDir);
    expect(files.filter((f) => f.includes('.tmp.'))).toEqual([]);
  });
});
