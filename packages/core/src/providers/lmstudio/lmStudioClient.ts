import http from 'node:http';
import https from 'node:https';
import type { LmStudioConfig, LmStudioModelInfo } from '@drommedhar/shared';

export interface OpenAiToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface StreamedChatResult {
  content: string;
  thoughts: string;
  toolCalls: OpenAiToolCall[];
  finishReason?: string;
}

export class LmStudioHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'LmStudioHttpError';
  }
}

export function normalizeLmStudioBaseUrl(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim() || 'http://127.0.0.1:1234';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme
    .replace(/\/+$/, '')
    .replace(/\/(?:api\/v[01]|v1)$/i, '');
}

function buildHeaders(config: LmStudioConfig, hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (hasBody) {
    headers['Content-Type'] = 'application/json';
  }
  const key = config.apiKey?.trim();
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function attachRequestAbort(
  req: http.ClientRequest,
  signal: AbortSignal | undefined,
  abortMessage: string,
  reject: (err: Error) => void,
): boolean {
  if (!signal) return true;
  if (signal.aborted) {
    req.destroy(new Error(abortMessage));
    reject(new Error(abortMessage));
    return false;
  }
  const onAbort = () => req.destroy(new Error(abortMessage));
  signal.addEventListener('abort', onAbort, { once: true });
  const detach = () => signal.removeEventListener('abort', onAbort);
  req.once('error', detach);
  req.once('close', detach);
  return true;
}

function httpJsonRequest<T>(
  urlStr: string,
  options: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs ?? 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new LmStudioHttpError(status, raw.trim() || `HTTP ${status}`));
            return;
          }
          if (!raw.trim()) {
            resolve({} as T);
            return;
          }
          try {
            resolve(JSON.parse(raw) as T);
          } catch {
            reject(new Error(`Invalid JSON from LM Studio (${url.pathname}): ${raw.slice(0, 160)}`));
          }
        });
      },
    );

    if (!attachRequestAbort(req, options.signal, 'Request aborted', reject)) {
      return;
    }

    req.on('timeout', () => {
      req.destroy(new Error(`LM Studio request timed out (${url.pathname})`));
    });
    req.on('error', reject);

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function isEmbeddingModel(type: string | undefined, id: string): boolean {
  const lowerType = (type ?? '').toLowerCase();
  if (lowerType.includes('embed')) return true;
  if (!lowerType && /(^|[-_/])embed(ding)?([-_/]|$)/i.test(id)) return true;
  return false;
}

interface RawV1Model {
  type?: string;
  key?: string;
  id?: string;
  display_name?: string;
  architecture?: string;
  quantization?: string | { name?: string };
  size_bytes?: number;
  max_context_length?: number;
  loaded_instances?: Array<{
    id?: string;
    config?: { context_length?: number };
  }>;
  capabilities?: { trained_for_tool_use?: boolean };
}

interface RawV0Model {
  id?: string;
  type?: string;
  state?: string;
  arch?: string;
  quantization?: string;
  max_context_length?: number;
  loaded_context_length?: number;
}

function parseV1Models(raw: { models?: RawV1Model[]; data?: RawV1Model[] }): LmStudioModelInfo[] {
  const items = raw.models ?? raw.data ?? [];
  const out: LmStudioModelInfo[] = [];
  for (const item of items) {
    const id = (item.key ?? item.id ?? '').trim();
    if (!id || isEmbeddingModel(item.type, id)) continue;
    const loadedInst = item.loaded_instances?.[0];
    const quant =
      typeof item.quantization === 'string'
        ? item.quantization
        : item.quantization?.name;
    out.push({
      id,
      displayName: item.display_name?.trim() || id,
      loaded: Boolean(loadedInst),
      instanceId: loadedInst?.id ?? (loadedInst ? id : undefined),
      quantization: quant || undefined,
      architecture: item.architecture || undefined,
      maxContextLength: item.max_context_length,
      loadedContextLength: loadedInst?.config?.context_length,
      sizeBytes: item.size_bytes,
      supportsToolUse: item.capabilities?.trained_for_tool_use,
    });
  }
  return out;
}

function parseV0Models(raw: { data?: RawV0Model[] }): LmStudioModelInfo[] {
  const out: LmStudioModelInfo[] = [];
  for (const item of raw.data ?? []) {
    const id = (item.id ?? '').trim();
    if (!id || isEmbeddingModel(item.type, id)) continue;
    const loaded = (item.state ?? '').toLowerCase() === 'loaded';
    out.push({
      id,
      displayName: id,
      loaded,
      instanceId: loaded ? id : undefined,
      quantization: item.quantization || undefined,
      architecture: item.arch || undefined,
      maxContextLength: item.max_context_length,
      loadedContextLength: item.loaded_context_length,
    });
  }
  return out;
}

export async function fetchLmStudioModels(
  config: LmStudioConfig,
  signal?: AbortSignal,
): Promise<LmStudioModelInfo[]> {
  const base = normalizeLmStudioBaseUrl(config.baseUrl);
  const headers = buildHeaders(config, false);

  try {
    const v1 = await httpJsonRequest<{ models?: RawV1Model[]; data?: RawV1Model[] }>(
      `${base}/api/v1/models`,
      { method: 'GET', headers, timeoutMs: 5_000, signal },
    );
    if (Array.isArray(v1.models) || Array.isArray(v1.data)) {
      return parseV1Models(v1);
    }
  } catch (err) {
    if (!(err instanceof LmStudioHttpError) || (err.statusCode !== 404 && err.statusCode !== 405)) {
      // If connection failed outright (ECONNREFUSED), don't waste time trying legacy paths.
      if (!(err instanceof LmStudioHttpError)) throw err;
    }
  }

  try {
    const v0 = await httpJsonRequest<{ data?: RawV0Model[] }>(
      `${base}/api/v0/models`,
      { method: 'GET', headers, timeoutMs: 5_000, signal },
    );
    if (Array.isArray(v0.data)) {
      return parseV0Models(v0);
    }
  } catch (err) {
    if (!(err instanceof LmStudioHttpError)) throw err;
  }

  const openai = await httpJsonRequest<{ data?: Array<{ id?: string }> }>(
    `${base}/v1/models`,
    { method: 'GET', headers, timeoutMs: 5_000, signal },
  );
  return (openai.data ?? [])
    .map((m) => (m.id ?? '').trim())
    .filter((id) => id.length > 0 && !isEmbeddingModel(undefined, id))
    .map((id) => ({
      id,
      displayName: id,
      loaded: true,
      instanceId: id,
    }));
}

export async function unloadLmStudioModel(
  config: LmStudioConfig,
  instanceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const base = normalizeLmStudioBaseUrl(config.baseUrl);
  await httpJsonRequest(`${base}/api/v1/models/unload`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify({ instance_id: instanceId }),
    timeoutMs: 30_000,
    signal,
  });
}

export async function loadLmStudioModel(
  config: LmStudioConfig,
  modelId: string,
  signal?: AbortSignal,
): Promise<void> {
  const base = normalizeLmStudioBaseUrl(config.baseUrl);
  const body: Record<string, unknown> = {
    model: modelId,
    echo_load_config: true,
  };
  if (config.contextLength && config.contextLength >= 1024) {
    body.context_length = config.contextLength;
  }
  await httpJsonRequest(`${base}/api/v1/models/load`, {
    method: 'POST',
    headers: buildHeaders(config, true),
    body: JSON.stringify(body),
    timeoutMs: 180_000,
    signal,
  });
}

export async function ensureSingleLmStudioModelLoaded(
  config: LmStudioConfig,
  targetModelId: string,
  signal?: AbortSignal,
): Promise<LmStudioModelInfo[]> {
  const catalog = await fetchLmStudioModels(config, signal);
  const target = catalog.find((m) => m.id === targetModelId);

  if (config.singleLoadedModel) {
    const othersLoaded = catalog.filter((m) => m.loaded && m.id !== targetModelId);
    for (const other of othersLoaded) {
      try {
        await unloadLmStudioModel(config, other.instanceId ?? other.id, signal);
      } catch (err) {
        // Ignore 404 on older LM Studio servers without v1 unload endpoint.
        if (!(err instanceof LmStudioHttpError) || err.statusCode !== 404) {
          throw err;
        }
      }
    }
  }

  if (!target?.loaded) {
    try {
      await loadLmStudioModel(config, targetModelId, signal);
    } catch (err) {
      // On older servers without /api/v1/models/load, LM Studio JIT-loads on first chat completion.
      if (!(err instanceof LmStudioHttpError) || err.statusCode !== 404) {
        throw err;
      }
    }
  }

  return fetchLmStudioModels(config, signal);
}

class ThinkTagSplitter {
  private inThink = false;
  private carry = '';

  push(chunk: string, onText: (t: string) => void, onThought: (t: string) => void): void {
    let data = this.carry + chunk;
    this.carry = '';

    while (data.length > 0) {
      const tag = this.inThink ? '</think>' : '<think>';
      const idx = data.indexOf(tag);
      if (idx !== -1) {
        const before = data.slice(0, idx);
        if (before) {
          if (this.inThink) onThought(before);
          else onText(before);
        }
        this.inThink = !this.inThink;
        data = data.slice(idx + tag.length);
        continue;
      }

      // Preserve a partial trailing `<think>` or `</think>` prefix across SSE chunks.
      let keep = 0;
      for (let len = Math.min(tag.length - 1, data.length); len >= 1; len--) {
        if (tag.startsWith(data.slice(-len))) {
          keep = len;
          break;
        }
      }
      const emit = keep > 0 ? data.slice(0, -keep) : data;
      if (emit) {
        if (this.inThink) onThought(emit);
        else onText(emit);
      }
      this.carry = keep > 0 ? data.slice(-keep) : '';
      break;
    }
  }

  flush(onText: (t: string) => void, onThought: (t: string) => void): void {
    if (!this.carry) return;
    if (this.inThink) onThought(this.carry);
    else onText(this.carry);
    this.carry = '';
  }
}

export function streamLmStudioChat(
  config: LmStudioConfig,
  payload: {
    model: string;
    messages: OpenAiChatMessage[];
    tools?: OpenAiToolDefinition[];
    temperature?: number;
  },
  options: {
    signal?: AbortSignal;
    onTextDelta?: (text: string) => void;
    onThoughtDelta?: (text: string) => void;
  } = {},
): Promise<StreamedChatResult> {
  return new Promise((resolve, reject) => {
    const base = normalizeLmStudioBaseUrl(config.baseUrl);
    const url = new URL(`${base}/v1/chat/completions`);
    const mod = url.protocol === 'https:' ? https : http;
    const body = JSON.stringify({
      ...payload,
      stream: true,
    });

    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: buildHeaders(config, true),
        timeout: 0,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          const errChunks: Buffer[] = [];
          res.on('data', (c: Buffer | string) => {
            errChunks.push(typeof c === 'string' ? Buffer.from(c) : c);
          });
          res.on('end', () => {
            const errText = Buffer.concat(errChunks).toString('utf8').trim();
            reject(new LmStudioHttpError(status, errText || `HTTP ${status}`));
          });
          return;
        }

        let content = '';
        let thoughts = '';
        let finishReason: string | undefined;
        let lineBuf = '';
        let rawBodyPreview = '';
        let sawSseEvent = false;
        let streamError: string | undefined;
        const toolCallMap = new Map<number, OpenAiToolCall>();
        const splitter = new ThinkTagSplitter();

        const emitText = (t: string) => {
          content += t;
          options.onTextDelta?.(t);
        };
        const emitThought = (t: string) => {
          thoughts += t;
          options.onThoughtDelta?.(t);
        };

        const processLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) return;
          sawSseEvent = true;
          const dataStr = line.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;

          let parsed: {
            error?: string | { message?: string };
            choices?: Array<{
              finish_reason?: string | null;
              message?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                reasoning?: string | null;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
          };
          try {
            parsed = JSON.parse(dataStr) as typeof parsed;
          } catch {
            return;
          }

          if (parsed.error) {
            streamError =
              typeof parsed.error === 'string'
                ? parsed.error
                : parsed.error.message || JSON.stringify(parsed.error);
            return;
          }

          const choice = parsed.choices?.[0];
          if (!choice) return;
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }

          const delta = choice.delta ?? choice.message;
          if (!delta) return;

          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            emitThought(reasoning);
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            splitter.push(delta.content, emitText, emitThought);
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallMap.get(idx) ?? {
                id: tc.id || `call_${idx}_${Date.now().toString(36)}`,
                type: 'function' as const,
                function: { name: '', arguments: '' },
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.function.name += tc.function.name;
              if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
              toolCallMap.set(idx, existing);
            }
          }
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          if (rawBodyPreview.length < 4096) {
            rawBodyPreview += chunk.slice(0, 4096 - rawBodyPreview.length);
          }
          lineBuf += chunk;
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';
          for (const line of lines) {
            processLine(line);
          }
        });
        res.on('end', () => {
          if (lineBuf.trim()) processLine(lineBuf);
          // Handle non-SSE JSON payloads (e.g. error object or non-streaming completion)
          if (!sawSseEvent && rawBodyPreview.trim().startsWith('{')) {
            processLine(`data: ${rawBodyPreview.trim()}`);
          }
          splitter.flush(emitText, emitThought);
          if (streamError) {
            reject(new LmStudioHttpError(status || 500, `LM Studio stream error: ${streamError}`));
            return;
          }
          const toolCalls = Array.from(toolCallMap.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, call]) => call)
            .filter((call) => call.function.name.trim().length > 0);
          resolve({ content, thoughts, toolCalls, finishReason });
        });
        res.on('aborted', () => {
          reject(new Error('LM Studio stream was aborted prematurely before completing.'));
        });
        res.on('error', reject);
      },
    );

    if (!attachRequestAbort(req, options.signal, 'LM Studio run cancelled', reject)) {
      return;
    }

    req.on('error', reject);

    req.write(body);
    req.end();
  });
}
