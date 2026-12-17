import React, { useEffect, useState } from 'react';
import type { HostNetworkStatus } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { RefreshIcon, ShieldIcon } from './Icons.js';

interface NetworkSettingsCardProps {
  network?: HostNetworkStatus;
}

export const NetworkSettingsCard: React.FC<NetworkSettingsCardProps> = ({ network }) => {
  const [portInput, setPortInput] = useState(String(network?.configuredPort ?? 47420));
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (network?.configuredPort) {
      setPortInput(String(network.configuredPort));
    }
  }, [network?.configuredPort]);

  if (!network) return null;

  const copyCode = () => {
    if (!network.pairingCode) return;
    void navigator.clipboard?.writeText(network.pairingCode).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  const savePort = () => {
    const parsed = parseInt(portInput.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) return;
    postToHost({ type: 'network_update_config', port: parsed });
  };

  return (
    <section className="dh-settings-section">
      <h3 className="dh-section-title" style={{ justifyContent: 'space-between' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ShieldIcon size={14} className="vx-ico-accent" />
          <span>Remote LAN Access &amp; Auto-Discovery (This Machine)</span>
        </span>
        <span className={`dh-pill ${network.enabled && network.port > 0 ? 'ok' : ''}`}>
          {network.enabled ? (network.port > 0 ? `Listening :${network.port}` : 'Enabled') : 'Disabled'}
        </span>
      </h3>

      <p style={{ margin: 0, fontSize: 12, color: 'var(--dh-muted)' }}>
        Allow other IDEs on your local network (e.g. macOS controlling Windows or vice versa) to
        auto-discover this service and securely control its agents over an AES-256-GCM encrypted
        connection. All agents continue running directly on this machine.
      </p>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={network.enabled}
          onChange={(e) => postToHost({ type: 'network_update_config', enabled: e.target.checked })}
        />
        <span>Enable LAN auto-discovery and remote gateway</span>
      </label>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={network.pairingEnabled}
          disabled={!network.enabled}
          onChange={(e) =>
            postToHost({ type: 'network_update_config', pairingEnabled: e.target.checked })
          }
        />
        <span>Allow new remote IDEs to pair using the pairing code below</span>
      </label>

      <div className="dh-settings-row">
        <div>
          <strong style={{ fontSize: 12 }}>Pairing Code</strong>
          <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
            Enter this once on another PC&apos;s Vexil Host Switcher to trust it permanently.
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <code className="vx-pairing-code">{network.pairingCode}</code>
          <button type="button" className="dh-btn" onClick={copyCode}>
            {copied ? 'Copied!' : 'Copy'}
          </button>
          <button
            type="button"
            className="dh-btn"
            onClick={() => postToHost({ type: 'network_regenerate_code' })}
            title="Generate a new pairing code"
          >
            <RefreshIcon size={12} />
            <span>New Code</span>
          </button>
        </div>
      </div>

      <div className="dh-settings-row">
        <div>
          <strong style={{ fontSize: 12 }}>Host Address &amp; Port</strong>
          <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
            {network.hostname} ·{' '}
            {network.addresses.length > 0 ? network.addresses.join(', ') : 'No LAN IP detected'}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <input
            type="number"
            className="dh-input"
            style={{ width: 90 }}
            min={1024}
            max={65535}
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
          />
          <button type="button" className="dh-btn" onClick={savePort}>
            Save Port
          </button>
        </div>
      </div>

      {network.trustedClients.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
          <strong style={{ fontSize: 12 }}>
            Paired Remote Devices ({network.trustedClients.length})
          </strong>
          {network.trustedClients.map((client) => (
            <div key={client.clientId} className="dh-settings-row">
              <div>
                <strong style={{ fontSize: 12 }}>{client.clientName}</strong>
                <div style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
                  Paired {new Date(client.pairedAt).toLocaleDateString()}
                  {client.lastSeenAt
                    ? ` · Last seen ${new Date(client.lastSeenAt).toLocaleString()}`
                    : ''}
                </div>
              </div>
              <button
                type="button"
                className="dh-btn"
                onClick={() =>
                  postToHost({ type: 'network_revoke_client', clientId: client.clientId })
                }
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
