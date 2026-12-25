import React from 'react';
import type { AttachmentRef } from '@drommedhar/shared';
import { isStandaloneMode, postToHost } from '../vscodeApi.js';
import { FileIcon, ImageIcon, PaperclipIcon, XIcon } from './Icons.js';

export function handleImageTransfer(
  event: ClipboardEvent | DragEvent,
  target: 'composer' | 'dispatch',
): boolean {
  const isDrop = 'dataTransfer' in event;
  const transfer = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
  const allFiles: File[] = Array.from(transfer?.files ?? []);
  if (allFiles.length === 0 && transfer?.items) {
    for (const item of Array.from(transfer.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) allFiles.push(file);
      }
    }
  }
  const images = allFiles.filter((f) => f.type.startsWith('image/'));
  const nonImages = isDrop ? allFiles.filter((f) => !f.type.startsWith('image/')) : [];
  if (images.length === 0 && nonImages.length === 0) return false;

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
  if (nonImages.length > 0) {
    const uploads: Promise<{ name: string; mimeType?: string; dataUrl?: string; path?: string }>[] =
      nonImages.map(
        (file) =>
          new Promise((resolve) => {
            const nativePath = (file as File & { path?: string }).path;
            if (nativePath) {
              resolve({ name: file.name, mimeType: file.type || undefined, path: nativePath });
              return;
            }
            const reader = new FileReader();
            reader.onload = () => {
              resolve({
                name: file.name,
                mimeType: file.type || undefined,
                dataUrl: typeof reader.result === 'string' ? reader.result : undefined,
              });
            };
            reader.onerror = () => resolve({ name: file.name });
            reader.readAsDataURL(file);
          }),
      );
    void Promise.all(uploads).then((files) => {
      const valid = files.filter((f) => f.path || f.dataUrl);
      if (valid.length > 0) {
        postToHost({ type: 'upload_attachments', target, files: valid });
      }
    });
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

export const AttachButtons: React.FC<AttachButtonsProps> = ({ target }) => {
  const standalone = isStandaloneMode();
  return (
    <div className="vx-attach-row">
      {!standalone && (
        <button
          type="button"
          className="dh-btn dh-btn-ghost"
          onClick={() => postToHost({ type: 'pick_attachments', source: 'active_editor', target })}
          title="Attach currently open IDE file (including selected lines)"
        >
          <FileIcon size={13} />
          <span>Active File</span>
        </button>
      )}
      <button
        type="button"
        className="dh-btn dh-btn-ghost"
        onClick={() => postToHost({ type: 'pick_attachments', source: 'workspace', target })}
        title="Search and attach file(s) from this workspace"
      >
        <PaperclipIcon size={13} />
        <span>{standalone ? 'Add Files' : 'Workspace'}</span>
      </button>
      {standalone ? (
        <button
          type="button"
          className="dh-btn dh-btn-ghost"
          onClick={() => postToHost({ type: 'pick_attachments', source: 'images', target })}
          title="Add image(s) or screenshots from disk"
        >
          <ImageIcon size={13} />
          <span>Add Images</span>
        </button>
      ) : (
        <button
          type="button"
          className="dh-btn dh-btn-ghost"
          onClick={() => postToHost({ type: 'pick_attachments', source: 'external', target })}
          title="Attach external file(s) or image(s) from anywhere on disk"
        >
          <ImageIcon size={13} />
          <span>External</span>
        </button>
      )}
      <span className="vx-attach-hint">
        <code>@</code> files · <code>Ctrl+V</code> screenshot{standalone ? ' · Drop files' : ''}
      </span>
    </div>
  );
};
