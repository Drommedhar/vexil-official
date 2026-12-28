import * as vscode from 'vscode';
import {
  ALL_PROVIDERS,
  PROVIDER_DISPLAY_NAMES,
  formatDurationUntil,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type QuotaBucket,
  type QuotaWindow,
  type UsageDisplayMode,
} from '@drommedhar/shared';

const SHORT_NAMES: Record<ProviderId, string> = {
  codex: 'Cdx',
  claude: 'Cld',
  antigravity: 'Agy',
  lmstudio: 'LMS',
  colab: 'Colab',
};

function shortWindowLabel(win: QuotaWindow): string {
  if (win.windowMins <= 720) return `${Math.max(1, Math.round(win.windowMins / 60))}h`;
  return `${Math.max(1, Math.round(win.windowMins / 1440))}d`;
}

function shortBucketTag(bucket: QuotaBucket, count: number): string {
  if (count <= 1) return '';
  const lower = bucket.label.toLowerCase();
  if (lower.includes('gemini')) return 'Gem:';
  if (lower.includes('claude and gpt') || lower.includes('claude & gpt')) return 'C/G:';
  if (lower.includes('all models')) return 'All:';
  if (lower.startsWith('claude ')) return `${bucket.label.slice('claude '.length).trim()}:`;
  return `${bucket.label.slice(0, 6)}:`;
}

function formatBucketSummary(
  snap: ProviderQuotaSnapshot,
  mode: UsageDisplayMode,
): string {
  if (snap.availability === 'disabled') return 'off';
  if (snap.availability === 'loading') return '…';
  if (snap.availability === 'cli_missing') return 'missing';
  if (snap.availability === 'unauthenticated') return 'login';
  if (snap.availability === 'rate_limited') {
    const earliest = snap.buckets
      .flatMap((b) => [b.window5h?.resetsAt, b.windowWeekly?.resetsAt])
      .filter((iso): iso is string => Boolean(iso))
      .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    const countdown = formatDurationUntil(earliest, Date.now(), true);
    return countdown ? `limit! ↻${countdown}` : 'limit!';
  }
  if (snap.availability === 'error') return 'err';

  const withData = snap.buckets.filter((b) => b.window5h || b.windowWeekly);
  if (withData.length === 0) return 'ok';

  return withData
    .map((b) => {
      const tag = shortBucketTag(b, withData.length);
      const vals: string[] = [];
      if (b.window5h) {
        vals.push(
          `${(mode === 'remaining' ? b.window5h.remainingPercent : b.window5h.usedPercent).toFixed(2)}%`,
        );
      }
      if (b.windowWeekly) {
        vals.push(
          `${(mode === 'remaining' ? b.windowWeekly.remainingPercent : b.windowWeekly.usedPercent).toFixed(2)}%`,
        );
      }
      const bang = b.status === 'exhausted' ? '!' : '';
      return `${tag}${vals.join('/')}${bang}`;
    })
    .join(' ');
}

export class HarnessStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private remoteLabel?: string;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'vexil.openChat';
    this.item.text = '$(hubot) Vexil: loading...';
    this.item.show();
  }

  setRemoteLabel(label?: string): void {
    this.remoteLabel = label;
  }

  disconnected(stopped: boolean): void {
    const prefix = this.remoteLabel ? `${this.remoteLabel} · ` : '';
    this.item.text = stopped
      ? `$(debug-stop) ${prefix}Vexil: stopped`
      : `$(sync~spin) ${prefix}Vexil: reconnecting`;
    this.item.tooltip = this.remoteLabel
      ? `Waiting for remote Vexil host (${this.remoteLabel})`
      : stopped
        ? 'Click to restart the workspace helper'
        : 'Waiting for the workspace helper';
  }

  update(
    quotas: Record<ProviderId, ProviderQuotaSnapshot>,
    mode: UsageDisplayMode,
    runningSubagents: number,
  ): void {
    const parts: string[] = [];
    let unavailableCount = 0;

    for (const provider of ALL_PROVIDERS) {
      const snap = quotas[provider];
      if (!snap || snap.availability === 'disabled') continue;
      if (
        snap.availability === 'cli_missing' ||
        snap.availability === 'unauthenticated' ||
        snap.availability === 'rate_limited' ||
        snap.availability === 'error'
      ) {
        unavailableCount++;
      }
      parts.push(`${SHORT_NAMES[provider]} ${formatBucketSummary(snap, mode)}`);
    }

    const icon = this.remoteLabel ? '$(remote)' : unavailableCount > 0 ? '$(warning)' : '$(hubot)';
    const hostPrefix = this.remoteLabel ? `${this.remoteLabel} · ` : '';
    const activeSuffix = runningSubagents > 0 ? ` · ${runningSubagents} running` : '';
    this.item.text = `${icon} ${hostPrefix}${parts.join(' | ')}${activeSuffix}`;

    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(
      this.remoteLabel
        ? `**Vexil (${this.remoteLabel}) — Provider Usage (${mode === 'remaining' ? '% remaining' : '% used'})**\n\n`
        : `**Vexil — Provider Usage (${mode === 'remaining' ? '% remaining' : '% used'})**\n\n`,
    );

    for (const provider of ALL_PROVIDERS) {
      const snap = quotas[provider];
      if (!snap) continue;
      const name = PROVIDER_DISPLAY_NAMES[provider];
      md.appendMarkdown(`**${name}** — \`${snap.availability}\``);
      if (snap.planLabel) md.appendMarkdown(` · ${snap.planLabel}`);
      if (snap.unavailableReason) {
        md.appendMarkdown(` (${snap.unavailableReason})`);
      }
      md.appendMarkdown('\n');

      for (const bucket of snap.buckets) {
        const segs: string[] = [];
        if (bucket.window5h) {
          const v = (
            mode === 'remaining' ? bucket.window5h.remainingPercent : bucket.window5h.usedPercent
          ).toFixed(2);
          const r = bucket.window5h.resetsAt
            ? ` (↻ ${formatDurationUntil(bucket.window5h.resetsAt)})`
            : '';
          segs.push(`${shortWindowLabel(bucket.window5h)}: ${v}%${r}`);
        }
        if (bucket.windowWeekly) {
          const v = (
            mode === 'remaining'
              ? bucket.windowWeekly.remainingPercent
              : bucket.windowWeekly.usedPercent
          ).toFixed(2);
          const r = bucket.windowWeekly.resetsAt
            ? ` (↻ ${formatDurationUntil(bucket.windowWeekly.resetsAt)})`
            : '';
          segs.push(`${shortWindowLabel(bucket.windowWeekly)}: ${v}%${r}`);
        }
        md.appendMarkdown(`- ${bucket.label}: ${segs.join(' | ') || '—'}\n`);
      }
      md.appendMarkdown('\n');
    }

    md.appendMarkdown('_Click to open Vexil_');
    this.item.tooltip = md;
  }

  dispose(): void {
    this.item.dispose();
  }
}
