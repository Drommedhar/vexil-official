import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeQuotaCache,
  ControlBridgeServer,
  QuotaAggregator,
  SharedMemoryManager,
  SubagentManager,
  WorktreeManager,
  execCapture,
  spawnSafe,
  type ProviderAdapter,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function stubAdapter(provider: 'codex' | 'claude' | 'antigravity'): ProviderAdapter {
  return {
    provider,
    async discover() {
      return {
        snapshot: {
          provider,
          availability: 'available',
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    },
    async startRun() {
      throw new Error('not used in stdio MCP test');
    },
    async dispose() {},
  };
}

describe('Bundled MCP stdio server & Claude statusLine collector E2E', () => {
  it('speaks MCP JSON-RPC over stdio to ControlBridgeServer and writes shared memory', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'drommedhar-e2e-'));
    tempDirs.push(tmpRoot);

    const mcpBundlePath = path.resolve(
      __dirname,
      '../../extension/dist/mcp-server.js',
    );
    const adapters = {
      codex: stubAdapter('codex'),
      claude: stubAdapter('claude'),
      antigravity: stubAdapter('antigravity'),
    };
    const quotaAggregator = new QuotaAggregator(adapters);
    await quotaAggregator.refreshAll();

    const memoryManager = new SharedMemoryManager({
      workspaceMemoryDir: path.join(tmpRoot, 'memory'),
      enableGlobalMemory: false,
    });
    const worktreeManager = new WorktreeManager();
    const subagentManager = new SubagentManager({
      adapters,
      quotaAggregator,
      memoryManager,
      worktreeManager,
      defaultCwd: tmpRoot,
    });
    const bridge = new ControlBridgeServer({
      quotaAggregator,
      subagentManager,
      memoryManager,
    });
    const { url, token } = await bridge.start();

    const child = spawnSafe(process.execPath, [mcpBundlePath], {
      env: {
        ...process.env,
        DROMMEDHAR_CONTROL_URL: url,
        DROMMEDHAR_CONTROL_TOKEN: token,
        DROMMEDHAR_ALLOW_ORCHESTRATION: '1',
        DROMMEDHAR_PROVIDER: 'antigravity',
        DROMMEDHAR_MODEL: 'gemini-4-neon',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (line.trim().startsWith('{')) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitForId = async (id: number): Promise<Record<string, unknown>> => {
      for (let i = 0; i < 60; i++) {
        const hit = responses.find((r) => r.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };

    try {
      child.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`,
      );
      const initRes = await waitForId(1);
      expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        'vexil',
      );

      child.stdin!.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
      );
      const listRes = await waitForId(2);
      const toolNames = ((listRes.result as { tools: Array<{ name: string }> }).tools).map(
        (t) => t.name,
      );
      expect(toolNames).toContain('spawn_subagent');
      expect(toolNames).toContain('update_subagent');
      expect(toolNames).toContain('broadcast_update');
      expect(toolNames).toContain('memory_write');

      child.stdin!.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'memory_write',
            arguments: {
              title: 'MCP E2E Fact',
              content: 'Persisted across providers over stdio MCP.',
              tags: ['e2e'],
            },
          },
        })}\n`,
      );
      const writeRes = await waitForId(3);
      expect((writeRes.result as { isError?: boolean }).isError).not.toBe(true);

      const entries = await memoryManager.listEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.authorProvider).toBe('antigravity');
      expect(entries[0]?.authorModel).toBe('gemini-4-neon');
    } finally {
      child.stdin!.end();
      child.kill();
      await bridge.stop();
    }
  });

  it('captures Claude statusLine JSON rate_limits via bundled collector script', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'drommedhar-sl-'));
    tempDirs.push(tmpRoot);

    const collectorPath = path.resolve(
      __dirname,
      '../../extension/dist/claude-statusline.js',
    );
    const cacheFile = path.join(tmpRoot, 'claude-quota.json');

    const res = await execCapture(process.execPath, [collectorPath], {
      env: { ...process.env, DROMMEDHAR_CLAUDE_QUOTA_FILE: cacheFile },
      stdin: JSON.stringify({
        model: { id: 'claude-opus', display_name: 'Claude Opus' },
        rate_limits: {
          five_hour: { used_percentage: 27.5, resets_at: 1797100000 },
          seven_day: { used_percentage: 14.0, resets_at: 1797600000 },
        },
      }),
    });

    expect(res.exitCode).toBe(0);
    const cache = new ClaudeQuotaCache(cacheFile);
    const readBack = await cache.read();
    expect(readBack).toBeDefined();
    expect(readBack?.isStale).toBe(false);
    expect(readBack?.payload.rateLimits).toHaveProperty('five_hour');
  });
});
