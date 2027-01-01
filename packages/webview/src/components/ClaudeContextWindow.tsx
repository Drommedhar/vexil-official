import React, { useState } from 'react';
import { ClaudeContextWindowSchema } from '@drommedhar/shared';

const presets = [100_000, 200_000, 400_000, 500_000, 1_000_000];

export function ClaudeContextWindow({ tokens, onChange }: {
  tokens?: number;
  onChange: (tokens?: number) => void;
}) {
  const [custom, setCustom] = useState(false);
  const isCustom = custom || (tokens !== undefined && !presets.includes(tokens));
  return (
    <div>
      <label className="dh-settings-row">
        <span>Claude context window</span>
        <select
          className="dh-select"
          value={isCustom ? 'custom' : tokens ?? ''}
          onChange={({ target }) => {
            setCustom(target.value === 'custom');
            if (target.value !== 'custom') onChange(target.value ? Number(target.value) : undefined);
          }}
        >
          <option value="">Claude Code default</option>
          {presets.map(size => (
            <option key={size} value={size}>{size === 1_000_000 ? '1M' : `${size / 1000}K`}</option>
          ))}
          <option value="custom">Custom…</option>
        </select>
      </label>
      {isCustom && (
        <form className="dh-settings-row" onSubmit={event => {
          event.preventDefault();
          const value = Number(new FormData(event.currentTarget).get('tokens'));
          onChange(ClaudeContextWindowSchema.parse(value));
          setCustom(false);
        }}>
          <input
            key={tokens}
            className="dh-input"
            type="number"
            name="tokens"
            aria-label="Custom Claude context window in tokens"
            min={ClaudeContextWindowSchema.minValue ?? undefined}
            max={ClaudeContextWindowSchema.maxValue ?? undefined}
            defaultValue={tokens}
            placeholder="100000–1000000 tokens"
            required
          />
          <button type="submit" className="dh-btn">Apply</button>
        </form>
      )}
      <p style={{ fontSize: 12, color: 'var(--dh-muted)' }}>
        Sets the auto-compaction window for each Claude orchestrator and worker launch.
        Claude caps it at the model limit. Above 200K, Opus and Sonnet 4.6 may use paid credits.
      </p>
    </div>
  );
}
