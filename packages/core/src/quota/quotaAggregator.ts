import {
  ALL_PROVIDERS,
  type ModelDescriptor,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
} from '@drommedhar/shared';
import type { ProviderAdapter, ProviderDiscoveryResult } from '../providers/base.js';
import {
  QuotaBurnRateTracker,
  type ActiveBucketAgentInfo,
} from './burnRateTracker.js';

export interface QuotaAggregatorOptions {
  burnHistoryFilePath?: string;
  getActiveAgents?: () => readonly ActiveBucketAgentInfo[];
}

export interface AggregatedProviderState {
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  models: ModelDescriptor[];
}

export function bindModelsToBuckets(
  snapshot: ProviderQuotaSnapshot,
  models: readonly ModelDescriptor[],
): ModelDescriptor[] {
  const providerDown =
    snapshot.availability === 'disabled' ||
    snapshot.availability === 'cli_missing' ||
    snapshot.availability === 'unauthenticated' ||
    snapshot.availability === 'rate_limited' ||
    snapshot.availability === 'error';

  const specificBuckets = snapshot.buckets.filter((b) => b.matchedModelIds !== '*');
  const sharedBucket = snapshot.buckets.find((b) => b.matchedModelIds === '*');

  return models.map((model) => {
    let matchedBucket: QuotaBucket | undefined = specificBuckets.find((b) =>
      Array.isArray(b.matchedModelIds) ? b.matchedModelIds.includes(model.id) : false,
    );
    if (!matchedBucket) {
      matchedBucket = sharedBucket;
    }

    if (providerDown) {
      return {
        ...model,
        bucketId: matchedBucket?.id,
        isAvailable: false,
        unavailableReason: snapshot.unavailableReason ?? `Provider ${snapshot.provider} unavailable`,
      };
    }

    if (matchedBucket?.status === 'exhausted') {
      return {
        ...model,
        bucketId: matchedBucket.id,
        isAvailable: false,
        unavailableReason: matchedBucket.unavailableReason ?? `${matchedBucket.label} exhausted`,
      };
    }

    if (sharedBucket?.status === 'exhausted') {
      return {
        ...model,
        bucketId: matchedBucket?.id ?? sharedBucket.id,
        isAvailable: false,
        unavailableReason: sharedBucket.unavailableReason ?? `${sharedBucket.label} exhausted`,
      };
    }

    return {
      ...model,
      bucketId: matchedBucket?.id,
      isAvailable: true,
      unavailableReason: undefined,
    };
  });
}

function createInitialPlaceholder(provider: ProviderId): ProviderQuotaSnapshot {
  return {
    provider,
    availability: 'loading',
    buckets: [],
    fetchedAt: new Date(0).toISOString(),
    source: 'cache',
    isStale: true,
  };
}

export class QuotaAggregator {
  private readonly snapshots = new Map<ProviderId, ProviderQuotaSnapshot>();
  private readonly modelsByProvider = new Map<ProviderId, ModelDescriptor[]>();
  private readonly listeners = new Set<(state: AggregatedProviderState) => void>();
  private readonly burnRateTracker: QuotaBurnRateTracker;
  private readonly getActiveAgents?: () => readonly ActiveBucketAgentInfo[];

  constructor(
    private readonly adapters: Record<ProviderId, ProviderAdapter>,
    options: QuotaAggregatorOptions = {},
  ) {
    this.burnRateTracker = new QuotaBurnRateTracker(options.burnHistoryFilePath);
    this.getActiveAgents = options.getActiveAgents;
    for (const provider of ALL_PROVIDERS) {
      this.snapshots.set(provider, createInitialPlaceholder(provider));
      this.modelsByProvider.set(provider, []);
    }
  }

  async initialize(): Promise<void> {
    await this.burnRateTracker.load();
  }

  dispose(): void {
    this.burnRateTracker.flushSync();
  }

  onUpdate(listener: (state: AggregatedProviderState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): AggregatedProviderState {
    const quotas = {} as Record<ProviderId, ProviderQuotaSnapshot>;
    const models: ModelDescriptor[] = [];
    const activeAgents = this.getActiveAgents?.() ?? [];
    const nowMs = Date.now();

    for (const provider of ALL_PROVIDERS) {
      const rawSnap = this.snapshots.get(provider) ?? createInitialPlaceholder(provider);
      const rawModels = this.modelsByProvider.get(provider) ?? [];
      const enriched = this.burnRateTracker.enrichSnapshot(rawSnap, {
        nowMs,
        activeAgents,
        models: rawModels,
      });
      quotas[provider] = enriched;
      models.push(...bindModelsToBuckets(enriched, rawModels));
    }

    return { quotas, models };
  }

  async refreshAll(options?: { allowProbe?: boolean }): Promise<AggregatedProviderState> {
    await Promise.all(
      ALL_PROVIDERS.map((provider) => this.refreshProvider(provider, options)),
    );
    return this.getState();
  }

  async refreshProvider(
    provider: ProviderId,
    options?: { allowProbe?: boolean },
  ): Promise<ProviderDiscoveryResult> {
    const adapter = this.adapters[provider];
    try {
      const result = await adapter.discover(options);
      this.burnRateTracker.recordSnapshot(result.snapshot);
      this.snapshots.set(provider, result.snapshot);
      this.modelsByProvider.set(provider, result.models);
      this.emit();
      const enriched = this.burnRateTracker.enrichSnapshot(result.snapshot, {
        activeAgents: this.getActiveAgents?.() ?? [],
        models: result.models,
      });
      return {
        snapshot: enriched,
        models: bindModelsToBuckets(enriched, result.models),
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const fallback: ProviderQuotaSnapshot = {
        provider,
        availability: 'error',
        unavailableReason: message,
        buckets: [],
        fetchedAt: new Date().toISOString(),
        source: 'live',
        isStale: false,
      };
      this.snapshots.set(provider, fallback);
      this.emit();
      return { snapshot: fallback, models: [] };
    }
  }

  applyLiveSnapshot(provider: ProviderId, snapshot: ProviderQuotaSnapshot): void {
    this.burnRateTracker.recordSnapshot(snapshot);
    this.snapshots.set(provider, snapshot);
    this.emit();
  }

  private emit(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }
}
