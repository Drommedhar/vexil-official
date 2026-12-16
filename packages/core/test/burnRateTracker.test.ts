import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ORCHESTRATOR_POLICY,
  estimateEffortAdjustedRunwayMinutes,
  formatDurationMinutes,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import { QuotaBurnRateTracker } from '../src/quota/burnRateTracker.js';
import { delegationOptions, formatPolicyForPrompt } from '../src/orchestration/delegation.js';

function makeSnapshot(
  provider: 'codex' | 'claude' | 'antigravity',
  used5h: number,
  resets5hAt: string,
  usedWeekly = 10,
  resetsWeeklyAt?: string,
  fetchedAt = new Date().toISOString(),
): ProviderQuotaSnapshot {
  return {
    provider,
    availability: 'available',
    fetchedAt,
    source: 'live',
    isStale: false,
    buckets: [
      {
        id: `${provider}-shared`,
        label: `${provider} (All Models)`,
        provider,
        scope: 'shared',
        matchedModelIds: '*',
        status: used5h >= 100 ? 'exhausted' : used5h >= 85 ? 'warning' : 'ok',
        window5h: {
          usedPercent: used5h,
          remainingPercent: Math.round((100 - used5h) * 10) / 10,
          resetsAt: resets5hAt,
          windowMins: 300,
        },
        windowWeekly: resetsWeeklyAt
          ? {
              usedPercent: usedWeekly,
              remainingPercent: Math.round((100 - usedWeekly) * 10) / 10,
              resetsAt: resetsWeeklyAt,
              windowMins: 10080,
            }
          : undefined,
      },
    ],
  };
}

describe('QuotaBurnRateTracker', () => {
  it('computes live burn rate and flags when quota exhausts before reset', () => {
    const tracker = new QuotaBurnRateTracker();
    const t0 = Date.parse('2026-12-16T10:00:00.000Z');
    const resetIso = new Date(t0 + 4 * 60 * 60_000).toISOString();

    // Burn 10% over 15 minutes => 40%/h; 60% remaining => ~90m runway (< 3h 45m reset)
    tracker.recordSnapshot(makeSnapshot('claude', 30, resetIso), t0);
    tracker.recordSnapshot(makeSnapshot('claude', 33, resetIso), t0 + 5 * 60_000);
    tracker.recordSnapshot(makeSnapshot('claude', 37, resetIso), t0 + 10 * 60_000);
    const latest = makeSnapshot('claude', 40, resetIso);
    tracker.recordSnapshot(latest, t0 + 15 * 60_000);

    const enriched = tracker.enrichSnapshot(latest, { nowMs: t0 + 15 * 60_000 });
    const f5 = enriched.buckets[0]!.window5h!.forecast!;
    expect(f5.source).toBe('observed');
    expect(f5.confidence).toBe('high');
    expect(f5.burnRatePerHour).toBeGreaterThan(35);
    expect(f5.burnRatePerHour).toBeLessThan(45);
    expect(f5.estimatedRunwayMinutes).toBeGreaterThan(80);
    expect(f5.estimatedRunwayMinutes).toBeLessThan(100);
    expect(f5.lastsUntilReset).toBe(false);

    expect(enriched.buckets[0]!.runway?.limitingWindow).toBe('5h');
    expect(enriched.buckets[0]!.runway?.lastsUntilReset).toBe(false);
  });

  it('marks lastsUntilReset=true when gentle burn rate will not hit the cap before reset', () => {
    const tracker = new QuotaBurnRateTracker();
    const t0 = Date.parse('2026-12-16T10:00:00.000Z');
    const resetIso = new Date(t0 + 2 * 60 * 60_000).toISOString();

    // Burn 2% over 15 minutes => 8%/h; 70% remaining => ~525m runway (> 1h 45m until reset)
    tracker.recordSnapshot(makeSnapshot('codex', 28, resetIso), t0);
    tracker.recordSnapshot(makeSnapshot('codex', 29, resetIso), t0 + 7 * 60_000);
    const latest = makeSnapshot('codex', 30, resetIso);
    tracker.recordSnapshot(latest, t0 + 15 * 60_000);

    const enriched = tracker.enrichSnapshot(latest, { nowMs: t0 + 15 * 60_000 });
    const f5 = enriched.buckets[0]!.window5h!.forecast!;
    expect(f5.source).toBe('observed');
    expect(f5.lastsUntilReset).toBe(true);
    expect(enriched.buckets[0]!.runway?.lastsUntilReset).toBe(true);
  });

  it('resets burn history cleanly when quota window rolls over', () => {
    const tracker = new QuotaBurnRateTracker();
    const t0 = Date.parse('2026-12-16T10:00:00.000Z');
    const reset1 = new Date(t0 + 60 * 60_000).toISOString();
    const reset2 = new Date(t0 + 6 * 60 * 60_000).toISOString();

    tracker.recordSnapshot(makeSnapshot('claude', 60, reset1), t0);
    tracker.recordSnapshot(makeSnapshot('claude', 80, reset1), t0 + 10 * 60_000);

    // Window resets back to 5% used with a new resetsAt
    const postReset = makeSnapshot('claude', 5, reset2);
    tracker.recordSnapshot(postReset, t0 + 20 * 60_000);

    const enriched = tracker.enrichSnapshot(postReset, { nowMs: t0 + 20 * 60_000 });
    const f5 = enriched.buckets[0]!.window5h!.forecast!;
    // Should not carry over the old 120%/h pre-reset burn rate
    expect(f5.source).not.toBe('observed');
    expect(f5.burnRatePerHour).toBeLessThan(30);
  });

  it('detects idle periods and falls back to window average on fresh startup', () => {
    const tracker = new QuotaBurnRateTracker();
    const t0 = Date.parse('2026-12-16T10:00:00.000Z');
    // 5h window started 2h ago (resets in 3h), 40% used => 20%/h average
    const resetIso = new Date(t0 + 3 * 60 * 60_000).toISOString();

    const firstSnap = makeSnapshot('codex', 40, resetIso);
    tracker.recordSnapshot(firstSnap, t0);
    const startupEnriched = tracker.enrichSnapshot(firstSnap, { nowMs: t0 });
    const startupForecast = startupEnriched.buckets[0]!.window5h!.forecast!;
    expect(startupForecast.source).toBe('window_avg');
    expect(startupForecast.burnRatePerHour).toBe(20);
    expect(startupForecast.estimatedRunwayMinutes).toBe(180);

    // After 25 minutes of completely flat usage, report idle
    tracker.recordSnapshot(firstSnap, t0 + 10 * 60_000);
    tracker.recordSnapshot(firstSnap, t0 + 25 * 60_000);
    const idleEnriched = tracker.enrichSnapshot(firstSnap, { nowMs: t0 + 25 * 60_000 });
    expect(idleEnriched.buckets[0]!.window5h!.forecast?.source).toBe('idle');
    expect(idleEnriched.buckets[0]!.window5h!.forecast?.burnRatePerHour).toBe(0);
  });

  it('persists and reloads burn history across restarts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-burn-test-'));
    const file = path.join(tmpDir, 'quota-burn-history.json');
    const now = Date.now();
    const resetIso = new Date(now + 4 * 60 * 60_000).toISOString();

    const writer = new QuotaBurnRateTracker(file);
    writer.recordSnapshot(makeSnapshot('codex', 20, resetIso), now - 10 * 60_000);
    writer.recordSnapshot(makeSnapshot('codex', 25, resetIso), now - 5 * 60_000);
    const latest = makeSnapshot('codex', 30, resetIso);
    writer.recordSnapshot(latest, now);
    await writer.flush();

    const reader = new QuotaBurnRateTracker(file);
    await reader.load();
    const enriched = reader.enrichSnapshot(latest, { nowMs: now });
    expect(enriched.buckets[0]!.window5h!.forecast?.source).toBe('observed');
    expect(enriched.buckets[0]!.window5h!.forecast?.burnRatePerHour).toBeGreaterThan(50);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('scales effort runway and surfaces runway in delegation options and policy prompt', () => {
    const scaledLow = estimateEffortAdjustedRunwayMinutes({
      baseRunwayMinutes: 60,
      targetEffort: 'low',
      defaultEffort: 'high',
      baselineEffortWeight: 1.0,
    });
    const scaledMax = estimateEffortAdjustedRunwayMinutes({
      baseRunwayMinutes: 60,
      targetEffort: 'max',
      defaultEffort: 'high',
      baselineEffortWeight: 1.0,
    });
    expect(scaledLow.scaled).toBe(true);
    expect(scaledLow.minutes).toBe(100);
    expect(scaledMax.minutes).toBe(34);
    expect(formatDurationMinutes(95)).toBe('1h 35m');

    const now = Date.now();
    const resetIso = new Date(now + 3 * 60 * 60_000).toISOString();
    const claudeTight = makeSnapshot('claude', 75, resetIso);
    claudeTight.buckets[0]!.runway = {
      effectiveRunwayMinutes: 25,
      limitingWindow: '5h',
      burnRatePerHour: 60,
      lastsUntilReset: false,
      source: 'observed',
      confidence: 'high',
    };
    const codexHealthy = makeSnapshot('codex', 25, resetIso);
    codexHealthy.buckets[0]!.runway = {
      effectiveRunwayMinutes: 420,
      limitingWindow: '5h',
      burnRatePerHour: 10.7,
      lastsUntilReset: true,
      source: 'observed',
      confidence: 'high',
    };
    const agyIdle = makeSnapshot('antigravity', 10, resetIso);

    const models: ModelDescriptor[] = [
      {
        provider: 'claude',
        id: 'opus',
        displayName: 'Opus',
        supportedEfforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
        isAvailable: true,
        bucketId: 'claude-shared',
      },
      {
        provider: 'codex',
        id: 'gpt-5.4',
        displayName: 'GPT-5.4',
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        isAvailable: true,
        bucketId: 'codex-shared',
      },
    ];

    const state = {
      quotas: { claude: claudeTight, codex: codexHealthy, antigravity: agyIdle },
      models,
    };

    const opts = delegationOptions(
      DEFAULT_ORCHESTRATOR_POLICY,
      state,
      [],
      'antigravity',
      [],
      'gemini-4-neon',
    );
    expect(opts.candidates[0]!.provider).toBe('codex');
    expect(opts.candidates[0]!.lastsUntilReset).toBe(true);
    expect(opts.candidates[1]!.provider).toBe('claude');
    expect(opts.candidates[1]!.effectiveRunwayMinutes).toBe(25);

    const prompt = formatPolicyForPrompt(
      DEFAULT_ORCHESTRATOR_POLICY,
      state,
      [],
      'antigravity',
      [],
      'gemini-4-neon',
    );
    expect(prompt).toContain('runway: ~25m left (5h @ 60%/h)');
    expect(prompt).toContain('runway: safe until reset (5h @ 10.7%/h)');
  });
});
