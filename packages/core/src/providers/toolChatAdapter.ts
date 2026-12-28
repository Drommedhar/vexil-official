import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {
  PROVIDER_DISPLAY_NAMES,
  type AttachmentRef,
  type LiveUpdateMode,
  type ToolCallRecord,
} from '@drommedhar/shared';
import type { LiveRunHandle, StartRunOptions } from './base.js';
import type {
  OpenAiChatMessage,
  OpenAiToolCall,
  OpenAiToolDefinition,
  StreamedChatResult,
} from './lmstudio/lmStudioClient.js';
import {
  buildLocalToolsForContext,
  executeLocalTool,
  type LocalToolExecutionContext,
} from './lmstudio/localTools.js';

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

export interface ChatTurn {
  model: string;
  messages: OpenAiChatMessage[];
  tools?: OpenAiToolDefinition[];
  signal: AbortSignal;
  isCancelled: () => boolean;
  onEvent: StartRunOptions['onEvent'];
}

export abstract class ToolChatAdapter {
  abstract readonly provider: 'lmstudio' | 'colab';
  protected abstract get maxToolTurns(): number;
  protected abstract get serializeInference(): boolean;
  protected abstract prepareModel(model: string, signal: AbortSignal): Promise<void>;
  protected abstract streamTurnWithFallback(params: ChatTurn): Promise<{
    result: StreamedChatResult;
    toolsStillEnabled: boolean;
  }>;

  private inferenceQueue: Promise<void> = Promise.resolve();
  private readonly activeAbortControllers = new Set<AbortController>();

  protected get hasActiveRuns(): boolean {
    return this.activeAbortControllers.size > 0;
  }

  protected async runChat(options: StartRunOptions): Promise<LiveRunHandle> {
    const providerName = PROVIDER_DISPLAY_NAMES[this.provider];
    const prefix = this.provider === 'lmstudio' ? 'lms' : 'colab';
    const sessionId = `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
    const rootAbort = new AbortController();
    this.activeAbortControllers.add(rootAbort);

    let activeStreamAbort: AbortController | undefined;
    let turnActive = true;
    let cancelled = false;
    rootAbort.signal.addEventListener('abort', () => { cancelled = true; }, { once: true });
    let activeModel = options.model;
    const pendingSteers: string[] = [];

    const requestApproval = (params: {
      toolName: string;
      summary: string;
      argsPreview: string;
    }): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (rootAbort.signal.aborted) return resolve(false);
        const onAbort = () => resolve(false);
        rootAbort.signal.addEventListener('abort', onAbort, { once: true });
        const approvalId = `${prefix}-appr-${crypto.randomBytes(5).toString('hex')}`;
        options.onEvent({
          type: 'approval_request',
          approvalId,
          toolName: params.toolName,
          summary: params.summary,
          argsPreview: params.argsPreview,
          respond: async (approved: boolean) => {
            rootAbort.signal.removeEventListener('abort', onAbort);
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

    const infer = async (messages: OpenAiChatMessage[], tools?: OpenAiToolDefinition[]) => {
      activeStreamAbort = new AbortController();
      const signal = AbortSignal.any([rootAbort.signal, activeStreamAbort.signal]);
      try {
        return await this.enqueueInference(signal, () => this.streamTurnWithFallback({
          model: activeModel, messages, tools, signal, isCancelled: () => cancelled, onEvent: options.onEvent,
        }));
      } finally {
        activeStreamAbort = undefined;
      }
    };

    const runTurns = async (messages: OpenAiChatMessage[], tools: OpenAiToolDefinition[]) => {
      const output: string[] = [];
      const thoughts: string[] = [];
      let executedToolCount = 0;
      let endedOnToolCalls = false;
      let useTools = tools.length > 0;
      const collect = (result: StreamedChatResult) => {
        if (result.content) output.push(result.content);
        if (result.thoughts) thoughts.push(result.thoughts);
      };

      for (let step = 0; step < this.maxToolTurns && !cancelled; step++) {
        if (pendingSteers.length) {
          messages.push({ role: 'user', content: pendingSteers.splice(0).join('\n\n') });
        }
        let turn;
        try {
          turn = await infer(messages, useTools ? tools : undefined);
        } catch (error) {
          if (!cancelled && pendingSteers.length) continue;
          throw error;
        }
        useTools = turn.toolsStillEnabled;
        const { result } = turn;
        collect(result);
        endedOnToolCalls = result.toolCalls.length > 0;
        if (!endedOnToolCalls) {
          messages.push({ role: 'assistant', content: result.content || '' });
          if (pendingSteers.length) continue;
          break;
        }
        executedToolCount += result.toolCalls.length;
        messages.push({ role: 'assistant', content: result.content || null, tool_calls: result.toolCalls });
        await this.runToolBatch(result.toolCalls, toolCtx, messages, () => cancelled, options.onEvent);
      }

      if (!cancelled && (endedOnToolCalls || !output.join('').trim())) {
        messages.push({
          role: 'user',
          content: endedOnToolCalls
            ? 'You have reached the tool call limit. Do not call any more tools. Provide a clear, concise final summary of everything you completed, found, and any remaining work.'
            : 'Your previous response produced no final visible text output. Provide your final answer clearly in plain text now (without tool calls).',
        });
        try {
          collect((await infer(messages)).result);
        } catch (error) {
          if (!output.length && !thoughts.length && !executedToolCount) throw error;
        }
      }
      let finalOutput = output.join('\n');
      if (!cancelled && !finalOutput.trim()) {
        const recovered = thoughts.join('\n').trim().slice(-3000);
        if (recovered) {
          finalOutput = `[Recovered from model reasoning — no final answer text was emitted]\n\n${recovered}`;
        } else if (executedToolCount) {
          finalOutput = `Completed ${executedToolCount} tool call(s) on ${activeModel}, but the model produced no final summary text.`;
        } else {
          throw new Error(`${providerName} model "${activeModel}" returned an empty response with no output, thoughts, or tool calls.`);
        }
        options.onEvent({ type: 'text_delta', text: finalOutput });
      }
      return finalOutput;
    };

    const runPromise = (async (): Promise<{ outputText: string; sessionId?: string }> => {
      try {
        options.onEvent({ type: 'session_init', sessionId });

        await this.prepareModel(activeModel, rootAbort.signal);

        const tools = buildLocalToolsForContext(toolCtx);

        const systemParts = [
          options.systemPrompt?.trim(),
          [
            options.restrictToCoordination
              ? `You are running inside Vexil via ${providerName} in read-only coordination mode.`
              : `You are an AI coding assistant running inside Vexil via ${providerName}.`,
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

        const finalOutput = await runTurns(messages, tools);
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
      provider: this.provider,
      runId: options.runId,
      getSessionId: () => sessionId,
      isTurnActive: () => turnActive,
      sendLiveUpdate: async (params: {
        message: string;
        mode: LiveUpdateMode;
        newModel?: string;
      }) => {
        if (params.newModel && params.newModel !== activeModel) {
          await this.prepareModel(params.newModel, rootAbort.signal);
          activeModel = params.newModel;
        }
        pendingSteers.push(params.message);
        if (params.mode === 'interrupt_now' && activeStreamAbort) {
          activeStreamAbort.abort();
          return 'interrupted_and_resumed';
        }
        return params.mode === 'queue' ? 'delivered_next_turn' : 'injected_mid_turn';
      },
      cancel: async () => {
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
    if (!this.serializeInference) {
      return fn();
    }
    const prev = this.inferenceQueue;
    let release!: () => void;
    this.inferenceQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev
      .then(async () => {
        if (signal?.aborted) {
          throw new Error('Run cancelled');
        }
        return fn();
      })
      .finally(() => {
        release();
      });
  }
}
