import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_ORCHESTRATOR_POLICY, type ProviderQuotaSnapshot } from '@drommedhar/shared';
import { LmStudioAdapter } from '../src/providers/lmstudio/lmStudioAdapter.js';
import { buildLocalToolsForContext, executeLocalTool } from '../src/providers/lmstudio/localTools.js';
import { ControlBridgeServer } from '../src/mcp/controlBridgeServer.js';
import { SharedMemoryManager } from '../src/memory/sharedMemoryManager.js';
import { QuotaAggregator } from '../src/quota/quotaAggregator.js';
import { SubagentManager } from '../src/orchestration/subagentManager.js';
import { WorktreeManager } from '../src/orchestration/worktreeManager.js';
import { delegationOptions, formatPolicyForPrompt } from '../src/orchestration/delegation.js';

interface MockLmServer {
  baseUrl: string;
  unloadedIds: string[];
  loadedCalls: Array<{ model: string; context_length?: number }>;
  close: () => Promise<void>;
}

async function startMockLmStudioServer(): Promise<MockLmServer> {
  const unloadedIds: string[] = [];
  const loadedCalls: Array<{ model: string; context_length?: number }> = [];
  let loadedModelId = 'qwen2.5-coder-7b';
  let chatStep = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      if (req.method === 'GET' && req.url === '/api/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                type: 'embedding',
                key: 'nomic-embed-text',
                display_name: 'Nomic Embed',
              },
              {
                type: 'llm',
                key: 'qwen2.5-coder-7b',
                display_name: 'Qwen 2.5 Coder 7B',
                quantization: { name: 'Q4_K_M' },
                max_context_length: 32768,
                loaded_instances:
                  loadedModelId === 'qwen2.5-coder-7b'
                    ? [{ id: 'inst-qwen-7b', config: { context_length: 16384 } }]
                    : [],
              },
              {
                type: 'llm',
                key: 'qwen3-14b',
                display_name: 'Qwen 3 14B',
                quantization: { name: 'Q4_K_M' },
                max_context_length: 32768,
                loaded_instances:
                  loadedModelId === 'qwen3-14b'
                    ? [{ id: 'inst-qwen-14b', config: { context_length: 16384 } }]
                    : [],
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/api/v1/models/unload') {
        unloadedIds.push(String(body.instance_id ?? ''));
        loadedModelId = '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/v1/models/load') {
        loadedModelId = String(body.model ?? '');
        loadedCalls.push({
          model: loadedModelId,
          context_length: typeof body.context_length === 'number' ? body.context_length : undefined,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ instance_id: `inst-${loadedModelId}` }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        chatStep += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });

        if (chatStep === 1) {
          const frame1 = {
            choices: [
              {
                delta: {
                  content: '<think>Inspecting hello.txt first.</think>',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_read_1',
                      function: { name: 'read_file', arguments: '{"path":"hello.txt"}' },
                    },
                  ],
                },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(frame1)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        if (chatStep === 2) {
          const frame2 = {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_edit_2',
                      function: {
                        name: 'edit_file',
                        arguments: JSON.stringify({
                          path: 'hello.txt',
                          target: 'world',
                          replacement: 'lmstudio',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
          res.write(`data: ${JSON.stringify(frame2)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const frame3 = {
          choices: [{ delta: { content: 'Updated hello.txt locally!' }, finish_reason: 'stop' }],
        };
        res.write(`data: ${JSON.stringify(frame3)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    unloadedIds,
    loadedCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('LmStudioAdapter', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('discovers LLMs (excluding embeddings), enforces 1 loaded model, and runs local file tools', async () => {
    const mock = await startMockLmStudioServer();
    cleanups.push(() => mock.close());

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-lms-test-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
    await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'hello world\n', 'utf8');

    const adapter = new LmStudioAdapter({
      initialConfig: {
        enabled: true,
        baseUrl: mock.baseUrl,
        contextLength: 16384,
        singleLoadedModel: true,
        maxToolTurns: 10,
      },
    });

    const initial = await adapter.discover();
    expect(initial.snapshot.availability).toBe('available');
    expect(adapter.getCatalog().map((m) => m.id)).toEqual(['qwen2.5-coder-7b', 'qwen3-14b']);
    // Only the 1 active model is exposed to pickers/orchestrator
    expect(initial.models).toHaveLength(1);
    expect(initial.models[0]!.id).toBe('qwen2.5-coder-7b');

    // Switching models unloads the previously loaded instance and loads the new one
    await adapter.loadAndSelectModel('qwen3-14b');
    expect(mock.unloadedIds).toEqual(['inst-qwen-7b']);
    expect(mock.loadedCalls).toEqual([{ model: 'qwen3-14b', context_length: 16384 }]);

    const thoughts: string[] = [];
    const toolsStarted: string[] = [];
    const handle = await adapter.startRun({
      runId: 'run-lms-1',
      model: 'qwen3-14b',
      effort: 'default',
      prompt: 'Replace world with lmstudio in hello.txt',
      cwd: tmpDir,
      permissionMode: 'accept-edits',
      onEvent: (ev) => {
        if (ev.type === 'thought_delta') thoughts.push(ev.text);
        if (ev.type === 'tool_start') toolsStarted.push(ev.toolCall.name);
      },
    });

    const res = await handle.waitForCompletion();
    expect(res.outputText).toContain('Updated hello.txt locally!');
    expect(thoughts.join('')).toContain('Inspecting hello.txt first.');
    expect(toolsStarted).toEqual(['read_file', 'edit_file']);

    const updatedFile = await fs.readFile(path.join(tmpDir, 'hello.txt'), 'utf8');
    expect(updatedFile).toBe('hello lmstudio\n');
  });

  it('surfaces local LM Studio models with zero-quota guidance in orchestrator delegation', () => {
    const emptyCloud = (provider: 'codex' | 'claude' | 'antigravity'): ProviderQuotaSnapshot => ({
      provider,
      availability: 'available',
      fetchedAt: new Date().toISOString(),
      source: 'live',
      isStale: false,
      buckets: [
        {
          id: `${provider}-shared`,
          label: provider,
          provider,
          scope: 'shared',
          matchedModelIds: '*',
          status: 'ok',
          window5h: { usedPercent: 50, remainingPercent: 50, windowMins: 300 },
        },
      ],
    });
    const lmSnap: ProviderQuotaSnapshot = {
      provider: 'lmstudio',
      availability: 'available',
      planLabel: 'Local GPU · Loaded',
      fetchedAt: new Date().toISOString(),
      source: 'live',
      isStale: false,
      buckets: [
        {
          id: 'lmstudio-local',
          label: 'Local GPU (Unlimited)',
          provider: 'lmstudio',
          scope: 'shared',
          matchedModelIds: '*',
          status: 'ok',
        },
      ],
    };

    const state = {
      quotas: {
        codex: emptyCloud('codex'),
        claude: emptyCloud('claude'),
        antigravity: emptyCloud('antigravity'),
        lmstudio: lmSnap,
      },
      models: [
        {
          provider: 'lmstudio' as const,
          id: 'qwen3-14b',
          displayName: 'Qwen 3 14B',
          supportedEfforts: ['default' as const],
          defaultEffort: 'default' as const,
          bucketId: 'lmstudio-local',
          isAvailable: true,
        },
      ],
    };

    const opts = delegationOptions(DEFAULT_ORCHESTRATOR_POLICY, state, [], 'claude', [], 'opus');
    expect(opts.candidates).toHaveLength(1);
    expect(opts.candidates[0]!.isLocal).toBe(true);
    expect(opts.candidates[0]!.runwaySummary).toContain('0% cloud quota');

    const prompt = formatPolicyForPrompt(DEFAULT_ORCHESTRATOR_POLICY, state, [], 'claude', [], 'opus');
    expect(prompt).toContain('lmstudio/qwen3-14b [LOCAL · ZERO CLOUD QUOTA]');
    expect(prompt).toContain('Proactively offload simpler, well-scoped tasks');
  });

  it('exposes and executes memory_write / memory_search / memory_read over the Vexil control bridge even in read-only mode', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-lms-memory-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(tmpDir, '.vexil/memory'),
      enableGlobalMemory: false,
    });
    await memoryManager.ensureInitialized();

    const dummyAdapter = (provider: 'codex' | 'claude' | 'antigravity' | 'lmstudio') => ({
      provider,
      discover: async () => ({
        snapshot: {
          provider,
          availability: 'available' as const,
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live' as const,
          isStale: false,
        },
        models: [],
      }),
      startRun: async () => {
        throw new Error('unused');
      },
      dispose: async () => {},
    });
    const adapters = {
      codex: dummyAdapter('codex'),
      claude: dummyAdapter('claude'),
      antigravity: dummyAdapter('antigravity'),
      lmstudio: dummyAdapter('lmstudio'),
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager: new WorktreeManager(),
      defaultCwd: tmpDir,
    });
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
    });
    const { url, token } = await bridge.start();
    cleanups.push(() => bridge.stop());

    const toolCtx = {
      cwd: tmpDir,
      permissionMode: 'read-only' as const,
      mcpServerEnv: {
        DROMMEDHAR_CONTROL_URL: url,
        DROMMEDHAR_CONTROL_TOKEN: token,
        DROMMEDHAR_RUN_ID: 'run-lms-mem',
        DROMMEDHAR_PROVIDER: 'lmstudio',
        DROMMEDHAR_MODEL: 'qwen3-14b',
      },
      requestApproval: async () => false,
    };

    const tools = buildLocalToolsForContext(toolCtx);
    const names = tools.map((t) => t.function.name);
    expect(names).not.toContain('ask_user');
    const orchestrator = buildLocalToolsForContext({
      ...toolCtx,
      mcpServerEnv: { ...toolCtx.mcpServerEnv, DROMMEDHAR_IS_ORCHESTRATOR: '1' },
    }).map(t => t.function.name);
    expect(orchestrator).toContain('ask_user');
    expect(orchestrator).not.toContain('ask_coordinator');
    expect(orchestrator).not.toContain('spawn_subagent');
    expect(names).toContain('memory_write');
    expect(names).toContain('memory_search');
    expect(names).toContain('memory_read');

    // Write via memory_write (including non-standard category normalized to 'entries')
    const writeRaw = await executeLocalTool(
      'memory_write',
      {
        title: 'LM Studio Findings',
        category: 'findings',
        content: 'Found root cause in localTools.ts.',
        tags: ['lmstudio', 'memory'],
      },
      toolCtx,
    );
    const written = JSON.parse(writeRaw) as { relativePath: string; title: string; category: string };
    expect(written.title).toBe('LM Studio Findings');
    expect(written.category).toBe('entries');

    // Search & read back via memory_search + memory_read
    const searchRaw = await executeLocalTool('memory_search', { query: 'LM Studio Findings' }, toolCtx);
    const searched = JSON.parse(searchRaw) as { entries: Array<{ relativePath: string }> };
    expect(searched.entries.some((e) => e.relativePath === written.relativePath)).toBe(true);

    const readRaw = await executeLocalTool('memory_read', { path: written.relativePath }, toolCtx);
    const readEntry = JSON.parse(readRaw) as { content: string };
    expect(readEntry.content).toContain('Found root cause in localTools.ts.');
  });

  it('serializes concurrent LM Studio runs on singleLoadedModel, surfaces SSE errors, and recovers empty/thought-only turns', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let mode: 'parallel' | 'sse_error' | 'thought_only' = 'parallel';

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (req.method === 'GET' && req.url === '/api/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [
                {
                  type: 'llm',
                  key: 'qwen3-14b',
                  display_name: 'Qwen 3 14B',
                  loaded_instances: [{ id: 'inst-qwen3-14b', config: { context_length: 16384 } }],
                },
              ],
            }),
          );
          return;
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const msgs = (body.messages as Array<{ role: string; content: string }>) ?? [];
          const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
          const hasTools = Array.isArray(body.tools) && body.tools.length > 0;

          setTimeout(() => {
            inFlight -= 1;
            if (mode === 'sse_error') {
              res.write(`data: ${JSON.stringify({ error: { message: 'Context window exceeded' } })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }
            if (mode === 'thought_only') {
              if (hasTools) {
                res.write(
                  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Deep analysis here' }, finish_reason: 'length' }] })}\n\n`,
                );
              } else {
                res.write(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: 'Synthesized final answer!' }, finish_reason: 'stop' }] })}\n\n`,
                );
              }
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }
            res.write(
              `data: ${JSON.stringify({ choices: [{ delta: { content: `Done: ${lastUser}` }, finish_reason: 'stop' }] })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }, 25);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-lms-queue-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const adapter = new LmStudioAdapter({
      initialConfig: {
        enabled: true,
        baseUrl: `http://127.0.0.1:${port}`,
        contextLength: 16384,
        singleLoadedModel: true,
        maxToolTurns: 4,
      },
    });

    // 1. Spawn 4 runs concurrently -> must serialize cleanly (maxInFlight === 1) and ALL 4 succeed with output!
    mode = 'parallel';
    const handles = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        adapter.startRun({
          runId: `run-par-${i}`,
          model: 'qwen3-14b',
          effort: 'default',
          prompt: `Task ${i}`,
          cwd: tmpDir,
          permissionMode: 'read-only',
          onEvent: () => {},
        }),
      ),
    );
    const results = await Promise.all(handles.map((h) => h.waitForCompletion()));
    expect(maxInFlight).toBe(1);
    expect(results.map((r) => r.outputText)).toEqual(['Done: Task 1', 'Done: Task 2', 'Done: Task 3', 'Done: Task 4']);

    // 2. Thought-only turn triggers plain-text synthesis pass instead of returning empty output
    mode = 'thought_only';
    const synthHandle = await adapter.startRun({
      runId: 'run-synth',
      model: 'qwen3-14b',
      effort: 'default',
      prompt: 'Analyze repo',
      cwd: tmpDir,
      permissionMode: 'read-only',
      onEvent: () => {},
    });
    const synthRes = await synthHandle.waitForCompletion();
    expect(synthRes.outputText).toContain('Synthesized final answer!');

    // 3. SSE error payload rejects cleanly instead of succeeding with empty output
    mode = 'sse_error';
    const errHandle = await adapter.startRun({
      runId: 'run-err',
      model: 'qwen3-14b',
      effort: 'default',
      prompt: 'Overflow context',
      cwd: tmpDir,
      permissionMode: 'read-only',
      onEvent: () => {},
    });
    await expect(errHandle.waitForCompletion()).rejects.toThrow(/Context window exceeded/);
  });
});
