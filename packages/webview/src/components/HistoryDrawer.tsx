import React, { useState } from 'react';
import {
  PROVIDER_DISPLAY_NAMES,
  type ChatConversationMeta,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';

interface HistoryDrawerProps {
  conversations: ChatConversationMeta[];
  activeConversationId: string;
  onClose: () => void;
}

export const HistoryDrawer: React.FC<HistoryDrawerProps> = ({
  conversations,
  activeConversationId,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const filtered = conversations.filter((c) => {
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return (
      c.title.toLowerCase().includes(q) ||
      c.preview.toLowerCase().includes(q) ||
      (c.lastModel?.toLowerCase().includes(q) ?? false)
    );
  });

  const commitRename = (id: string) => {
    const trimmed = renameValue.trim();
    if (trimmed) {
      postToHost({ type: 'rename_conversation', conversationId: id, title: trimmed });
    }
    setRenamingId(null);
  };

  return (
    <div className="dh-drawer">
      <div className="dh-toolbar" style={{ marginBottom: 6 }}>
        <strong style={{ fontSize: 12 }}>Chat History ({conversations.length})</strong>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            className="dh-btn dh-btn-primary"
            onClick={() => {
              postToHost({ type: 'new_conversation' });
              onClose();
            }}
          >
            + New Chat
          </button>
          <button type="button" className="dh-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <input
        className="dh-input"
        style={{ width: '100%', marginBottom: 6 }}
        placeholder="Search previous chats..."
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {filtered.length === 0 ? (
        <div className="dh-empty">
          {conversations.length === 0
            ? 'No saved conversations yet. Send a message to start one.'
            : 'No chats match your search.'}
        </div>
      ) : (
        filtered.map((conv) => {
          const isActive = conv.id === activeConversationId;
          const isRenaming = renamingId === conv.id;
          return (
            <div
              key={conv.id}
              className="dh-usage-card"
              style={{
                cursor: isRenaming ? 'default' : 'pointer',
                borderColor: isActive ? 'var(--dh-accent)' : undefined,
              }}
              onClick={() => {
                if (isRenaming) return;
                postToHost({ type: 'select_conversation', conversationId: conv.id });
                onClose();
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                {isRenaming ? (
                  <input
                    className="dh-input"
                    style={{ flex: 1 }}
                    value={renameValue}
                    autoFocus
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitRename(conv.id);
                      if (e.key === 'Escape') setRenamingId(null);
                    }}
                    onBlur={() => commitRename(conv.id)}
                  />
                ) : (
                  <strong style={{ fontSize: 12 }}>
                    {conv.title} {isActive && <span className="dh-pill ok">active</span>}
                  </strong>
                )}

                <div
                  style={{ display: 'flex', gap: 4, flexShrink: 0 }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    className="dh-btn"
                    onClick={() => {
                      setRenamingId(conv.id);
                      setRenameValue(conv.title);
                    }}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    className="dh-btn dh-btn-danger"
                    onClick={() =>
                      postToHost({ type: 'delete_conversation', conversationId: conv.id })
                    }
                  >
                    Delete
                  </button>
                </div>
              </div>

              {conv.preview && (
                <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginTop: 3 }}>
                  {conv.preview}
                </div>
              )}

              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 4 }}>
                <span className="dh-pill">{conv.messageCount} msgs</span>
                {conv.lastProvider && (
                  <span className="dh-pill">
                    {PROVIDER_DISPLAY_NAMES[conv.lastProvider]}
                    {conv.lastModel ? ` · ${conv.lastModel}` : ''}
                  </span>
                )}
                <span className="dh-pill">
                  {conv.updatedAt.slice(0, 16).replace('T', ' ')}
                </span>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
};
