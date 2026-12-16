import React, { useState } from 'react';
import type { MemoryCategory, MemoryEntryMeta, MemoryScope } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';

interface MemoryDrawerProps {
  entries: MemoryEntryMeta[];
  workspaceDir: string;
  globalDir?: string;
  onClose: () => void;
}

export const MemoryDrawer: React.FC<MemoryDrawerProps> = ({
  entries,
  workspaceDir,
  globalDir,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | MemoryScope>('all');
  const [showAdd, setShowAdd] = useState(false);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<MemoryCategory>('entries');
  const [scope, setScope] = useState<MemoryScope>('workspace');
  const [tags, setTags] = useState('');
  const [content, setContent] = useState('');

  const filtered = entries.filter((e) => {
    if (scopeFilter !== 'all' && e.scope !== scopeFilter) return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return (
      e.title.toLowerCase().includes(q) ||
      e.summary.toLowerCase().includes(q) ||
      e.tags.some((t) => t.includes(q)) ||
      e.authorProvider.toLowerCase().includes(q)
    );
  });

  const handleSave = () => {
    if (!title.trim() || !content.trim()) return;
    postToHost({
      type: 'memory_write',
      input: {
        title: title.trim(),
        category,
        content: content.trim(),
        tags: tags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        scope,
        authorProvider: 'user',
      },
    });
    setTitle('');
    setContent('');
    setTags('');
    setShowAdd(false);
  };

  return (
    <div className="dh-drawer">
      <div className="dh-toolbar" style={{ marginBottom: 6 }}>
        <strong style={{ fontSize: 12 }}>Combined Shared Memory</strong>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            className="dh-btn"
            onClick={() => setShowAdd((v) => !v)}
          >
            {showAdd ? 'Cancel' : '+ Add Note'}
          </button>
          <button
            type="button"
            className="dh-btn"
            onClick={() => postToHost({ type: 'memory_import_existing' })}
            title="Import CLAUDE.md, AGENTS.md, or GEMINI.md into combined memory"
          >
            Import Docs
          </button>
          <button type="button" className="dh-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <div style={{ fontSize: 10, color: 'var(--dh-muted)', marginBottom: 6 }}>
        Workspace: <code>{workspaceDir}</code>
        {globalDir && (
          <>
            <br />
            Global: <code>{globalDir}</code>
          </>
        )}
      </div>

      {showAdd && (
        <div className="dh-usage-card" style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <input
            className="dh-input"
            placeholder="Title (e.g. API Auth Strategy)"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="dh-composer-controls">
            <select
              className="dh-select"
              value={category}
              onChange={(e) => setCategory(e.target.value as MemoryCategory)}
            >
              <option value="entries">Entry (standalone)</option>
              <option value="project">Project</option>
              <option value="decisions">Decisions</option>
              <option value="preferences">Preferences</option>
              <option value="handoffs">Handoff</option>
            </select>
            <select
              className="dh-select"
              value={scope}
              onChange={(e) => setScope(e.target.value as MemoryScope)}
            >
              <option value="workspace">Workspace scope</option>
              {globalDir && <option value="global">Global scope</option>}
            </select>
          </div>
          <input
            className="dh-input"
            placeholder="Tags (comma-separated)"
            value={tags}
            onChange={(e) => setTags(e.target.value)}
          />
          <textarea
            className="dh-textarea"
            placeholder="Markdown note content (shared across Codex, Claude Code, and Antigravity)..."
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            onClick={handleSave}
            disabled={!title.trim() || !content.trim()}
          >
            Save to Shared Memory
          </button>
        </div>
      )}

      <div style={{ display: 'flex', gap: 4, marginBottom: 6 }}>
        <input
          className="dh-input"
          style={{ flex: 1 }}
          placeholder="Search shared memory..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="dh-select"
          value={scopeFilter}
          onChange={(e) => setScopeFilter(e.target.value as 'all' | MemoryScope)}
        >
          <option value="all">All scopes</option>
          <option value="workspace">Workspace</option>
          <option value="global">Global</option>
        </select>
      </div>

      {filtered.length === 0 ? (
        <div className="dh-empty">No memory notes match.</div>
      ) : (
        filtered.map((entry) => (
          <div
            key={entry.id}
            className="dh-usage-card"
            style={{ cursor: 'pointer' }}
            onClick={() =>
              postToHost({ type: 'memory_open_file', absolutePath: entry.absolutePath })
            }
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 4 }}>
              <strong style={{ fontSize: 12 }}>{entry.title}</strong>
              <span className="dh-pill">{entry.authorProvider}</span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginTop: 2 }}>
              {entry.summary || entry.relativePath}
            </div>
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
              <span className="dh-pill">{entry.scope}</span>
              <span className="dh-pill">{entry.category}</span>
              {entry.tags.map((t) => (
                <span key={t} className="dh-pill">
                  #{t}
                </span>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  );
};
