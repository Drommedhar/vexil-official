import React, { useContext, useEffect, useRef, useState } from 'react';
import type { HostToWebviewMessage } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { absoluteFilePath, stripPathLocationSuffix } from './pathLinks.js';
import { workspaceImage, workspaceImagePath, type ImageRoot } from './workspaceImage.js';

export const MarkdownWorkspace = React.createContext<ImageRoot | undefined>(undefined);

export function imageWorkspace(path?: string, remote = false): ImageRoot | undefined {
  const metadata = !remote && typeof document !== 'undefined'
    ? document.querySelector<HTMLMetaElement>('meta[name="vexil-workspace"]')?.content : undefined;
  if (metadata) return JSON.parse(decodeURIComponent(metadata));
  return path ? { path, uri: '' } : undefined;
}

function useImagePreview(path: string, root?: ImageRoot) {
  const [preview, setPreview] = useState<string>();
  const direct = workspaceImage(path.startsWith('data:') ? path : encodeURI(path), root);
  const relative = !direct && root ? workspaceImagePath(path, root.path) : undefined;
  useEffect(() => {
    setPreview(undefined);
    if (!relative) return;
    const requestId = crypto.randomUUID();
    const receive = ({ data }: MessageEvent<HostToWebviewMessage>) => {
      if (data?.type !== 'workspace_image' || data.requestId !== requestId) return;
      window.removeEventListener('message', receive);
      setPreview(data.dataUrl);
    };
    window.addEventListener('message', receive);
    postToHost({ type: 'preview_workspace_image', path: relative, requestId });
    return () => window.removeEventListener('message', receive);
  }, [relative, root]);
  return direct ?? preview;
}

export function MarkdownFile({ label, path, asCode }: { label: string; path: string; asCode?: boolean }) {
  const root = useContext(MarkdownWorkspace);
  const src = useImagePreview(path, root);
  const dialog = useRef<HTMLDialogElement>(null);
  const [failed, setFailed] = useState<string>();
  const embedded = path.startsWith('data:');
  const full = embedded ? '' : absoluteFilePath(path, root?.path);
  const caption = stripPathLocationSuffix(label) === path
    ? full + label.slice(path.length) : label || full;
  const className = asCode ? 'dh-inline-code dh-path-link' : 'dh-path-link';
  if (!src || failed === src) {
    if (embedded) return <span>Image unavailable</span>;
    return (
      <button type="button" className={className} title={`Open in Explorer: ${full}`}
        onClick={() => postToHost({ type: 'reveal_in_explorer', path })}>
        {caption}
      </button>
    );
  }
  return (
    <>
      <button type="button" className={`${className} dh-image-preview`}
        title={`Expand image ${full}`} onClick={() => dialog.current?.showModal()}>
        {caption}
        <img className="dh-md-image" src={src} alt={label} loading="lazy" onError={() => setFailed(src)} />
      </button>
      <dialog className="dh-image-dialog" ref={dialog} aria-label={caption || 'Image preview'}
        onClick={() => dialog.current?.close()}>
        <button type="button" aria-label="Close preview" className="dh-btn">Close ×</button>
        <img src={src} alt={label} loading="lazy" />
      </dialog>
    </>
  );
}
