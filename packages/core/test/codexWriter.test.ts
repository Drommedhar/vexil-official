import { afterEach, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../src/providers/codex/codexAdapter.js';
import { JsonRpcStdioClient } from '../src/providers/codex/jsonRpcClient.js';
import type { StartRunOptions } from '../src/providers/base.js';

afterEach(() => vi.restoreAllMocks());

function run(runId: string): StartRunOptions {
  return {
    runId, cwd: process.cwd(), model: 'test', effort: 'default',
    prompt: 'test', permissionMode: 'read-only', onEvent: vi.fn(),
    mcpServerScriptPath: 'mcp.js', mcpServerEnv: { DROMMEDHAR_RUN_ID: runId },
  };
}

it('releases the orchestrator writer before resuming while a worker is still running', async () => {
  const rpc = JsonRpcStdioClient.prototype;
  const writers = new Map<JsonRpcStdioClient, string>();
  const notifications = vi.spyOn(rpc, 'onNotification');
  vi.spyOn(rpc, 'ensureStarted').mockResolvedValue();
  vi.spyOn(rpc, 'isRunning', 'get').mockReturnValue(true);
  vi.spyOn(rpc, 'dispose').mockImplementation(async function (this: JsonRpcStdioClient) {
    writers.delete(this);
  });
  vi.spyOn(rpc, 'request').mockImplementation(async function (this: JsonRpcStdioClient, method, params) {
    if (method === 'turn/start') return { turn: { id: 'turn' } };
    if (method === 'turn/interrupt') return {};
    const id = method === 'thread/resume' ? (params as { threadId: string }).threadId : 'thread-' + writers.size;
    if ([...writers.values()].includes(id)) throw new Error('thread already has an active writer');
    writers.set(this, id);
    return { thread: { id } };
  });
  const adapter = new CodexAdapter({ explicitCliPath: process.execPath });
  const first = await adapter.startRun(run('first'));
  const worker = await adapter.startRun(run('worker'));
  const threadId = first.getSessionId();
  notifications.mock.calls[0][0]('turn/completed', { threadId, turn: { status: 'completed' } });
  await first.waitForCompletion();
  const next = await adapter.startRun({ ...run('next'), resumeSessionId: threadId });
  expect([...writers.values()]).toEqual([worker.getSessionId(), threadId]);
  await next.cancel();
  await worker.cancel();
  expect(writers.size).toBe(0);
});
