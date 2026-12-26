import {
  formatDurationUntil,
  type BucketStatus,
  type EffortLevel,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaWindow,
} from '@drommedhar/shared';

interface AgyUsageBucketRaw {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface AgyUsageGroupRaw {
  name?: string;
  description?: string;
  buckets?: AgyUsageBucketRaw[];
}

interface AgyUsageJsonRaw {
  status?: string;
  command?: {
    name?: string;
    data?: {
      groups?: AgyUsageGroupRaw[];
    };
  };
}

export interface AgyModelCatalogEntry {
  descriptor: ModelDescriptor;
  /** Maps effort -> concrete agy CLI model ID when effort is encoded in the model ID suffix. */
  variantIdByEffort: Partial<Record<EffortLevel, string>>;
}

const EFFORT_SUFFIX_RE = /^(.*)-(none|low|medium|high|xhigh|max)$/i;
const DISPLAY_EFFORT_RE = /^(.*?)\s*\((None|Low|Medium|High|XHigh|Max)\)\s*$/i;
const EFFORT_ORDER: EffortLevel[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Antigravity orchestrator models (e.g. `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`,
 * `gemini-pro-orchestrator-argon`) do not accept `--effort` and reject the CLI flag if passed.
 */
export function isAgyNoEffortModel(modelId: string): boolean {
  return /orchestrator/i.test(modelId);
}

export function parseAgyModelsOutput(stdout: string): AgyModelCatalogEntry[] {
  const grouped = new Map<
    string,
    {
      baseId: string;
      displayName: string;
      variantIdByEffort: Partial<Record<EffortLevel, string>>;
      hasSuffixVariants: boolean;
    }
  >();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching ') || !line.includes('\t')) continue;

    const [idPart, namePart] = line.split('\t').map((s) => s.trim());
    if (!idPart || !namePart) continue;

    const idMatch = EFFORT_SUFFIX_RE.exec(idPart);
    if (idMatch && idMatch[1] && idMatch[2]) {
      const baseId = idMatch[1];
      const effort = idMatch[2].toLowerCase() as EffortLevel;
      const nameMatch = DISPLAY_EFFORT_RE.exec(namePart);
      const baseDisplay = nameMatch?.[1]?.trim() || namePart;

      const existing = grouped.get(baseId);
      if (existing) {
        existing.variantIdByEffort[effort] = idPart;
      } else {
        grouped.set(baseId, {
          baseId,
          displayName: baseDisplay,
          variantIdByEffort: { [effort]: idPart },
          hasSuffixVariants: true,
        });
      }
    } else {
      grouped.set(idPart, {
        baseId: idPart,
        displayName: namePart,
        variantIdByEffort: {},
        hasSuffixVariants: false,
      });
    }
  }

  const entries: AgyModelCatalogEntry[] = [];
  let isFirst = true;

  for (const item of grouped.values()) {
    const noEffort = isAgyNoEffortModel(item.baseId);
    const supportedEfforts: EffortLevel[] = noEffort
      ? ['default']
      : item.hasSuffixVariants
        ? EFFORT_ORDER.filter((eff) => item.variantIdByEffort[eff] !== undefined)
        : ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

    const defaultEffort: EffortLevel = noEffort
      ? 'default'
      : supportedEfforts.includes('high')
        ? 'high'
        : supportedEfforts.includes('medium')
          ? 'medium'
          : (supportedEfforts[0] ?? 'default');

    entries.push({
      descriptor: {
        provider: 'antigravity',
        id: item.baseId,
        displayName: item.displayName,
        supportedEfforts: supportedEfforts.length > 0 ? supportedEfforts : ['default'],
        defaultEffort,
        isDefault: isFirst,
        isAvailable: true,
      },
      variantIdByEffort: item.variantIdByEffort,
    });
    isFirst = false;
  }

  return entries;
}

export function resolveAgyConcreteModelId(
  catalog: readonly AgyModelCatalogEntry[],
  modelId: string,
  effort: EffortLevel,
): string {
  if (isAgyNoEffortModel(modelId)) return modelId;
  const entry = catalog.find((c) => c.descriptor.id === modelId);
  if (!entry) return modelId;
  const effectiveEffort = effort === 'default' ? entry.descriptor.defaultEffort : effort;
  return entry.variantIdByEffort[effectiveEffort] ?? modelId;
}

export function shouldPassAgyEffortFlag(
  catalog: readonly AgyModelCatalogEntry[],
  modelId: string,
  concreteModelId: string,
  effort: EffortLevel,
): boolean {
  if (effort === 'default') return false;
  if (isAgyNoEffortModel(modelId) || isAgyNoEffortModel(concreteModelId)) return false;
  const entry = catalog.find(
    (c) => c.descriptor.id === modelId || c.descriptor.id === concreteModelId,
  );
  if (entry && entry.descriptor.supportedEfforts.every((e) => e === 'default')) {
    return false;
  }
  return true;
}

function parseModelHints(description: string | undefined): string[] {
  if (!description) return [];
  const marker = 'Models within this group:';
  const idx = description.indexOf(marker);
  if (idx === -1) return [];
  return description
    .slice(idx + marker.length)
    .split(',')
    .map((part) => part.trim().replace(/\.$/, ''))
    .filter((part) => part.length > 0);
}

function toQuotaWindow(raw: AgyUsageBucketRaw, defaultWindowMins: number): QuotaWindow {
  const remainingFraction =
    typeof raw.remaining_fraction === 'number'
      ? Math.max(0, Math.min(1, raw.remaining_fraction))
      : 1;
  const remainingPercent = Math.round(remainingFraction * 10000) / 100;
  const usedPercent = Math.round((100 - remainingPercent) * 100) / 100;

  return {
    usedPercent,
    remainingPercent,
    resetsAt: raw.reset_time || undefined,
    windowMins: defaultWindowMins,
    description: raw.description,
  };
}

function evaluateBucketStatus(
  window5h: QuotaWindow | undefined,
  windowWeekly: QuotaWindow | undefined,
): { status: BucketStatus; reason?: string } {
  if (window5h && window5h.remainingPercent <= 0) {
    const countdown = formatDurationUntil(window5h.resetsAt);
    return {
      status: 'exhausted',
      reason: countdown ? `5h limit reached — resets in ${countdown}` : '5h limit reached',
    };
  }
  if (windowWeekly && windowWeekly.remainingPercent <= 0) {
    const countdown = formatDurationUntil(windowWeekly.resetsAt);
    return {
      status: 'exhausted',
      reason: countdown ? `Weekly limit reached — resets in ${countdown}` : 'Weekly limit reached',
    };
  }

  const lowestRemaining = Math.min(
    window5h?.remainingPercent ?? 100,
    windowWeekly?.remainingPercent ?? 100,
  );
  if (lowestRemaining <= 15) {
    return { status: 'warning' };
  }
  if (!window5h && !windowWeekly) {
    return { status: 'unknown' };
  }
  return { status: 'ok' };
}

function matchModelsForHints(
  hints: readonly string[],
  models: readonly ModelDescriptor[],
): string[] {
  if (hints.length === 0) return [];
  const normalizedHints = hints.map((h) => h.toLowerCase());
  const matched: string[] = [];

  for (const model of models) {
    const displayLower = model.displayName.toLowerCase();
    const idLower = model.id.toLowerCase();
    const isHit = normalizedHints.some(
      (hint) =>
        displayLower === hint ||
        displayLower.includes(hint) ||
        hint.includes(displayLower) ||
        idLower.includes(hint.replace(/\s+/g, '-')),
    );
    if (isHit) {
      matched.push(model.id);
    }
  }
  return matched;
}

export function parseAgyUsageJson(
  stdout: string,
  models: readonly ModelDescriptor[],
  meta: { cliPath?: string; cliVersion?: string; fetchedAt?: string } = {},
): ProviderQuotaSnapshot {
  const fetchedAt = meta.fetchedAt ?? new Date().toISOString();
  const trimmed = stdout.trim();
  const parsed = JSON.parse(trimmed) as AgyUsageJsonRaw;
  const groups = parsed.command?.data?.groups ?? [];

  const buckets: QuotaBucket[] = groups.map((group, idx) => {
    const groupName = group.name?.trim() || `Group ${idx + 1}`;
    const rawBuckets = group.buckets ?? [];
    let window5h: QuotaWindow | undefined;
    let windowWeekly: QuotaWindow | undefined;

    for (const rb of rawBuckets) {
      const win = (rb.window ?? '').toLowerCase();
      if (win === '5h' || rb.name?.toLowerCase().includes('five hour')) {
        window5h = toQuotaWindow(rb, 300);
      } else if (win === 'weekly' || rb.name?.toLowerCase().includes('weekly')) {
        windowWeekly = toQuotaWindow(rb, 10080);
      }
    }

    const hints = parseModelHints(group.description);
    const matchedIds = matchModelsForHints(hints, models);
    const { status, reason } = evaluateBucketStatus(window5h, windowWeekly);
    const slug = groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

    return {
      id: `agy-${slug || idx}`,
      label: groupName,
      provider: 'antigravity',
      scope: groups.length > 1 ? 'model_group' : 'shared',
      matchedModelIds: groups.length > 1 ? matchedIds : '*',
      modelHints: hints.length > 0 ? hints : undefined,
      window5h,
      windowWeekly,
      status,
      unavailableReason: reason,
    };
  });

  const exhaustedBuckets = buckets.filter((b) => b.status === 'exhausted');
  let availability: ProviderQuotaSnapshot['availability'] = 'available';
  let unavailableReason: string | undefined;

  if (buckets.length > 0 && exhaustedBuckets.length === buckets.length) {
    availability = 'rate_limited';
    unavailableReason = exhaustedBuckets
      .map((b) => `${b.label}: ${b.unavailableReason ?? 'exhausted'}`)
      .join('; ');
  } else if (exhaustedBuckets.length > 0) {
    availability = 'partially_available';
    unavailableReason = exhaustedBuckets
      .map((b) => `${b.label} unavailable (${b.unavailableReason ?? 'exhausted'})`)
      .join('; ');
  }

  return {
    provider: 'antigravity',
    availability,
    unavailableReason,
    planLabel: 'Google Antigravity',
    cliPath: meta.cliPath,
    cliVersion: meta.cliVersion,
    buckets,
    fetchedAt,
    source: 'live',
    isStale: false,
  };
}
