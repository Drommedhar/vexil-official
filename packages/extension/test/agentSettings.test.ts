import { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { AntigravityAdapter, ClaudeAdapter, CodexAdapter } from '@drommedhar/core';
import { OrchestratorPolicySchema, WebviewToHostMessageSchema } from '@drommedhar/shared';
import * as processes from '../../core/src/process/processRegistry.js';
import { HarnessSession } from '../src/harnessSession.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('defaults older policies to Caveman and validates exact token counts', () => {
  expect(OrchestratorPolicySchema.parse({}).cavemanEnabled).toBe(true);
  for (const claudeContextWindow of [99_999, 100_000.1, 1_000_001]) {
    expect(WebviewToHostMessageSchema.safeParse({
      type: 'update_orchestrator_policy', policy: { claudeContextWindow },
    }).success).toBe(false);
  }
});

function mockDiscovery() {
  for (const Adapter of [ClaudeAdapter, CodexAdapter, AntigravityAdapter]) {
    vi.spyOn(Adapter.prototype, 'discover').mockImplementation(async function (this: ClaudeAdapter | CodexAdapter | AntigravityAdapter) {
      return {
        snapshot: {
          provider: this.provider, availability: 'available', buckets: [],
          fetchedAt: new Date().toISOString(), source: 'live', isStale: false,
        },
        models: this.provider === 'claude' ? ['opus', 'claude-opus-4-6'].map(id => ({
          provider: 'claude' as const, id, displayName: id, supportedEfforts: ['high' as const],
          defaultEffort: 'high', isAvailable: true,
        })) : [],
      };
    });
  }
}

function mockClaudeLaunches() {
  const prompts: string[] = [];
  const spawn = vi.spyOn(processes, 'spawnSafe').mockImplementation(() => {
    const child = new ChildProcess();
    const stdout = new PassThrough();
    child.stdout = stdout;
    child.stdin = new PassThrough();
    child.stdin.once('data', data => {
      prompts.push(JSON.parse(data.toString()).message.content);
      stdout.end('{"type":"result","session_id":"previous","result":"Done"}\n');
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  });
  return { prompts, spawn };
}

it('applies current agent settings to Claude workers, orchestrators and resumed turns', async () => {
  vi.stubEnv('CLAUDE_CODE_AUTO_COMPACT_WINDOW', '330000');
  mockDiscovery();
  const { prompts, spawn } = mockClaudeLaunches();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-settings-'));
  const policy = OrchestratorPolicySchema.parse({ claudeContextWindow: 200_000 });
  const session = new HarnessSession({
    workspaceRoot: root, storageDir: path.join(root, 'storage'), memoryDir: '.vexil/memory',
    enableGlobalMemory: false, usageDisplayMode: 'remaining', usagePollIntervalSeconds: 3600,
    cliPaths: { claude: process.execPath }, preferences: { orchestratorPolicy: policy },
  }, vi.fn());
  const target = { provider: 'claude', model: 'opus', effort: 'high', permissionMode: 'read-only' } as const;
  try {
    await session.initialize();
    await session.handleWebviewMessage({
      type: 'update_orchestrator_policy',
      policy: { ...policy, cavemanEnabled: false, claudeContextWindow: 450_123 },
    });
    await session.handleWebviewMessage({ type: 'send_chat', ...target, text: 'Plan' });
    const [, orchArgs, orchOptions] = spawn.mock.calls.at(-1)!;
    expect(orchArgs.join(' ')).toContain('Main Orchestrator');
    expect(orchArgs.join(' ')).not.toContain('caveman');
    expect(orchOptions?.env).toMatchObject({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '450123', CLAUDE_CODE_DISABLE_1M_CONTEXT: '0',
    });
    await session.handleWebviewMessage({
      type: 'update_orchestrator_policy', policy: { ...policy, claudeContextWindow: 1_000_000 },
    });
    await session.handleWebviewMessage({
      type: 'send_chat', ...target, model: 'claude-opus-4-6', text: 'Continue',
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    const [, resumed, resumedOptions] = spawn.mock.calls.at(-1)!;
    expect(resumed).toContain('--resume');
    expect(resumed).toContain('claude-opus-4-6[1m]');
    expect(resumedOptions?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('1000000');
    expect(prompts.at(-1)).toContain('Use the caveman skill');

    await session.handleWebviewMessage({
      type: 'update_orchestrator_policy', policy: { ...policy, claudeContextWindow: undefined },
    });
    await session.handleWebviewMessage({ type: 'send_chat', ...target, text: 'Review' });
    expect(spawn.mock.calls[2]?.[2]?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('330000');

    await session.handleWebviewMessage({ type: 'update_orchestrator_policy', policy });
    await session.handleWebviewMessage({
      type: 'spawn_subagent',
      request: { ...target, role: 'Worker', prompt: 'Check', workspaceMode: 'shared' },
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(4));
    const [, args, options] = spawn.mock.calls[3]!;
    expect(args.join(' ')).toContain('Use the caveman skill');
    expect(options?.env).toMatchObject({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000', CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
    });
  } finally {
    await session.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
