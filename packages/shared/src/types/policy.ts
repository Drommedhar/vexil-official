import { z } from 'zod';
import {
  ALL_PROVIDERS,
  EffortLevelSchema,
  PermissionModeSchema,
  ProviderIdSchema,
  type EffortLevel,
  type ModelDescriptor,
  type PermissionMode,
  type ProviderId,
} from './provider.js';
import type {
  BucketRunwaySummary,
  ProviderQuotaSnapshot,
  QuotaForecastConfidence,
  QuotaForecastSource,
} from './quota.js';
import type { SpawnSubagentRequest, SubagentPreset } from './subagent.js';

export const UsageCapBehaviorSchema = z.enum(['fallback_model', 'wait_for_reset', 'fail']);
export type UsageCapBehavior = z.infer<typeof UsageCapBehaviorSchema>;

export const FallbackModelEntrySchema = z.object({
  provider: ProviderIdSchema,
  model: z.string().min(1),
});
export type FallbackModelEntry = z.infer<typeof FallbackModelEntrySchema>;

export const UsageCapPolicySchema = z.object({
  behavior: UsageCapBehaviorSchema.default('fallback_model'),
  fallbackOrder: z.array(FallbackModelEntrySchema).default([]),
  maxWaitMinutes: z.number().int().min(0).max(720).default(60),
});
export type UsageCapPolicy = z.infer<typeof UsageCapPolicySchema>;

export const DEFAULT_USAGE_CAP_POLICY: UsageCapPolicy = {
  behavior: 'fallback_model',
  fallbackOrder: [],
  maxWaitMinutes: 60,
};

export const ClaudeContextWindowSchema = z.number().int().min(100_000).max(1_000_000);

export const OrchestratorPolicySchema = z.object({
  cavemanEnabled: z.boolean().default(true),
  claudeContextWindow: ClaudeContextWindowSchema.optional(),
  allowSubagents: z.boolean().default(true),
  orchestratorDelegationOnly: z.boolean().default(true),
  maxConcurrentSubagents: z.number().int().min(1).max(20).default(4),
  allowedProviders: z.array(ProviderIdSchema).default([...ALL_PROVIDERS]),
  allowedModelKeys: z.array(z.string()).default([]),
  blockedModelKeys: z.array(z.string()).default([]),
  maxEffort: EffortLevelSchema.default('max'),
  allowedPermissionModes: z
    .array(PermissionModeSchema)
    .default(['read-only', 'accept-edits', 'ask-in-chat', 'full-auto']),
  requireWorktreeForWrites: z.boolean().default(true),
  minRemainingQuotaPercent: z.number().min(0).max(95).default(0),
  orchestratorReserveQuotaPercent: z.number().min(0).max(50).default(10),
  onlyAllowPresets: z.boolean().default(false),
});
export type OrchestratorPolicy = z.infer<typeof OrchestratorPolicySchema>;

export const DEFAULT_ORCHESTRATOR_POLICY: OrchestratorPolicy = {
  cavemanEnabled: true,
  allowSubagents: true,
  orchestratorDelegationOnly: true,
  maxConcurrentSubagents: 4,
  allowedProviders: [...ALL_PROVIDERS],
  allowedModelKeys: [],
  blockedModelKeys: [],
  maxEffort: 'max',
  allowedPermissionModes: ['read-only', 'accept-edits', 'ask-in-chat', 'full-auto'],
  requireWorktreeForWrites: true,
  minRemainingQuotaPercent: 0,
  orchestratorReserveQuotaPercent: 10,
  onlyAllowPresets: false,
};

export function toModelKey(provider: ProviderId, modelId: string): string {
  return `${provider}:${modelId}`;
}

const POLICY_EFFORT_RANK: Record<EffortLevel, number> = {
  default: 0,
  none: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

export function isEffortAllowedByPolicy(requested: EffortLevel, maxEffort: EffortLevel): boolean {
  if (requested === 'default' || maxEffort === 'default') return true;
  return POLICY_EFFORT_RANK[requested] <= POLICY_EFFORT_RANK[maxEffort];
}

export function isModelAllowedByPolicy(
  policy: OrchestratorPolicy,
  provider: ProviderId,
  modelId: string,
  presets: readonly SubagentPreset[] = [],
): { allowed: boolean; reason?: string } {
  if (!policy.allowSubagents) {
    return { allowed: false, reason: 'Orchestrator subagent spawning is disabled by policy.' };
  }
  if (!policy.allowedProviders.includes(provider)) {
    return { allowed: false, reason: `Provider "${provider}" is not allowed by orchestrator policy.` };
  }

  const key = toModelKey(provider, modelId);
  if (policy.blockedModelKeys.includes(key)) {
    return { allowed: false, reason: `Model "${key}" is blocked by orchestrator policy.` };
  }
  if (policy.allowedModelKeys.length > 0 && !policy.allowedModelKeys.includes(key)) {
    return {
      allowed: false,
      reason: `Model "${key}" is not in the orchestrator allowedModelKeys allowlist.`,
    };
  }
  if (policy.onlyAllowPresets) {
    const matchesPreset = presets.some((p) => p.provider === provider && p.model === modelId);
    if (!matchesPreset) {
      return {
        allowed: false,
        reason: `Policy is in presets-only mode and "${key}" does not match any saved preset.`,
      };
    }
  }
  return { allowed: true };
}

type SpawnPolicyFields = Pick<SpawnSubagentRequest,
  'provider' | 'model' | 'permissionMode' | 'workspaceMode' | 'effort'>;

export function findRelevantBuckets(
  provider: ProviderId,
  modelId: string,
  quotas: Record<ProviderId, ProviderQuotaSnapshot>,
  models: readonly ModelDescriptor[],
) {
  const snap = quotas[provider];
  if (!snap) return [];
  const modelDesc = models.find((m) => m.provider === provider && m.id === modelId);
  return snap.buckets.filter(
    (b) =>
      b.id === modelDesc?.bucketId ||
      b.matchedModelIds === '*' ||
      (Array.isArray(b.matchedModelIds) && b.matchedModelIds.includes(modelId)),
  );
}

export function getModelRemainingQuota(
  provider: ProviderId,
  modelId: string,
  quotas: Record<ProviderId, ProviderQuotaSnapshot>,
  models: readonly ModelDescriptor[],
): {
  bucketLabel?: string;
  remaining5hPercent?: number;
  remainingWeeklyPercent?: number;
  resets5hAt?: string;
  resetsWeeklyAt?: string;
  minRemainingPercent: number;
  limitingBucketLabel?: string;
  effectiveRunwayMinutes?: number;
  limitingWindow?: '5h' | 'weekly';
  burnRatePerHour?: number;
  lastsUntilReset?: boolean;
  runwaySource?: QuotaForecastSource;
  runwayConfidence?: QuotaForecastConfidence;
  runway?: BucketRunwaySummary;
} {
  const relevant = findRelevantBuckets(provider, modelId, quotas, models);
  if (relevant.length === 0) {
    return { minRemainingPercent: 100 };
  }

  let minRem = 100;
  let limitingBucketLabel: string | undefined;
  let remaining5hPercent: number | undefined;
  let remainingWeeklyPercent: number | undefined;
  let resets5hAt: string | undefined;
  let resetsWeeklyAt: string | undefined;
  let limitingRunway: BucketRunwaySummary | undefined;

  const modelDesc = models.find((m) => m.provider === provider && m.id === modelId);
  const primaryBucket =
    relevant.find((b) => b.id === modelDesc?.bucketId) ??
    relevant.find((b) => b.matchedModelIds !== '*') ??
    relevant[0];

  for (const bucket of relevant) {
    if (bucket.window5h) {
      if (remaining5hPercent === undefined || bucket.window5h.remainingPercent < remaining5hPercent) {
        remaining5hPercent = bucket.window5h.remainingPercent;
        resets5hAt = bucket.window5h.resetsAt;
      }
      if (bucket.window5h.remainingPercent < minRem) {
        minRem = bucket.window5h.remainingPercent;
        limitingBucketLabel = bucket.label;
      }
    }
    if (bucket.windowWeekly) {
      if (
        remainingWeeklyPercent === undefined ||
        bucket.windowWeekly.remainingPercent < remainingWeeklyPercent
      ) {
        remainingWeeklyPercent = bucket.windowWeekly.remainingPercent;
        resetsWeeklyAt = bucket.windowWeekly.resetsAt;
      }
      if (bucket.windowWeekly.remainingPercent < minRem) {
        minRem = bucket.windowWeekly.remainingPercent;
        limitingBucketLabel = bucket.label;
      }
    }
    if (bucket.runway) {
      if (!limitingRunway) {
        limitingRunway = bucket.runway;
      } else if (
        bucket.runway.effectiveRunwayMinutes !== undefined &&
        (limitingRunway.effectiveRunwayMinutes === undefined ||
          bucket.runway.effectiveRunwayMinutes < limitingRunway.effectiveRunwayMinutes)
      ) {
        limitingRunway = bucket.runway;
      } else if (
        bucket.runway.lastsUntilReset === false &&
        limitingRunway.lastsUntilReset !== false
      ) {
        limitingRunway = bucket.runway;
      }
    }
  }

  return {
    bucketLabel: primaryBucket?.label,
    remaining5hPercent,
    remainingWeeklyPercent,
    resets5hAt,
    resetsWeeklyAt,
    minRemainingPercent: minRem,
    limitingBucketLabel: limitingBucketLabel ?? primaryBucket?.label,
    effectiveRunwayMinutes: limitingRunway?.effectiveRunwayMinutes,
    limitingWindow: limitingRunway?.limitingWindow,
    burnRatePerHour: limitingRunway?.burnRatePerHour,
    lastsUntilReset: limitingRunway?.lastsUntilReset,
    runwaySource: limitingRunway?.source,
    runwayConfidence: limitingRunway?.confidence,
    runway: limitingRunway,
  };
}

export function evaluateSpawnAgainstPolicy<T extends SpawnPolicyFields>(params: {
  policy: OrchestratorPolicy;
  request: T;
  activeSubagentCount: number;
  presets: readonly SubagentPreset[];
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  models: readonly ModelDescriptor[];
  orchestratorTarget?: { provider: ProviderId; model?: string };
}): { allowed: boolean; reason?: string; enforcedWorkspaceMode?: 'shared' | 'worktree' } {
  const { policy, request, activeSubagentCount, presets, quotas, models, orchestratorTarget } = params;

  if (!policy.allowSubagents) {
    return { allowed: false, reason: 'Orchestrator subagent spawning is disabled by policy.' };
  }
  if (activeSubagentCount >= policy.maxConcurrentSubagents) {
    return {
      allowed: false,
      reason: `Max concurrent subagents (${policy.maxConcurrentSubagents}) reached.`,
    };
  }

  const modelCheck = isModelAllowedByPolicy(policy, request.provider, request.model, presets);
  if (!modelCheck.allowed) {
    return modelCheck;
  }

  const effort = request.effort ?? 'default';
  if (!isEffortAllowedByPolicy(effort, policy.maxEffort)) {
    return {
      allowed: false,
      reason: `Requested effort "${effort}" exceeds orchestrator policy maxEffort "${policy.maxEffort}".`,
    };
  }

  const perm: PermissionMode = request.permissionMode ?? 'read-only';
  if (!policy.allowedPermissionModes.includes(perm)) {
    return {
      allowed: false,
      reason: `Permission mode "${perm}" is not allowed by orchestrator policy (allowed: ${policy.allowedPermissionModes.join(', ')}).`,
    };
  }

  if (policy.onlyAllowPresets) {
    const matchesPreset = presets.some(
      (p) =>
        p.provider === request.provider &&
        p.model === request.model &&
        p.permissionMode === perm,
    );
    if (!matchesPreset) {
      return {
        allowed: false,
        reason: `Presets-only mode requires matching a saved preset's provider, model, and permissionMode.`,
      };
    }
  }

  const relevantBuckets = findRelevantBuckets(request.provider, request.model, quotas, models);

  if (policy.minRemainingQuotaPercent > 0) {
    for (const bucket of relevantBuckets) {
      const rem5 = bucket.window5h?.remainingPercent;
      const remW = bucket.windowWeekly?.remainingPercent;
      const minRem = Math.min(rem5 ?? 100, remW ?? 100);
      if (minRem < policy.minRemainingQuotaPercent) {
        return {
          allowed: false,
          reason: `Bucket "${bucket.label}" has ${minRem}% remaining, below policy floor of ${policy.minRemainingQuotaPercent}%.`,
        };
      }
    }
  }

  const reservePercent = policy.orchestratorReserveQuotaPercent ?? 0;
  if (reservePercent > 0 && orchestratorTarget && orchestratorTarget.provider === request.provider) {
    const orchBucketIds = orchestratorTarget.model
      ? new Set(
          findRelevantBuckets(
            orchestratorTarget.provider,
            orchestratorTarget.model,
            quotas,
            models,
          ).map((b) => b.id),
        )
      : undefined;

    const sharedWithOrchestrator = orchBucketIds
      ? relevantBuckets.filter((b) => orchBucketIds.has(b.id))
      : relevantBuckets;

    for (const bucket of sharedWithOrchestrator) {
      const rem5 = bucket.window5h?.remainingPercent;
      const remW = bucket.windowWeekly?.remainingPercent;
      const minRem = Math.min(rem5 ?? 100, remW ?? 100);
      if (minRem <= reservePercent) {
        return {
          allowed: false,
          reason: `Bucket "${bucket.label}" has ${minRem}% remaining, reserved for the Orchestrator (reserve: ${reservePercent}%) so it can persist state before exhaustion.`,
        };
      }
    }
  }

  const enforcedWorkspaceMode =
    policy.requireWorktreeForWrites && perm !== 'read-only'
      ? 'worktree'
      : (request.workspaceMode ?? 'shared');

  return { allowed: true, enforcedWorkspaceMode };
}
