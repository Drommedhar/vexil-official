import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ORCHESTRATOR_POLICY,
  evaluateSpawnAgainstPolicy,
  type OrchestratorPolicy,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import {
  parseClaudeControlModels,
  parseClaudeGetUsageResponse,
} from '../src/providers/claude/quotaParser.js';
import { bindModelsToBuckets } from '../src/quota/quotaAggregator.js';

describe('Claude live control_request model & get_usage parsers', () => {
  it('parses all subscription models and detects Fable weekly split bucket', () => {
    const models = parseClaudeControlModels([
      {
        value: 'default',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Default',
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        value: 'opus',
        resolvedModel: 'claude-opus-5-5',
        displayName: 'Opus 5.5',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        value: 'fable',
        resolvedModel: 'claude-fable-5-2',
        displayName: 'Fable 5.2',
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        value: 'claude-mythos-5-2',
        resolvedModel: 'claude-mythos-5-2',
        displayName: 'Mythos 5.2',
        overflow: true,
        supportsEffort: true,
        supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    ]);

    expect(models.map((m) => m.id)).toEqual(['opus', 'fable', 'claude-mythos-5-2']);
    expect(models[0]?.isDefault).toBe(true);

    const snapshot = parseClaudeGetUsageResponse(
      {
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 23, utilization_precise: 22.9, resets_at: '2026-12-12T17:30:00Z' },
          seven_day: { utilization: 4, utilization_precise: 3.1, resets_at: '2026-12-14T11:00:00Z' },
          model_scoped: [
            {
              display_name: 'Fable',
              utilization: 100,
              utilization_precise: 100,
              resets_at: '2026-12-14T11:00:00Z',
            },
          ],
        },
      },
      models,
      { controlSubType: 'Claude Ultra' },
    );

    expect(snapshot.availability).toBe('partially_available');
    expect(snapshot.buckets).toHaveLength(2);
    expect(snapshot.buckets[0]?.window5h?.usedPercent).toBe(22.9);
    expect(snapshot.buckets[1]?.label).toBe('Claude Fable');

    const bound = bindModelsToBuckets(snapshot, models);
    expect(bound.find((m) => m.id === 'fable')?.isAvailable).toBe(false);
    expect(bound.find((m) => m.id === 'opus')?.isAvailable).toBe(true);
  });
});

describe('OrchestratorPolicy restrictions', () => {
  const okSnap = (provider: 'codex' | 'claude' | 'antigravity', rem = 80): ProviderQuotaSnapshot => ({
    provider,
    availability: 'available',
    buckets: [
      {
        id: `${provider}-main`,
        label: provider,
        provider,
        scope: 'shared',
        matchedModelIds: '*',
        window5h: { usedPercent: 100 - rem, remainingPercent: rem, windowMins: 300 },
        status: 'ok',
      },
    ],
    fetchedAt: new Date().toISOString(),
    source: 'live',
    isStale: false,
  });

  const quotas = {
    codex: okSnap('codex', 90),
    claude: okSnap('claude', 12),
    antigravity: okSnap('antigravity', 85),
  };

  it('enforces provider, blocked/allowed models, effort cap, quota floor, and worktree requirement', () => {
    const policy: OrchestratorPolicy = {
      ...DEFAULT_ORCHESTRATOR_POLICY,
      allowedProviders: ['codex', 'claude'],
      blockedModelKeys: ['claude:fable'],
      maxEffort: 'high',
      allowedPermissionModes: ['read-only', 'accept-edits'],
      requireWorktreeForWrites: true,
      minRemainingQuotaPercent: 15,
    };

    // Blocked provider
    expect(
      evaluateSpawnAgainstPolicy({
        policy,
        request: {
          role: 'R',
          provider: 'antigravity',
          model: 'gemini-4-neon',
          effort: 'medium',
          prompt: 'hi',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
        activeSubagentCount: 0,
        presets: [],
        quotas,
        models: [],
      }).allowed,
    ).toBe(false);

    // Blocked model
    expect(
      evaluateSpawnAgainstPolicy({
        policy,
        request: {
          role: 'R',
          provider: 'claude',
          model: 'fable',
          effort: 'high',
          prompt: 'hi',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
        activeSubagentCount: 0,
        presets: [],
        quotas,
        models: [],
      }).allowed,
    ).toBe(false);

    // Exceeds maxEffort
    expect(
      evaluateSpawnAgainstPolicy({
        policy,
        request: {
          role: 'R',
          provider: 'codex',
          model: 'gpt-6-luna',
          effort: 'max',
          prompt: 'hi',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
        activeSubagentCount: 0,
        presets: [],
        quotas,
        models: [],
      }).allowed,
    ).toBe(false);

    // Below minRemainingQuotaPercent (claude has 12% < 15%)
    expect(
      evaluateSpawnAgainstPolicy({
        policy,
        request: {
          role: 'R',
          provider: 'claude',
          model: 'sonnet',
          effort: 'medium',
          prompt: 'hi',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
        activeSubagentCount: 0,
        presets: [],
        quotas,
        models: [],
      }).allowed,
    ).toBe(false);

    // Allowed write request gets forced into worktree
    const ok = evaluateSpawnAgainstPolicy({
      policy,
      request: {
        role: 'Coder',
        provider: 'codex',
        model: 'gpt-6-luna',
        effort: 'high',
        prompt: 'implement',
        permissionMode: 'accept-edits',
        workspaceMode: 'shared',
      },
      activeSubagentCount: 0,
      presets: [],
      quotas,
      models: [],
    });
    expect(ok.allowed).toBe(true);
    expect(ok.enforcedWorkspaceMode).toBe('worktree');
  });
});
