import React, { useState } from 'react';
import type {
  LmStudioConfig,
  LmStudioModelInfo,
  ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { LmStudioIcon, RefreshIcon } from './Icons.js';

interface LmStudioSettingsCardProps {
  config: LmStudioConfig;
  catalog: LmStudioModelInfo[];
  snapshot?: ProviderQuotaSnapshot;
}

function formatModelOptionLabel(m: LmStudioModelInfo): string {
  const parts = [m.displayName];
  if (m.quantization) parts.push(m.quantization);
  if (m.maxContextLength) parts.push(`${Math.round(m.maxContextLength / 1024)}k ctx`);
  parts.push(m.loaded ? 'Loaded' : 'Not loaded');
  return parts.join(' · ');
}

export const LmStudioSettingsCard: React.FC<LmStudioSettingsCardProps> = ({
  config,
  catalog,
  snapshot,
}) => {
  const [enabled, setEnabled] = useState(config.enabled);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKey, setApiKey] = useState(config.apiKey ?? '');
  const [contextLength, setContextLength] = useState(
    config.contextLength ? String(config.contextLength) : '',
  );
  const [singleLoadedModel, setSingleLoadedModel] = useState(config.singleLoadedModel);
  const [maxToolTurns, setMaxToolTurns] = useState(String(config.maxToolTurns ?? 24));
  const [selectedModelId, setSelectedModelId] = useState(
    config.selectedModelId ?? catalog.find((m) => m.loaded)?.id ?? catalog[0]?.id ?? '',
  );

  const effectiveSelected =
    selectedModelId && catalog.some((m) => m.id === selectedModelId)
      ? selectedModelId
      : (config.selectedModelId && catalog.some((m) => m.id === config.selectedModelId)
          ? config.selectedModelId
          : (catalog.find((m) => m.loaded)?.id ?? catalog[0]?.id ?? ''));

  const buildPayload = (overrides?: Partial<LmStudioConfig>): LmStudioConfig => {
    const parsedCtx = Number.parseInt(contextLength.trim(), 10);
    const parsedTurns = Number.parseInt(maxToolTurns.trim(), 10);
    return {
      enabled,
      baseUrl: baseUrl.trim() || 'http://127.0.0.1:1234',
      apiKey: apiKey.trim() || undefined,
      selectedModelId: effectiveSelected || undefined,
      contextLength:
        !Number.isNaN(parsedCtx) && parsedCtx >= 1024 ? parsedCtx : undefined,
      singleLoadedModel,
      maxToolTurns:
        !Number.isNaN(parsedTurns) && parsedTurns >= 4 && parsedTurns <= 80 ? parsedTurns : 24,
      ...overrides,
    };
  };

  const saveConfig = (overrides?: Partial<LmStudioConfig>) => {
    postToHost({
      type: 'update_lmstudio_config',
      config: buildPayload(overrides),
    });
  };

  const statusTone =
    !config.enabled || snapshot?.availability === 'disabled'
      ? ''
      : snapshot?.availability === 'available'
        ? 'ok'
        : snapshot?.availability === 'loading'
          ? 'warn'
          : 'err';

  const statusText =
    !config.enabled || snapshot?.availability === 'disabled'
      ? 'Disabled'
      : snapshot?.availability === 'available'
        ? (snapshot.planLabel ?? 'Connected')
        : snapshot?.availability === 'loading'
          ? 'Connecting…'
          : 'Offline';

  return (
    <section className="dh-settings-section">
      <h3 className="dh-section-title" style={{ justifyContent: 'space-between' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <LmStudioIcon size={14} className="vx-provider-ico lmstudio" />
          <span>Local LM Studio (Zero Cloud Usage)</span>
        </span>
        <span className={`dh-pill ${statusTone}`}>{statusText}</span>
      </h3>

      <p style={{ margin: 0, fontSize: 12, color: 'var(--dh-muted)' }}>
        Connect a local LM Studio server so the Orchestrator can offload simpler tasks (summaries,
        docs, boilerplate, log parsing, quick searches/edits) at zero cloud quota cost. Vexil
        provides workspace-sandboxed file &amp; command tools directly over LM Studio&apos;s
        OpenAI-compatible tool-calling API — no manual LM Studio MCP setup required.
      </p>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            const nextEnabled = e.target.checked;
            setEnabled(nextEnabled);
            saveConfig({ enabled: nextEnabled });
          }}
        />
        <span>Enable LM Studio local provider</span>
      </label>

      <div className="dh-settings-row">
        <span>Server URL</span>
        <input
          className="dh-input"
          style={{ width: 240 }}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder="http://127.0.0.1:1234"
          aria-label="LM Studio Server URL"
        />
      </div>

      <div className="dh-settings-row">
        <span>API Token (optional)</span>
        <input
          className="dh-input"
          type="password"
          style={{ width: 240 }}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Leave blank if auth is off"
          aria-label="LM Studio API Token"
        />
      </div>

      <div className="dh-settings-row">
        <span>Context Length Override (optional)</span>
        <input
          className="dh-input"
          type="number"
          min={1024}
          step={1024}
          style={{ width: 140 }}
          value={contextLength}
          onChange={(e) => setContextLength(e.target.value)}
          placeholder="Server default"
          aria-label="LM Studio Context Length"
        />
      </div>

      <div className="dh-settings-row">
        <span>Max Tool-Calling Steps per Run</span>
        <input
          className="dh-input"
          type="number"
          min={4}
          max={80}
          style={{ width: 90 }}
          value={maxToolTurns}
          onChange={(e) => setMaxToolTurns(e.target.value)}
          aria-label="Max Tool-Calling Steps"
        />
      </div>

      <label className="dh-checkbox-row">
        <input
          type="checkbox"
          checked={singleLoadedModel}
          onChange={(e) => setSingleLoadedModel(e.target.checked)}
        />
        <span>Keep only 1 model loaded at a time (auto-unload others before loading)</span>
      </label>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="dh-btn dh-btn-primary"
          onClick={() => saveConfig()}
        >
          Save &amp; Test Connection
        </button>
        <button
          type="button"
          className="dh-btn"
          onClick={() => postToHost({ type: 'run_login_in_terminal', provider: 'lmstudio' })}
          title="Open a terminal and run `lms server start`"
        >
          Start Server (lms)
        </button>
        <button
          type="button"
          className="dh-btn"
          onClick={() =>
            postToHost({ type: 'refresh_usage', provider: 'lmstudio', allowProbe: false })
          }
        >
          <RefreshIcon size={12} />
          <span>Refresh Models</span>
        </button>
      </div>

      {config.enabled && snapshot?.unavailableReason && (
        <div style={{ fontSize: 11.5, color: 'var(--dh-err)' }}>
          {snapshot.unavailableReason}
          {snapshot.remediationHint ? ` — ${snapshot.remediationHint}` : ''}
        </div>
      )}

      {config.enabled && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            paddingTop: 6,
            borderTop: '1px solid var(--dh-border)',
          }}
        >
          <strong style={{ fontSize: 12 }}>Active Local Model (1 loaded at a time)</strong>
          {catalog.length === 0 ? (
            <div style={{ fontSize: 11.5, color: 'var(--dh-muted)' }}>
              No local LLM models discovered yet. Start the LM Studio Local Server and click
              &ldquo;Refresh Models&rdquo;.
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="dh-select"
                style={{ flex: 1, minWidth: 220 }}
                value={effectiveSelected}
                onChange={(e) => setSelectedModelId(e.target.value)}
                aria-label="Active LM Studio Model"
              >
                {catalog.map((m) => (
                  <option key={m.id} value={m.id}>
                    {formatModelOptionLabel(m)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="dh-btn dh-btn-primary"
                disabled={!effectiveSelected}
                onClick={() => {
                  if (!effectiveSelected) return;
                  postToHost({ type: 'lmstudio_load_model', modelId: effectiveSelected });
                }}
                title="Unload any other loaded LM Studio LLM and load this model"
              >
                Load &amp; Activate
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
