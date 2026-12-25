import React, { useState } from 'react';
import {
  EFFORT_LABELS,
  modelSupportsEffort,
  type AttachmentRef,
  type ClusterNodeInfo,
  type EffortLevel,
  type ModelDescriptor,
  type PermissionMode,
  type ProviderId,
  type ProviderQuotaSnapshot,
  type SpawnSubagentRequest,
  type SubagentPreset,
  type WorkspaceMode,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { AttachButtons, AttachmentStrip } from './AttachmentStrip.js';
import { AtMentionTextarea } from './AtMentionTextarea.js';
import { UnifiedModelPicker } from './UnifiedModelPicker.js';

interface ManualDispatchModalProps {
  models: ModelDescriptor[];
  quotas: Record<ProviderId, ProviderQuotaSnapshot>;
  presets: SubagentPreset[];
  clusterNodes?: ClusterNodeInfo[];
  attachments: AttachmentRef[];
  onRemoveAttachment: (id: string) => void;
  onClearAttachments: () => void;
  onClose: () => void;
}

interface DraftAgentRow {
  key: string;
  role: string;
  provider: ProviderId;
  model: string;
  effort: EffortLevel;
  permissionMode: PermissionMode;
  workspaceMode: WorkspaceMode;
  targetHost: string;
}

function defaultModelFor(models: ModelDescriptor[], provider: ProviderId): ModelDescriptor | undefined {
  return (
    models.find((m) => m.provider === provider && m.isAvailable && m.isDefault) ??
    models.find((m) => m.provider === provider && m.isAvailable) ??
    models.find((m) => m.provider === provider)
  );
}

export const ManualDispatchModal: React.FC<ManualDispatchModalProps> = ({
  models,
  quotas,
  presets,
  clusterNodes = [],
  attachments,
  onRemoveAttachment,
  onClearAttachments,
  onClose,
}) => {
  const remoteClusterNodes = clusterNodes.filter(
    (n) => !n.isLocal && n.online && n.paired && n.enabledForCluster,
  );
  const [prompt, setPrompt] = useState('');
  const [rows, setRows] = useState<DraftAgentRow[]>(() => {
    const first = defaultModelFor(models, 'antigravity') ?? models[0];
    return [
      {
        key: 'row-1',
        role: 'Subagent 1',
        provider: first?.provider ?? 'antigravity',
        model: first?.id ?? 'gemini-4-neon',
        effort: first?.defaultEffort ?? 'high',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
        targetHost: 'local',
      },
    ];
  });

  const addRow = (preset?: SubagentPreset) => {
    const fallbackProvider: ProviderId = preset?.provider ?? 'codex';
    const m =
      (preset
        ? models.find((x) => x.provider === preset.provider && x.id === preset.model)
        : undefined) ?? defaultModelFor(models, fallbackProvider);

    setRows((prev) => [
      ...prev,
      {
        key: `row-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        role: preset?.role ?? `Subagent ${prev.length + 1}`,
        provider: m?.provider ?? fallbackProvider,
        model: m?.id ?? preset?.model ?? 'opus',
        effort: preset?.effort ?? m?.defaultEffort ?? 'high',
        permissionMode: preset?.permissionMode ?? 'read-only',
        workspaceMode: preset?.workspaceMode ?? 'shared',
        targetHost: remoteClusterNodes.length > 0 ? 'auto' : 'local',
      },
    ]);
  };

  const updateRow = (key: string, patch: Partial<DraftAgentRow>) => {
    setRows((prev) =>
      prev.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    );
  };

  const dispatchAll = () => {
    const trimmed =
      prompt.trimEnd() ||
      (attachments.length > 0 ? 'Please inspect the attached reference(s).' : '');
    if (!trimmed || rows.length === 0) return;

    const requests: SpawnSubagentRequest[] = rows.map((r) => ({
      role: r.role.trim() || 'Subagent',
      provider: r.provider,
      model: r.model,
      effort: r.effort,
      prompt: trimmed,
      permissionMode: r.permissionMode,
      workspaceMode: r.workspaceMode,
      targetHost: r.targetHost || undefined,
      attachments: attachments.length > 0 ? [...attachments] : undefined,
    }));

    postToHost({ type: 'fanout_subagents', requests });
    onClearAttachments();
    onClose();
  };

  return (
    <div className="dh-spawn-panel">
      <div className="dh-toolbar" style={{ marginBottom: 8 }}>
        <strong style={{ fontSize: 13 }}>Spawn / Parallel Fan-Out Subagents</strong>
        <button type="button" className="dh-btn" onClick={onClose}>
          Close
        </button>
      </div>

      {presets.length > 0 && (
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginBottom: 8 }}>
          <span style={{ fontSize: 11, color: 'var(--dh-muted)', alignSelf: 'center' }}>
            Add Preset:
          </span>
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="dh-btn"
              onClick={() => addRow(preset)}
            >
              + {preset.name}
            </button>
          ))}
        </div>
      )}

      <div style={{ marginBottom: 6 }}>
        <AttachButtons target="dispatch" />
      </div>
      <AttachmentStrip attachments={attachments} onRemove={onRemoveAttachment} />

      <AtMentionTextarea
        value={prompt}
        onChange={setPrompt}
        target="dispatch"
        popupPosition="below"
        placeholder="Task prompt for selected subagents (type @ for workspace files, Ctrl+V for screenshots)…"
        style={{ marginBottom: 8 }}
      />

      {rows.map((row) => {
        const currentModel = models.find(
          (m) => m.provider === row.provider && m.id === row.model,
        );
        const efforts = currentModel?.supportedEfforts ?? ['default', 'low', 'medium', 'high'];

        return (
          <div key={row.key} className="dh-usage-card" style={{ marginBottom: 6 }}>
            <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
              <input
                className="dh-input"
                style={{ flex: 1 }}
                value={row.role}
                onChange={(e) => updateRow(row.key, { role: e.target.value })}
                placeholder="Role name"
              />
              {rows.length > 1 && (
                <button
                  type="button"
                  className="dh-btn dh-btn-danger"
                  onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
                >
                  Remove
                </button>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <UnifiedModelPicker
                models={models}
                quotas={quotas}
                selectedProvider={row.provider}
                selectedModelId={row.model}
                popupDirection="down"
                compact
                onSelect={(provider, model) =>
                  updateRow(row.key, {
                    provider,
                    model: model.id,
                    effort: model.defaultEffort,
                  })
                }
              />

              {modelSupportsEffort(currentModel) ? (
                <select
                  className="dh-select"
                  value={row.effort}
                  onChange={(e) => updateRow(row.key, { effort: e.target.value as EffortLevel })}
                >
                  {efforts.map((eff) => (
                    <option key={eff} value={eff}>
                      Effort: {EFFORT_LABELS[eff]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="dh-pill vx-effort-fixed">Effort: Auto</span>
              )}

              <select
                className="dh-select"
                value={`${row.permissionMode}|${row.workspaceMode}`}
                onChange={(e) => {
                  const [perm, ws] = e.target.value.split('|') as [PermissionMode, WorkspaceMode];
                  updateRow(row.key, { permissionMode: perm, workspaceMode: ws });
                }}
              >
                <option value="read-only|shared">Read-only (shared)</option>
                <option value="accept-edits|worktree">Write (worktree)</option>
                <option value="accept-edits|shared">Write (shared)</option>
                <option value="full-auto|worktree">Full-auto (worktree)</option>
              </select>

              {remoteClusterNodes.length > 0 && (
                <select
                  className="dh-select"
                  value={row.targetHost}
                  onChange={(e) => updateRow(row.key, { targetHost: e.target.value })}
                  title="Choose which PC executes this subagent"
                >
                  <option value="local">PC: Local</option>
                  <option value="auto">PC: Auto (Spread)</option>
                  {remoteClusterNodes.map((n) => (
                    <option key={n.hostId} value={n.hostId}>
                      PC: {n.hostname} ({n.activeSubagents}/{n.maxConcurrentSubagents})
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>
        );
      })}

      <div className="dh-toolbar">
        <button type="button" className="dh-btn" onClick={() => addRow()}>
          + Add Another Subagent
        </button>
        <button
          type="button"
          className="dh-btn dh-btn-primary"
          disabled={(!prompt.trim() && attachments.length === 0) || rows.length === 0}
          onClick={dispatchAll}
        >
          Launch {rows.length} Subagent{rows.length > 1 ? 's' : ''}
        </button>
      </div>
    </div>
  );
};
