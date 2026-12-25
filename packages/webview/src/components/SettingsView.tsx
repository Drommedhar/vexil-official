import React, { useState } from 'react';
import {
  ALL_PROVIDERS,
  EFFORT_LABELS,
  PROVIDER_DISPLAY_NAMES,
  modelSupportsEffort,
  toModelKey,
  type CliProviderId,
  type CliProviderUpdateStatus,
  type CliUpdateConfig,
  type ClusterConfig,
  type ClusterNodeInfo,
  type EffortLevel,
  type HostNetworkStatus,
  type LmStudioConfig,
  type LmStudioModelInfo,
  type ModelDescriptor,
  type OrchestratorPolicy,
  type PermissionMode,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type SubagentPreset,
  type UsageCapBehavior,
  type UsageCapPolicy,
  type UsageDisplayMode,
  type VexilUpdateConfig,
  type VexilUpdateStatus,
  type WorkspaceMode,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { UnifiedModelPicker } from './UnifiedModelPicker.js';
import { LmStudioSettingsCard } from './LmStudioSettingsCard.js';
import { CliUpdatesCard } from './CliUpdatesCard.js';
import { NetworkSettingsCard } from './NetworkSettingsCard.js';
import { ClusterSettingsCard } from './ClusterSettingsCard.js';
import { VexilUpdateCard } from './VexilUpdateCard.js';
import { GaugeIcon, ProviderIcon, RefreshIcon, ShieldIcon, SettingsIcon } from './Icons.js';

interface SettingsViewProps {
  policy: OrchestratorPolicy;
  usageCapPolicy: UsageCapPolicy;
  lmStudioConfig: LmStudioConfig;
  lmStudioCatalog: LmStudioModelInfo[];
  cliUpdateConfig: CliUpdateConfig;
  cliUpdates: Record<CliProviderId, CliProviderUpdateStatus>;
  models: ModelDescriptor[];
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  presets: SubagentPreset[];
  usageDisplayMode: UsageDisplayMode;
  showHiddenModels: boolean;
  localNetwork?: HostNetworkStatus;
  clusterConfig?: ClusterConfig;
  clusterNodes?: ClusterNodeInfo[];
  vexilUpdateConfig?: VexilUpdateConfig;
  vexilUpdateStatus?: VexilUpdateStatus;
}

const ALL_PERMISSIONS: PermissionMode[] = ['read-only', 'accept-edits', 'ask-in-chat', 'full-auto'];
const EFFORT_CAPS: EffortLevel[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export const SettingsView: React.FC<SettingsViewProps> = ({
  policy,
  usageCapPolicy,
  lmStudioConfig,
  lmStudioCatalog,
  cliUpdateConfig,
  cliUpdates,
  models,
  quotas,
  presets,
  usageDisplayMode,
  showHiddenModels,
  localNetwork,
  clusterConfig,
  clusterNodes,
  vexilUpdateConfig,
  vexilUpdateStatus,
}) => {
  const firstModel = models.find((m) => m.isAvailable) ?? models[0];
  const [fallbackPickProvider, setFallbackPickProvider] = useState<ProviderId>(
    firstModel?.provider ?? 'claude',
  );
  const [fallbackPickModel, setFallbackPickModel] = useState<string>(firstModel?.id ?? 'sonnet');
  const [presetName, setPresetName] = useState('');
  const [presetRole, setPresetRole] = useState('');
  const [presetProvider, setPresetProvider] = useState<ProviderId>(
    firstModel?.provider ?? 'antigravity',
  );
  const [presetModel, setPresetModel] = useState<string>(firstModel?.id ?? 'gemini-4-neon');
  const [presetEffort, setPresetEffort] = useState<EffortLevel>(
    firstModel?.defaultEffort ?? 'high',
  );
  const [presetPerm, setPresetPerm] = useState<PermissionMode>('read-only');
  const [presetWs, setPresetWs] = useState<WorkspaceMode>('shared');

  const savePolicy = (patch: Partial<OrchestratorPolicy>) => {
    postToHost({
      type: 'update_orchestrator_policy',
      policy: { ...policy, ...patch },
    });
  };

  const saveCapPolicy = (patch: Partial<UsageCapPolicy>) => {
    postToHost({
      type: 'update_usage_cap_policy',
      policy: { ...usageCapPolicy, ...patch },
    });
  };

  const addFallbackModel = () => {
    if (
      usageCapPolicy.fallbackOrder.some(
        (e) => e.provider === fallbackPickProvider && e.model === fallbackPickModel,
      )
    ) {
      return;
    }
    saveCapPolicy({
      fallbackOrder: [
        ...usageCapPolicy.fallbackOrder,
        { provider: fallbackPickProvider, model: fallbackPickModel },
      ],
    });
  };

  const removeFallbackModel = (idx: number) => {
    saveCapPolicy({
      fallbackOrder: usageCapPolicy.fallbackOrder.filter((_, i) => i !== idx),
    });
  };

  const moveFallbackModel = (idx: number, dir: -1 | 1) => {
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= usageCapPolicy.fallbackOrder.length) return;
    const copy = [...usageCapPolicy.fallbackOrder];
    const [item] = copy.splice(idx, 1);
    if (!item) return;
    copy.splice(nextIdx, 0, item);
    saveCapPolicy({ fallbackOrder: copy });
  };

  const toggleProvider = (provider: ProviderId) => {
    const exists = policy.allowedProviders.includes(provider);
    const next = exists
      ? policy.allowedProviders.filter((p) => p !== provider)
      : [...policy.allowedProviders, provider];
    savePolicy({ allowedProviders: next });
  };

  const togglePermission = (mode: PermissionMode) => {
    const exists = policy.allowedPermissionModes.includes(mode);
    const next = exists
      ? policy.allowedPermissionModes.filter((p) => p !== mode)
      : [...policy.allowedPermissionModes, mode];
    savePolicy({ allowedPermissionModes: next });
  };

  const cycleModelRule = (provider: ProviderId, modelId: string) => {
    const key = toModelKey(provider, modelId);
    if (policy.allowedModelKeys.length > 0) {
      const exists = policy.allowedModelKeys.includes(key);
      savePolicy({
        allowedModelKeys: exists
          ? policy.allowedModelKeys.filter((k) => k !== key)
          : [...policy.allowedModelKeys, key],
        blockedModelKeys: policy.blockedModelKeys.filter((k) => k !== key),
      });
      return;
    }
    const blocked = policy.blockedModelKeys.includes(key);
    savePolicy({
      blockedModelKeys: blocked
        ? policy.blockedModelKeys.filter((k) => k !== key)
        : [...policy.blockedModelKeys, key],
    });
  };

  const visibleModels = models.filter((m) => showHiddenModels || !m.isHidden);
  const usingAllowlist = policy.allowedModelKeys.length > 0;
  const presetModelDesc = models.find(
    (m) => m.provider === presetProvider && m.id === presetModel,
  );

  const addPreset = () => {
    if (!presetName.trim() || !presetRole.trim()) return;
    postToHost({
      type: 'save_preset',
      preset: {
        id: `preset-${Date.now().toString(36)}`,
        name: presetName.trim(),
        role: presetRole.trim(),
        provider: presetProvider,
        model: presetModel,
        effort: presetEffort,
        permissionMode: presetPerm,
        workspaceMode: presetWs,
      },
    });
    setPresetName('');
    setPresetRole('');
  };

  return (
    <div className="dh-page-scroll">
      <div className="dh-settings-grid">
        {/* Vexil GitHub Auto-Updates */}
        <VexilUpdateCard config={vexilUpdateConfig} status={vexilUpdateStatus} />

        {/* Multi-PC Parallel Worker Cluster */}
        <ClusterSettingsCard clusterConfig={clusterConfig} clusterNodes={clusterNodes} />

        {/* Remote LAN Access & Auto-Discovery */}
        <NetworkSettingsCard network={localNetwork} />

        {/* Display & Providers */}
        <section className="dh-settings-section">
          <h3 className="dh-section-title">
            <SettingsIcon size={14} className="vx-ico-accent" />
            <span>Display &amp; Provider Accounts</span>
          </h3>

          <div className="dh-settings-row">
            <span>Usage Display Mode</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`dh-btn ${usageDisplayMode === 'remaining' ? 'active' : ''}`}
                onClick={() => postToHost({ type: 'set_usage_display_mode', mode: 'remaining' })}
              >
                % Remaining
              </button>
              <button
                type="button"
                className={`dh-btn ${usageDisplayMode === 'used' ? 'active' : ''}`}
                onClick={() => postToHost({ type: 'set_usage_display_mode', mode: 'used' })}
              >
                % Used
              </button>
            </div>
          </div>

          <label className="dh-checkbox-row">
            <input
              type="checkbox"
              checked={showHiddenModels}
              onChange={(e) =>
                postToHost({ type: 'set_show_hidden_models', showHidden: e.target.checked })
              }
            />
            <span>Show hidden / experimental CLI models in model pickers</span>
          </label>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
            <div className="dh-toolbar">
              <strong style={{ fontSize: 12 }}>Connected Subscriptions</strong>
              <button
                type="button"
                className="dh-btn"
                onClick={() => postToHost({ type: 'refresh_usage', allowProbe: false })}
              >
                Refresh All Now
              </button>
            </div>

            {ALL_PROVIDERS.filter((p) => p !== 'lmstudio').map((p) => {
              const snap = quotas[p];
              return (
                <div key={p} className="dh-settings-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <ProviderIcon provider={p} size={14} className={`vx-provider-ico ${p}`} />
                    <strong>{PROVIDER_DISPLAY_NAMES[p]}</strong>
                    <span className="dh-pill">{snap?.planLabel ?? snap?.availability}</span>
                    {snap?.accountLabel && (
                      <span style={{ fontSize: 11, color: 'var(--dh-muted)' }}>
                        {snap.accountLabel}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="dh-btn"
                      onClick={() => postToHost({ type: 'run_login_in_terminal', provider: p })}
                    >
                      Login / Switch
                    </button>
                    <button
                      type="button"
                      className="dh-btn"
                      onClick={() =>
                        postToHost({ type: 'refresh_usage', provider: p, allowProbe: false })
                      }
                    >
                      <RefreshIcon size={12} />
                      <span>Refresh</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <CliUpdatesCard
            config={cliUpdateConfig}
            statuses={cliUpdates}
            quotas={quotas}
          />
        </section>

        <LmStudioSettingsCard
          config={lmStudioConfig}
          catalog={lmStudioCatalog}
          snapshot={quotas.lmstudio}
        />

        {/* Usage Cap Behavior */}
        <section className="dh-settings-section">
          <h3 className="dh-section-title">
            <GaugeIcon size={14} className="vx-ico-accent" />
            <span>When a Model Hits Its Usage Cap</span>
          </h3>
          <div style={{ fontSize: 11.5, color: 'var(--dh-muted)', marginBottom: 8 }}>
            Applies both pre-flight and mid-run for the Orchestrator and any subagent.
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {(
              [
                {
                  id: 'fallback_model',
                  title: 'Continue with another available provider/model (Recommended)',
                  desc: 'Automatically switch to another available provider (or non-exhausted split bucket) and carry forward partial progress.',
                },
                {
                  id: 'wait_for_reset',
                  title: 'Wait until usage is free again, then resume',
                  desc: 'Pause the agent in waiting_for_quota status, poll usage automatically, and resume once the quota window resets.',
                },
                {
                  id: 'fail',
                  title: 'Stop and show error',
                  desc: 'Do not switch providers or wait; report the usage cap error immediately.',
                },
              ] as Array<{ id: UsageCapBehavior; title: string; desc: string }>
            ).map((opt) => (
              <label key={opt.id} className="dh-cap-option">
                <input
                  type="radio"
                  name="usageCapBehavior"
                  checked={usageCapPolicy.behavior === opt.id}
                  onChange={() => saveCapPolicy({ behavior: opt.id })}
                />
                <div>
                  <div style={{ fontWeight: 600, fontSize: 12.5 }}>{opt.title}</div>
                  <div style={{ fontSize: 11.5, color: 'var(--dh-muted)' }}>{opt.desc}</div>
                </div>
              </label>
            ))}
          </div>

          {usageCapPolicy.behavior === 'wait_for_reset' && (
            <label className="dh-field-label" style={{ marginTop: 10, maxWidth: 220 }}>
              <span>Max wait time before timing out (minutes)</span>
              <input
                type="number"
                min={5}
                max={360}
                className="dh-input"
                value={usageCapPolicy.maxWaitMinutes}
                onChange={(e) =>
                  saveCapPolicy({
                    maxWaitMinutes: Math.max(5, Math.min(360, Number(e.target.value) || 60)),
                  })
                }
              />
            </label>
          )}

          {usageCapPolicy.behavior === 'fallback_model' && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>
                Preferred Fallback Order (optional)
              </div>
              <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginBottom: 6 }}>
                Leave empty to auto-pick the available model with the most remaining headroom on
                another provider.
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <UnifiedModelPicker
                  models={visibleModels}
                  quotas={quotas}
                  selectedProvider={fallbackPickProvider}
                  selectedModelId={fallbackPickModel}
                  onSelect={(provider, model) => {
                    setFallbackPickProvider(provider);
                    setFallbackPickModel(model.id);
                  }}
                />
                <button type="button" className="dh-btn dh-btn-primary" onClick={addFallbackModel}>
                  + Add Priority
                </button>
              </div>
              {usageCapPolicy.fallbackOrder.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
                  {usageCapPolicy.fallbackOrder.map((entry, idx) => {
                    const desc = models.find(
                      (m) => m.provider === entry.provider && m.id === entry.model,
                    );
                    return (
                      <div key={`${entry.provider}:${entry.model}`} className="dh-settings-row">
                        <span style={{ fontSize: 12 }}>
                          <strong>#{idx + 1}</strong> {PROVIDER_DISPLAY_NAMES[entry.provider]} ·{' '}
                          {desc?.displayName ?? entry.model}
                        </span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          <button
                            type="button"
                            className="dh-btn"
                            disabled={idx === 0}
                            onClick={() => moveFallbackModel(idx, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="dh-btn"
                            disabled={idx === usageCapPolicy.fallbackOrder.length - 1}
                            onClick={() => moveFallbackModel(idx, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="dh-btn dh-btn-danger"
                            onClick={() => removeFallbackModel(idx)}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Orchestrator Policy */}
        <section className="dh-settings-section">
          <h3 className="dh-section-title">
            <ShieldIcon size={14} className="vx-ico-accent" />
            <span>Orchestrator Subagent Restrictions (Enforced)</span>
          </h3>

          <label className="dh-checkbox-row">
            <input
              type="checkbox"
              checked={policy.allowSubagents}
              onChange={(e) => savePolicy({ allowSubagents: e.target.checked })}
            />
            <strong>Allow Orchestrator to spawn subagents</strong>
          </label>
          <p>
            The orchestrator coordinates and delegates work to subagents based on model
            capabilities, saved roles, remaining quota, and runway, preferring different providers
            when they fit equally well.
          </p>

          <label className="dh-checkbox-row">
            <input
              type="checkbox"
              checked={policy.orchestratorDelegationOnly ?? true}
              disabled={!policy.allowSubagents}
              onChange={(e) => savePolicy({ orchestratorDelegationOnly: e.target.checked })}
            />
            <span>
              <strong>Strict Orchestrator Mode</strong> — orchestrator only coordinates &amp;
              delegates work (runs read-only, never edits files or runs builds/commands itself)
            </span>
          </label>

          <label className="dh-checkbox-row">
            <input
              type="checkbox"
              checked={policy.onlyAllowPresets}
              onChange={(e) => savePolicy({ onlyAllowPresets: e.target.checked })}
            />
            <span>Strict presets-only mode (orchestrator can only use saved presets)</span>
          </label>

          <label className="dh-checkbox-row">
            <input
              type="checkbox"
              checked={policy.requireWorktreeForWrites}
              onChange={(e) => savePolicy({ requireWorktreeForWrites: e.target.checked })}
            />
            <span>Force isolated Git worktree for any write-capable subagent</span>
          </label>

          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>Allowed Providers</div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {ALL_PROVIDERS.map((p) => (
                <label key={p} className="dh-checkbox-row">
                  <input
                    type="checkbox"
                    checked={policy.allowedProviders.includes(p)}
                    onChange={() => toggleProvider(p)}
                  />
                  <span>{PROVIDER_DISPLAY_NAMES[p]}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="dh-three-col" style={{ marginTop: 8 }}>
            <label className="dh-field-label">
              <span>Max Thinking Effort</span>
              <select
                className="dh-select"
                value={policy.maxEffort}
                onChange={(e) => savePolicy({ maxEffort: e.target.value as EffortLevel })}
              >
                {EFFORT_CAPS.map((eff) => (
                  <option key={eff} value={eff}>
                    Cap: {EFFORT_LABELS[eff]}
                  </option>
                ))}
              </select>
            </label>

            <label className="dh-field-label">
              <span>Max Concurrent Subagents</span>
              <input
                type="number"
                min={1}
                max={20}
                className="dh-input"
                value={policy.maxConcurrentSubagents}
                onChange={(e) =>
                  savePolicy({
                    maxConcurrentSubagents: Math.max(1, Math.min(20, Number(e.target.value) || 1)),
                  })
                }
              />
            </label>

            <label className="dh-field-label">
              <span>Min Quota Safety Floor (%)</span>
              <input
                type="number"
                min={0}
                max={95}
                className="dh-input"
                value={policy.minRemainingQuotaPercent}
                onChange={(e) =>
                  savePolicy({
                    minRemainingQuotaPercent: Math.max(
                      0,
                      Math.min(95, Number(e.target.value) || 0),
                    ),
                  })
                }
              />
            </label>
          </div>

          <div style={{ marginTop: 8 }}>
            <label className="dh-field-label" style={{ maxWidth: 320 }}>
              <span>Orchestrator Reserve Quota (%)</span>
              <input
                type="number"
                min={0}
                max={50}
                className="dh-input"
                value={policy.orchestratorReserveQuotaPercent ?? 10}
                onChange={(e) =>
                  savePolicy({
                    orchestratorReserveQuotaPercent: Math.max(
                      0,
                      Math.min(50, Number(e.target.value) || 0),
                    ),
                  })
                }
              />
            </label>
            <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginTop: 3 }}>
              Holds this % on the Orchestrator&apos;s active provider/bucket (blocks subagents from
              using it and prompts the Orchestrator to persist full state to shared memory before
              exhaustion).
            </div>
          </div>

          <div style={{ marginTop: 8 }}>
            <div style={{ fontSize: 11, fontWeight: 600, marginBottom: 4 }}>
              Allowed Subagent Permission Modes
            </div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {ALL_PERMISSIONS.map((perm) => (
                <label key={perm} className="dh-checkbox-row">
                  <input
                    type="checkbox"
                    checked={policy.allowedPermissionModes.includes(perm)}
                    onChange={() => togglePermission(perm)}
                  />
                  <span>{perm}</span>
                </label>
              ))}
            </div>
          </div>

          <div style={{ marginTop: 10 }}>
            <div className="dh-toolbar" style={{ marginBottom: 6 }}>
              <strong style={{ fontSize: 12 }}>
                Per-Model Subagent Rules ({usingAllowlist ? 'Strict Allowlist' : 'Blocklist Mode'})
              </strong>
              {usingAllowlist ? (
                <button
                  type="button"
                  className="dh-btn"
                  onClick={() => savePolicy({ allowedModelKeys: [] })}
                >
                  Switch to Allow All (Blocklist)
                </button>
              ) : (
                <button
                  type="button"
                  className="dh-btn"
                  onClick={() => {
                    const first = visibleModels[0];
                    if (first) {
                      savePolicy({
                        allowedModelKeys: [toModelKey(first.provider, first.id)],
                        blockedModelKeys: [],
                      });
                    }
                  }}
                >
                  Switch to Strict Allowlist
                </button>
              )}
            </div>

            {ALL_PROVIDERS.map((provider) => {
              const pModels = visibleModels.filter((m) => m.provider === provider);
              if (pModels.length === 0) return null;
              return (
                <div key={provider} style={{ marginBottom: 8 }}>
                  <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginBottom: 4 }}>
                    {PROVIDER_DISPLAY_NAMES[provider]}
                  </div>
                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                    {pModels.map((m) => {
                      const key = toModelKey(provider, m.id);
                      const blocked = policy.blockedModelKeys.includes(key);
                      const allowed = usingAllowlist
                        ? policy.allowedModelKeys.includes(key)
                        : !blocked;
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`dh-btn ${allowed ? 'active' : 'dh-btn-danger'}`}
                          onClick={() => cycleModelRule(provider, m.id)}
                        >
                          {allowed ? '✓' : '✕'} {m.displayName}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Subagent Presets Manager */}
        <section className="dh-settings-section">
          <h3 className="dh-section-title">Subagent Presets</h3>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
            {presets.map((preset) => (
              <div key={preset.id} className="dh-settings-row">
                <div>
                  <strong>{preset.name}</strong>{' '}
                  <span className="dh-pill">{preset.role}</span>{' '}
                  <span className="dh-pill">
                    {PROVIDER_DISPLAY_NAMES[preset.provider]} · {preset.model}
                    {preset.effort !== 'default' ? ` · ${EFFORT_LABELS[preset.effort]}` : ''}
                  </span>{' '}
                  <span className="dh-pill">
                    {preset.permissionMode}/{preset.workspaceMode}
                  </span>
                </div>
                <button
                  type="button"
                  className="dh-btn dh-btn-danger"
                  onClick={() => postToHost({ type: 'delete_preset', presetId: preset.id })}
                >
                  Delete
                </button>
              </div>
            ))}
          </div>

          <div className="dh-usage-card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <strong style={{ fontSize: 12 }}>Create New Preset</strong>
            <div className="dh-two-col">
              <input
                className="dh-input"
                placeholder="Preset name (e.g. Fast Reviewer)"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
              />
              <input
                className="dh-input"
                placeholder="Role (e.g. Code Reviewer)"
                value={presetRole}
                onChange={(e) => setPresetRole(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <UnifiedModelPicker
                models={visibleModels}
                quotas={quotas}
                selectedProvider={presetProvider}
                selectedModelId={presetModel}
                popupDirection="up"
                onSelect={(provider, model) => {
                  setPresetProvider(provider);
                  setPresetModel(model.id);
                  setPresetEffort(model.defaultEffort);
                }}
              />
              {modelSupportsEffort(presetModelDesc) ? (
                <select
                  className="dh-select"
                  value={presetEffort}
                  onChange={(e) => setPresetEffort(e.target.value as EffortLevel)}
                >
                  {(presetModelDesc?.supportedEfforts ?? ['default', 'low', 'medium', 'high']).map(
                    (eff) => (
                      <option key={eff} value={eff}>
                        Effort: {EFFORT_LABELS[eff]}
                      </option>
                    ),
                  )}
                </select>
              ) : (
                <span className="dh-pill vx-effort-fixed">Effort: Auto</span>
              )}
              <select
                className="dh-select"
                value={`${presetPerm}|${presetWs}`}
                onChange={(e) => {
                  const [perm, ws] = e.target.value.split('|') as [PermissionMode, WorkspaceMode];
                  setPresetPerm(perm);
                  setPresetWs(ws);
                }}
              >
                <option value="read-only|shared">Read-only (shared)</option>
                <option value="accept-edits|worktree">Write (worktree)</option>
                <option value="accept-edits|shared">Write (shared)</option>
                <option value="full-auto|worktree">Full-auto (worktree)</option>
              </select>
              <button
                type="button"
                className="dh-btn dh-btn-primary"
                disabled={!presetName.trim() || !presetRole.trim()}
                onClick={addPreset}
              >
                Save Preset
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
