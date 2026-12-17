import React, { useState } from 'react';
import type { DiscoveredHost, RemotePlatform, RemoteStateSnapshot } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { RefreshIcon, XIcon } from './Icons.js';

interface HostSwitcherProps {
  remoteState: RemoteStateSnapshot | null;
}

function platformLabel(p: RemotePlatform): string {
  if (p === 'win32') return 'Windows';
  if (p === 'darwin') return 'macOS';
  if (p === 'linux') return 'Linux';
  return 'Host';
}

export const HostSwitcher: React.FC<HostSwitcherProps> = ({ remoteState }) => {
  const [open, setOpen] = useState(false);
  const [pairCodes, setPairCodes] = useState<Record<string, string>>({});
  const [openPaths, setOpenPaths] = useState<Record<string, string>>({});
  const [manualAddr, setManualAddr] = useState('');
  const [manualPort, setManualPort] = useState('47420');

  if (!remoteState) return null;

  const { activeTarget, discoveredHosts } = remoteState;
  const isRemote = activeTarget.mode === 'remote';
  const onlineRemoteCount = discoveredHosts.filter((h) => h.online).length;

  const submitPair = (host: DiscoveredHost) => {
    const code = (pairCodes[host.hostId] ?? '').trim();
    if (!code) return;
    postToHost({
      type: 'remote_pair',
      address: host.address,
      port: host.port,
      pairingCode: code,
      hostId: host.hostId,
    });
    setPairCodes((prev) => ({ ...prev, [host.hostId]: '' }));
  };

  const submitManualConnect = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = manualAddr.trim();
    if (!raw) return;
    let addr = raw;
    let port = parseInt(manualPort.trim(), 10) || 47420;
    const colonIdx = raw.lastIndexOf(':');
    if (colonIdx > 0 && /^\d+$/.test(raw.slice(colonIdx + 1))) {
      addr = raw.slice(0, colonIdx);
      port = parseInt(raw.slice(colonIdx + 1), 10) || port;
    }
    postToHost({ type: 'remote_connect_manual', address: addr, port });
    setManualAddr('');
  };

  return (
    <div className="vx-host-switcher">
      <button
        type="button"
        className={`vx-host-pill ${isRemote ? 'is-remote' : ''}`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) postToHost({ type: 'remote_scan' });
        }}
        title={
          isRemote
            ? `Controlling remote host ${activeTarget.hostname} (${activeTarget.workspaceRoot}) — click to switch`
            : `Local machine (${activeTarget.hostname}) — click to connect to discovered LAN hosts`
        }
      >
        <span className={`vx-host-dot ${activeTarget.connected ? 'ok' : 'warn'}`} />
        <span className="vx-host-pill-label">
          {isRemote ? `${activeTarget.hostname} / ${activeTarget.workspaceName}` : 'Local'}
        </span>
        {!isRemote && onlineRemoteCount > 0 && (
          <span className="vx-nav-badge live" title={`${onlineRemoteCount} remote Vexil host(s) on LAN`}>
            {onlineRemoteCount}
          </span>
        )}
      </button>

      {open && (
        <div className="vx-host-modal-backdrop" onClick={() => setOpen(false)}>
          <div className="vx-host-modal" onClick={(e) => e.stopPropagation()}>
            <div className="vx-host-modal-head">
              <div>
                <strong>Vexil Hosts &amp; Workspaces</strong>
                <div className="vx-host-modal-sub">
                  Agents always execute on the host machine — switch freely without local files.
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  className="dh-btn"
                  onClick={() => postToHost({ type: 'remote_scan' })}
                  title="Scan local network for Vexil services"
                >
                  <RefreshIcon size={12} />
                  <span>Scan LAN</span>
                </button>
                <button
                  type="button"
                  className="dh-btn"
                  onClick={() => setOpen(false)}
                  aria-label="Close"
                >
                  <XIcon size={13} />
                </button>
              </div>
            </div>

            <div className="vx-host-modal-body">
              {/* Local machine */}
              <div className={`vx-host-card ${!isRemote ? 'active' : ''}`}>
                <div className="vx-host-card-head">
                  <div className="vx-host-title-row">
                    <span className="vx-host-dot ok" />
                    <strong>This Machine ({remoteState.localNetwork?.hostname ?? activeTarget.hostname})</strong>
                    <span className="dh-pill">{platformLabel(remoteState.localNetwork?.platform ?? activeTarget.platform)}</span>
                  </div>
                  {isRemote ? (
                    <button
                      type="button"
                      className="dh-btn dh-btn-primary"
                      onClick={() => {
                        postToHost({ type: 'remote_select_target', mode: 'local' });
                        setOpen(false);
                      }}
                    >
                      Switch to Local
                    </button>
                  ) : (
                    <span className="dh-pill ok">Active</span>
                  )}
                </div>
                {remoteState.localNetwork && (
                  <div className="vx-host-meta">
                    <span>
                      LAN Access: {remoteState.localNetwork.enabled ? `Port ${remoteState.localNetwork.port || remoteState.localNetwork.configuredPort}` : 'Disabled'}
                    </span>
                    {remoteState.localNetwork.enabled && remoteState.localNetwork.pairingCode && (
                      <span>
                        Pairing Code: <code className="vx-code-inline">{remoteState.localNetwork.pairingCode}</code>
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Discovered / Paired Remote Hosts */}
              <div className="vx-host-section-label">
                Network Hosts ({discoveredHosts.length})
              </div>

              {discoveredHosts.length === 0 ? (
                <div className="vx-host-empty">
                  No other Vexil services detected on this LAN yet. Start Vexil on your Windows or macOS PC (with LAN Access enabled) and click <strong>Scan LAN</strong>, or connect manually below.
                </div>
              ) : (
                discoveredHosts.map((host) => {
                  const isActiveHost = isRemote && activeTarget.hostId === host.hostId;
                  return (
                    <div key={host.hostId} className={`vx-host-card ${isActiveHost ? 'active' : ''}`}>
                      <div className="vx-host-card-head">
                        <div className="vx-host-title-row">
                          <span className={`vx-host-dot ${host.online ? 'ok' : 'off'}`} />
                          <strong>{host.hostname}</strong>
                          <span className="dh-pill">{platformLabel(host.platform)}</span>
                          {host.paired ? (
                            <span className="dh-pill ok">Paired</span>
                          ) : (
                            <span className="dh-pill warn">Not paired</span>
                          )}
                          {!host.online && <span className="dh-pill">Offline</span>}
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <span className="vx-host-addr">{host.address}:{host.port}</span>
                          {host.paired && (
                            <button
                              type="button"
                              className="dh-btn"
                              onClick={() => postToHost({ type: 'remote_forget_host', hostId: host.hostId })}
                              title="Forget saved pairing for this host"
                            >
                              Forget
                            </button>
                          )}
                        </div>
                      </div>

                      {!host.paired ? (
                        <div className="vx-host-pair-row">
                          <input
                            type="text"
                            className="dh-input"
                            placeholder="Pairing code (e.g. ABCD-EFGH)"
                            value={pairCodes[host.hostId] ?? ''}
                            onChange={(e) =>
                              setPairCodes((prev) => ({ ...prev, [host.hostId]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') submitPair(host);
                            }}
                          />
                          <button
                            type="button"
                            className="dh-btn dh-btn-primary"
                            disabled={!(pairCodes[host.hostId] ?? '').trim()}
                            onClick={() => submitPair(host)}
                          >
                            Pair
                          </button>
                        </div>
                      ) : (
                        <div className="vx-host-ws-list">
                          {host.workspaces.length === 0 ? (
                            <div className="vx-host-meta">
                              {host.online
                                ? 'No workspaces registered yet on this host. Start one by path below.'
                                : 'Host is currently offline.'}
                            </div>
                          ) : (
                            host.workspaces.map((ws) => {
                              const isCurrentWs =
                                isActiveHost &&
                                (activeTarget.workspaceId === ws.id ||
                                  activeTarget.workspaceRoot === ws.workspaceRoot);
                              return (
                                <div key={ws.id} className={`vx-host-ws-row ${isCurrentWs ? 'active' : ''}`}>
                                  <div className="vx-host-ws-info">
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                      <strong>{ws.name}</strong>
                                      {ws.running ? (
                                        ws.busy ? (
                                          <span className="dh-pill ok">
                                            {ws.activeAgents > 0 ? `${ws.activeAgents} running` : 'busy'}
                                          </span>
                                        ) : (
                                          <span className="dh-pill">idle</span>
                                        )
                                      ) : (
                                        <span className="dh-pill">stopped</span>
                                      )}
                                      {ws.pending > 0 && (
                                        <span className="dh-pill warn">{ws.pending} pending</span>
                                      )}
                                      {ws.queued > 0 && (
                                        <span className="dh-pill">{ws.queued} queued</span>
                                      )}
                                    </div>
                                    <div className="vx-host-ws-path" title={ws.workspaceRoot}>
                                      {ws.workspaceRoot}
                                    </div>
                                  </div>
                                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                                    {ws.running && !ws.busy && (
                                      <button
                                        type="button"
                                        className="dh-btn"
                                        onClick={() =>
                                          postToHost({
                                            type: 'remote_stop_workspace',
                                            hostId: host.hostId,
                                            workspaceId: ws.id,
                                          })
                                        }
                                      >
                                        Stop
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className={`dh-btn ${isCurrentWs ? '' : 'dh-btn-primary'}`}
                                      disabled={!host.online || isCurrentWs}
                                      onClick={() => {
                                        postToHost({
                                          type: 'remote_select_target',
                                          mode: 'remote',
                                          hostId: host.hostId,
                                          address: host.address,
                                          port: host.port,
                                          workspaceId: ws.id,
                                          workspaceRoot: ws.workspaceRoot,
                                        });
                                        setOpen(false);
                                      }}
                                    >
                                      {isCurrentWs ? 'Connected' : ws.running ? 'Control' : 'Start & Control'}
                                    </button>
                                  </div>
                                </div>
                              );
                            })
                          )}

                          {host.online && (
                            <div className="vx-host-open-row">
                              <input
                                type="text"
                                className="dh-input"
                                placeholder={
                                  host.platform === 'win32'
                                    ? 'Start remote folder (e.g. D:\\git\\MyProject)'
                                    : 'Start remote folder (e.g. /Users/you/project)'
                                }
                                value={openPaths[host.hostId] ?? ''}
                                onChange={(e) =>
                                  setOpenPaths((prev) => ({ ...prev, [host.hostId]: e.target.value }))
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && (openPaths[host.hostId] ?? '').trim()) {
                                    postToHost({
                                      type: 'remote_open_workspace',
                                      hostId: host.hostId,
                                      workspaceRoot: (openPaths[host.hostId] ?? '').trim(),
                                    });
                                    setOpenPaths((prev) => ({ ...prev, [host.hostId]: '' }));
                                    setOpen(false);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="dh-btn"
                                disabled={!(openPaths[host.hostId] ?? '').trim()}
                                onClick={() => {
                                  postToHost({
                                    type: 'remote_open_workspace',
                                    hostId: host.hostId,
                                    workspaceRoot: (openPaths[host.hostId] ?? '').trim(),
                                  });
                                  setOpenPaths((prev) => ({ ...prev, [host.hostId]: '' }));
                                  setOpen(false);
                                }}
                              >
                                Start
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}

              {/* Manual Host Connection */}
              <form className="vx-host-manual-form" onSubmit={submitManualConnect}>
                <div className="vx-host-section-label">Manual Host (VPN / Tailscale / Direct IP)</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    type="text"
                    className="dh-input"
                    style={{ flex: 1 }}
                    placeholder="IP or hostname (e.g. 192.168.1.42)"
                    value={manualAddr}
                    onChange={(e) => setManualAddr(e.target.value)}
                  />
                  <input
                    type="number"
                    className="dh-input"
                    style={{ width: 86 }}
                    min={1024}
                    max={65535}
                    value={manualPort}
                    onChange={(e) => setManualPort(e.target.value)}
                  />
                  <button type="submit" className="dh-btn" disabled={!manualAddr.trim()}>
                    Probe
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
