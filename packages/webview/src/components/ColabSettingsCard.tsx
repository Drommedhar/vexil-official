import { useState } from 'react';
import {
  ColabSessionSchema,
  huggingFaceModelId,
  type ColabModelCheck,
  type ModelDescriptor,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { ProviderIcon } from './Icons.js';

interface Props {
  snapshot: ProviderQuotaSnapshot;
  models: ModelDescriptor[];
  check?: ColabModelCheck;
  selected?: ModelDescriptor;
  onSelect: (model: ModelDescriptor) => void;
}

export function ColabSettingsCard({ snapshot, models, check, selected, onSelect }: Props) {
  const [session, setSession] = useState(snapshot.accountLabel ?? 'vexil');
  const [input, setInput] = useState(check?.model ?? '');
  const id = huggingFaceModelId(input);
  const connected = snapshot.availability === 'available';
  const loading = snapshot.availability === 'loading';
  const busy = loading || check?.status === 'checking';
  const validSession = ColabSessionSchema.safeParse(session.trim()).success;
  const connect = (name: string | null) => postToHost({ type: 'set_colab_session', session: name });

  return (
    <section className="dh-settings-section dh-colab">
      <h3 className="dh-section-title">
        <ProviderIcon provider="colab" className="vx-provider-ico colab" />
        Google Colab
      </h3>
      <p>
        Start a GPU session on the helper machine using the Google Colab CLI
        (in WSL on Windows). GPU availability and compute charges depend on your account.
      </p>
      <pre>{`uv tool install google-colab-cli
colab new -s vexil --gpu T4
colab install -s vexil "transformers>=4.51,<5" accelerate`}</pre>
      <p>
        Prompts, text attachments and tool results go to this runtime.
        Connected models can also receive delegated tasks and fallback requests.
      </p>
      <div className="dh-toolbar">
        <input className="dh-input" aria-label="Colab session name" placeholder="Session name"
          value={session} disabled={busy} onChange={event => setSession(event.target.value)} />
        <button className="dh-btn" disabled={busy || !validSession} onClick={() => connect(session.trim())}>
          {loading ? 'Checking GPU…' : connected ? 'Reconnect' : 'Connect'}
        </button>
        {snapshot.accountLabel && (
          <button className="dh-btn" onClick={() => connect(null)}>Disconnect</button>
        )}
      </div>
      {!validSession && <p>Use a session name of up to 63 letters, numbers, underscores or hyphens, starting with a letter or number.</p>}
      {snapshot.unavailableReason && <p role="alert">{snapshot.unavailableReason}</p>}
      {connected && (
        <>
          <strong>{snapshot.accountLabel} · {snapshot.planLabel}</strong>
          <label htmlFor="colab-model">Hugging Face model</label>
          <div className="dh-toolbar">
            <input id="colab-model" className="dh-input" value={input} disabled={busy}
              onChange={event => setInput(event.target.value)} placeholder="https://huggingface.co/owner/model" />
            <button className="dh-btn" disabled={busy || !id}
              onClick={() => id && postToHost({ type: 'check_colab_model', model: id })}>
              Check fit
            </button>
          </div>
          {input && !id && <p>Enter the model page URL or owner/model.</p>}
          <p>Use a public, unquantized Transformers chat model with safetensors. The check reads metadata and the tokenizer. Weights download on first use.</p>
          {check && check.model === id && <p role="status">{check.message}</p>}
          <strong>Choose a model for chat</strong>
          {models.length === 0 && <p>No suggestions fit this GPU. Check a smaller model above.</p>}
          {models.map(model => {
            const active = selected?.provider === 'colab' && selected.id === model.id;
            return (
              <button key={model.id} className={`dh-btn dh-colab-model ${active ? 'active' : ''}`}
                disabled={busy} aria-pressed={active} onClick={() => onSelect(model)}>
                <span>{active ? '✓ ' : ''}{model.displayName}</span>
                <small>{model.description}</small>
              </button>
            );
          })}
          <p>Disconnecting leaves the VM running. Release it with <code>colab stop -s {snapshot.accountLabel}</code>.</p>
        </>
      )}
    </section>
  );
}
