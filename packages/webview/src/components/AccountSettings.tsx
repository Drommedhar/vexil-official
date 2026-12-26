import { useState } from 'react';
import {
  AccountNameSchema, PROVIDER_DISPLAY_NAMES, type ProviderId, type ProviderQuotaSnapshot,
  type ProviderAccountAction, type QuotaBucket,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { ProviderIcon, RefreshIcon } from './Icons.js';

type Provider = ProviderAccountAction['provider'];

function Limits({ buckets }: { buckets: QuotaBucket[] }) {
  if (!buckets.length) return <small>Quota unavailable</small>;
  return <>{buckets.map((bucket) => {
    const windows = [
      ['5h', bucket.window5h], ['Weekly', bucket.windowWeekly],
    ] as const;
    return (
      <div key={bucket.id} className="dh-account-limits">
        <span>{bucket.label}</span>
        {windows.map(([label, window]) => window && (
          <span key={label} title={window.resetsAt ? 'Resets ' + new Date(window.resetsAt).toLocaleString() : undefined}>
            {label} · {Math.round(window.remainingPercent)}% left
          </span>
        ))}
        {!bucket.window5h && !bucket.windowWeekly && <span>{bucket.status}</span>}
      </div>
    );
  })}</>;
}

function Profiles({ provider, snapshot }: { provider: Provider; snapshot: ProviderQuotaSnapshot }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string>();
  const profiles = snapshot.accounts ?? [{ ...snapshot, name: 'default' }];
  const name = draft?.trim().toLowerCase() ?? '';
  const duplicate = profiles.some((profile) => profile.name === name);
  const valid = AccountNameSchema.safeParse(name).success && !duplicate;
  function change(action: ProviderAccountAction['action'], profile: string) {
    postToHost({ type: 'provider_account', provider, action, name: profile });
    setRemoving(undefined);
  }
  return (
    <>
      {profiles.map((profile) => (
        <div key={profile.name} className="dh-account-row">
          <div className="dh-account-heading">
            <strong>{profile.name}</strong>
            <span className="dh-pill">{profile.availability.replaceAll('_', ' ')}</span>
            {profile.isStale && <small>Cached</small>}
            <span>{profile.accountLabel}</span>
            <small>{profile.planLabel}</small>
          </div>
          <Limits buckets={profile.buckets} />
          <div className="dh-account-heading">
            <button type="button" className="dh-btn" onClick={() => change('login', profile.name)}>
              {profile.accountLabel ? 'Switch login' : 'Sign in'}
            </button>
            {profiles.length > 1 && (removing === profile.name ? (
              <>
                <span>Stop using this profile? Login files stay on disk.</span>
                <button type="button" className="dh-btn" onClick={() => change('remove', profile.name)}>Confirm removal</button>
                <button type="button" className="dh-btn" onClick={() => setRemoving(undefined)}>Cancel</button>
              </>
            ) : <button type="button" className="dh-btn" onClick={() => setRemoving(profile.name)}>Remove</button>)}
          </div>
        </div>
      ))}
      {draft === null ? (
        <button type="button" className="dh-btn" onClick={() => setDraft('')}>+ Add account</button>
      ) : (
        <form className="dh-account-heading" onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          change('add', name);
          setDraft(null);
        }}>
          <input autoFocus className="dh-input" placeholder="Profile name, e.g. work"
            aria-label={PROVIDER_DISPLAY_NAMES[provider] + ' profile name'} value={draft}
            maxLength={48} onChange={(event) => setDraft(event.target.value)} />
          <button type="submit" className="dh-btn" disabled={!valid}>Add</button>
          <button type="button" className="dh-btn" onClick={() => setDraft(null)}>Cancel</button>
          {name && !valid && <small>{duplicate ? 'Profile already added.' : 'Use a letter or digit first, then letters, numbers, - or _.'}</small>}
        </form>
      )}
    </>
  );
}

export function AccountSettings({ quotas }: { quotas: Record<ProviderId, ProviderQuotaSnapshot> }) {
  return (
    <>
      <small>Profiles apply to all workspaces on this helper. Add a profile, sign in on the helper machine, then refresh. New sessions rotate across available accounts. Saved sessions keep their profile.</small>
      {(['codex', 'claude', 'antigravity'] as const).map((provider) => {
        const snapshot = quotas[provider];
        return (
          <div key={provider} className="dh-settings-row dh-accounts">
            <div className="dh-account-heading">
              <ProviderIcon provider={provider} size={14} className={`vx-provider-ico ${provider}`} />
              <strong>{PROVIDER_DISPLAY_NAMES[provider]}</strong>
              {snapshot?.accounts && <span className="dh-pill">{snapshot.planLabel}</span>}
              <button type="button" className="dh-btn" style={{ marginLeft: 'auto' }}
                onClick={() => postToHost({ type: 'refresh_usage', provider, allowProbe: false })}>
                <RefreshIcon size={12} /> Refresh
              </button>
            </div>
            {provider === 'antigravity' ? (
              <div className="dh-account-heading">
                <span>{snapshot?.accountLabel} {snapshot?.planLabel ?? snapshot?.availability}</span>
                <button type="button" className="dh-btn" onClick={() => postToHost({ type: 'run_login_in_terminal', provider })}>Login / Switch</button>
              </div>
            ) : snapshot && <Profiles provider={provider} snapshot={snapshot} />}
          </div>
        );
      })}
    </>
  );
}
