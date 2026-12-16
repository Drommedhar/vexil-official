import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { AntigravityAdapter } from '../src/providers/antigravity/antigravityAdapter.js';
import { AssistantText } from '../src/providers/assistantText.js';
import { spawnSafe } from '../src/process/processRegistry.js';

vi.mock('../src/process/processRegistry.js', () => ({
  resolveBinary: async () => 'agy',
  spawnSafe: vi.fn(() => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
  })),
}));

describe('assistant messages', () => {
  it('keeps token fragments intact and separates consecutive blocks only once', () => {
    const chunks: string[] = [];
    const output = new AssistantText(event => {
      if (event.type === 'text_delta') chunks.push(event.text);
    });
    output.startBlock();
    output.append('Work', 'a');
    output.append('ing.', 'a');
    output.append('Done.\n', 'b');
    output.startBlock();
    output.startBlock();
    output.append('\nNext.', 'b');
    expect(output.text).toBe('Working.\n\nDone.\n\nNext.');
    expect(chunks.join('')).toBe(output.text);
  });

  it('launches agy without unsupported settings and separates streamed steps', async () => {
    const chunks: string[] = [];
    const run = await new AntigravityAdapter().startRun({
      runId: 'test',
      cwd: process.cwd(),
      model: 'gemini-4-neon',
      effort: 'default',
      permissionMode: 'ask-in-chat',
      prompt: 'Test',
      mcpServerScriptPath: 'mcp-server.js',
      onEvent(event) {
        if (event.type === 'text_delta') chunks.push(event.text);
      },
    });
    expect(vi.mocked(spawnSafe).mock.calls[0]?.[1]).not.toContain('--settings');
    const child = vi.mocked(spawnSafe).mock.results[0]!.value;
    for (const [step_index, text_delta] of [[0, 'First'], [0, '.'], [2, 'Second.']]) {
      child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_index, text_delta } }) + '\n');
    }
    child.stdout.end();
    child.emit('close', 0);
    expect(chunks.join('')).toBe('First.\n\nSecond.');
    expect((await run.waitForCompletion()).outputText).toBe(chunks.join(''));
  });
});
