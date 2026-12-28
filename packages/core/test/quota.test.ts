import { describe, expect, it } from 'vitest';
import { modelSupportsEffort } from '@drommedhar/shared';
import {
  isAgyNoEffortModel,
  parseAgyModelsOutput,
  parseAgyUsageJson,
  shouldPassAgyEffortFlag,
} from '../src/providers/antigravity/quotaParser.js';
import {
  parseCodexModels,
  parseCodexRateLimits,
} from '../src/providers/codex/quotaParser.js';
import {
  DEFAULT_CLAUDE_MODELS,
  mergeClaudeRateLimitEvent,
  parseClaudeGetUsageResponse,
  parseClaudeRateLimitsObject,
} from '../src/providers/claude/quotaParser.js';
import { bindModelsToBuckets } from '../src/quota/quotaAggregator.js';

const SAMPLE_AGY_MODELS = `Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
`;

const SAMPLE_AGY_USAGE = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Orchestrator (Neon)',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.884,
              reset_time: '2026-12-13T01:00:53Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.999,
              reset_time: '2026-12-12T18:19:23Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0,
              reset_time: '2026-12-13T11:53:13Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

describe('Antigravity quota and split detection', () => {
  it('groups effort variants cleanly and marks only exhausted split bucket models unavailable', () => {
    const catalog = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
    const models = catalog.map((c) => c.descriptor);
    expect(models.map((m) => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-pro-orchestrator-neon',
      'claude-opus-5-5',
    ]);
    expect(models[0]?.supportedEfforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(models[1]?.id).toBe('gemini-pro-orchestrator-neon');
    expect(models[1]?.supportedEfforts).toEqual(['default']);
    expect(models[1]?.defaultEffort).toBe('default');
    expect(modelSupportsEffort(models[1])).toBe(false);
    expect(isAgyNoEffortModel('gemini-pro-orchestrator-neon')).toBe(true);
    expect(isAgyNoEffortModel('gemini-pro-orchestrator')).toBe(true);
    expect(isAgyNoEffortModel('gemini-pro-orchestrator-argon')).toBe(true);
    expect(
      shouldPassAgyEffortFlag(catalog, 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-neon', 'high'),
    ).toBe(false);
    expect(
      shouldPassAgyEffortFlag(catalog, 'gemini-4-neon', 'gemini-4-neon-high', 'high'),
    ).toBe(true);

    const snapshot = parseAgyUsageJson(SAMPLE_AGY_USAGE, models);
    expect(snapshot.availability).toBe('partially_available');
    expect(snapshot.buckets).toHaveLength(2);
    expect(snapshot.buckets[0]?.windowWeekly?.remainingPercent).toBe(88.4);
    expect(snapshot.buckets[1]?.status).toBe('exhausted');

    const bound = bindModelsToBuckets(snapshot, models);
    expect(bound.find((m) => m.id === 'gemini-4-neon')?.isAvailable).toBe(true);
    expect(bound.find((m) => m.id === 'claude-opus-5-5')?.isAvailable).toBe(false);
    expect(bound.find((m) => m.id === 'claude-opus-5-5')?.unavailableReason).toContain(
      'Weekly limit reached',
    );
  });
});

describe('Codex quota and multi-bucket split detection', () => {
  it('detects per-model split buckets via rateLimitsByLimitId and honors ordinaryUsageAllowed', () => {
    const models = parseCodexModels({
      data: [
        {
          id: 'gpt-5.2-codex',
          model: 'gpt-5.2-codex',
          displayName: 'GPT-5.2 Codex',
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
            { reasoningEffort: 'high' },
            { reasoningEffort: 'xhigh' },
          ],
        },
        {
          id: 'gpt-5.2-mini',
          model: 'gpt-5.2-mini',
          displayName: 'GPT-5.2 Mini',
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }],
        },
      ],
    });

    const snapshot = parseCodexRateLimits(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797100000 },
          secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797600000 },
        },
        rateLimitsByLimitId: {
          'codex-main': {
            limitId: 'codex-main',
            limitName: 'GPT-5.2 Codex',
            normalModelSlug: 'gpt-5.2-codex',
            planType: 'pro',
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797100000 },
            secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1797600000 },
          },
          'codex-mini': {
            limitId: 'codex-mini',
            limitName: 'GPT-5.2 Mini',
            normalModelSlug: 'gpt-5.2-mini',
            planType: 'pro',
            primary: { usedPercent: 12.34, windowDurationMins: 300, resetsAt: 1797100000 },
            secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797600000 },
          },
        },
      },
      models,
    );

    expect(snapshot.availability).toBe('partially_available');
    expect(snapshot.buckets.map(b => b.window5h)).toContainEqual(
      expect.objectContaining({ usedPercent: 12.34, remainingPercent: 87.66 }),
    );
    const bound = bindModelsToBuckets(snapshot, models);
    expect(bound.find((m) => m.id === 'gpt-5.2-codex')?.isAvailable).toBe(false);
    expect(bound.find((m) => m.id === 'gpt-5.2-mini')?.isAvailable).toBe(true);
  });
});

describe('Claude Code dynamic split-bucket detection & stream-json merging', () => {
  it('splits seven_day_opus and seven_day_sonnet dynamically and merges live rate_limit_event', () => {
    const snapshot = parseClaudeRateLimitsObject(
      {
        five_hour: { used_percentage: 22, resets_at: 1797100000 },
        seven_day: { used_percentage: 35, resets_at: 1797600000 },
        seven_day_opus: { used_percentage: 100, resets_at: 1797600000 },
        seven_day_sonnet: { used_percentage: 18, resets_at: 1797600000 },
      },
      DEFAULT_CLAUDE_MODELS,
    );

    expect(snapshot.availability).toBe('partially_available');
    expect(snapshot.buckets.map((b) => b.id)).toEqual([
      'claude-shared',
      'claude-opus',
      'claude-sonnet',
    ]);

    const bound = bindModelsToBuckets(snapshot, DEFAULT_CLAUDE_MODELS);
    expect(bound.find((m) => m.id === 'opus')?.isAvailable).toBe(false);
    expect(bound.find((m) => m.id === 'sonnet')?.isAvailable).toBe(true);

    const afterEvent = mergeClaudeRateLimitEvent(
      snapshot,
      {
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'five_hour',
          utilization: 1,
          resetsAt: 1797100000,
        },
      },
      DEFAULT_CLAUDE_MODELS,
    );
    expect(afterEvent.availability).toBe('rate_limited');
  });

  it('reads get_usage and statusLine values at or below 1 as percentages, not fractions', () => {
    const live = parseClaudeGetUsageResponse(
      {
        rate_limits: {
          five_hour: { utilization: 1 },
          seven_day: { utilization: 1, utilization_precise: 0.6 },
          model_scoped: [{ display_name: 'Fable', utilization: 100, utilization_precise: 99.9 }],
        },
      },
      DEFAULT_CLAUDE_MODELS,
    );
    expect(live.buckets[0]?.window5h?.usedPercent).toBe(1);
    expect(live.buckets[0]?.windowWeekly).toMatchObject({ usedPercent: 0.6, remainingPercent: 99.4 });
    expect(live.buckets[1]?.windowWeekly?.usedPercent).toBe(100);

    const cached = parseClaudeRateLimitsObject(
      { seven_day: { utilization: 1, utilization_precise: 0.6 } },
      DEFAULT_CLAUDE_MODELS,
    );
    expect(cached.buckets[0]?.windowWeekly?.usedPercent).toBe(0.6);
  });

  it.each([
    [0.01, 1],
    [0.6, 60],
    [1.02, 100],
  ])('reads rate_limit_event utilization %s as a fraction', (utilization, expected) => {
    const merged = mergeClaudeRateLimitEvent(
      parseClaudeRateLimitsObject({}, DEFAULT_CLAUDE_MODELS),
      { rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization } },
      DEFAULT_CLAUDE_MODELS,
    );
    expect(merged.buckets[0]?.windowWeekly?.usedPercent).toBe(expected);
  });
});
