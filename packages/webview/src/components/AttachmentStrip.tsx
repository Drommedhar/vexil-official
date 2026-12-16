import React from 'react';
import type { AttachmentRef } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { FileIcon, ImageIcon, PaperclipIcon, XIcon } from './Icons.js';

export function handleImageTransfer(
  event: ClipboardEvent | DragEvent,
  target: 'composer' | 'dispatch',
): boolean {
  const transfer = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
  const fromFiles = Array.from(transfer?.files ?? []).filter((file) =>
    file.type.startsWith('image/'),
  );
  const images: File[] = [...fromFiles];
  if (images.length === 0 && transfer?.items) {
    for (const item of Array.from(transfer.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) images.push(file);
      }
    }
  }
  if (!images.length) return false;

  event.preventDefault();
  for (const file of images) {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        postToHost({
          type: 'save_pasted_image',
          dataUrl: reader.result,
          mimeType: file.type,
          filename: file.name || undefined,
          target,
        });
      }
    };
    reader.readAsDataURL(file);
  }
  return true;
}

interface AttachmentStripProps {
  attachments: readonly AttachmentRef[];
  onRemove?: (id: string) => void;
}

export const AttachmentStrip: React.FC<AttachmentStripProps> = ({ attachments, onRemove }) => {
  if (attachments.length === 0) return null;

  return (
    <div className="dh-att-strip">
      {attachments.map((att) => (
        <div
          key={att.id}
          className="dh-att-chip"
          title={`${att.path}${att.lineRange ? ` (${att.lineRange})` : ''} — click to open`}
          onClick={() => postToHost({ type: 'open_attachment', path: att.path })}
        >
          {att.kind === 'image' && att.previewDataUrl ? (
            <img src={att.previewDataUrl} alt={att.label} className="dh-att-thumb" />
          ) : (
            <span className="dh-att-badge">
              {att.kind === 'image' ? (
                <ImageIcon size={12} />
              ) : (
                <FileIcon size={12} />
              )}
            </span>
          )}
          <span className="dh-att-label">{att.label}</span>
          {onRemove && (
            <button
              type="button"
              className="dh-att-remove"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(att.id);
              }}
              title="Remove attachment"
              aria-label="Remove attachment"
            >
              <XIcon size={12} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
};

interface AttachButtonsProps {
  target: 'composer' | 'dispatch';
}

export const AttachButtons: React.FC<AttachButtonsProps> = ({ target }) => (
  <div className="vx-attach-row">
    <button
      type="button"
      className="dh-btn dh-btn-ghost"
      onClick={() => postToHost({ type: 'pick_attachments', source: 'active_editor', target })}
      title="Attach currently open VS Code file (including selected lines)"
    >
      <FileIcon size={13} />
      <span>Active File</span>
    </button>
    <button
      type="button"
      className="dh-btn dh-btn-ghost"
      onClick={() => postToHost({ type: 'pick_attachments', source: 'workspace', target })}
      title="Search and attach file(s) from this workspace"
    >
      <PaperclipIcon size={13} />
      <span>Workspace</span>
    </button>
    <button
      type="button"
      className="dh-btn dh-btn-ghost"
      onClick={() => postToHost({ type: 'pick_attachments', source: 'external', target })}
      title="Attach external file(s) or image(s) from anywhere on disk"
    >
      <ImageIcon size={13} />
      <span>External</span>
    </button>
    <span className="vx-attach-hint">
      <code>@</code> files · <code>Ctrl+V</code> screenshot
    </span>
  </div>
);
