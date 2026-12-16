import type { EffortLevel, ModelDescriptor } from './types/provider.js';

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  default: 'Default',
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

const EFFORT_RANK: Record<EffortLevel, number> = {
  default: 0,
  none: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

export function modelSupportsEffort(model: Pick<ModelDescriptor, 'supportedEfforts'> | undefined): boolean {
  if (!model || model.supportedEfforts.length === 0) return false;
  return model.supportedEfforts.some((eff) => eff !== 'default');
}

export function resolveValidEffort(model: ModelDescriptor, requested: EffortLevel): EffortLevel {
  if (!modelSupportsEffort(model)) {
    return 'default';
  }
  if (model.supportedEfforts.includes(requested)) {
    return requested;
  }
  if (requested === 'default') {
    return model.defaultEffort;
  }

  const targetRank = EFFORT_RANK[requested];
  let best = model.defaultEffort;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (const candidate of model.supportedEfforts) {
    if (candidate === 'default') continue;
    const distance = Math.abs(EFFORT_RANK[candidate] - targetRank);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

export const EFFORT_COST_WEIGHTS: Record<EffortLevel, number> = {
  default: 1.0,
  none: 0.4,
  low: 0.6,
  medium: 0.8,
  high: 1.0,
  xhigh: 1.35,
  max: 1.75,
  ultra: 2.15,
};

export function getEffortCostWeight(
  effort: EffortLevel,
  defaultEffort: EffortLevel = 'high',
): number {
  const effective = effort === 'default' ? defaultEffort : effort;
  return EFFORT_COST_WEIGHTS[effective] ?? 1.0;
}

export function estimateEffortAdjustedRunwayMinutes(params: {
  baseRunwayMinutes: number | undefined;
  targetEffort: EffortLevel;
  defaultEffort?: EffortLevel;
  baselineEffortWeight?: number;
}): { minutes?: number; scaled: boolean; ratio: number } {
  const { baseRunwayMinutes, targetEffort, defaultEffort = 'high', baselineEffortWeight } = params;
  if (baseRunwayMinutes === undefined || !Number.isFinite(baseRunwayMinutes)) {
    return { minutes: undefined, scaled: false, ratio: 1 };
  }
  if (baseRunwayMinutes <= 0) {
    return { minutes: 0, scaled: false, ratio: 1 };
  }
  const baseWeight =
    baselineEffortWeight && baselineEffortWeight > 0
      ? baselineEffortWeight
      : getEffortCostWeight(defaultEffort, defaultEffort);
  const targetWeight = getEffortCostWeight(targetEffort, defaultEffort);
  const ratio = baseWeight / targetWeight;
  const scaled = Math.abs(ratio - 1) >= 0.05;
  return {
    minutes: Math.max(1, Math.round(baseRunwayMinutes * ratio)),
    scaled,
    ratio,
  };
}

export function formatDurationMinutes(
  minutes: number | undefined,
  compact = false,
): string | undefined {
  if (minutes === undefined || !Number.isFinite(minutes)) return undefined;
  if (minutes <= 0) return '0m';
  if (minutes < 1) return '<1m';

  const totalMins = Math.round(minutes);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  const sep = compact ? '' : ' ';

  if (days > 0) return hours > 0 ? `${days}d${sep}${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h${sep}${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export function formatDurationUntil(
  isoTimestamp: string | undefined,
  nowMs = Date.now(),
  compact = false,
): string | undefined {
  if (!isoTimestamp) return undefined;
  const targetMs = Date.parse(isoTimestamp);
  if (Number.isNaN(targetMs)) return undefined;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'now';

  return formatDurationMinutes(Math.ceil(diffMs / 60_000), compact);
}
