import { describe, expect, it, vi } from 'vitest';
import { huggingFaceModelId, WebviewToHostMessageSchema } from '@drommedhar/shared';
import { ColabAdapter, type StartRunOptions } from '../src/index.js';
import { ColabConnectionError, parseColabOutput, type executeColab } from '../src/providers/colab/colabCli.js';
import { RESULT_PREFIX } from '../src/providers/colab/kernel.js';

const gpu = { name: 'Tesla T4', gib: 14.5 };
const metadata = {
  gpu, revision: 'a'.repeat(40), parameters: 4_022_468_096,
  context: 32768, layers: 36, kvHeads: 8, headDim: 128, nativeTools: false,
};
const request: StartRunOptions = {
  runId: 'test', model: 'Qwen/Qwen3-4B-Instruct-2507', effort: 'default',
  cwd: process.cwd(), prompt: 'A "quoted" prompt\n!echo hello', permissionMode: 'read-only',
  onEvent: vi.fn(),
};

function payload(script: string) {
  const match = /b64decode\("([A-Za-z0-9+/=]+)"\)/.exec(script);
  if (!match) throw new Error('Missing kernel payload');
  return JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf8'));
}

describe('Google Colab', () => {
  it('accepts model page links and IDs and rejects other addresses or invalid session names', () => {
    expect(huggingFaceModelId(' https://huggingface.co/example/my-model/?ref=share ')).toBe('example/my-model');
    expect(huggingFaceModelId('example/model-1.5')).toBe('example/model-1.5');
    for (const bad of ['https://other.example/x/y', 'x/../y', 'x/model;ls', 'x/y/tree/main', 'x/..']) {
      expect(huggingFaceModelId(bad)).toBeUndefined();
    }
    expect(WebviewToHostMessageSchema.safeParse({ type: 'set_colab_session', session: '-s' }).success).toBe(false);
    expect(WebviewToHostMessageSchema.safeParse({ type: 'check_colab_model', model: 'x/y' }).success).toBe(true);
  });

  it('only probes on explicit connection, filters models by VRAM and clears them on disconnect', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValue(gpu);
    const adapter = new ColabAdapter(execute);
    expect((await adapter.discover()).snapshot.availability).toBe('disabled');
    expect(execute).not.toHaveBeenCalled();
    await adapter.connect('vexil');
    expect((await adapter.discover()).models.map(model => model.id)).toEqual([request.model, 'Qwen/Qwen3-1.7B']);
    expect((await adapter.discover()).snapshot.planLabel).toContain('Tesla T4');
    await expect(adapter.startRun({ ...request, model: 'Qwen/Qwen3-14B' })).rejects.toThrow('compatible');
    expect(execute).toHaveBeenCalledTimes(1);
    await adapter.connect(null);
    expect((await adapter.discover()).models).toEqual([]);
  });

  it('checks a Hugging Face model without weights and pins the checked revision for inference', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu)
      .mockResolvedValueOnce(metadata).mockResolvedValueOnce('Hello!');
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    await adapter.checkModel('https://huggingface.co/owner/chat');
    expect(adapter.modelCheck?.status).toBe('fits');
    expect(adapter.modelCheck?.message).toContain('12.3 GiB');
    const check = execute.mock.calls[1]![1];
    expect(payload(check)).toBe('owner/chat');
    expect(check).not.toContain('AutoModelForCausalLM');
    const handle = await adapter.startRun({ ...request, model: 'owner/chat' });
    expect((await handle.waitForCompletion()).outputText).toBe('Hello!');
    const script = execute.mock.calls[2]![1];
    expect(script).not.toContain(request.prompt);
    expect(payload(script)).toMatchObject({ model: 'owner/chat', revision: metadata.revision, context: 16384 });
    expect(payload(script).messages[0].content).toContain(request.prompt);
    expect(script).toContain('device_map={"": 0}');
    expect(script).toContain('trust_remote_code=False');
  });

  it('accounts for the KV cache and blocks oversized and unverifiable models', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu)
      .mockResolvedValueOnce({ ...metadata, kvHeads: 32 }).mockResolvedValueOnce({ gpu });
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    await adapter.checkModel('author/large');
    expect(adapter.modelCheck?.message).toContain('Too large');
    await expect(adapter.startRun({ ...request, model: 'author/large' })).rejects.toThrow('compatible');
    await adapter.checkModel('author/unknown');
    expect(adapter.modelCheck?.status).toBe('error');
    expect((await adapter.discover()).models).toHaveLength(2);
  });

  it('executes a local read and returns structured tool history to the selected model', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu)
      .mockResolvedValueOnce('<tool_call>{"name":"read_file","arguments":{"path":"package.json"}}</tool_call>')
      .mockResolvedValueOnce('Read done');
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    const handle = await adapter.startRun(request);
    expect((await handle.waitForCompletion()).outputText).toBe('Read done');
    const data = payload(execute.mock.calls[2]![1]);
    expect(data.messages[2].tool_calls[0].function.arguments).toEqual({ path: 'package.json' });
    expect(data.messages[3].content).toContain('vexil-monorepo');
  });

  it('rejects tools outside the current permission mode', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu)
      .mockResolvedValueOnce('<tool_call>{"name":"write_file","arguments":{}}</tool_call>');
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    const handle = await adapter.startRun(request);
    await expect(handle.waitForCompletion()).rejects.toThrow('unavailable tool');
  });

  it('removes models when the Colab runtime disappears during generation', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu)
      .mockRejectedValueOnce(new ColabConnectionError('Session ended'));
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    const handle = await adapter.startRun(request);
    await expect(handle.waitForCompletion()).rejects.toThrow('Session ended');
    expect(await adapter.discover()).toMatchObject({ models: [], snapshot: { availability: 'error' } });
  });

  it('ignores a pending model check after disconnect', async () => {
    const execute = vi.fn<typeof executeColab>().mockResolvedValueOnce(gpu).mockResolvedValueOnce(metadata);
    const adapter = new ColabAdapter(execute);
    await adapter.connect('vexil');
    const checking = adapter.checkModel('author/chat');
    expect(adapter.modelCheck?.status).toBe('checking');
    await adapter.connect(null);
    await checking;
    expect(adapter.modelCheck).toBeUndefined();
    expect((await adapter.discover()).snapshot.availability).toBe('disabled');
  });

  it('reports a missing GPU and handles output mixed with CLI logs', async () => {
    const adapter = new ColabAdapter(async () => parseColabOutput(RESULT_PREFIX + '{"error":"No CUDA GPU"}'));
    await adapter.connect('vexil');
    expect((await adapter.discover()).snapshot.unavailableReason).toContain('No CUDA GPU');
    expect(parseColabOutput('info\n' + RESULT_PREFIX + '{"result":"ok"}\r\n')).toBe('ok');
    expect(() => parseColabOutput('exited')).toThrow('No response');
  });
});
