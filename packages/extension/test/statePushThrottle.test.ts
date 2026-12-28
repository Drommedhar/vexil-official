import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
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
