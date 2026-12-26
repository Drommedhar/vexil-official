import {
  formatDurationUntil,
  type BucketStatus,
  type EffortLevel,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaWindow,
} from '@drommedhar/shared';

export interface CodexRateLimitWindowRaw {
  usedPercent: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

export interface CodexRateLimitSnapshotRaw {
  limitId?: string | null;
  limitName?: string | null;
  normalModelSlug?: string | null;
  planType?: string | null;
  primary?: CodexRateLimitWindowRaw | null;
  secondary?: CodexRateLimitWindowRaw | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}

export interface CodexGetAccountRateLimitsResponseRaw {
  accountId?: string | null;
  ordinaryUsageAllowed?: boolean | null;
  rateLimits: CodexRateLimitSnapshotRaw;
  rateLimitsByLimitId?: Record<string, CodexRateLimitSnapshotRaw> | null;
}

export interface CodexModelRaw {
  id: string;
  model: string;
  displayName: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
}

export interface CodexModelListResponseRaw {
  data: CodexModelRaw[];
  nextCursor?: string | null;
}

const VALID_EFFORTS = new Set<EffortLevel>([
  'default',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function normalizeCodexEffort(raw: string | undefined): EffortLevel {
  const lower = (raw ?? '').toLowerCase();
  if (lower === 'minimal') return 'low';
  if (VALID_EFFORTS.has(lower as EffortLevel)) {
    return lower as EffortLevel;
  }
  return 'medium';
}

export function parseCodexModels(
  response: CodexModelListResponseRaw,
  options: { includeHidden?: boolean } = {},
): ModelDescriptor[] {
  const includeHidden = options.includeHidden ?? false;
  return response.data
    .filter((m) => includeHidden || !m.hidden)
    .map((m) => {
      const efforts = (m.supportedReasoningEfforts ?? [])
        .map((opt) => normalizeCodexEffort(opt.reasoningEffort))
        .filter((eff, idx, arr) => arr.indexOf(eff) === idx);
      const defaultEffort = normalizeCodexEffort(m.defaultReasoningEffort);
      if (!efforts.includes(defaultEffort)) {
        efforts.push(defaultEffort);
      }

      return {
        provider: 'codex' as const,
        id: m.model || m.id,
        displayName: m.hidden
          ? `${m.displayName || m.model || m.id} (hidden)`
          : m.displayName || m.model || m.id,
        description: m.description,
        supportedEfforts: efforts.length > 0 ? efforts : ['default', 'low', 'medium', 'high'],
        defaultEffort,
        isDefault: m.isDefault,
        isHidden: Boolean(m.hidden),
        isAvailable: true,
      };
    });
}

function toQuotaWindow(raw: CodexRateLimitWindowRaw | null | undefined, fallbackMins: number): QuotaWindow | undefined {
  if (!raw || typeof raw.usedPercent !== 'number') return undefined;
  const usedPercent = Math.max(0, Math.min(100, Math.round(raw.usedPercent * 100) / 100));
  const remainingPercent = Math.round((100 - usedPercent) * 100) / 100;
  const resetsAt =
    typeof raw.resetsAt === 'number' && raw.resetsAt > 0
      ? new Date(raw.resetsAt * 1000).toISOString()
      : undefined;

  return {
    usedPercent,
    remainingPercent,
    resetsAt,
    windowMins: raw.windowDurationMins ?? fallbackMins,
  };
}

function classifyCodexWindows(snap: CodexRateLimitSnapshotRaw): {
  window5h?: QuotaWindow;
  windowWeekly?: QuotaWindow;
} {
  const candidates = [
    { raw: snap.primary, fallbackMins: 300 },
    { raw: snap.secondary, fallbackMins: 10080 },
  ];

  let window5h: QuotaWindow | undefined;
  let windowWeekly: QuotaWindow | undefined;

  for (const { raw, fallbackMins } of candidates) {
    if (!raw) continue;
    const mins = raw.windowDurationMins ?? fallbackMins;
    const win = toQuotaWindow(raw, mins);
    if (!win) continue;

    if (mins <= 720 && !window5h) {
      window5h = win;
    } else if (mins > 720 && !windowWeekly) {
      windowWeekly = win;
    } else if (!window5h) {
      window5h = win;
    } else if (!windowWeekly) {
      windowWeekly = win;
    }
  }

  return { window5h, windowWeekly };
}

function formatPlanLabel(planType: string | null | undefined): string | undefined {
  if (!planType || planType === 'unknown') return 'ChatGPT Codex';
  return `ChatGPT ${planType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`;
}

export function parseCodexRateLimits(
  response: CodexGetAccountRateLimitsResponseRaw,
  models: readonly ModelDescriptor[],
  meta: { cliPath?: string; cliVersion?: string; accountLabel?: string; fetchedAt?: string } = {},
): ProviderQuotaSnapshot {
  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();

  const rawMap = response.rateLimitsByLimitId;
  const entries: Array<[string, CodexRateLimitSnapshotRaw]> =
    rawMap && Object.keys(rawMap).length > 0
      ? Object.entries(rawMap)
      : [[response.rateLimits.limitId || 'codex', response.rateLimits]];

  const isMultiBucket = entries.length > 1;
  let detectedPlan: string | undefined;

  const buckets: QuotaBucket[] = entries.map(([key, snap]) => {
    if (!detectedPlan && snap.planType) {
      detectedPlan = formatPlanLabel(snap.planType);
    }

    const { window5h, windowWeekly } = classifyCodexWindows(snap);
    const label =
      snap.limitName?.trim() ||
      snap.normalModelSlug?.trim() ||
      (key === 'codex' ? 'Codex (All Models)' : key);

    let matchedModelIds: string[] | '*' = '*';
    if (isMultiBucket) {
      if (snap.normalModelSlug) {
        const slugLower = snap.normalModelSlug.toLowerCase();
        const exact = models
          .filter(
            (m) =>
              m.id.toLowerCase() === slugLower ||
              m.id.toLowerCase().includes(slugLower) ||
              m.displayName.toLowerCase().includes(slugLower),
          )
          .map((m) => m.id);
        matchedModelIds = exact.length > 0 ? exact : [snap.normalModelSlug];
      } else if (key.toLowerCase() === 'codex') {
        matchedModelIds = '*';
      } else {
        const keyLower = key.toLowerCase();
        matchedModelIds = models
          .filter(
            (m) =>
              m.id.toLowerCase().includes(keyLower) ||
              m.displayName.toLowerCase().includes(keyLower),
          )
          .map((m) => m.id);
      }
    }

    let status: BucketStatus = 'ok';
    let unavailableReason: string | undefined;

    if (snap.spendControlReached) {
      status = 'exhausted';
      unavailableReason = 'Spend control limit reached';
    } else if (snap.rateLimitReachedType) {
      status = 'exhausted';
      const nextReset = formatDurationUntil(window5h?.resetsAt ?? windowWeekly?.resetsAt);
      unavailableReason = nextReset
        ? `${snap.rateLimitReachedType.replace(/_/g, ' ')} — resets in ${nextReset}`
        : snap.rateLimitReachedType.replace(/_/g, ' ');
    } else if (window5h && window5h.remainingPercent <= 0) {
      status = 'exhausted';
      const countdown = formatDurationUntil(window5h.resetsAt);
      unavailableReason = countdown ? `5h limit reached — resets in ${countdown}` : '5h limit reached';
    } else if (windowWeekly && windowWeekly.remainingPercent <= 0) {
      status = 'exhausted';
      const countdown = formatDurationUntil(windowWeekly.resetsAt);
      unavailableReason = countdown
        ? `Weekly limit reached — resets in ${countdown}`
        : 'Weekly limit reached';
    } else if (!window5h && !windowWeekly) {
      status = 'unknown';
    } else if (
      Math.min(window5h?.remainingPercent ?? 100, windowWeekly?.remainingPercent ?? 100) <= 15
    ) {
      status = 'warning';
    }

    return {
      id: `codex-${key}`,
      label,
      provider: 'codex',
      scope: isMultiBucket && matchedModelIds !== '*' ? 'model_group' : 'shared',
      matchedModelIds,
      modelHints: snap.normalModelSlug ? [snap.normalModelSlug] : undefined,
      window5h,
      windowWeekly,
      status,
      unavailableReason,
    };
  });

  const exhausted = buckets.filter((b) => b.status === 'exhausted');
  let availability: ProviderQuotaSnapshot['availability'] = 'available';
  let unavailableReason: string | undefined;

  if (response.ordinaryUsageAllowed === false) {
    availability = 'rate_limited';
    unavailableReason =
      exhausted[0]?.unavailableReason ?? 'Codex ordinary included usage currently unavailable';
  } else if (buckets.length > 0 && exhausted.length === buckets.length) {
    availability = 'rate_limited';
    unavailableReason = exhausted
      .map((b) => `${b.label}: ${b.unavailableReason ?? 'exhausted'}`)
      .join('; ');
  } else if (exhausted.length > 0) {
    availability = 'partially_available';
    unavailableReason = exhausted
      .map((b) => `${b.label} unavailable (${b.unavailableReason ?? 'exhausted'})`)
      .join('; ');
  }

  return {
    provider: 'codex',
    availability,
    unavailableReason,
    planLabel: detectedPlan ?? 'ChatGPT Codex',
    accountLabel: meta.accountLabel ?? response.accountId ?? undefined,
    cliPath: meta.cliPath,
    cliVersion: meta.cliVersion,
    buckets,
    fetchedAt,
    source: 'live',
    isStale: false,
  };
}
