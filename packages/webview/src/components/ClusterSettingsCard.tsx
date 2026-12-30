import React, { useState } from 'react';
import {
  DEFAULT_CLUSTER_CONFIG,
  type ClusterConfig,
  type ClusterNodeInfo,
  type RemotePlatform,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { BotLayersIcon, RefreshIcon } from './Icons.js';

interface ClusterSettingsCardProps {
  clusterConfig?: ClusterConfig;
  clusterNodes?: ClusterNodeInfo[];
}

function platformName(p: RemotePlatform): string {
  if (p === 'win32') return 'Windows';
  if (p === 'darwin') return 'macOS';
  if (p === 'linux') return 'Linux';
  return 'Host';
}

export const ClusterSettingsCard: React.FC<ClusterSettingsCardProps> = ({
  clusterConfig,
  clusterNodes = [],
}) => {
  const cfg = clusterConfig ?? DEFAULT_CLUSTER_CONFIG;
  const [workspaceDrafts, setWorkspaceDrafts] = useState<Record<string, string>>({});

  const remoteNodes = clusterNodes.filter((n) => !n.isLocal);
  const onlineRemoteCount = remoteNodes.filter((n) => n.online && n.enabledForCluster).length;

  const save = (next: ClusterConfig) => {
    postToHost({ type: 'update_cluster_config', config: next });
  };

  const updateNodeOverride = (
    hostId: string,
    patch: { enabled?: boolean; workspaceRoot?: string; maxConcurrent?: number; shareWorkspace?: boolean },
  ) => {
    const prev = cfg.nodeOverrides[hostId] ?? {};
    save({
      ...cfg,
      nodeOverrides: {
        ...cfg.nodeOverrides,
        [hostId]: { ...prev, ...patch },
      },
    });
  };

  return (
    <section className="dh-settings-section">
      <h3 className="dh-section-title" style={{ justifyContent: 'space-between' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <BotLayersIcon size={14} className="vx-ico-accent" />
          <span>Multi-PC Parallel Worker Cluster (One Main Coordinator)</span>
        </span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          <span className={`dh-pill ${cfg.enabled && onlineRemoteCount > 0 ? 'ok' : ''}`}>
            {onlineRemoteCount} remote worker{onlineRemoteCount === 1 ? '' : 's'} ready
          </span>
          <button
            type="button"
            className="dh-btn"
            onClick={() => postToHost({ type: 'refresh_cluster_nodes' })}
            title="Probe paired network PCs for live provider capacity and workspaces"
          >
            <RefreshIcon size={12} />
            <span>Refresh</span>
          </button>
        </div>
      </h3>

      <p style={{ margin: 0, fontSize: 12, color: 'var(--dh-muted)' }}>
        Spread parallel subagents across multiple paired PCs running Vexil on your network while
        keeping a single main Coordinator here. Remote subagents work directly in this PC&apos;s
        project folder, message local subagents, and route questions and approvals back here. They
        count towards the limit of the PC they run on, not towards your local subagent limit.
      </p>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={cfg.enabled}
          onChange={(e) => save({ ...cfg, enabled: e.target.checked })}
        />
        <span>Allow coordinator to dispatch parallel subagents to paired LAN PCs</span>
      </label>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={cfg.autoSpread}
          disabled={!cfg.enabled}
          onChange={(e) => save({ ...cfg, autoSpread: e.target.checked })}
        />
        <span>
          Auto-spread parallel subagents across least-loaded online PCs when multiple tasks run at once
        </span>
      </label>

      {remoteNodes.length === 0 ? (
        <div className="vx-host-empty">
          No paired remote PCs yet. Click the <strong>Host Switcher</strong> pill in the top bar to
          auto-discover and pair other Windows/macOS machines running Vexil — once paired, they
          automatically join your parallel worker cluster here.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {remoteNodes.map((node) => {
            const override = cfg.nodeOverrides[node.hostId] ?? {};
            const wsDraft =
              workspaceDrafts[node.hostId] ?? override.workspaceRoot ?? node.mappedWorkspaceRoot ?? '';
            const availProviders = node.providers
              .filter((p) => p.availability === 'available' || p.availability === 'partially_available')
              .map((p) => p.provider);

            return (
              <div key={node.hostId} className="dh-usage-card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`vx-host-dot ${node.online ? 'ok' : 'off'}`} />
                    <strong>{node.hostname}</strong>
                    <span className="dh-pill">{platformName(node.platform)}</span>
                    <span className="dh-pill">
                      {node.activeSubagents}/{node.maxConcurrentSubagents} active
                    </span>
                    {availProviders.length > 0 && (
                      <span className="dh-pill ok">{availProviders.join(', ')}</span>
                    )}
                    {!node.online && <span className="dh-pill">Offline</span>}
                  </div>
                  <label className="dh-checkbox-row" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      checked={node.enabledForCluster}
                      disabled={!cfg.enabled}
                      onChange={(e) =>
                        updateNodeOverride(node.hostId, { enabled: e.target.checked })
                      }
                    />
                    <span style={{ fontSize: 12 }}>Use as worker</span>
                  </label>
                </div>

                <label className="dh-checkbox-row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    checked={node.shareWorkspace}
                    onChange={(e) =>
                      updateNodeOverride(node.hostId, { shareWorkspace: e.target.checked })
                    }
                  />
                  <span style={{ fontSize: 12 }}>
                    Share this project folder with {node.hostname} while its subagents run
                  </span>
                </label>

                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <input
                    type="text"
                    className="dh-input"
                    style={{ flex: 1, minWidth: 200 }}
                    placeholder="Own project copy on that PC (auto-matched by repo name / git remote)"
                    title={
                      node.shareWorkspace
                        ? 'Only used if the shared folder cannot be mounted'
                        : 'Folder on that PC in which its subagents work'
                    }
                    value={wsDraft}
                    onChange={(e) =>
                      setWorkspaceDrafts((prev) => ({ ...prev, [node.hostId]: e.target.value }))
                    }
                  />
                  <button
                    type="button"
                    className="dh-btn"
                    onClick={() =>
                      updateNodeOverride(node.hostId, { workspaceRoot: wsDraft.trim() || undefined })
                    }
                  >
                    Save Path
                  </button>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--dh-muted)' }}>
                    Max:
                    <input
                      type="number"
                      className="dh-input"
                      style={{ width: 58 }}
                      min={1}
                      max={node.hostMaxConcurrentSubagents ?? 20}
                      title={
                        node.hostMaxConcurrentSubagents !== undefined
                          ? `${node.hostname} allows at most ${node.hostMaxConcurrentSubagents}. Change that limit in its own Vexil settings.`
                          : undefined
                      }
                      value={node.maxConcurrentSubagents}
                      onChange={(e) => {
                        const n = parseInt(e.target.value, 10);
                        if (Number.isFinite(n) && n >= 1 && n <= 20) {
                          updateNodeOverride(node.hostId, { maxConcurrent: n });
                        }
                      }}
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
