import React, { useEffect, useState } from 'react';
import {
  DEFAULT_VEXIL_UPDATE_CONFIG,
  type VexilUpdateConfig,
  type VexilUpdateMode,
  type VexilUpdateStatus,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { RefreshIcon, ShieldIcon, SpinnerIcon } from './Icons.js';

interface VexilUpdateCardProps {
  config?: VexilUpdateConfig;
  status?: VexilUpdateStatus;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatPill(st?: VexilUpdateStatus): { label: string; tone: string } {
  if (!st) return { label: 'Not checked', tone: '' };
  switch (st.state) {
    case 'checking':
      return { label: 'Checking…', tone: 'warn' };
    case 'up_to_date':
      return { label: 'Up to date', tone: 'ok' };
    case 'update_available':
      return { label: `v${st.latestVersion} available`, tone: 'warn' };
    case 'downloading':
      return {
        label: `Downloading ${st.downloadProgressPercent ?? 0}%…`,
        tone: 'warn',
      };
    case 'installing':
      return { label: 'Installing…', tone: 'warn' };
    case 'error':
      return { label: 'Check failed', tone: 'err' };
    case 'idle':
    default:
      return { label: 'Not checked', tone: '' };
  }
}

export const VexilUpdateCard: React.FC<VexilUpdateCardProps> = ({ config, status }) => {
  const cfg = config ?? DEFAULT_VEXIL_UPDATE_CONFIG;
  const [repoInput, setRepoInput] = useState(cfg.repo);
  const [tokenInput, setTokenInput] = useState('');

  useEffect(() => {
    setRepoInput(cfg.repo);
  }, [cfg.repo]);

  const isBusy =
    status?.state === 'checking' ||
    status?.state === 'downloading' ||
    status?.state === 'installing';
  const pill = formatPill(status);

  const saveConfig = (patch: {
    mode?: VexilUpdateMode;
    repo?: string;
    checkIntervalMinutes?: number;
    githubToken?: string | null;
  }) => {
    postToHost({
      type: 'update_vexil_update_config',
      ...patch,
    });
  };

  return (
    <section className="dh-settings-section">
      <h3 className="dh-section-title" style={{ justifyContent: 'space-between' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldIcon size={14} className="vx-ico-accent" />
          <span>Vexil App Auto-Updates (GitHub Releases)</span>
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {status?.currentVersion && (
            <span className="dh-pill">v{status.currentVersion}</span>
          )}
          <span className={`dh-pill ${pill.tone}`} title={status?.error}>
            {pill.label}
          </span>
        </div>
      </h3>

      <p style={{ margin: 0, fontSize: 12, color: 'var(--dh-muted)' }}>
        Checks <code>https://github.com/{cfg.repo}/releases/latest</code> for newer Vexil releases.
        Either show a subtle top-bar notification badge until you click update, or auto-install
        using Hot Handoff (which checkpoints &amp; resumes active agents cleanly).
      </p>

      <div className="dh-settings-row">
        <div>
          <strong style={{ fontSize: 12 }}>Update Behavior</strong>
          <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
            Choose whether to notify in the top bar or auto-install when a release is found.
          </div>
        </div>
        <select
          className="dh-select"
          value={cfg.mode}
          onChange={(e) => saveConfig({ mode: e.target.value as VexilUpdateMode })}
        >
          <option value="notify">Notify with badge (Wait for click)</option>
          <option value="auto_install">Auto-install via Hot Handoff</option>
          <option value="disabled">Manual check only</option>
        </select>
      </div>

      <div className="dh-settings-row">
        <span>Check Interval</span>
        <select
          className="dh-select"
          value={cfg.checkIntervalMinutes}
          onChange={(e) => saveConfig({ checkIntervalMinutes: Number(e.target.value) })}
        >
          <option value={30}>Every 30 min</option>
          <option value={60}>Every 1 hour</option>
          <option value={180}>Every 3 hours</option>
          <option value={360}>Every 6 hours</option>
          <option value={1440}>Daily (24 hours)</option>
        </select>
      </div>

      <div className="dh-settings-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 160 }}>
          <strong style={{ fontSize: 12 }}>GitHub Repository</strong>
          <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>owner/repo format</div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input
            type="text"
            className="dh-input"
            style={{ width: 200 }}
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            placeholder="Drommedhar/Vexil"
          />
          <button
            type="button"
            className="dh-btn"
            disabled={!repoInput.trim() || repoInput.trim() === cfg.repo}
            onClick={() => saveConfig({ repo: repoInput.trim() })}
          >
            Save
          </button>
        </div>
      </div>

      <div className="dh-settings-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <div style={{ flex: 1, minWidth: 160 }}>
          <strong style={{ fontSize: 12 }}>
            GitHub PAT (for private repo){' '}
            {cfg.hasGithubToken && <span className="dh-pill ok">Saved</span>}
          </strong>
          <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
            Stored locally with 0600 permissions (never echoed back). Fine-grained PAT with
            Contents: Read-only (or classic <code>repo</code>).
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <input
            type="password"
            className="dh-input"
            style={{ width: 200 }}
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder={cfg.hasGithubToken ? 'Enter new token to replace…' : 'github_pat_… / ghp_…'}
          />
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            disabled={!tokenInput.trim()}
            onClick={() => {
              saveConfig({ githubToken: tokenInput.trim() });
              setTokenInput('');
            }}
          >
            Save PAT
          </button>
          {cfg.hasGithubToken && (
            <button
              type="button"
              className="dh-btn"
              onClick={() => saveConfig({ githubToken: null })}
              title="Remove saved GitHub token"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {status?.error && (
        <div style={{ fontSize: 11, color: 'var(--dh-err)', lineHeight: 1.4 }}>{status.error}</div>
      )}

      <div className="dh-toolbar" style={{ marginTop: 4 }}>
        <span style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
          {status?.lastCheckedAt
            ? `Last checked ${new Date(status.lastCheckedAt).toLocaleTimeString()}`
            : 'Not checked yet'}
          {status?.assetName && status.assetSizeBytes
            ? ` · ${status.assetName} (${formatBytes(status.assetSizeBytes)})`
            : ''}
        </span>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="dh-btn"
            disabled={isBusy}
            onClick={() => postToHost({ type: 'check_vexil_update' })}
          >
            {status?.state === 'checking' ? <SpinnerIcon size={12} /> : <RefreshIcon size={12} />}
            <span>Check Now</span>
          </button>
          {status?.state === 'update_available' && (
            <>
              <button
                type="button"
                className="dh-btn dh-btn-primary"
                disabled={isBusy}
                onClick={() => postToHost({ type: 'install_vexil_update', strategy: 'handoff' })}
                title="Checkpoint active agents, install update, and seamlessly resume them"
              >
                Hot Update v{status.latestVersion}
              </button>
              <button
                type="button"
                className="dh-btn"
                disabled={isBusy}
                onClick={() => postToHost({ type: 'install_vexil_update', strategy: 'wait' })}
                title="Wait until running agents finish, then install"
              >
                Update When Idle
              </button>
            </>
          )}
        </div>
      </div>
    </section>
  );
};
