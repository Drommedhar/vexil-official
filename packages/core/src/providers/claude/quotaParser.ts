import {
  formatDurationUntil,
  type BucketStatus,
  type EffortLevel,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaSource,
  type QuotaWindow,
} from '@drommedhar/shared';

export interface ClaudeAuthStatusRaw {
  loggedIn?: boolean;
  authMethod?: string;
  email?: string;
  subscriptionType?: string;
  planTier?: string;
  loginExpiresAt?: string;
}

export interface ClaudeControlModelRaw {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  overflow?: boolean;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  supportsThinkingOff?: boolean;
}

export interface ClaudeControlInitializeResponseRaw {
  models?: ClaudeControlModelRaw[];
  account?: {
    email?: string;
    organization?: string;
    subscriptionType?: string;
    apiProvider?: string;
  };
  claude_code_version?: string;
}

export interface ClaudeGetUsageLimitEntryRaw {
  kind?: string;
  group?: string;
  percent?: number;
  percent_precise?: number;
  severity?: string;
  resets_at?: string | null;
  scope?: {
    model?: { id?: string | null; display_name?: string | null } | null;
    surface?: string | null;
  } | null;
}

export interface ClaudeGetUsageResponseRaw {
  subscription_type?: string;
  rate_limits_available?: boolean;
  rate_limits?: {
    five_hour?: ClaudeRateLimitWindowRaw | null;
    seven_day?: ClaudeRateLimitWindowRaw | null;
    seven_day_opus?: ClaudeRateLimitWindowRaw | null;
    seven_day_sonnet?: ClaudeRateLimitWindowRaw | null;
    limits?: ClaudeGetUsageLimitEntryRaw[];
    model_scoped?: Array<{
      id?: string | null;
      display_name?: string | null;
      utilization?: number;
      utilization_precise?: number;
      resets_at?: string | null;
    }>;
    [key: string]: unknown;
  };
}

export interface ClaudeRateLimitWindowRaw {
  used_percentage?: number;
  utilization?: number;
  utilization_precise?: number;
  resets_at?: number | string | null;
  resetsAt?: number | string | null;
  locked_reason?: string | null;
}

export interface ClaudeRateLimitEventRaw {
  type?: string;
  rate_limit_info?: {
    status?: 'allowed' | 'allowed_warning' | 'rejected' | string;
    resetsAt?: number | string;
    rateLimitType?: string;
    utilization?: number;
  };
}

export const DEFAULT_CLAUDE_MODELS: ModelDescriptor[] = [
  {
    provider: 'claude',
    id: 'opus',
    displayName: 'Opus',
    description: 'Complex reasoning & architecture',
    supportedEfforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    isDefault: true,
    isAvailable: true,
  },
  {
    provider: 'claude',
    id: 'fable',
    displayName: 'Fable',
    description: 'Toughest long-running tasks',
    supportedEfforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    isAvailable: true,
  },
  {
    provider: 'claude',
    id: 'sonnet',
    displayName: 'Sonnet',
    description: 'Fast everyday coding agent',
    supportedEfforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
    isAvailable: true,
  },
  {
    provider: 'claude',
    id: 'haiku',
    displayName: 'Haiku',
    description: 'Fastest for quick answers',
    supportedEfforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'low',
    isAvailable: true,
  },
];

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

export function parseClaudeControlModels(rawModels: readonly ClaudeControlModelRaw[]): ModelDescriptor[] {
  const defaultResolved = rawModels.find((m) => m.value === 'default')?.resolvedModel;
  const out: ModelDescriptor[] = [];
  const seen = new Set<string>();

  for (const m of rawModels) {
    if (!m.value || m.value === 'default') continue;
    if (seen.has(m.value)) continue;
    seen.add(m.value);

    const efforts: EffortLevel[] = ['default'];
    if (m.supportsThinkingOff) {
      efforts.push('none');
    }
    if (m.supportsEffort !== false && Array.isArray(m.supportedEffortLevels)) {
      for (const rawEff of m.supportedEffortLevels) {
        const lower = rawEff.toLowerCase() as EffortLevel;
        if (VALID_EFFORTS.has(lower) && !efforts.includes(lower)) {
          efforts.push(lower);
        }
      }
    }

    const defaultEffort: EffortLevel = efforts.includes('high')
      ? 'high'
      : efforts.includes('medium')
        ? 'medium'
        : 'default';

    const displayName = m.displayName?.trim() || m.value;
    const isDefault =
      (defaultResolved && m.resolvedModel === defaultResolved && !m.overflow) ||
      out.length === 0;

    out.push({
      provider: 'claude',
      id: m.value,
      displayName: m.overflow ? `${displayName} (legacy/extra)` : displayName,
      description: m.description || undefined,
      supportedEfforts: efforts,
      defaultEffort,
      resolvedModelId: m.resolvedModel,
      isDefault,
      isHidden: false,
      isAvailable: true,
    });
  }

  return out.length > 0 ? out : [...DEFAULT_CLAUDE_MODELS];
}

export function parseClaudeAuthStatus(stdout: string): ClaudeAuthStatusRaw | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as ClaudeAuthStatusRaw;
  } catch {
    return undefined;
  }
}

export function formatClaudePlanLabel(
  auth: ClaudeAuthStatusRaw | undefined,
  controlSubType?: string,
): string {
  if (controlSubType && controlSubType.trim().length > 0) {
    return controlSubType.trim();
  }
  if (!auth) return 'Claude Code';
  const tier = auth.planTier || auth.subscriptionType;
  if (!tier) return 'Claude Code';
  return `Claude ${tier.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`;
}

function normalizeResetIso(raw: number | string | null | undefined): string | undefined {
  if (typeof raw === 'number' && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (!Number.isNaN(asNum) && asNum > 0) {
      const ms = asNum > 1e12 ? asNum : asNum * 1000;
      return new Date(ms).toISOString();
    }
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return undefined;
}

function normalizeUsedPercent(raw: ClaudeRateLimitWindowRaw): number | undefined {
  if (typeof raw.utilization_precise === 'number' && !Number.isNaN(raw.utilization_precise)) {
    const pct = raw.utilization_precise <= 1 && raw.utilization_precise > 0 && (raw.utilization ?? 0) <= 1
      ? raw.utilization_precise * 100
      : raw.utilization_precise;
    return Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
  }
  if (typeof raw.used_percentage === 'number' && !Number.isNaN(raw.used_percentage)) {
    return Math.max(0, Math.min(100, Math.round(raw.used_percentage * 100) / 100));
  }
  if (typeof raw.utilization === 'number' && !Number.isNaN(raw.utilization)) {
    const pct = raw.utilization <= 1 && raw.utilization > 0 ? raw.utilization * 100 : raw.utilization;
    return Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
  }
  return undefined;
}

function toWindow(raw: ClaudeRateLimitWindowRaw | null | undefined, windowMins: number): QuotaWindow | undefined {
  if (!raw) return undefined;
  const usedPercent = normalizeUsedPercent(raw);
  if (usedPercent === undefined) return undefined;
  return {
    usedPercent,
    remainingPercent: Math.round((100 - usedPercent) * 100) / 100,
    resetsAt: normalizeResetIso(raw.resets_at ?? raw.resetsAt),
    windowMins,
  };
}

function computeBucketStatus(
  window5h: QuotaWindow | undefined,
  windowWeekly: QuotaWindow | undefined,
  rejectedStatus?: boolean,
  lockedReason?: string | null,
): { status: BucketStatus; reason?: string } {
  if (lockedReason) {
    return { status: 'exhausted', reason: lockedReason };
  }
  if (rejectedStatus) {
    const reset = formatDurationUntil(window5h?.resetsAt ?? windowWeekly?.resetsAt);
    return {
      status: 'exhausted',
      reason: reset ? `Rate limited — resets in ${reset}` : 'Rate limited',
    };
  }
  if (window5h && window5h.remainingPercent <= 0) {
    const reset = formatDurationUntil(window5h.resetsAt);
    return {
      status: 'exhausted',
      reason: reset ? `5h limit reached — resets in ${reset}` : '5h limit reached',
    };
  }
  if (windowWeekly && windowWeekly.remainingPercent <= 0) {
    const reset = formatDurationUntil(windowWeekly.resetsAt);
    return {
      status: 'exhausted',
      reason: reset ? `Weekly limit reached — resets in ${reset}` : 'Weekly limit reached',
    };
  }
  const minRem = Math.min(window5h?.remainingPercent ?? 100, windowWeekly?.remainingPercent ?? 100);
  if (minRem <= 15) return { status: 'warning' };
  if (!window5h && !windowWeekly) return { status: 'unknown' };
  return { status: 'ok' };
}

function matchModelsForFamily(family: string, models: readonly ModelDescriptor[]): string[] {
  const lower = family.toLowerCase();
  const matched = models
    .filter(
      (m) =>
        m.id.toLowerCase().includes(lower) ||
        m.displayName.toLowerCase().includes(lower) ||
        (m.resolvedModelId?.toLowerCase().includes(lower) ?? false),
    )
    .map((m) => m.id);
  return matched.length > 0 ? matched : [lower];
}

const SCOPED_KEY_RE = /^(five_hour|seven_day)_([a-z0-9_-]+)$/i;

/**
 * Parses live zero-token response from Claude Code's `control_request` `get_usage`.
 * Automatically captures 5h, 7d, AND any `model_scoped` / `weekly_scoped` splits (e.g. Fable).
 */
export function parseClaudeGetUsageResponse(
  raw: ClaudeGetUsageResponseRaw,
  models: readonly ModelDescriptor[],
  meta: {
    auth?: ClaudeAuthStatusRaw;
    controlSubType?: string;
    cliPath?: string;
    cliVersion?: string;
    fetchedAt?: string;
  } = {},
): ProviderQuotaSnapshot {
  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();
  const rl = raw.rate_limits;
  if (!rl) {
    return buildClaudeSnapshotFromBuckets(
      [
        {
          id: 'claude-shared',
          label: 'Claude',
          provider: 'claude',
          scope: 'shared',
          matchedModelIds: '*',
          status: 'unknown',
        },
      ],
      { ...meta, source: 'live', isStale: false },
      fetchedAt,
    );
  }

  const window5h = toWindow(rl.five_hour, 300);
  const windowWeekly = toWindow(rl.seven_day, 10080);

  const scopedMap = new Map<
    string,
    { displayName: string; window5h?: QuotaWindow; windowWeekly?: QuotaWindow }
  >();

  // 1. Model-scoped array (e.g. Fable weekly limit)
  for (const item of rl.model_scoped ?? []) {
    const name = item.display_name?.trim() || item.id?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const win = toWindow(
      {
        utilization: item.utilization,
        utilization_precise: item.utilization_precise,
        resets_at: item.resets_at,
      },
      10080,
    );
    if (win) {
      scopedMap.set(key, { displayName: name, windowWeekly: win });
    }
  }

  // 2. Also inspect `limits[]` for any weekly_scoped or session_scoped model entries not already seen
  for (const entry of rl.limits ?? []) {
    const modelName = entry.scope?.model?.display_name?.trim() || entry.scope?.model?.id?.trim();
    if (!modelName) continue;
    const key = modelName.toLowerCase();
    const existing = scopedMap.get(key) ?? { displayName: modelName };
    const used =
      typeof entry.percent_precise === 'number'
        ? entry.percent_precise
        : typeof entry.percent === 'number'
          ? entry.percent
          : undefined;
    if (used === undefined) continue;
    const rounded = Math.max(0, Math.min(100, Math.round(used * 100) / 100));
    const win: QuotaWindow = {
      usedPercent: rounded,
      remainingPercent: Math.round((100 - rounded) * 100) / 100,
      resetsAt: normalizeResetIso(entry.resets_at),
      windowMins: entry.group === 'session' ? 300 : 10080,
    };
    if (entry.group === 'session' && !existing.window5h) {
      existing.window5h = win;
    } else if (!existing.windowWeekly) {
      existing.windowWeekly = win;
    }
    scopedMap.set(key, existing);
  }

  // 3. Also inspect explicit seven_day_<family> fields if populated (e.g. seven_day_opus, seven_day_sonnet)
  for (const [k, v] of Object.entries(rl)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const match = SCOPED_KEY_RE.exec(k);
    if (!match || !match[1] || !match[2]) continue;
    const family = match[2].toLowerCase();
    if (family === 'oauth_apps' || family === 'cowork' || family === 'omelette') continue;
    const win = toWindow(v as ClaudeRateLimitWindowRaw, match[1] === 'five_hour' ? 300 : 10080);
    if (!win) continue;
    const existing = scopedMap.get(family) ?? {
      displayName: family.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    };
    if (match[1] === 'five_hour') existing.window5h = win;
    else existing.windowWeekly = win;
    scopedMap.set(family, existing);
  }

  const buckets: QuotaBucket[] = [];
  const sharedStatus = computeBucketStatus(
    window5h,
    windowWeekly,
    false,
    rl.five_hour?.locked_reason ?? rl.seven_day?.locked_reason,
  );
  buckets.push({
    id: 'claude-shared',
    label: scopedMap.size > 0 ? 'Claude (All Models)' : 'Claude',
    provider: 'claude',
    scope: 'shared',
    matchedModelIds: '*',
    window5h,
    windowWeekly,
    status: sharedStatus.status,
    unavailableReason: sharedStatus.reason,
  });

  for (const [key, entry] of scopedMap.entries()) {
    const status = computeBucketStatus(entry.window5h, entry.windowWeekly);
    buckets.push({
      id: `claude-${key.replace(/[^a-z0-9]+/g, '-')}`,
      label: `Claude ${entry.displayName}`,
      provider: 'claude',
      scope: 'model_group',
      matchedModelIds: matchModelsForFamily(key, models),
      modelHints: [entry.displayName],
      window5h: entry.window5h,
      windowWeekly: entry.windowWeekly,
      status: status.status,
      unavailableReason: status.reason,
    });
  }

  return buildClaudeSnapshotFromBuckets(
    buckets,
    { ...meta, source: 'live', isStale: false },
    fetchedAt,
  );
}

/**
 * Dynamically parses Claude Code's `rate_limits` object (from statusLine or cached snapshots).
 * Automatically detects shared windows (`five_hour`, `seven_day`) AND any model-specific split
 * buckets (`seven_day_opus`, `seven_day_sonnet`, `five_hour_opus`, etc.).
 */
export function parseClaudeRateLimitsObject(
  rateLimits: Record<string, unknown>,
  models: readonly ModelDescriptor[],
  meta: {
    auth?: ClaudeAuthStatusRaw;
    controlSubType?: string;
    cliPath?: string;
    cliVersion?: string;
    fetchedAt?: string;
    source?: QuotaSource;
    isStale?: boolean;
  } = {},
): ProviderQuotaSnapshot {
  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();
  const shared: { window5h?: QuotaWindow; windowWeekly?: QuotaWindow } = {};
  const perFamily = new Map<string, { window5h?: QuotaWindow; windowWeekly?: QuotaWindow }>();

  for (const [key, value] of Object.entries(rateLimits)) {
    if (!value || typeof value !== 'object') continue;
    const rawWin = value as ClaudeRateLimitWindowRaw;

    if (key === 'five_hour') {
      shared.window5h = toWindow(rawWin, 300);
      continue;
    }
    if (key === 'seven_day') {
      shared.windowWeekly = toWindow(rawWin, 10080);
      continue;
    }

    const match = SCOPED_KEY_RE.exec(key);
    if (match && match[1] && match[2]) {
      const period = match[1].toLowerCase();
      const family = match[2].toLowerCase();
      if (family === 'oauth_apps' || family === 'cowork' || family === 'omelette') continue;
      const entry = perFamily.get(family) ?? {};
      if (period === 'five_hour') {
        entry.window5h = toWindow(rawWin, 300);
      } else {
        entry.windowWeekly = toWindow(rawWin, 10080);
      }
      perFamily.set(family, entry);
    }
  }

  const buckets: QuotaBucket[] = [];

  if (shared.window5h || shared.windowWeekly || perFamily.size === 0) {
    const { status, reason } = computeBucketStatus(shared.window5h, shared.windowWeekly);
    buckets.push({
      id: 'claude-shared',
      label: perFamily.size > 0 ? 'Claude (All Models)' : 'Claude',
      provider: 'claude',
      scope: 'shared',
      matchedModelIds: '*',
      window5h: shared.window5h,
      windowWeekly: shared.windowWeekly,
      status,
      unavailableReason: reason,
    });
  }

  for (const [family, windows] of perFamily.entries()) {
    const { status, reason } = computeBucketStatus(windows.window5h, windows.windowWeekly);
    const label = `Claude ${family.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`;
    buckets.push({
      id: `claude-${family}`,
      label,
      provider: 'claude',
      scope: 'model_group',
      matchedModelIds: matchModelsForFamily(family, models),
      modelHints: [family],
      window5h: windows.window5h,
      windowWeekly: windows.windowWeekly,
      status,
      unavailableReason: reason,
    });
  }

  return buildClaudeSnapshotFromBuckets(buckets, meta, fetchedAt);
}

/**
 * Merges a live `rate_limit_event` frame from Claude's `stream-json` stdout into an existing
 * snapshot so 5h, 7d, and per-model limits stay live mid-session.
 */
export function mergeClaudeRateLimitEvent(
  current: ProviderQuotaSnapshot,
  event: ClaudeRateLimitEventRaw,
  models: readonly ModelDescriptor[],
): ProviderQuotaSnapshot {
  const info = event.rate_limit_info;
  if (!info) return current;

  const rateLimitType = (info.rateLimitType ?? 'five_hour').toLowerCase();
  const isRejected = info.status === 'rejected';
  const resetsAt = normalizeResetIso(info.resetsAt);

  let usedPercent: number | undefined;
  if (typeof info.utilization === 'number' && !Number.isNaN(info.utilization)) {
    const pct = info.utilization <= 1 ? info.utilization * 100 : info.utilization;
    usedPercent = Math.max(0, Math.min(100, Math.round(pct * 100) / 100));
  } else if (isRejected) {
    usedPercent = 100;
  }

  const buckets = current.buckets.map((b) => ({ ...b }));
  const scopedMatch = SCOPED_KEY_RE.exec(rateLimitType);

  let targetBucketId = 'claude-shared';
  let isFiveHour = rateLimitType.startsWith('five_hour');
  let family: string | undefined;

  if (scopedMatch && scopedMatch[1] && scopedMatch[2]) {
    isFiveHour = scopedMatch[1].toLowerCase() === 'five_hour';
    family = scopedMatch[2].toLowerCase();
    targetBucketId = `claude-${family}`;
  }

  let target = buckets.find((b) => b.id === targetBucketId);
  if (!target) {
    target = {
      id: targetBucketId,
      label: family
        ? `Claude ${family.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`
        : 'Claude',
      provider: 'claude',
      scope: family ? 'model_group' : 'shared',
      matchedModelIds: family ? matchModelsForFamily(family, models) : '*',
      modelHints: family ? [family] : undefined,
      status: 'unknown',
    };
    buckets.push(target);
  }

  if (usedPercent !== undefined) {
    const updatedWindow: QuotaWindow = {
      usedPercent,
      remainingPercent: Math.round((100 - usedPercent) * 100) / 100,
      resetsAt,
      windowMins: isFiveHour ? 300 : 10080,
    };
    if (isFiveHour) {
      target.window5h = updatedWindow;
    } else {
      target.windowWeekly = updatedWindow;
    }
  }

  const { status, reason } = computeBucketStatus(target.window5h, target.windowWeekly, isRejected);
  target.status = status;
  target.unavailableReason = reason;

  return buildClaudeSnapshotFromBuckets(
    buckets,
    {
      cliPath: current.cliPath,
      cliVersion: current.cliVersion,
      source: 'passive_stream',
      isStale: false,
    },
    new Date().toISOString(),
    current.planLabel,
    current.accountLabel,
  );
}

function buildClaudeSnapshotFromBuckets(
  buckets: QuotaBucket[],
  meta: {
    auth?: ClaudeAuthStatusRaw;
    controlSubType?: string;
    cliPath?: string;
    cliVersion?: string;
    source?: QuotaSource;
    isStale?: boolean;
  },
  fetchedAt: string,
  fallbackPlan?: string,
  fallbackAccount?: string,
): ProviderQuotaSnapshot {
  const sharedBucket = buckets.find((b) => b.scope === 'shared');
  const modelBuckets = buckets.filter((b) => b.scope !== 'shared');
  const exhaustedModels = modelBuckets.filter((b) => b.status === 'exhausted');

  let availability: ProviderQuotaSnapshot['availability'] = 'available';
  let unavailableReason: string | undefined;

  if (sharedBucket?.status === 'exhausted') {
    availability = 'rate_limited';
    unavailableReason = sharedBucket.unavailableReason ?? 'Claude quota exhausted';
  } else if (!sharedBucket && modelBuckets.length > 0 && exhaustedModels.length === modelBuckets.length) {
    availability = 'rate_limited';
    unavailableReason = exhaustedModels
      .map((b) => `${b.label}: ${b.unavailableReason ?? 'exhausted'}`)
      .join('; ');
  } else if (exhaustedModels.length > 0) {
    availability = 'partially_available';
    unavailableReason = exhaustedModels
      .map((b) => `${b.label} unavailable (${b.unavailableReason ?? 'exhausted'})`)
      .join('; ');
  }

  return {
    provider: 'claude',
    availability,
    unavailableReason,
    planLabel:
      meta.controlSubType || meta.auth
        ? formatClaudePlanLabel(meta.auth, meta.controlSubType)
        : (fallbackPlan ?? 'Claude Code'),
    accountLabel: meta.auth?.email ?? fallbackAccount,
    cliPath: meta.cliPath,
    cliVersion: meta.cliVersion,
    buckets,
    fetchedAt,
    source: meta.source ?? 'live',
    isStale: meta.isStale ?? false,
  };
}

export function normalizeClaudeEffort(effort: EffortLevel): string | undefined {
  if (effort === 'default' || effort === 'none') return undefined;
  if (effort === 'ultra') return 'max';
  return effort;
}
