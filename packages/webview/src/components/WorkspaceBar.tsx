import React, { useState } from 'react';
import type { StandaloneWorkspaceState } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { PlusIcon, WorkspaceIcon, XIcon } from './Icons.js';

interface WorkspaceBarProps {
  workspace: StandaloneWorkspaceState | null;
}

function folderBasename(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export const WorkspaceBar: React.FC<WorkspaceBarProps> = ({ workspace }) => {
  const [open, setOpen] = useState(false);
  const [manualPath, setManualPath] = useState('');
  const [extraPath, setExtraPath] = useState('');

  if (!workspace?.isStandalone) return null;

  const activeRoot = workspace.workspaceRoot;
  const extraFolders = workspace.workspaceFolders.filter(
    (f) => activeRoot && f.toLowerCase() !== activeRoot.toLowerCase(),
  );

  const submitManualSwitch = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualPath.trim();
    if (!trimmed) return;
    postToHost({ type: 'standalone_set_workspace', workspaceRoot: trimmed });
    setManualPath('');
    setOpen(false);
  };

  const submitExtraFolder = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = extraPath.trim();
    if (!trimmed) return;
    postToHost({ type: 'standalone_add_workspace_folder', folderPath: trimmed });
    setExtraPath('');
  };

  return (
    <div className="vx-ws-picker">
      <button
        type="button"
        className={`vx-host-pill ${activeRoot ? '' : 'is-remote'}`}
        onClick={() => setOpen((v) => !v)}
        title={
          activeRoot
            ? `Workspace: ${activeRoot}${extraFolders.length > 0 ? ` (+${extraFolders.length} folder)` : ''} — click to switch or add folders`
            : 'Choose a workspace folder'
        }
      >
        <WorkspaceIcon size={12} />
        <span className="vx-host-pill-label">
          {activeRoot ? folderBasename(activeRoot) : 'Open Folder…'}
        </span>
        {extraFolders.length > 0 && (
          <span className="vx-nav-badge" title={`${extraFolders.length} extra workspace folder(s)`}>
            +{extraFolders.length}
          </span>
        )}
      </button>

      {open && (
        <div className="vx-host-modal-backdrop" onClick={() => setOpen(false)}>
          <div className="vx-host-modal" onClick={(e) => e.stopPropagation()}>
            <div className="vx-host-modal-head">
              <div>
                <strong>Workspace Folders</strong>
                <div className="vx-host-modal-sub">
                  Set your primary project folder or attach extra folders for @file mentions and agent context.
                </div>
              </div>
              <button type="button" className="dh-btn" onClick={() => setOpen(false)} aria-label="Close">
                <XIcon size={13} />
              </button>
            </div>

            <div className="vx-host-modal-body">
              <div className="vx-host-card active">
                <div className="vx-host-card-head">
                  <strong>Active Workspace</strong>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="dh-btn dh-btn-primary"
                      onClick={() => {
                        postToHost({ type: 'standalone_pick_workspace_folder', mode: 'switch' });
                        setOpen(false);
                      }}
                    >
                      Browse Folder…
                    </button>
                    {activeRoot && (
                      <button
                        type="button"
                        className="dh-btn"
                        onClick={() => {
                          postToHost({ type: 'standalone_pick_workspace_folder', mode: 'add' });
                        }}
                      >
                        <PlusIcon size={12} />
                        <span>Add Folder…</span>
                      </button>
                    )}
                  </div>
                </div>

                {activeRoot ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div className="vx-host-ws-row active">
                      <div className="vx-host-ws-info">
                        <strong>{folderBasename(activeRoot)}</strong>
                        <div className="vx-host-ws-path" title={activeRoot}>
                          {activeRoot}
                        </div>
                      </div>
                      <span className="dh-pill ok">Primary</span>
                    </div>

                    {extraFolders.map((folder) => (
                      <div key={folder} className="vx-host-ws-row">
                        <div className="vx-host-ws-info">
                          <strong>{folderBasename(folder)}</strong>
                          <div className="vx-host-ws-path" title={folder}>
                            {folder}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="dh-btn"
                          onClick={() =>
                            postToHost({ type: 'standalone_remove_workspace_folder', folderPath: folder })
                          }
                          title="Remove extra folder from workspace"
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="vx-host-empty">
                    No workspace folder selected yet. Click <strong>Browse Folder…</strong> or enter a path below.
                  </div>
                )}

                <form onSubmit={submitManualSwitch} className="vx-host-pair-row" style={{ marginTop: 8 }}>
                  <input
                    type="text"
                    className="dh-input"
                    placeholder="Switch to folder path (e.g. D:\git\MyProject or ~/code/app)…"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                  />
                  <button type="submit" className="dh-btn dh-btn-primary" disabled={!manualPath.trim()}>
                    Open
                  </button>
                </form>

                {activeRoot && (
                  <form onSubmit={submitExtraFolder} className="vx-host-pair-row">
                    <input
                      type="text"
                      className="dh-input"
                      placeholder="Add extra folder path to current workspace…"
                      value={extraPath}
                      onChange={(e) => setExtraPath(e.target.value)}
                    />
                    <button type="submit" className="dh-btn" disabled={!extraPath.trim()}>
                      + Add
                    </button>
                  </form>
                )}
              </div>

              {workspace.recentWorkspaces.length > 0 && (
                <>
                  <div className="vx-host-section-label">
                    Recent Workspaces ({workspace.recentWorkspaces.length})
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {workspace.recentWorkspaces.map((recent) => {
                      const isCurrent =
                        Boolean(activeRoot) && recent.toLowerCase() === activeRoot!.toLowerCase();
                      return (
                        <div key={recent} className={`vx-host-ws-row ${isCurrent ? 'active' : ''}`}>
                          <div className="vx-host-ws-info">
                            <strong>{folderBasename(recent)}</strong>
                            <div className="vx-host-ws-path" title={recent}>
                              {recent}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                            {!isCurrent && (
                              <button
                                type="button"
                                className="dh-btn dh-btn-primary"
                                onClick={() => {
                                  postToHost({ type: 'standalone_set_workspace', workspaceRoot: recent });
                                  setOpen(false);
                                }}
                              >
                                Switch
                              </button>
                            )}
                            <button
                              type="button"
                              className="dh-btn"
                              onClick={() =>
                                postToHost({
                                  type: 'standalone_remove_recent_workspace',
                                  workspaceRoot: recent,
                                })
                              }
                              title="Remove from recent list"
                            >
                              <XIcon size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
