import React from 'react';
import { formatDurationMinutes, formatDurationUntil, type UsageReset } from '@drommedhar/shared';

const RECENT_MS = 24 * 60 * 60_000;

function ago(iso: string, nowMs: number): string {
  return `${formatDurationMinutes(Math.max(0, (nowMs - Date.parse(iso)) / 60_000), true)} ago`;
}

function day(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function isUsable(reset: UsageReset, nowMs: number): boolean {
  return !reset.expiresAt || Date.parse(reset.expiresAt) > nowMs;
}

/** What deserves space in the header: an announced or fresh reset, or a banked one with a deadline. */
export function resetHeadline(resets: readonly UsageReset[], nowMs: number): string | undefined {
  const announced = resets.find((r) => r.stage === 'announced');
  if (announced) return announced.kind === 'banked' ? 'banked reset announced' : 'reset announced';
  const forced = resets.find((r) => r.kind === 'forced');
  if (forced && nowMs - Date.parse(forced.at) < RECENT_MS) return `reset ${ago(forced.at, nowMs)}`;
  const banked = resets.find((r) => r.kind === 'banked' && r.expiresAt && isUsable(r, nowMs));
  return banked && `banked reset, ${formatDurationUntil(banked.expiresAt, nowMs, true)} left`;
}

function timing(reset: UsageReset, nowMs: number): string {
  if (reset.stage === 'announced') return `announced ${ago(reset.at, nowMs)}`;
  if (reset.kind === 'forced') {
    return nowMs - Date.parse(reset.at) < 7 * RECENT_MS ? ago(reset.at, nowMs) : day(reset.at);
  }
  return reset.expiresAt
    ? `granted ${day(reset.at)}, use within ${formatDurationUntil(reset.expiresAt, nowMs, true)}`
    : `granted ${day(reset.at)}, deadline unknown`;
}

export const UsageResets: React.FC<{ resets: readonly UsageReset[]; nowMs: number }> = ({ resets, nowMs }) => {
  const shown = resets.filter((r) => isUsable(r, nowMs));
  if (shown.length === 0) return null;
  // The sources ask to be credited with a link wherever their data is shown.
  const credits = [...new Map(shown.flatMap((r) => r.credits).map((c) => [c.url, c])).values()];
  return (
    <div className="dh-bucket-row">
      <div className="dh-bucket-title">
        <span>Public resets</span>
      </div>
      {shown.map((reset) => (
        <div key={reset.id} className="dh-reset" title={[reset.title, reset.summary].filter(Boolean).join('\n\n')}>
          <div>
            <strong>{reset.kind === 'forced' ? 'Forced' : 'Banked'}</strong> · {timing(reset, nowMs)} ·{' '}
            <a className="dh-link" href={reset.sourceUrl} target="_blank" rel="noreferrer">
              {reset.sourceLabel}
            </a>
          </div>
          {(reset.kind === 'banked' || reset.stage === 'announced') && (
            <div className="dh-reset-summary">
              {[reset.scope, reset.summary].filter(Boolean).join(': ')}
            </div>
          )}
        </div>
      ))}
      {shown.some((r) => r.kind === 'banked') && (
        <div className="dh-reset-note">
          Banked resets are redeemed in the provider's own app. Check there whether your account still has one.
        </div>
      )}
      <div className="dh-reset-note">
        <a className="dh-link" href="https://resetchatgpt.com" target="_blank" rel="noreferrer">
          Data: ResetChatGPT
        </a>
        {credits.map((c) => (
          <React.Fragment key={c.url}>
            {' · '}
            <a className="dh-link" href={c.url} target="_blank" rel="noreferrer">{c.label}</a>
            {c.license && c.licenseUrl && (
              <>
                {' ('}
                <a className="dh-link" href={c.licenseUrl} target="_blank" rel="noreferrer">{c.license}</a>)
              </>
            )}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};
