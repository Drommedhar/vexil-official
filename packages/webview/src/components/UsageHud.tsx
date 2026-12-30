import React, { useEffect, useRef, useState } from 'react';
import {
  ALL_PROVIDERS,
  PROVIDER_DISPLAY_NAMES,
  formatDurationMinutes,
  formatDurationUntil,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaForecast,
  type QuotaWindow,
  type UsageDisplayMode,
  type UsageReset,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { ProviderIcon, RefreshIcon } from './Icons.js';
import { resetHeadline, UsageResets } from './UsageResets.js';

interface UsageHudProps {
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  resets: readonly UsageReset[];
  displayMode: UsageDisplayMode;
}

function healthDotClass(snap: ProviderQuotaSnapshot): 'ok' | 'warn' | 'err' | 'loading' {
  switch (snap.availability) {
    case 'loading':
      return 'loading';
    case 'disabled':
      return 'warn';
    case 'available':
      return snap.buckets.some((b) => b.status === 'warning') ? 'warn' : 'ok';
    case 'partially_available':
      return 'warn';
    case 'rate_limited':
    case 'unauthenticated':
    case 'cli_missing':
    case 'error':
      return 'err';
  }
}

function windowLabel(win: QuotaWindow, fallback: string): string {
  const mins = win.windowMins;
  if (mins <= 720) return `${Math.max(1, Math.round(mins / 60))}h`;
  const days = Math.round(mins / 1440);
  if (days === 7) return '7d';
  if (days > 0) return `${days}d`;
  return fallback;
}

function shortBucketLabel(bucket: QuotaBucket, totalBuckets: number): string | undefined {
  if (totalBuckets <= 1) return undefined;
  const profile = bucket.label.split(' · ')[0];
  if (profile && bucket.id.startsWith(profile + ':')) return profile;
  const lower = bucket.label.toLowerCase();
  if (lower.includes('gemini')) return 'Gem';
  if (lower.includes('claude and gpt') || lower.includes('claude & gpt')) return 'Cld/GPT';
  if (lower.includes('all models')) return 'All';
  if (lower.startsWith('claude ')) return bucket.label.slice('claude '.length).trim();
  if (lower.startsWith('codex ')) return bucket.label.slice('codex '.length).trim();
  return bucket.label.slice(0, 12);
}

interface InlineWindowMetric {
  label: string;
  pct: number;
  resetText?: string;
}

function formatBucketInlineMetrics(
  bucket: QuotaBucket,
  mode: UsageDisplayMode,
  nowMs: number,
): { windows: InlineWindowMetric[]; severity: 'ok' | 'warn' | 'err' } {
  const windows: InlineWindowMetric[] = [];
  if (bucket.window5h) {
    windows.push({
      label: windowLabel(bucket.window5h, '5h'),
      pct: bucket.window5h[mode === 'remaining' ? 'remainingPercent' : 'usedPercent'],
      resetText: formatDurationUntil(bucket.window5h.resetsAt, nowMs, true),
    });
  }
  if (bucket.windowWeekly) {
    windows.push({
      label: windowLabel(bucket.windowWeekly, '7d'),
      pct: bucket.windowWeekly[mode === 'remaining' ? 'remainingPercent' : 'usedPercent'],
      resetText: formatDurationUntil(bucket.windowWeekly.resetsAt, nowMs, true),
    });
  }

  const severity: 'ok' | 'warn' | 'err' =
    bucket.status === 'exhausted' ? 'err' : bucket.status === 'warning' ? 'warn' : 'ok';

  return { windows, severity };
}

function formatResetTooltip(win: QuotaWindow, resetStr: string | undefined): string {
  const parts: string[] = [win.description ?? `${win.remainingPercent.toFixed(2)}% remaining`];
  if (resetStr && win.resetsAt) {
    const parsed = Date.parse(win.resetsAt);
    if (Number.isNaN(parsed)) {
      parts.push(`Resets in ${resetStr}`);
    } else {
      const localStr = new Date(parsed).toLocaleString(undefined, {
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
      parts.push(`Resets in ${resetStr} (${localStr})`);
    }
  }
  const f = win.forecast;
  if (f && f.source !== 'idle' && f.burnRatePerHour > 0) {
    const dur = formatDurationMinutes(f.estimatedRunwayMinutes);
    const basis =
      f.source === 'window_avg'
        ? 'window average'
        : f.sampleSpanMinutes
          ? `observed over ${formatDurationMinutes(f.sampleSpanMinutes)}`
          : 'observed pace';
    if (f.lastsUntilReset) {
      parts.push(`Burn rate: ${f.burnRatePerHour}%/h (${basis}) — lasts until reset (~${dur} runway)`);
    } else if (dur) {
      const exhaustAt = f.estimatedExhaustsAt ? Date.parse(f.estimatedExhaustsAt) : Number.NaN;
      const exhaustClock = !Number.isNaN(exhaustAt)
        ? ` (~${new Date(exhaustAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })})`
        : '';
      parts.push(`Burn rate: ${f.burnRatePerHour}%/h (${basis}) — limit in ~${dur}${exhaustClock}`);
    }
  } else if (f?.source === 'idle' && win.usedPercent > 0) {
    parts.push('No active burn detected recently.');
  }
  return parts.join('\n');
}

function formatWindowForecastLine(
  forecast: QuotaForecast | undefined,
  win: QuotaWindow,
): { text: string; tone: 'ok' | 'warn' | 'err' | 'muted' } | undefined {
  if (!forecast) return undefined;
  if (win.remainingPercent <= 0) {
    return { text: 'Exhausted', tone: 'err' };
  }
  if (forecast.source === 'idle') {
    return win.usedPercent > 0 ? { text: 'Idle · no active burn', tone: 'muted' } : undefined;
  }
  const dur = formatDurationMinutes(forecast.estimatedRunwayMinutes, true);
  const avgTag = forecast.source === 'window_avg' ? ' avg' : '';
  const rate = forecast.burnRatePerHour > 0 ? `${forecast.burnRatePerHour}%/h${avgTag}` : undefined;

  if (forecast.lastsUntilReset) {
    return {
      text: rate ? `${rate} · safe to reset` : 'Safe to reset',
      tone: 'ok',
    };
  }
  if (dur) {
    const mins = forecast.estimatedRunwayMinutes ?? 999;
    const tone = mins <= 30 ? 'err' : mins <= 120 ? 'warn' : 'muted';
    return {
      text: rate ? `${rate} · ~${dur} left` : `~${dur} left`,
      tone,
    };
  }
  return undefined;
}

function WindowBar({
  label,
  win,
  mode,
  nowMs,
}: {
  label: string;
  win?: QuotaWindow;
  mode: UsageDisplayMode;
  nowMs: number;
}) {
  if (!win) {
    return (
      <div className="dh-bar-wrap">
        <div className="dh-bar-label">
          <span>{label}</span>
          <span>—</span>
        </div>
        <div className="dh-bar-track" />
      </div>
    );
  }

  const pct = mode === 'remaining' ? win.remainingPercent : win.usedPercent;
  const resetStr = formatDurationUntil(win.resetsAt, nowMs);
  const forecastLine = formatWindowForecastLine(win.forecast, win);
  const barState =
    win.remainingPercent <= 0 ? 'err' : win.remainingPercent <= 15 ? 'warn' : 'ok';

  return (
    <div className="dh-bar-wrap" title={formatResetTooltip(win, resetStr)}>
      <div className="dh-bar-label">
        <span>
          {windowLabel(win, label)}: <strong>{pct.toFixed(2)}%</strong>{' '}
          {mode === 'remaining' ? 'left' : 'used'}
        </span>
        {resetStr && <span className="dh-bar-reset">↻ {resetStr}</span>}
      </div>
      <div className="dh-bar-track">
        <div
          className={`dh-bar-fill ${barState}`}
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
        />
      </div>
      {forecastLine && (
        <div className={`dh-bar-forecast ${forecastLine.tone}`}>
          {forecastLine.text}
        </div>
      )}
    </div>
  );
}

export const UsageHud: React.FC<UsageHudProps> = ({ quotas, resets, displayMode }) => {
  const [hoveredProvider, setHoveredProvider] = useState<ProviderId | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const openPopover = (provider: ProviderId) => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setHoveredProvider(provider);
  };

  const scheduleClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      setHoveredProvider(null);
      closeTimerRef.current = null;
    }, 140);
  };

  return (
    <div className="dh-hud-row">
      {ALL_PROVIDERS.map((provider) => {
        const snap = quotas[provider];
        if (!snap || snap.availability === 'disabled') return null;
        const isLoading = snap.availability === 'loading';
        const isDown =
          !isLoading &&
          snap.availability !== 'available' &&
          snap.availability !== 'partially_available';
        const isPartial = snap.availability === 'partially_available';
        const isOpen = hoveredProvider === provider;

        const statusFallback = isLoading
          ? 'Syncing…'
          : snap.availability === 'cli_missing'
            ? 'Missing CLI'
            : snap.availability === 'unauthenticated'
              ? 'Login req.'
              : snap.availability === 'rate_limited'
                ? 'Limit hit'
                : snap.availability === 'error'
                  ? 'Unavailable'
                  : null;

        const providerResets = resets.filter((r) => r.provider === provider);
        const headline = resetHeadline(providerResets, nowMs);

        const bucketsWithData = snap.buckets.filter((b) => b.window5h || b.windowWeekly);

        return (
          <div
            key={provider}
            className="dh-hud-pill-anchor"
            onMouseEnter={() => openPopover(provider)}
            onMouseLeave={scheduleClose}
          >
            <button
              type="button"
              className={`dh-provider-chip ${isDown ? 'is-unavailable' : ''} ${isPartial ? 'is-partial' : ''}`}
              onClick={() => setHoveredProvider((prev) => (prev === provider ? null : provider))}
            >
              <span className={`dh-dot ${healthDotClass(snap)}`} />
              <ProviderIcon provider={provider} size={14} className={`vx-provider-ico ${provider}`} />
              <strong className="dh-provider-name">{PROVIDER_DISPLAY_NAMES[provider]}</strong>

              {statusFallback && !(snap.availability === 'rate_limited' && bucketsWithData.length > 0) ? (
                <span className="dh-provider-status-text">{statusFallback}</span>
              ) : bucketsWithData.length === 0 ? (
                <span className="dh-provider-status-text">
                  {provider === 'lmstudio' ? 'Local · Free' : 'Ready'}
                </span>
              ) : (
                <span className="dh-hud-bucket-pills">
                  {bucketsWithData.map((bucket) => {
                    const tag = shortBucketLabel(bucket, bucketsWithData.length);
                    const { windows, severity } = formatBucketInlineMetrics(
                      bucket,
                      displayMode,
                      nowMs,
                    );
                    const runway = bucket.runway;
                    const showInlineRunway =
                      runway &&
                      runway.source &&
                      runway.source !== 'idle' &&
                      runway.lastsUntilReset === false &&
                      runway.effectiveRunwayMinutes !== undefined &&
                      runway.effectiveRunwayMinutes > 0 &&
                      runway.effectiveRunwayMinutes < 24 * 60;
                    const inlineRunwayText = showInlineRunway
                      ? formatDurationMinutes(runway.effectiveRunwayMinutes, true)
                      : undefined;
                    const inlineRunwayTone =
                      showInlineRunway && runway.effectiveRunwayMinutes !== undefined
                        ? runway.effectiveRunwayMinutes <= 30
                          ? 'err'
                          : runway.effectiveRunwayMinutes <= 120
                            ? 'warn'
                            : ''
                        : '';
                    return (
                      <span
                        key={bucket.id}
                        className={`dh-hud-metric ${severity !== 'ok' ? severity : ''}`}
                      >
                        {tag ? <strong>{tag}</strong> : null}
                        {windows.map((w) => (
                          <span key={w.label} className="dh-hud-win">
                            <span>
                              {w.label}:{w.pct.toFixed(2)}%
                            </span>
                            {w.resetText && (
                              <span
                                className="dh-hud-reset"
                                title={`${w.label} resets in ${w.resetText}`}
                              >
                                ↻{w.resetText}
                              </span>
                            )}
                          </span>
                        ))}
                        {inlineRunwayText && (
                          <span
                            className={`dh-hud-runway ${inlineRunwayTone}`}
                            title={`At ${runway?.burnRatePerHour ?? 0}%/h (${runway?.limitingWindow === 'weekly' ? '7d' : '5h'}), projected to hit limit in ~${formatDurationMinutes(runway?.effectiveRunwayMinutes)} before reset`}
                          >
                            ⏱~{inlineRunwayText}
                          </span>
                        )}
                      </span>
                    );
                  })}
                </span>
              )}
              {headline && <span className="dh-pill ok">{headline}</span>}
            </button>

            {isOpen && (
              <div
                className="dh-usage-popover"
                onMouseEnter={() => openPopover(provider)}
                onMouseLeave={scheduleClose}
              >
                <div className="dh-usage-card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`dh-dot ${healthDotClass(snap)}`} />
                    <ProviderIcon provider={provider} size={15} className={`vx-provider-ico ${provider}`} />
                    <strong style={{ fontSize: 13 }}>{PROVIDER_DISPLAY_NAMES[provider]}</strong>
                    {snap.planLabel && <span className="dh-pill">{snap.planLabel}</span>}
                    {snap.isStale && !isLoading && <span className="dh-pill warn">cached</span>}
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    {provider !== 'colab' && (
                      <button
                        type="button"
                        className="dh-btn"
                        onClick={() => postToHost({ type: 'run_login_in_terminal', provider })}
                      >
                        {provider === 'lmstudio'
                          ? 'Start Server'
                          : snap.availability === 'unauthenticated'
                            ? 'Login'
                            : 'Account'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="dh-btn"
                      onClick={() =>
                        postToHost({ type: 'refresh_usage', provider, allowProbe: false })
                      }
                      title="Refresh provider usage"
                    >
                      <RefreshIcon size={12} />
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>

                {(snap.accountLabel || snap.cliVersion) && (
                  <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginBottom: 6 }}>
                    {[snap.accountLabel, snap.cliVersion].filter(Boolean).join(' · ')}
                  </div>
                )}

                {!isLoading && snap.unavailableReason && (
                  <div style={{ fontSize: 11, color: 'var(--dh-err)', marginBottom: 6 }}>
                    {snap.unavailableReason}
                    {snap.remediationHint ? ` — ${snap.remediationHint}` : ''}
                  </div>
                )}

                {isLoading ? (
                  <div style={{ fontSize: 12, color: 'var(--dh-muted)', padding: '6px 0' }}>
                    Syncing live usage and model catalog…
                  </div>
                ) : snap.buckets.length === 0 ? (
                  <div style={{ fontSize: 12, color: 'var(--dh-muted)' }}>
                    No quota buckets reported.
                  </div>
                ) : (
                  snap.buckets.map((bucket) => (
                    <div key={bucket.id} className="dh-bucket-row">
                      <div className="dh-bucket-title">
                        <span>
                          {bucket.label}{' '}
                          {bucket.scope !== 'shared' && (
                            <span className="dh-pill">split</span>
                          )}
                        </span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          {bucket.runway &&
                            bucket.runway.source &&
                            bucket.runway.source !== 'idle' &&
                            bucket.runway.effectiveRunwayMinutes !== undefined &&
                            bucket.status !== 'exhausted' && (
                              <span
                                className={`dh-pill ${
                                  bucket.runway.lastsUntilReset
                                    ? 'ok'
                                    : bucket.runway.effectiveRunwayMinutes <= 30
                                      ? 'err'
                                      : bucket.runway.effectiveRunwayMinutes <= 120
                                        ? 'warn'
                                        : ''
                                }`}
                                title={`Limiting window: ${bucket.runway.limitingWindow === 'weekly' ? 'Weekly' : '5h'} (${bucket.runway.burnRatePerHour ?? 0}%/h)`}
                              >
                                {bucket.runway.lastsUntilReset
                                  ? 'Safe to reset'
                                  : `⏱ ~${formatDurationMinutes(bucket.runway.effectiveRunwayMinutes, true)} left`}
                              </span>
                            )}
                          <span
                            className={`dh-pill ${bucket.status === 'exhausted' ? 'err' : bucket.status === 'warning' ? 'warn' : bucket.status === 'ok' ? 'ok' : ''}`}
                          >
                            {bucket.status}
                          </span>
                        </span>
                      </div>
                      {bucket.unavailableReason && (
                        <div style={{ fontSize: 11, color: 'var(--dh-err)', marginBottom: 4 }}>
                          {bucket.unavailableReason}
                        </div>
                      )}
                      <div className="dh-bars-grid">
                        <WindowBar label="5h" win={bucket.window5h} mode={displayMode} nowMs={nowMs} />
                        <WindowBar label="Weekly" win={bucket.windowWeekly} mode={displayMode} nowMs={nowMs} />
                      </div>
                    </div>
                  ))
                )}
                <UsageResets resets={providerResets} nowMs={nowMs} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
