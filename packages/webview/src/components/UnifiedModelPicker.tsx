import React, { useEffect, useRef, useState } from 'react';
import {
  ALL_PROVIDERS,
  PROVIDER_DISPLAY_NAMES,
  formatDurationMinutes,
  formatDurationUntil,
  getModelRemainingQuota,
  type ModelDescriptor,
  type ProviderId,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import { CheckIcon, ChevronDownIcon, ProviderIcon } from './Icons.js';

interface UnifiedModelPickerProps {
  models: readonly ModelDescriptor[];
  quotas?: Record<ProviderId, ProviderQuotaSnapshot>;
  selectedProvider: ProviderId;
  selectedModelId: string;
  onSelect: (provider: ProviderId, model: ModelDescriptor) => void;
  popupDirection?: 'up' | 'down';
  compact?: boolean;
}

const PROVIDER_SHORT: Record<ProviderId, string> = {
  codex: 'Codex',
  claude: 'Claude',
  antigravity: 'Agy',
  lmstudio: 'Local',
};

export const UnifiedModelPicker: React.FC<UnifiedModelPickerProps> = ({
  models,
  quotas,
  selectedProvider,
  selectedModelId,
  onSelect,
  popupDirection = 'up',
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const current =
    models.find((m) => m.provider === selectedProvider && m.id === selectedModelId) ??
    models.find((m) => m.provider === selectedProvider) ??
    models[0];

  const q = search.trim().toLowerCase();

  return (
    <div ref={rootRef} className="dh-model-picker">
      <button
        type="button"
        className={`dh-model-trigger ${compact ? 'compact' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={
          current
            ? `${PROVIDER_DISPLAY_NAMES[current.provider]} · ${current.displayName}`
            : 'Select model'
        }
      >
        <span
          className={`dh-dot ${current ? (current.isAvailable ? 'ok' : 'err') : 'muted'}`}
        />
        <ProviderIcon
          provider={current?.provider ?? selectedProvider}
          size={13}
          className={`vx-provider-ico ${current?.provider ?? selectedProvider}`}
        />
        <span className="dh-model-provider-tag">
          {PROVIDER_SHORT[current?.provider ?? selectedProvider]}
        </span>
        <span className="dh-model-trigger-name">
          {current?.displayName ?? (selectedModelId || 'Select model…')}
        </span>
        <ChevronDownIcon size={13} className={`dh-caret ${open ? 'open' : ''}`} />
      </button>

      {open && (
        <div className={`dh-model-menu ${popupDirection === 'down' ? 'down' : 'up'}`}>
          <div className="dh-model-search-wrap">
            <input
              className="dh-input"
              style={{ width: '100%' }}
              placeholder="Search models across Codex, Claude, Antigravity…"
              value={search}
              autoFocus
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="dh-model-menu-list">
            {ALL_PROVIDERS.map((provider) => {
              const pModels = models.filter((m) => {
                if (m.provider !== provider) return false;
                if (!q) return true;
                return (
                  m.displayName.toLowerCase().includes(q) ||
                  m.id.toLowerCase().includes(q) ||
                  PROVIDER_DISPLAY_NAMES[provider].toLowerCase().includes(q) ||
                  (m.description?.toLowerCase().includes(q) ?? false)
                );
              });
              const snap = quotas?.[provider];
              if (snap?.availability === 'disabled') return null;
              if (pModels.length === 0 && q) return null;

              return (
                <div key={provider} className="dh-model-group">
                  <div className="dh-model-group-header">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <ProviderIcon provider={provider} size={12} className={`vx-provider-ico ${provider}`} />
                      {PROVIDER_DISPLAY_NAMES[provider]}
                    </span>
                    {snap && (
                      <span className="dh-model-group-meta">
                        {snap.planLabel ?? snap.availability}
                      </span>
                    )}
                  </div>

                  {pModels.length === 0 ? (
                    <div className="dh-model-empty-group">
                      {snap?.availability === 'loading'
                        ? 'Syncing models…'
                        : snap?.unavailableReason ?? 'No models available'}
                    </div>
                  ) : (
                    pModels.map((model) => {
                      const isSelected =
                        model.provider === selectedProvider && model.id === selectedModelId;
                      const quotaInfo =
                        quotas && model.isAvailable
                          ? getModelRemainingQuota(model.provider, model.id, quotas, models)
                          : undefined;
                      const hasQuotaWindow =
                        quotaInfo &&
                        (quotaInfo.remaining5hPercent !== undefined ||
                          quotaInfo.remainingWeeklyPercent !== undefined);
                      const runwayTight =
                        quotaInfo?.lastsUntilReset === false &&
                        quotaInfo.effectiveRunwayMinutes !== undefined &&
                        quotaInfo.runwaySource !== 'idle';
                      const runwaySafe =
                        quotaInfo?.lastsUntilReset === true &&
                        quotaInfo.runwaySource !== undefined &&
                        quotaInfo.runwaySource !== 'idle';
                      const runwayBadgeText =
                        model.provider === 'lmstudio'
                          ? 'Local · Free'
                          : runwayTight
                            ? `⏱ ~${formatDurationMinutes(quotaInfo.effectiveRunwayMinutes, true)} · ${Math.round(quotaInfo.minRemainingPercent)}%`
                            : runwaySafe
                              ? `${Math.round(quotaInfo.minRemainingPercent)}% · safe`
                              : hasQuotaWindow
                                ? `${Math.round(quotaInfo.minRemainingPercent)}% left`
                                : undefined;
                      const runwayBadgeTone =
                        model.provider === 'lmstudio'
                          ? 'ok'
                          : runwayTight
                            ? (quotaInfo.effectiveRunwayMinutes ?? 999) <= 30
                              ? 'err'
                              : (quotaInfo.effectiveRunwayMinutes ?? 999) <= 120
                                ? 'warn'
                                : ''
                            : runwaySafe
                              ? 'ok'
                              : hasQuotaWindow && quotaInfo.minRemainingPercent <= 15
                                ? 'warn'
                                : '';
                      const quotaTooltip = hasQuotaWindow
                        ? [
                            quotaInfo.bucketLabel ? `Bucket: ${quotaInfo.bucketLabel}` : undefined,
                            quotaInfo.remaining5hPercent !== undefined
                              ? `5h: ${Math.round(quotaInfo.remaining5hPercent)}% left${quotaInfo.resets5hAt ? ` (resets in ${formatDurationUntil(quotaInfo.resets5hAt)})` : ''}`
                              : undefined,
                            quotaInfo.remainingWeeklyPercent !== undefined
                              ? `7d: ${Math.round(quotaInfo.remainingWeeklyPercent)}% left${quotaInfo.resetsWeeklyAt ? ` (resets in ${formatDurationUntil(quotaInfo.resetsWeeklyAt)})` : ''}`
                              : undefined,
                            runwayTight
                              ? `Burn rate: ${quotaInfo.burnRatePerHour ?? 0}%/h — hits limit in ~${formatDurationMinutes(quotaInfo.effectiveRunwayMinutes)}`
                              : runwaySafe
                                ? `Burn rate: ${quotaInfo.burnRatePerHour ?? 0}%/h — lasts until reset`
                                : undefined,
                          ]
                            .filter(Boolean)
                            .join('\n')
                        : undefined;
                      return (
                        <button
                          key={`${model.provider}:${model.id}`}
                          type="button"
                          disabled={!model.isAvailable}
                          className={`dh-model-option ${isSelected ? 'selected' : ''} ${!model.isAvailable ? 'disabled' : ''}`}
                          onClick={() => {
                            onSelect(model.provider, model);
                            setOpen(false);
                            setSearch('');
                          }}
                        >
                          <div className="dh-model-option-main">
                            <span className="dh-model-option-title">
                              {isSelected && <CheckIcon size={12} />}
                              <span>{model.displayName}</span>
                            </span>
                            {!model.isAvailable ? (
                              <span className="dh-pill err">
                                {model.unavailableReason ?? 'Unavailable'}
                              </span>
                            ) : runwayBadgeText ? (
                              <span
                                className={`dh-pill dh-model-runway-pill ${runwayBadgeTone}`}
                                title={quotaTooltip}
                              >
                                {runwayBadgeText}
                              </span>
                            ) : null}
                          </div>
                          {model.description && (
                            <div className="dh-model-option-desc">{model.description}</div>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
