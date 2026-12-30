import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  ProcessRegistry,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  type StartRunOptions,
} from '../src/index.js';
import { JsonRpcStdioClient } from '../src/providers/codex/jsonRpcClient.js';

const missingDir = path.join(os.tmpdir(), 'vexil-folder-that-does-not-exist');
const run: StartRunOptions = {
  runId: 'run-1',
  model: 'some-model',
  effort: 'high',
  prompt: 'Hello',
  cwd: missingDir,
  permissionMode: 'read-only',
  onEvent: () => {},
};

it('starts no agent for a turn that was still being prepared when Vexil closed', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-closing-'));
  const codex = new CodexAdapter({ explicitCliPath: process.execPath } as never);
  const startRun = vi.spyOn(codex, 'startRun').mockRejectedValue(new Error('started'));
  vi.spyOn(codex, 'discover').mockResolvedValue({
    snapshot: {
      provider: 'codex', availability: 'available', buckets: [],
      fetchedAt: new Date().toISOString(), source: 'live', isStale: false,
    },
    models: [{
      provider: 'codex', id: 'model', displayName: 'Model',
      supportedEfforts: ['high'], defaultEffort: 'high', isAvailable: true,
    }],
  });
  const adapters = { codex } as never;
  const quotaAggregator = new QuotaAggregator(adapters);
  await quotaAggregator.refreshAll();
  const manager = new SubagentManager({
    adapters,
    quotaAggregator,
    memoryManager: new SharedMemoryManager({ workspaceMemoryDir: path.join(dir, 'memory'), enableGlobalMemory: false }),
    worktreeManager: new WorktreeManager(),
    defaultCwd: dir,
  });
  const starting = manager.spawnSubagent({
    role: 'Worker', provider: 'codex', model: 'model', effort: 'high', prompt: 'Work', workspaceMode: 'shared',
  });
  await manager.disposeAll();
  const run = await starting;
  await vi.waitFor(() => expect(['cancelled', 'failed']).toContain(manager.getRun(run.id)?.status));
  expect(startRun).not.toHaveBeenCalled();
  expect(manager.getRun(run.id)?.status).toBe('cancelled');
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('agent programs that cannot start', () => {
  for (const Adapter of [ClaudeAdapter, AntigravityAdapter]) {
    it(`${Adapter.name} reports why`, async () => {
      const adapter = new Adapter({ explicitCliPath: process.execPath, registry: new ProcessRegistry() } as never);
      const handle = await adapter.startRun(run);
      await expect(handle.waitForCompletion()).rejects.toThrow('ENOENT');
    });
  }

  it('Codex reports why without waiting for a timeout', async () => {
    const client = new JsonRpcStdioClient(path.join(missingDir, 'codex'), []);
    await expect(client.ensureStarted({ name: 'test', version: '1' })).rejects.toThrow(/ENOENT|not running/);
  });
});
