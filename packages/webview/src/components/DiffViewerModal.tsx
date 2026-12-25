import React, { useState } from 'react';
import { postToHost } from '../vscodeApi.js';
import { XIcon } from './Icons.js';

export interface DiffModalData {
  runId?: string;
  title?: string;
  content: string;
  isRemote?: boolean;
  hostname?: string;
}

interface DiffViewerModalProps {
  diff: DiffModalData | null;
  onClose: () => void;
}

export const DiffViewerModal: React.FC<DiffViewerModalProps> = ({ diff, onClose }) => {
  const [copied, setCopied] = useState(false);

  if (!diff) return null;

  const lines = diff.content.split(/\r?\n/);

  const copyDiff = () => {
    void navigator.clipboard?.writeText(diff.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="vx-host-modal-backdrop" onClick={onClose}>
      <div
        className="vx-host-modal vx-diff-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="vx-host-modal-head">
          <div>
            <strong>Worktree Diff{diff.title ? ` — ${diff.title}` : ''}</strong>
            <div className="vx-host-modal-sub">
              {diff.isRemote && diff.hostname
                ? `Generated on remote worker PC ${diff.hostname}`
                : 'Isolated Git worktree changes'}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button type="button" className="dh-btn" onClick={copyDiff}>
              {copied ? 'Copied!' : 'Copy Diff'}
            </button>
            {diff.runId && (
              <button
                type="button"
                className="dh-btn dh-btn-primary"
                onClick={() => {
                  postToHost({
                    type: 'apply_worktree',
                    runId: diff.runId!,
                    destination: 'local',
                  });
                  onClose();
                }}
              >
                {diff.isRemote ? 'Apply to Local Workspace' : 'Apply to Workspace'}
              </button>
            )}
            {diff.runId && diff.isRemote && diff.hostname && (
              <button
                type="button"
                className="dh-btn"
                onClick={() => {
                  postToHost({
                    type: 'apply_worktree',
                    runId: diff.runId!,
                    destination: 'remote',
                  });
                  onClose();
                }}
              >
                Apply on {diff.hostname}
              </button>
            )}
            <button type="button" className="dh-btn" onClick={onClose} aria-label="Close">
              <XIcon size={13} />
            </button>
          </div>
        </div>

        <div className="vx-diff-body">
          <pre className="vx-diff-pre">
            {lines.map((line, i) => {
              let cls = 'vx-diff-line';
              if (line.startsWith('diff --git') || line.startsWith('--- ') || line.startsWith('+++ ')) {
                cls += ' file';
              } else if (line.startsWith('@@')) {
                cls += ' hunk';
              } else if (line.startsWith('+')) {
                cls += ' add';
              } else if (line.startsWith('-')) {
                cls += ' del';
              }
              return (
                <div key={i} className={cls}>
                  {line || ' '}
                </div>
              );
            })}
          </pre>
        </div>
      </div>
    </div>
  );
};
