import React, { useEffect, useState } from 'react';
import {
  EFFORT_LABELS,
  estimateEffortAdjustedRunwayMinutes,
  formatDurationMinutes,
  formatDurationUntil,
  getModelRemainingQuota,
  modelSupportsEffort,
  type EffortLevel,
  type ModelDescriptor,
  type ProviderId,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';

interface RunwayBadgeProps {
  provider: ProviderId;
  modelId: string;
  effort: EffortLevel;
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  models: readonly ModelDescriptor[];
}

export const RunwayBadge: React.FC<RunwayBadgeProps> = ({
  provider,
  modelId,
  effort,
  quotas,
  models,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const quota = getModelRemainingQuota(provider, modelId, quotas, models);
  const runway = quota.runway;
  if (!runway || !runway.source || runway.source === 'idle' || runway.effectiveRunwayMinutes === undefined) {
    return null;
  }

  const modelDesc = models.find((m) => m.provider === provider && m.id === modelId);
  const supportsEffort = modelSupportsEffort(modelDesc);
  const adjusted = supportsEffort
    ? estimateEffortAdjustedRunwayMinutes({
        baseRunwayMinutes: runway.effectiveRunwayMinutes,
        targetEffort: effort,
        defaultEffort: modelDesc?.defaultEffort ?? 'high',
        baselineEffortWeight: runway.activeBaselineEffortWeight,
      })
    : { minutes: runway.effectiveRunwayMinutes, scaled: false, ratio: 1 };

  const mins = adjusted.minutes;
  if (mins === undefined) return null;

  const limitResetIso = runway.limitingWindow === 'weekly' ? quota.resetsWeeklyAt : quota.resets5hAt;
  const resetMs = limitResetIso ? Date.parse(limitResetIso) : Number.NaN;
  const minsUntilReset = !Number.isNaN(resetMs) ? Math.max(0, (resetMs - nowMs) / 60_000) : undefined;
  const adjustedLastsUntilReset =
    minsUntilReset !== undefined ? mins >= minsUntilReset : runway.lastsUntilReset;

  const durText = formatDurationMinutes(mins, true);
  const resetText = formatDurationUntil(limitResetIso, nowMs);
  const winLabel = runway.limitingWindow === 'weekly' ? '7d' : '5h';
  const rateText = runway.burnRatePerHour ? `${runway.burnRatePerHour}%/h` : undefined;
  const sourceTag = runway.source === 'window_avg' ? 'window avg' : 'observed pace';

  const severity =
    adjustedLastsUntilReset === true
      ? 'ok'
      : mins <= 30
        ? 'err'
        : mins <= 120
          ? 'warn'
          : '';

  const label =
    adjustedLastsUntilReset === true
      ? 'Safe to reset'
      : adjusted.scaled
        ? `~${durText} est.`
        : `~${durText} left`;

  const tooltipLines: string[] = [
    `Bucket: ${quota.limitingBucketLabel ?? quota.bucketLabel ?? provider} (${winLabel}${rateText ? ` @ ${rateText}` : ''}, ${sourceTag})`,
    adjustedLastsUntilReset === true
      ? `Projected runway (~${formatDurationMinutes(mins)}) lasts past the ${resetText ? `${resetText} ` : ''}reset.`
      : `Projected to hit the ${winLabel} limit in ~${formatDurationMinutes(mins)}${resetText ? ` (before ${resetText} reset)` : ''}.`,
  ];

  if (supportsEffort && modelDesc) {
    const compareEfforts = modelDesc.supportedEfforts.filter((e) => e !== 'default');
    if (compareEfforts.length > 1) {
      tooltipLines.push('', 'Estimated runway by effort (relative reasoning budget):');
      for (const eff of compareEfforts) {
        const est = estimateEffortAdjustedRunwayMinutes({
          baseRunwayMinutes: runway.effectiveRunwayMinutes,
          targetEffort: eff,
          defaultEffort: modelDesc.defaultEffort,
          baselineEffortWeight: runway.activeBaselineEffortWeight,
        });
        const effDur = formatDurationMinutes(est.minutes);
        const effSafe =
          minsUntilReset !== undefined && est.minutes !== undefined && est.minutes >= minsUntilReset
            ? ' (safe to reset)'
            : '';
        const marker = eff === effort || (effort === 'default' && eff === modelDesc.defaultEffort) ? ' ◀' : '';
        tooltipLines.push(`• ${EFFORT_LABELS[eff]}: ~${effDur}${effSafe}${marker}`);
      }
    }
  }

  return (
    <span
      className={`dh-pill vx-runway-pill ${severity}`}
      title={tooltipLines.join('\n')}
    >
      <span>⏱ {label}</span>
    </span>
  );
};
