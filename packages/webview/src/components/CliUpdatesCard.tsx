import React from 'react';
import {
  CLI_PROVIDERS,
  PROVIDER_DISPLAY_NAMES,
  type CliProviderId,
  type CliProviderUpdateStatus,
  type CliUpdateConfig,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { ProviderIcon, RefreshIcon, SpinnerIcon } from './Icons.js';

interface CliUpdatesCardProps {
  config: CliUpdateConfig;
  statuses: Record<CliProviderId, CliProviderUpdateStatus>;
  quotas: Record<CliProviderId, ProviderQuotaSnapshot>;
}

function formatStatusPill(st: CliProviderUpdateStatus): { label: string; tone: string } {
  switch (st.state) {
    case 'checking':
      return { label: 'Checking…', tone: 'warn' };
    case 'updating':
      return { label: 'Updating…', tone: 'warn' };
    case 'updated':
      return {
        label:
          st.previousVersion && st.currentVersion
            ? `Updated ${st.previousVersion} → ${st.currentVersion}`
            : 'Updated',
        tone: 'ok',
      };
    case 'up_to_date':
      return { label: 'Up to date', tone: 'ok' };
    case 'deferred_busy':
      return { label: 'Deferred (busy)', tone: 'warn' };
    case 'missing':
      return { label: 'Not installed', tone: '' };
    case 'error':
      return { label: 'Update failed', tone: 'err' };
    case 'idle':
    default:
      return { label: 'Not checked', tone: '' };
  }
}

export const CliUpdatesCard: React.FC<CliUpdatesCardProps> = ({ config, statuses, quotas }) => {
  const anyBusy = CLI_PROVIDERS.some(
    (p) => statuses[p].state === 'checking' || statuses[p].state === 'updating',
  );

  const save = (patch: Partial<CliUpdateConfig>) => {
    postToHost({
      type: 'update_cli_update_config',
      config: { ...config, ...patch },
    });
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        marginTop: 10,
        paddingTop: 10,
        borderTop: '1px solid var(--dh-border)',
      }}
    >
      <div className="dh-toolbar">
        <strong style={{ fontSize: 12 }}>CLI Auto-Updates (Idle-Safe &amp; Hidden)</strong>
        <button
          type="button"
          className="dh-btn"
          disabled={anyBusy}
          onClick={() => postToHost({ type: 'check_cli_updates' })}
        >
          {anyBusy ? <SpinnerIcon size={12} /> : <RefreshIcon size={12} />}
          <span>{anyBusy ? 'Checking…' : 'Check & Update All'}</span>
        </button>
      </div>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={config.autoUpdateEnabled}
          onChange={(e) => save({ autoUpdateEnabled: e.target.checked })}
        />
        <span>
          Automatically check and update Codex, Claude Code, and Antigravity CLIs when idle
        </span>
      </label>

      <div className="dh-settings-row">
        <span>Auto-check interval</span>
        <select
          className="dh-select"
          value={config.checkIntervalMinutes}
          onChange={(e) => save({ checkIntervalMinutes: Number(e.target.value) })}
          aria-label="CLI update check interval"
        >
          <option value={60}>Every 1 hour</option>
          <option value={180}>Every 3 hours</option>
          <option value={360}>Every 6 hours</option>
          <option value={1440}>Daily (24 hours)</option>
        </select>
      </div>

      {CLI_PROVIDERS.map((p) => {
        const st = statuses[p];
        const snap = quotas[p];
        const version = st.currentVersion ?? snap?.cliVersion;
        const pill = formatStatusPill(st);
        const isWorking = st.state === 'checking' || st.state === 'updating';

        return (
          <div key={p} className="dh-settings-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <ProviderIcon provider={p} size={13} className={`vx-provider-ico ${p}`} />
              <strong style={{ fontSize: 12 }}>{PROVIDER_DISPLAY_NAMES[p]}</strong>
              {version && (
                <span style={{ fontSize: 11, color: 'var(--dh-muted)' }}>{version}</span>
              )}
              <span className={`dh-pill ${pill.tone}`} title={st.message ?? undefined}>
                {pill.label}
              </span>
            </div>
            <button
              type="button"
              className="dh-btn"
              disabled={isWorking}
              onClick={() => postToHost({ type: 'check_cli_updates', provider: p })}
              title={`Check and update ${PROVIDER_DISPLAY_NAMES[p]} CLI when idle`}
            >
              {isWorking ? <SpinnerIcon size={11} /> : <RefreshIcon size={11} />}
              <span>{isWorking ? 'Working…' : 'Update'}</span>
            </button>
          </div>
        );
      })}
    </div>
  );
};
