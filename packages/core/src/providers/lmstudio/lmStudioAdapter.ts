import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {
  DEFAULT_LMSTUDIO_CONFIG,
  type AttachmentRef,
  type LmStudioConfig,
  type LmStudioModelInfo,
  type LiveUpdateMode,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
  type ToolCallRecord,
} from '@drommedhar/shared';
import type { LiveRunHandle, ProviderAdapter, ProviderDiscoveryResult, StartRunOptions } from '../base.js';
import {
  LmStudioHttpError,
  ensureSingleLmStudioModelLoaded,
  fetchLmStudioModels,
  normalizeLmStudioBaseUrl,
  streamLmStudioChat,
  type OpenAiChatMessage,
  type OpenAiToolCall,
  type OpenAiToolDefinition,
  type StreamedChatResult,
} from './lmStudioClient.js';
import {
  buildLocalToolsForContext,
  executeLocalTool,
  type LocalToolExecutionContext,
} from './localTools.js';

function formatContextTag(ctx: number | undefined): string | undefined {
  if (!ctx || ctx <= 0) return undefined;
  return ctx >= 1000 ? `${Math.round(ctx / 1024)}k ctx` : `${ctx} ctx`;
}

function formatModelDescription(info: LmStudioModelInfo): string {
  const meta = [
    'Local GPU · 0% cloud quota',
    info.quantization,
    formatContextTag(info.loadedContextLength ?? info.maxContextLength),
    info.loaded ? 'loaded' : 'auto-loads on use',
  ].filter(Boolean);
  return meta.join(' · ');
}

function isToolUnsupportedError(err: unknown): boolean {
  if (!(err instanceof LmStudioHttpError)) return false;
  if (err.statusCode !== 400 && err.statusCode !== 422) return false;
  return /tool|function|template/i.test(err.message);
}

async function formatAttachmentsForPrompt(
  attachments: readonly AttachmentRef[] | undefined,
): Promise<string> {
  if (!attachments || attachments.length === 0) return '';
  const parts: string[] = ['', 'Attached files:'];
  for (const att of attachments) {
    if (att.kind === 'image') {
      parts.push(`- [image] ${att.path}`);
      continue;
    }
    try {
      const text = await fs.readFile(att.path, 'utf8');
      const snippet = text.length > 6000 ? `${text.slice(0, 6000)}\n… (use read_file for full file)` : text;
      parts.push(`- ${att.label || att.path} (${att.path}):\n\`\`\`\n${snippet}\n\`\`\``);
    } catch {
      parts.push(`- ${att.path}`);
    }
  }
  return parts.join('\n');
}

function parseToolArgs(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function buildErrorDiscovery(
  baseUrl: string,
  unavailableReason: string,
  remediationHint: string,
  fetchedAt: string,
): ProviderDiscoveryResult {
  return {
    snapshot: {
      provider: 'lmstudio',
      availability: 'error',
      unavailableReason,
      remediationHint,
      planLabel: 'LM Studio Local',
      accountLabel: baseUrl,
      buckets: [],
      fetchedAt,
      source: 'live',
      isStale: false,
    },
    models: [],
  };
}

export interface LmStudioAdapterOptions {
  initialConfig?: LmStudioConfig;
  onCatalogUpdated?: (catalog: LmStudioModelInfo[]) => void;
}

export class LmStudioAdapter implements ProviderAdapter {
  readonly provider = 'lmstudio' as const;
  private config: LmStudioConfig;
  private catalog: LmStudioModelInfo[] = [];
  private modelLoadQueue: Promise<void> = Promise.resolve();
  private inferenceQueue: Promise<void> = Promise.resolve();
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly onCatalogUpdated?: (catalog: LmStudioModelInfo[]) => void;

  constructor(options: LmStudioAdapterOptions = {}) {
    this.config = { ...DEFAULT_LMSTUDIO_CONFIG, ...options.initialConfig };
    this.onCatalogUpdated = options.onCatalogUpdated;
  }

  getConfig(): LmStudioConfig {
    return { ...this.config };
  }

  setConfig(next: LmStudioConfig): void {
    this.config = {
      ...DEFAULT_LMSTUDIO_CONFIG,
      ...next,
      baseUrl: normalizeLmStudioBaseUrl(next.baseUrl),
    };
  }

  getCatalog(): LmStudioModelInfo[] {
    return this.catalog.map((m) => ({ ...m }));
  }

  async loadAndSelectModel(modelId: string): Promise<{
    catalog: LmStudioModelInfo[];
    discovery: ProviderDiscoveryResult;
  }> {
    this.config = {
      ...this.config,
      enabled: true,
      selectedModelId: modelId,
    };
    const updatedCatalog = await this.enqueueModelLoad(modelId);
    this.catalog = updatedCatalog;
    this.onCatalogUpdated?.(this.getCatalog());
    const discovery = await this.discover();
    return { catalog: this.getCatalog(), discovery };
  }

  async discover(): Promise<ProviderDiscoveryResult> {
    const fetchedAt = new Date().toISOString();
    if (!this.config.enabled) {
      this.catalog = [];
      this.onCatalogUpdated?.([]);
      return {
        snapshot: {
          provider: 'lmstudio',
          availability: 'disabled',
          planLabel: 'Local (Disabled)',
          buckets: [],
          fetchedAt,
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    }

    const baseUrl = normalizeLmStudioBaseUrl(this.config.baseUrl);
    try {
      const catalog = await fetchLmStudioModels(this.config);
      this.catalog = catalog;
      this.onCatalogUpdated?.(this.getCatalog());

      if (catalog.length === 0) {
        return buildErrorDiscovery(
          baseUrl,
          'No LLM models found in LM Studio (embedding models are excluded).',
          'Download a chat/coding model in LM Studio and refresh.',
          fetchedAt,
        );
      }

      const active =
        (this.config.selectedModelId
          ? catalog.find((m) => m.id === this.config.selectedModelId)
          : undefined) ??
        catalog.find((m) => m.loaded) ??
        catalog[0]!;

      const activeDescriptor: ModelDescriptor = {
        provider: 'lmstudio',
        id: active.id,
        displayName: active.displayName,
        description: formatModelDescription(active),
        supportedEfforts: ['default'],
        defaultEffort: 'default',
        bucketId: 'lmstudio-local',
        isDefault: true,
        isAvailable: true,
      };

      const snapshot: ProviderQuotaSnapshot = {
        provider: 'lmstudio',
        availability: 'available',
        planLabel: active.loaded ? 'Local GPU · Loaded' : 'Local GPU · Ready',
        accountLabel: `${active.displayName} @ ${baseUrl}`,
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
        fetchedAt,
        source: 'live',
        isStale: false,
      };

      return { snapshot, models: [activeDescriptor] };
    } catch (err: unknown) {
      this.catalog = [];
      this.onCatalogUpdated?.([]);
      const detail = err instanceof Error ? err.message : String(err);
      return buildErrorDiscovery(
        baseUrl,
        `Cannot reach LM Studio at ${baseUrl} (${detail})`,
        'Start LM Studio Local Server (or run `lms server start`) and click Refresh.',
        fetchedAt,
      );
    }
  }

  async startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    if (!this.config.enabled) {
      throw new Error('LM Studio is disabled in Vexil settings.');
    }

    const sessionId = `lms-${crypto.randomBytes(6).toString('hex')}`;
    const rootAbort = new AbortController();
    this.activeAbortControllers.add(rootAbort);

    let activeStreamAbort: AbortController | undefined;
    let turnActive = true;
    let cancelled = false;
    let activeModel = options.model;
    const pendingSteers: string[] = [];

    const requestApproval = (params: {
      toolName: string;
      summary: string;
      argsPreview: string;
    }): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const approvalId = `lms-appr-${crypto.randomBytes(5).toString('hex')}`;
        options.onEvent({
          type: 'approval_request',
          approvalId,
          toolName: params.toolName,
          summary: params.summary,
          argsPreview: params.argsPreview,
          respond: async (approved: boolean) => {
            resolve(approved);
          },
        });
      });

    const effectivePermissionMode = options.restrictToCoordination
      ? 'read-only'
      : options.permissionMode;

    const toolCtx = {
      cwd: options.cwd,
      addDirs: options.addDirs,
      permissionMode: effectivePermissionMode,
      mcpServerEnv: options.mcpServerEnv,
      requestApproval,
    };

    const runPromise = (async (): Promise<{ outputText: string; sessionId?: string }> => {
      try {
        options.onEvent({ type: 'session_init', sessionId });

        const updatedCatalog = await this.enqueueModelLoad(activeModel, rootAbort.signal);
        this.catalog = updatedCatalog;
        this.onCatalogUpdated?.(this.getCatalog());

        const tools = buildLocalToolsForContext(toolCtx);
        let useTools = tools.length > 0;

        const systemParts = [
          options.systemPrompt?.trim(),
          [
            options.restrictToCoordination
              ? `You are running inside Vexil via LM Studio in read-only coordination mode.`
              : `You are a local AI coding assistant running inside Vexil via LM Studio.`,
            `Workspace directory: ${options.cwd}`,
            `Permission mode: ${effectivePermissionMode}`,
            `Available tools (${tools.map((t) => t.function.name).join(', ')}).`,
          ].join('\n'),
        ].filter(Boolean);

        const attText = await formatAttachmentsForPrompt(options.attachments);
        const messages: OpenAiChatMessage[] = [
          { role: 'system', content: systemParts.join('\n\n') },
          { role: 'user', content: `${options.prompt}${attText}` },
        ];

        const maxTurns = this.config.maxToolTurns ?? 24;
        let finalOutput = '';
        let accumulatedThoughts = '';
        let executedToolCount = 0;
        let endedOnToolCalls = false;

        for (let step = 0; step < maxTurns && !cancelled; step++) {
          if (pendingSteers.length > 0) {
            messages.push({ role: 'user', content: pendingSteers.splice(0).join('\n\n') });
          }

          activeStreamAbort = new AbortController();
          const onRootAbort = () => activeStreamAbort?.abort();
          rootAbort.signal.addEventListener('abort', onRootAbort, { once: true });

          let turnResult: { result: StreamedChatResult; toolsStillEnabled: boolean } | undefined;
          try {
            turnResult = await this.enqueueInference(activeStreamAbort.signal, () =>
              this.streamTurnWithFallback({
                model: activeModel,
                messages,
                tools: useTools ? tools : undefined,
                signal: activeStreamAbort!.signal,
                isCancelled: () => cancelled,
                onEvent: options.onEvent,
              }),
            );
            useTools = turnResult.toolsStillEnabled;
          } catch (err) {
            if (!cancelled && pendingSteers.length > 0) continue;
            throw err;
          } finally {
            rootAbort.signal.removeEventListener('abort', onRootAbort);
            activeStreamAbort = undefined;
          }

          const { result } = turnResult;
          if (result.thoughts) {
            accumulatedThoughts = accumulatedThoughts
              ? `${accumulatedThoughts}\n${result.thoughts}`
              : result.thoughts;
          }
          if (result.content) {
            finalOutput = finalOutput ? `${finalOutput}\n${result.content}` : result.content;
          }

          if (result.toolCalls.length === 0) {
            endedOnToolCalls = false;
            messages.push({ role: 'assistant', content: result.content || '' });
            if (pendingSteers.length > 0 && !cancelled) continue;
            break;
          }

          endedOnToolCalls = true;
          executedToolCount += result.toolCalls.length;
          messages.push({
            role: 'assistant',
            content: result.content || null,
            tool_calls: result.toolCalls,
          });
          await this.runToolBatch(result.toolCalls, toolCtx, messages, () => cancelled, options.onEvent);
        }

        // If the run exhausted maxToolTurns while calling tools, or returned empty visible content
        // (e.g. thought-only output / truncated <think>), request one concise plain-text final summary
        // with tools disabled so the orchestrator ALWAYS receives a concrete result.
        if (!cancelled && (endedOnToolCalls || !finalOutput.trim())) {
          messages.push({
            role: 'user',
            content: endedOnToolCalls
              ? 'You have reached the tool call limit. Do not call any more tools. Provide a clear, concise final summary of everything you completed, found, and any remaining work.'
              : 'Your previous response produced no final visible text output. Provide your final answer clearly in plain text now (without tool calls).',
          });
          activeStreamAbort = new AbortController();
          const onRootAbort = () => activeStreamAbort?.abort();
          rootAbort.signal.addEventListener('abort', onRootAbort, { once: true });
          try {
            const synth = await this.enqueueInference(activeStreamAbort.signal, () =>
              this.streamTurnWithFallback({
                model: activeModel,
                messages,
                tools: undefined,
                signal: activeStreamAbort!.signal,
                isCancelled: () => cancelled,
                onEvent: options.onEvent,
              }),
            );
            if (synth.result.thoughts) {
              accumulatedThoughts = accumulatedThoughts
                ? `${accumulatedThoughts}\n${synth.result.thoughts}`
                : synth.result.thoughts;
            }
            if (synth.result.content.trim()) {
              finalOutput = finalOutput
                ? `${finalOutput}\n${synth.result.content}`
                : synth.result.content;
            }
          } catch {
            // If synthesis also fails, fall through to fallback/error check below.
          } finally {
            rootAbort.signal.removeEventListener('abort', onRootAbort);
            activeStreamAbort = undefined;
          }
        }

        if (!cancelled && !finalOutput.trim()) {
          if (accumulatedThoughts.trim()) {
            const recovered = accumulatedThoughts.trim().slice(-3000);
            finalOutput = `[Recovered from model reasoning — no final answer text was emitted]\n\n${recovered}`;
            options.onEvent({ type: 'text_delta', text: finalOutput });
          } else if (executedToolCount === 0) {
            throw new Error(
              `LM Studio model "${activeModel}" returned an empty response with no output, thoughts, or tool calls.`,
            );
          } else {
            finalOutput = `Completed ${executedToolCount} tool call(s) on ${activeModel}, but the model produced no final summary text.`;
            options.onEvent({ type: 'text_delta', text: finalOutput });
          }
        }

        if (!cancelled) {
          options.onEvent({ type: 'turn_completed', finalText: finalOutput });
        }
        return { outputText: finalOutput, sessionId };
      } catch (err: unknown) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : String(err);
          options.onEvent({ type: 'error', message });
          throw err;
        }
        return { outputText: '', sessionId };
      } finally {
        turnActive = false;
        this.activeAbortControllers.delete(rootAbort);
      }
    })();

    return {
      provider: 'lmstudio',
      runId: options.runId,
      getSessionId: () => sessionId,
      isTurnActive: () => turnActive,
      sendLiveUpdate: async (params: {
        message: string;
        mode: LiveUpdateMode;
        newModel?: string;
      }) => {
        if (params.newModel && params.newModel !== activeModel) {
          activeModel = params.newModel;
          await this.enqueueModelLoad(activeModel, rootAbort.signal);
        }
        pendingSteers.push(params.message);
        if (params.mode === 'interrupt_now' && activeStreamAbort) {
          activeStreamAbort.abort();
          return 'interrupted_and_resumed';
        }
        return params.mode === 'queue' ? 'delivered_next_turn' : 'injected_mid_turn';
      },
      cancel: async () => {
        cancelled = true;
        activeStreamAbort?.abort();
        rootAbort.abort();
      },
      waitForCompletion: () => runPromise,
    };
  }

  async dispose(): Promise<void> {
    for (const ctrl of this.activeAbortControllers) {
      ctrl.abort();
    }
    this.activeAbortControllers.clear();
  }

  private async streamTurnWithFallback(params: {
    model: string;
    messages: OpenAiChatMessage[];
    tools?: OpenAiToolDefinition[];
    signal: AbortSignal;
    isCancelled: () => boolean;
    onEvent: StartRunOptions['onEvent'];
  }): Promise<{ result: StreamedChatResult; toolsStillEnabled: boolean }> {
    const streamOpts = {
      signal: params.signal,
      onTextDelta: (text: string) => params.onEvent({ type: 'text_delta', text }),
      onThoughtDelta: (text: string) => params.onEvent({ type: 'thought_delta', text }),
    };
    try {
      const result = await streamLmStudioChat(
        this.config,
        { model: params.model, messages: params.messages, tools: params.tools },
        streamOpts,
      );
      return { result, toolsStillEnabled: Boolean(params.tools) };
    } catch (err) {
      if (!params.tools || !isToolUnsupportedError(err) || params.isCancelled()) {
        throw err;
      }
      params.onEvent({
        type: 'thought_delta',
        text: '\n[Model template does not support tool calling — falling back to plain text mode]\n',
      });
      const result = await streamLmStudioChat(
        this.config,
        { model: params.model, messages: params.messages },
        streamOpts,
      );
      return { result, toolsStillEnabled: false };
    }
  }

  private async runToolBatch(
    calls: readonly OpenAiToolCall[],
    toolCtx: LocalToolExecutionContext,
    messages: OpenAiChatMessage[],
    isCancelled: () => boolean,
    onEvent: StartRunOptions['onEvent'],
  ): Promise<void> {
    for (const call of calls) {
      if (isCancelled()) break;
      const args = parseToolArgs(call.function.arguments);
      const toolRecord: ToolCallRecord = {
        id: call.id,
        name: call.function.name,
        argsPreview: call.function.arguments.slice(0, 200),
        status: 'running',
        startedAt: new Date().toISOString(),
      };
      onEvent({ type: 'tool_start', toolCall: toolRecord });

      try {
        const output = await executeLocalTool(call.function.name, args, toolCtx);
        onEvent({
          type: 'tool_result',
          toolId: call.id,
          status: 'completed',
          resultPreview: output.slice(0, 260),
        });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: output,
        });
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        onEvent({
          type: 'tool_result',
          toolId: call.id,
          status: 'failed',
          resultPreview: errMsg.slice(0, 260),
        });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          name: call.function.name,
          content: `Error: ${errMsg}`,
        });
      }
    }
  }

  private enqueueInference<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (!this.config.singleLoadedModel) {
      return fn();
    }
    const prev = this.inferenceQueue;
    let release!: () => void;
    this.inferenceQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev
      .catch(() => {})
      .then(async () => {
        if (signal?.aborted) {
          throw new Error('LM Studio run cancelled');
        }
        return fn();
      })
      .finally(() => {
        release();
      });
  }

  private enqueueModelLoad(
    modelId: string,
    signal?: AbortSignal,
  ): Promise<LmStudioModelInfo[]> {
    let resultCatalog: LmStudioModelInfo[] = [];
    const next = this.modelLoadQueue.then(async () => {
      resultCatalog = await ensureSingleLmStudioModelLoaded(this.config, modelId, signal);
    });
    this.modelLoadQueue = next.catch(() => {
      // Keep queue alive after a failed load.
    });
    return next.then(() => resultCatalog);
  }
}
