import {
  DEFAULT_LMSTUDIO_CONFIG,
  type LmStudioConfig,
  type LmStudioModelInfo,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import type { LiveRunHandle, ProviderAdapter, ProviderDiscoveryResult, StartRunOptions } from '../base.js';
import { ToolChatAdapter, type ChatTurn } from '../toolChatAdapter.js';
import {
  LmStudioHttpError,
  ensureSingleLmStudioModelLoaded,
  fetchLmStudioModels,
  normalizeLmStudioBaseUrl,
  streamLmStudioChat,
  type StreamedChatResult,
} from './lmStudioClient.js';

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

export class LmStudioAdapter extends ToolChatAdapter implements ProviderAdapter {
  readonly provider = 'lmstudio' as const;
  private config: LmStudioConfig;
  private catalog: LmStudioModelInfo[] = [];
  private modelLoadQueue: Promise<void> = Promise.resolve();
  private readonly onCatalogUpdated?: (catalog: LmStudioModelInfo[]) => void;

  constructor(options: LmStudioAdapterOptions = {}) {
    super();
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

    return this.runChat(options);
  }

  protected get maxToolTurns(): number {
    return this.config.maxToolTurns;
  }

  protected get serializeInference(): boolean {
    return this.config.singleLoadedModel;
  }

  protected async prepareModel(model: string, signal: AbortSignal): Promise<void> {
    this.catalog = await this.enqueueModelLoad(model, signal);
    this.onCatalogUpdated?.(this.getCatalog());
  }

  protected async streamTurnWithFallback(params: ChatTurn): Promise<{ result: StreamedChatResult; toolsStillEnabled: boolean }> {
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
