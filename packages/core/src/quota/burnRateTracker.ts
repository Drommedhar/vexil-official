import fs from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  getEffortCostWeight,
  type BucketRunwaySummary,
  type EffortLevel,
  type ModelDescriptor,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaForecast,
  type QuotaForecastConfidence,
  type QuotaWindow,
} from '@drommedhar/shared';
import { atomicWriteFile } from '../process/atomicFile.js';

export type QuotaWindowKind = '5h' | 'weekly';

export interface QuotaBurnSample {
  ts: number;
  usedPercent: number;
  resetsAt?: string;
}

export interface ActiveBucketAgentInfo {
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
}

interface PersistedBurnHistory {
  version: 1;
  savedAt: string;
  series: Record<string, QuotaBurnSample[]>;
}

const MAX_SAMPLES_PER_SERIES = 240;
const MAX_RUNWAY_MINUTES = 30 * 24 * 60;
const RESET_SHIFT_THRESHOLD_MS = 2 * 60_000;
const MIN_RECORD_INTERVAL_MS = 25_000;
const PERSIST_DEBOUNCE_MS = 20_000;

interface WindowTuning {
  retentionMs: number;
  primaryLookbackMs: number;
  extendedLookbackMs: number;
  minSpanMs: number;
  idleStaleMs: number;
  idleMinFlatSpanMs: number;
}

const TUNING_5H: WindowTuning = {
  retentionMs: 3 * 60 * 60_000,
  primaryLookbackMs: 30 * 60_000,
  extendedLookbackMs: 90 * 60_000,
  minSpanMs: 90_000,
  idleStaleMs: 20 * 60_000,
  idleMinFlatSpanMs: 15 * 60_000,
};

const TUNING_WEEKLY: WindowTuning = {
  retentionMs: 24 * 60 * 60_000,
  primaryLookbackMs: 120 * 60_000,
  extendedLookbackMs: 12 * 60 * 60_000,
  minSpanMs: 3 * 60_000,
  idleStaleMs: 90 * 60_000,
  idleMinFlatSpanMs: 60 * 60_000,
};

function seriesKey(provider: ProviderId, bucketId: string, kind: QuotaWindowKind): string {
  return `${provider}:${bucketId}:${kind}`;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function parseMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

function computeOlsSlopePerHour(samples: readonly QuotaBurnSample[]): number | undefined {
  if (samples.length < 3) return undefined;
  const t0 = samples[0]!.ts;
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const s of samples) {
    const x = (s.ts - t0) / 3_600_000;
    const y = s.usedPercent;
    sumX += x;
    sumY += y;
    sumXX += x * x;
    sumXY += x * y;
  }
  const n = samples.length;
  const denom = n * sumXX - sumX * sumX;
  if (denom <= 1e-9) return undefined;
  return (n * sumXY - sumX * sumY) / denom;
}

function countUpwardSteps(samples: readonly QuotaBurnSample[]): { count: number; lastRiseTs?: number } {
  let count = 0;
  let lastRiseTs: number | undefined;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.usedPercent > samples[i - 1]!.usedPercent + 0.05) {
      count += 1;
      lastRiseTs = samples[i]!.ts;
    }
  }
  return { count, lastRiseTs };
}

function selectObservedLookback(
  samples: readonly QuotaBurnSample[],
  tuning: WindowTuning,
): readonly QuotaBurnSample[] {
  if (samples.length < 2) return samples;
  const latestTs = samples[samples.length - 1]!.ts;
  const primaryCutoff = latestTs - tuning.primaryLookbackMs;
  const primary = samples.filter((s) => s.ts >= primaryCutoff);
  if (primary.length >= 2) {
    const delta = primary[primary.length - 1]!.usedPercent - primary[0]!.usedPercent;
    if (delta >= 1.0) return primary;
  }
  const extendedCutoff = latestTs - tuning.extendedLookbackMs;
  const extended = samples.filter((s) => s.ts >= extendedCutoff);
  return extended.length >= 2 ? extended : primary;
}

function buildRunwayFromRate(
  remainingPercent: number,
  burnRatePerHour: number,
  resetsAt: string | undefined,
  nowMs: number,
): {
  estimatedRunwayMinutes: number;
  estimatedExhaustsAt: string;
  lastsUntilReset?: boolean;
} {
  const rawMinutes =
    remainingPercent <= 0
      ? 0
      : Math.min(MAX_RUNWAY_MINUTES, (remainingPercent / burnRatePerHour) * 60);
  const estimatedRunwayMinutes = remainingPercent <= 0 ? 0 : Math.max(1, Math.round(rawMinutes));
  const exhaustsAtMs = nowMs + estimatedRunwayMinutes * 60_000;
  const resetMs = parseMs(resetsAt);
  const lastsUntilReset =
    resetMs !== undefined && resetMs > nowMs ? exhaustsAtMs >= resetMs : undefined;

  return {
    estimatedRunwayMinutes,
    estimatedExhaustsAt: new Date(exhaustsAtMs).toISOString(),
    lastsUntilReset,
  };
}

function computeWindowAvgFallback(
  win: QuotaWindow,
  nowMs: number,
): QuotaForecast | undefined {
  if (win.usedPercent < 2 || win.remainingPercent <= 0) return undefined;
  const resetMs = parseMs(win.resetsAt);
  if (resetMs === undefined || resetMs <= nowMs) return undefined;
  const windowDurationMs = win.windowMins * 60_000;
  const windowStartMs = resetMs - windowDurationMs;
  const elapsedMs = nowMs - windowStartMs;
  if (elapsedMs < 5 * 60_000 || elapsedMs >= windowDurationMs) return undefined;

  const ratePerHour = win.usedPercent / (elapsedMs / 3_600_000);
  if (!Number.isFinite(ratePerHour) || ratePerHour <= 0.05) return undefined;

  const { estimatedRunwayMinutes, estimatedExhaustsAt, lastsUntilReset } = buildRunwayFromRate(
    win.remainingPercent,
    ratePerHour,
    win.resetsAt,
    nowMs,
  );

  return {
    burnRatePerHour: round1(ratePerHour),
    estimatedRunwayMinutes,
    estimatedExhaustsAt,
    lastsUntilReset,
    source: 'window_avg',
    confidence: 'low',
    sampleSpanMinutes: Math.round(elapsedMs / 60_000),
  };
}

function summarizeBucketRunway(
  bucket: QuotaBucket,
  activeAgents: readonly ActiveBucketAgentInfo[],
  models: readonly ModelDescriptor[],
): BucketRunwaySummary | undefined {
  const f5 = bucket.window5h?.forecast;
  const fw = bucket.windowWeekly?.forecast;

  const matchingAgents = activeAgents.filter((agent) => {
    if (agent.provider !== bucket.provider) return false;
    if (bucket.matchedModelIds === '*') return true;
    return bucket.matchedModelIds.includes(agent.model);
  });

  const activeAgentCount = matchingAgents.length;
  let activeBaselineEffortWeight: number | undefined;
  if (matchingAgents.length > 0) {
    const sum = matchingAgents.reduce((acc, agent) => {
      const desc = models.find((m) => m.provider === agent.provider && m.id === agent.model);
      return acc + getEffortCostWeight(agent.effort, desc?.defaultEffort ?? 'high');
    }, 0);
    activeBaselineEffortWeight = Math.round((sum / matchingAgents.length) * 100) / 100;
  }

  const candidates: Array<{ kind: QuotaWindowKind; forecast: QuotaForecast }> = [];
  if (f5 && f5.source !== 'idle' && f5.estimatedRunwayMinutes !== undefined) {
    candidates.push({ kind: '5h', forecast: f5 });
  }
  if (fw && fw.source !== 'idle' && fw.estimatedRunwayMinutes !== undefined) {
    candidates.push({ kind: 'weekly', forecast: fw });
  }

  if (candidates.length === 0) {
    if (!f5 && !fw) return undefined;
    return {
      source: 'idle',
      confidence: f5?.confidence ?? fw?.confidence ?? 'low',
      burnRatePerHour: 0,
      lastsUntilReset: true,
      activeAgentCount,
      activeBaselineEffortWeight,
    };
  }

  candidates.sort((a, b) => {
    const aHitsBefore = a.forecast.lastsUntilReset === false ? 0 : 1;
    const bHitsBefore = b.forecast.lastsUntilReset === false ? 0 : 1;
    if (aHitsBefore !== bHitsBefore) return aHitsBefore - bHitsBefore;
    return (
      (a.forecast.estimatedRunwayMinutes ?? Number.POSITIVE_INFINITY) -
      (b.forecast.estimatedRunwayMinutes ?? Number.POSITIVE_INFINITY)
    );
  });

  const limiting = candidates[0]!;
  const allLastUntilReset = candidates.every((c) => c.forecast.lastsUntilReset === true);
  const anyHitsBeforeReset = candidates.some((c) => c.forecast.lastsUntilReset === false);

  return {
    effectiveRunwayMinutes: limiting.forecast.estimatedRunwayMinutes,
    limitingWindow: limiting.kind,
    burnRatePerHour: limiting.forecast.burnRatePerHour,
    lastsUntilReset: anyHitsBeforeReset ? false : allLastUntilReset ? true : limiting.forecast.lastsUntilReset,
    source: limiting.forecast.source,
    confidence: limiting.forecast.confidence,
    activeAgentCount,
    activeBaselineEffortWeight,
  };
}

export class QuotaBurnRateTracker {
  private readonly series = new Map<string, QuotaBurnSample[]>();
  private persistTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  constructor(private readonly historyFilePath?: string) {}

  async load(): Promise<void> {
    if (!this.historyFilePath) return;
    try {
      const raw = await fs.readFile(this.historyFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedBurnHistory>;
      if (parsed.version !== 1 || !parsed.series || typeof parsed.series !== 'object') return;
      const now = Date.now();
      for (const [key, list] of Object.entries(parsed.series)) {
        if (!Array.isArray(list)) continue;
        const kind: QuotaWindowKind = key.endsWith(':weekly') ? 'weekly' : '5h';
        const retentionMs = kind === 'weekly' ? TUNING_WEEKLY.retentionMs : TUNING_5H.retentionMs;
        const clean = list
          .filter(
            (item): item is QuotaBurnSample =>
              Boolean(item) &&
              typeof item.ts === 'number' &&
              typeof item.usedPercent === 'number' &&
              now - item.ts <= retentionMs,
          )
          .sort((a, b) => a.ts - b.ts)
          .slice(-MAX_SAMPLES_PER_SERIES);
        if (clean.length > 0) {
          this.series.set(key, clean);
        }
      }
    } catch {
      // Missing or invalid history file — start fresh.
    }
  }

  private preparePersistPayload(): string | undefined {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    if (!this.historyFilePath || !this.dirty) return undefined;
    this.dirty = false;
    const payload: PersistedBurnHistory = {
      version: 1,
      savedAt: new Date().toISOString(),
      series: Object.fromEntries(this.series.entries()),
    };
    return JSON.stringify(payload);
  }

  flushSync(): void {
    const json = this.preparePersistPayload();
    if (!json || !this.historyFilePath) return;
    try {
      mkdirSync(path.dirname(this.historyFilePath), { recursive: true });
      writeFileSync(this.historyFilePath, json, 'utf8');
    } catch {
      // Best-effort persistence.
    }
  }

  async flush(): Promise<void> {
    const json = this.preparePersistPayload();
    if (!json || !this.historyFilePath) return;
    try {
      await atomicWriteFile(this.historyFilePath, json);
    } catch {
      // Best-effort persistence.
    }
  }

  recordSnapshot(snapshot: ProviderQuotaSnapshot, nowMs?: number): void {
    if (snapshot.availability === 'loading' || snapshot.isStale) return;
    const sampleTs = nowMs ?? parseMs(snapshot.fetchedAt) ?? Date.now();

    for (const bucket of snapshot.buckets) {
      if (bucket.window5h) {
        this.recordWindow(seriesKey(snapshot.provider, bucket.id, '5h'), bucket.window5h, '5h', sampleTs);
      }
      if (bucket.windowWeekly) {
        this.recordWindow(
          seriesKey(snapshot.provider, bucket.id, 'weekly'),
          bucket.windowWeekly,
          'weekly',
          sampleTs,
        );
      }
    }
  }

  enrichSnapshot(
    snapshot: ProviderQuotaSnapshot,
    options?: {
      nowMs?: number;
      activeAgents?: readonly ActiveBucketAgentInfo[];
      models?: readonly ModelDescriptor[];
    },
  ): ProviderQuotaSnapshot {
    if (snapshot.availability === 'loading' || snapshot.buckets.length === 0) {
      return snapshot;
    }
    const nowMs = options?.nowMs ?? Date.now();
    const activeAgents = options?.activeAgents ?? [];
    const models = options?.models ?? [];

    const buckets: QuotaBucket[] = snapshot.buckets.map((bucket) => {
      const window5h = bucket.window5h
        ? {
            ...bucket.window5h,
            forecast: this.computeWindowForecast(
              seriesKey(snapshot.provider, bucket.id, '5h'),
              bucket.window5h,
              '5h',
              nowMs,
            ),
          }
        : undefined;
      const windowWeekly = bucket.windowWeekly
        ? {
            ...bucket.windowWeekly,
            forecast: this.computeWindowForecast(
              seriesKey(snapshot.provider, bucket.id, 'weekly'),
              bucket.windowWeekly,
              'weekly',
              nowMs,
            ),
          }
        : undefined;

      const updated: QuotaBucket = {
        ...bucket,
        window5h,
        windowWeekly,
      };
      return {
        ...updated,
        runway: summarizeBucketRunway(updated, activeAgents, models),
      };
    });

    return {
      ...snapshot,
      buckets,
    };
  }

  private recordWindow(
    key: string,
    win: QuotaWindow,
    kind: QuotaWindowKind,
    nowMs: number,
  ): void {
    const tuning = kind === 'weekly' ? TUNING_WEEKLY : TUNING_5H;
    let list = this.series.get(key) ?? [];
    const prev = list[list.length - 1];

    if (prev) {
      if (nowMs < prev.ts) return;

      const prevResetMs = parseMs(prev.resetsAt);
      const nextResetMs = parseMs(win.resetsAt);
      const resetAdvanced =
        prevResetMs !== undefined &&
        nextResetMs !== undefined &&
        nextResetMs - prevResetMs > RESET_SHIFT_THRESHOLD_MS;
      const usageDropped = win.usedPercent + 2 < prev.usedPercent;

      if (resetAdvanced || usageDropped) {
        list = [];
      } else {
        const unchanged = Math.abs(win.usedPercent - prev.usedPercent) < 0.05;
        if (unchanged && nowMs - prev.ts < MIN_RECORD_INTERVAL_MS) {
          return;
        }
      }
    }

    list.push({
      ts: nowMs,
      usedPercent: win.usedPercent,
      resetsAt: win.resetsAt,
    });

    const cutoff = nowMs - tuning.retentionMs;
    const pruned = list.filter((s) => s.ts >= cutoff).slice(-MAX_SAMPLES_PER_SERIES);
    this.series.set(key, pruned);
    this.schedulePersist();
  }

  private computeWindowForecast(
    key: string,
    win: QuotaWindow,
    kind: QuotaWindowKind,
    nowMs: number,
  ): QuotaForecast {
    const tuning = kind === 'weekly' ? TUNING_WEEKLY : TUNING_5H;
    const samples = this.series.get(key) ?? [];

    if (win.remainingPercent <= 0) {
      const observedRate = this.estimateObservedRate(samples, tuning)?.burnRatePerHour ?? 0;
      return {
        burnRatePerHour: observedRate,
        estimatedRunwayMinutes: 0,
        estimatedExhaustsAt: new Date(nowMs).toISOString(),
        lastsUntilReset: false,
        source: observedRate > 0 ? 'observed' : 'idle',
        confidence: 'high',
      };
    }

    const observed = this.estimateObservedRate(samples, tuning);
    const totalObservedSpanMs =
      samples.length >= 2 ? samples[samples.length - 1]!.ts - samples[0]!.ts : 0;

    if (observed) {
      if (observed.isIdle) {
        return {
          burnRatePerHour: 0,
          lastsUntilReset: true,
          source: 'idle',
          confidence: observed.confidence,
          sampleSpanMinutes: observed.spanMinutes,
        };
      }
      const { estimatedRunwayMinutes, estimatedExhaustsAt, lastsUntilReset } = buildRunwayFromRate(
        win.remainingPercent,
        observed.burnRatePerHour,
        win.resetsAt,
        nowMs,
      );
      return {
        burnRatePerHour: round1(observed.burnRatePerHour),
        estimatedRunwayMinutes,
        estimatedExhaustsAt,
        lastsUntilReset,
        source: 'observed',
        confidence: observed.confidence,
        sampleSpanMinutes: observed.spanMinutes,
      };
    }

    if (totalObservedSpanMs < tuning.idleMinFlatSpanMs) {
      const avgFallback = computeWindowAvgFallback(win, nowMs);
      if (avgFallback) return avgFallback;
    }

    return {
      burnRatePerHour: 0,
      lastsUntilReset: true,
      source: 'idle',
      confidence: totalObservedSpanMs >= tuning.idleMinFlatSpanMs ? 'medium' : 'low',
      sampleSpanMinutes: Math.round(totalObservedSpanMs / 60_000),
    };
  }

  private estimateObservedRate(
    samples: readonly QuotaBurnSample[],
    tuning: WindowTuning,
  ):
    | {
        burnRatePerHour: number;
        confidence: QuotaForecastConfidence;
        spanMinutes: number;
        isIdle: boolean;
      }
    | undefined {
    if (samples.length < 2) return undefined;

    const latest = samples[samples.length - 1]!;
    const allRises = countUpwardSteps(samples);
    const totalSpanMs = latest.ts - samples[0]!.ts;

    if (allRises.count === 0) {
      if (totalSpanMs >= tuning.idleMinFlatSpanMs) {
        return {
          burnRatePerHour: 0,
          confidence: 'medium',
          spanMinutes: Math.round(totalSpanMs / 60_000),
          isIdle: true,
        };
      }
      return undefined;
    }

    if (
      allRises.lastRiseTs !== undefined &&
      latest.ts - allRises.lastRiseTs >= tuning.idleStaleMs
    ) {
      return {
        burnRatePerHour: 0,
        confidence: 'medium',
        spanMinutes: Math.round(totalSpanMs / 60_000),
        isIdle: true,
      };
    }

    const lookback = selectObservedLookback(samples, tuning);
    if (lookback.length < 2) return undefined;
    const first = lookback[0]!;
    const last = lookback[lookback.length - 1]!;
    const spanMs = last.ts - first.ts;
    const deltaUsed = last.usedPercent - first.usedPercent;

    if (spanMs < tuning.minSpanMs || deltaUsed < 0.2) {
      return undefined;
    }

    const spanRate = deltaUsed / (spanMs / 3_600_000);
    const lookbackRises = countUpwardSteps(lookback);
    let burnRatePerHour = spanRate;

    if (lookback.length >= 4 && lookbackRises.count >= 2) {
      const ols = computeOlsSlopePerHour(lookback);
      if (ols !== undefined && ols > 0) {
        const clampedOls = Math.max(spanRate * 0.5, Math.min(spanRate * 1.5, ols));
        burnRatePerHour = (spanRate + clampedOls) / 2;
      }
    }

    const spanMinutes = Math.max(1, Math.round(spanMs / 60_000));
    let confidence: QuotaForecastConfidence = 'low';
    if ((spanMinutes >= 10 && deltaUsed >= 2) || lookbackRises.count >= 3) {
      confidence = 'high';
    } else if (spanMinutes >= 4 && deltaUsed >= 0.5) {
      confidence = 'medium';
    }

    return {
      burnRatePerHour,
      confidence,
      spanMinutes,
      isIdle: false,
    };
  }

  private schedulePersist(): void {
    if (!this.historyFilePath) return;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }
}
