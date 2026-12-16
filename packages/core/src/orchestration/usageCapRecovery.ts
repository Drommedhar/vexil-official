import {
  evaluateSpawnAgainstPolicy,
  isEffortAllowedByPolicy,
  isModelAllowedByPolicy,
  resolveValidEffort,
  type EffortLevel,
  type ModelDescriptor,
  type OrchestratorPolicy,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type SubagentPreset,
  type UsageCapPolicy,
} from '@drommedhar/shared';

const RATE_LIMIT_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage[\s_-]?limit/i,
  /quota[\s_-]?(exceeded|exhausted|reached|limit)/i,
  /too many requests/i,
  /\b429\b/,
  /5[\s-]?hour limit/i,
  /weekly limit/i,
  /hit your limit/i,
  /limit reached/i,
];

export function isRateLimitErrorMessage(message: string | undefined): boolean {
  if (!message) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(message));
}

export function findEarliestResetIso(
  snapshot: ProviderQuotaSnapshot | undefined,
  modelId: string,
  models: readonly ModelDescriptor[],
): string | undefined {
  if (!snapshot) return undefined;
  const modelDesc = models.find((m) => m.provider === snapshot.provider && m.id === modelId);
  const relevant = snapshot.buckets.filter(
    (b) =>
      b.status === 'exhausted' &&
      (b.id === modelDesc?.bucketId ||
        b.matchedModelIds === '*' ||
        (Array.isArray(b.matchedModelIds) && b.matchedModelIds.includes(modelId))),
  );
  const candidates = (relevant.length > 0 ? relevant : snapshot.buckets)
    .flatMap((b) => [b.window5h?.resetsAt, b.windowWeekly?.resetsAt])
    .filter((iso): iso is string => Boolean(iso))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return candidates[0];
}

function scoreBucketHeadroom(
  model: ModelDescriptor,
  quotas: Record<ProviderId, ProviderQuotaSnapshot>,
): number {
  const snap = quotas[model.provider];
  if (!snap) return 0;
  const bucket =
    snap.buckets.find((b) => b.id === model.bucketId) ??
    snap.buckets.find((b) => b.matchedModelIds === '*');
  if (!bucket) return 50;
  return Math.min(bucket.window5h?.remainingPercent ?? 100, bucket.windowWeekly?.remainingPercent ?? 100);
}

export function pickFallbackModel(params: {
  failedProvider: ProviderId;
  failedModel: string;
  requestedEffort: EffortLevel;
  capPolicy: UsageCapPolicy;
  orchestratorPolicy: OrchestratorPolicy;
  enforcePolicy: boolean;
  presets: readonly SubagentPreset[];
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  models: readonly ModelDescriptor[];
  orchestratorTarget?: { provider: ProviderId; model?: string };
}): { model: ModelDescriptor; effort: EffortLevel } | undefined {
  const {
    failedProvider,
    failedModel,
    requestedEffort,
    capPolicy,
    orchestratorPolicy,
    enforcePolicy,
    presets,
    quotas,
    models,
    orchestratorTarget,
  } = params;

  const isEligible = (m: ModelDescriptor): boolean => {
    if (m.provider === failedProvider && m.id === failedModel) return false;
    if (!m.isAvailable || m.isHidden) return false;
    const snap = quotas[m.provider];
    if (
      !snap ||
      (snap.availability !== 'available' && snap.availability !== 'partially_available')
    ) {
      return false;
    }
    if (enforcePolicy) {
      const check = isModelAllowedByPolicy(orchestratorPolicy, m.provider, m.id, presets);
      if (!check.allowed) return false;
      const quotaCheck = evaluateSpawnAgainstPolicy({
        policy: orchestratorPolicy,
        presets,
        quotas,
        models,
        activeSubagentCount: 0,
        orchestratorTarget,
        request: {
          provider: m.provider,
          model: m.id,
          effort: 'default',
          permissionMode: orchestratorPolicy.allowedPermissionModes[0] ?? 'read-only',
          workspaceMode: 'shared',
        },
      });
      if (!quotaCheck.allowed) return false;
    }
    return true;
  };

  const resolveEffortFor = (m: ModelDescriptor): EffortLevel => {
    const resolved = resolveValidEffort(m, requestedEffort);
    if (enforcePolicy && !isEffortAllowedByPolicy(resolved, orchestratorPolicy.maxEffort)) {
      return resolveValidEffort(m, orchestratorPolicy.maxEffort);
    }
    return resolved;
  };

  // 1. Honor explicit user-configured fallback priority order first.
  for (const pref of capPolicy.fallbackOrder) {
    const candidate = models.find((m) => m.provider === pref.provider && m.id === pref.model);
    if (candidate && isEligible(candidate)) {
      return { model: candidate, effort: resolveEffortFor(candidate) };
    }
  }

  // 2. Automatically prefer another provider first, then non-exhausted split bucket on same provider.
  const eligible = models.filter(isEligible);
  if (eligible.length === 0) return undefined;

  eligible.sort((a, b) => {
    const aLocal = a.provider === 'lmstudio' ? 1 : 0;
    const bLocal = b.provider === 'lmstudio' ? 1 : 0;
    if (aLocal !== bLocal) return aLocal - bLocal;

    const aOther = a.provider !== failedProvider ? 1 : 0;
    const bOther = b.provider !== failedProvider ? 1 : 0;
    if (aOther !== bOther) return bOther - aOther;

    const aHeadroom = scoreBucketHeadroom(a, quotas);
    const bHeadroom = scoreBucketHeadroom(b, quotas);
    if (Math.abs(aHeadroom - bHeadroom) > 10) return bHeadroom - aHeadroom;

    const aDef = a.isDefault ? 1 : 0;
    const bDef = b.isDefault ? 1 : 0;
    return bDef - aDef;
  });

  const best = eligible[0]!;
  return { model: best, effort: resolveEffortFor(best) };
}

export function extractLatestStepLine(text: string, maxLen = 115): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((l) =>
      l
        .trim()
        .replace(/^#+\s*/, '')
        .replace(/^[-*+]\s*/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim(),
    )
    .filter((l) => l.length > 2 && !l.startsWith('```') && !/^---+$/.test(l));

  const last = lines[lines.length - 1];
  if (!last) return undefined;
  return last.length > maxLen ? `${last.slice(0, maxLen - 1)}…` : last;
}
