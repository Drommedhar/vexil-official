import { randomUUID } from 'node:crypto';
import { ColabSessionSchema, huggingFaceModelId, type ColabModelCheck, type ProviderQuotaSnapshot } from '@drommedhar/shared';
import { z } from 'zod';
import type { LiveRunHandle, ProviderAdapter, ProviderDiscoveryResult, StartRunOptions } from '../base.js';
import type { OpenAiToolCall, StreamedChatResult } from '../lmstudio/lmStudioClient.js';
import { ToolChatAdapter, type ChatTurn } from '../toolChatAdapter.js';
import { ColabConnectionError, executeColab } from './colabCli.js';
import { generationScript, inspectionScript, PROBE_GPU } from './kernel.js';
import { estimateModel, GPU, ModelMetadata, SUGGESTIONS, type ColabModel, type GpuInfo } from './models.js';

const ToolCall = z.object({ name: z.string(), arguments: z.record(z.unknown()) });

function parseResponse(text: string, turn: ChatTurn): StreamedChatResult {
  const toolCalls: OpenAiToolCall[] = [];
  let content = text.trim();
  if (turn.tools && content.startsWith('<tool_call>')) {
    while (content.startsWith('<tool_call>')) {
      const end = content.indexOf('</tool_call>');
      if (end < 0) throw new Error('Colab model returned an incomplete tool call.');
      const call = ToolCall.parse(JSON.parse(content.slice('<tool_call>'.length, end)));
      if (!turn.tools.some(tool => tool.function.name === call.name)) {
        throw new Error(`Colab model requested an unavailable tool: ${call.name}`);
      }
      toolCalls.push({
        id: randomUUID(), type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      });
      content = content.slice(end + '</tool_call>'.length).trim();
    }
    if (content) throw new Error('Unexpected text after a Colab tool call.');
  }
  if (content) turn.onEvent({ type: 'text_delta', text: content });
  return { content, thoughts: '', toolCalls };
}

function discovery(availability: ProviderQuotaSnapshot['availability'], session?: string): ProviderDiscoveryResult {
  return {
    snapshot: {
      provider: 'colab', availability, accountLabel: session, buckets: [],
      fetchedAt: new Date().toISOString(), source: 'live', isStale: false,
    },
    models: [],
  };
}

export class ColabAdapter extends ToolChatAdapter implements ProviderAdapter {
  readonly provider = 'colab';
  protected readonly maxToolTurns = 24;
  protected readonly serializeInference = true;
  private state = discovery('disabled');
  private probe?: AbortController;
  private profiles = new Map<string, ColabModel>();
  private check?: ColabModelCheck;

  constructor(private readonly execute = executeColab) {
    super();
  }

  get modelCheck(): ColabModelCheck | undefined {
    return this.check;
  }

  private updateModels(session: string, gpu: GpuInfo): void {
    this.state = discovery('available', session);
    this.state.snapshot.planLabel = `${gpu.name} · ${gpu.gib.toFixed(1)} GiB available`;
    this.state.snapshot.buckets.push({
      id: 'colab-gpu', provider: 'colab', scope: 'shared', label: gpu.name,
      matchedModelIds: '*', status: 'ok',
    });
    this.state.models = [...this.profiles.values()]
      .filter(model => model.minGiB <= gpu.gib)
      .map((model, index) => ({
        provider: 'colab', id: model.id, displayName: model.name,
        description: `${gpu.name} · ~${model.minGiB} GiB FP16 · ${model.context} tokens`,
        supportedEfforts: ['default'], defaultEffort: 'default', isDefault: index === 0, isAvailable: true,
      }));
  }

  async checkModel(input: string): Promise<void> {
    const session = this.state.snapshot.accountLabel;
    const id = huggingFaceModelId(input);
    if (!session || this.state.snapshot.availability !== 'available') throw new Error('Connect a Colab GPU first.');
    if (!id) throw new Error('Enter a Hugging Face model link or owner/model.');
    if (this.hasActiveRuns) throw new Error('Finish active Colab runs before checking a model.');
    this.probe?.abort();
    const probe = new AbortController();
    this.probe = probe;
    const signal = AbortSignal.any([probe.signal, AbortSignal.timeout(90_000)]);
    this.check = { model: id, status: 'checking', message: 'Checking model metadata and GPU memory…' };
    try {
      const metadata = ModelMetadata.parse(await this.execute(session, inspectionScript(id), signal));
      signal.throwIfAborted();
      const model = estimateModel(id, metadata);
      const fits = model.minGiB <= metadata.gpu.gib;
      this.profiles.set(id, model);
      this.updateModels(session, metadata.gpu);
      this.check = {
        model: id, status: fits ? 'fits' : 'error',
        message: `${fits ? 'Estimated to fit' : 'Too large'} · ~${model.minGiB} GiB required for FP16 at ${model.context} tokens · ${metadata.gpu.gib.toFixed(1)} GiB available`,
      };
    } catch (error) {
      if (probe.signal.aborted) return;
      const detail = error instanceof z.ZodError
        ? 'Missing model or GPU metadata. Vexil could not estimate the required memory.'
        : String(error);
      this.check = { model: id, status: 'error', message: signal.aborted ? 'Hugging Face check timed out.' : detail };
    }
  }

  // Background quota refreshes must never wake a Colab kernel.
  async discover(): Promise<ProviderDiscoveryResult> {
    return this.state;
  }

  async connect(session: string | null): Promise<void> {
    if (this.hasActiveRuns) throw new Error('Stop active Colab runs before changing the GPU session.');
    this.probe?.abort();
    this.check = undefined;
    if (session !== this.state.snapshot.accountLabel) {
      this.profiles = new Map(SUGGESTIONS.map(model => [model.id, model]));
    }
    if (!session) {
      this.state = discovery('disabled');
      return;
    }
    ColabSessionSchema.parse(session);
    this.state = discovery('loading', session);
    const probe = new AbortController();
    this.probe = probe;
    const signal = AbortSignal.any([probe.signal, AbortSignal.timeout(60_000)]);
    try {
      const gpu = GPU.parse(await this.execute(session, PROBE_GPU, signal));
      signal.throwIfAborted();
      this.updateModels(session, gpu);
    } catch (error) {
      if (probe.signal.aborted) return;
      this.state = discovery('error', session);
      this.state.snapshot.unavailableReason = signal.aborted ? 'Colab GPU check timed out.' : String(error);
      this.state.snapshot.remediationHint = 'Check colab sessions on the helper and reconnect in Settings.';
    }
  }

  async startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    if (this.check?.status === 'checking') throw new Error('Wait for the Colab model check to finish.');
    this.requireModel(options.model);
    return this.runChat(options);
  }

  protected async prepareModel(model: string): Promise<void> {
    this.requireModel(model);
  }

  private requireModel(id: string) {
    const model = this.profiles.get(id);
    const session = this.state.snapshot.accountLabel;
    if (!session || !model || !this.state.models.some(candidate => candidate.id === id)) {
      throw new Error('Connect a Google Colab GPU in Settings and select a compatible model.');
    }
    return { session, model };
  }

  protected async streamTurnWithFallback(turn: ChatTurn) {
    const { session, model } = this.requireModel(turn.model);
    let result: unknown;
    try {
      result = await this.execute(session, generationScript(turn, model), turn.signal);
    } catch (error) {
      if (error instanceof ColabConnectionError && !turn.signal.aborted) {
        this.state = discovery('error', session);
        this.state.snapshot.unavailableReason = error.message;
      }
      throw error;
    }
    turn.signal.throwIfAborted();
    return { result: parseResponse(z.string().parse(result), turn), toolsStillEnabled: Boolean(turn.tools) };
  }

  override async dispose(): Promise<void> {
    this.probe?.abort();
    await super.dispose();
  }
}
