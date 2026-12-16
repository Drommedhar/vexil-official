import React, { useEffect, useRef, useState } from 'react';
import type { HostToWebviewMessage } from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import type { EditorView } from '@codemirror/view';
import { MarkdownInput } from './MarkdownInput.js';
import { FileIcon, ImageIcon } from './Icons.js';

export interface FileSuggestionItem {
  relativePath: string;
  absolutePath: string;
  basename: string;
  isImage: boolean;
}

interface AtMentionTextareaProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  target: 'composer' | 'dispatch';
  popupPosition?: 'above' | 'below';
  onSubmit?: () => void;
  onCtrlSubmit?: () => void;
  style?: React.CSSProperties;
}

interface MentionMatch {
  start: number;
  end: number;
  query: string;
}

function findActiveAtMention(text: string, caret: number): MentionMatch | null {
  const before = text.slice(0, caret);
  const match = /(^|[\s(])@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? '';
  const atIndex = before.length - query.length - 1;
  return { start: atIndex, end: caret, query };
}

export const AtMentionTextarea: React.FC<AtMentionTextareaProps> = ({
  value,
  onChange,
  placeholder,
  target,
  popupPosition = 'above',
  onSubmit,
  onCtrlSubmit,
  style,
}) => {
  const viewRef = useRef<EditorView | null>(null);
  const activeReqIdRef = useRef<string>('');
  const [mention, setMention] = useState<MentionMatch | null>(null);
  const [suggestions, setSuggestions] = useState<FileSuggestionItem[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    const onMessage = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (!msg || msg.type !== 'workspace_file_suggestions') return;
      if (msg.requestId !== activeReqIdRef.current) return;
      setSuggestions(msg.items);
      setSelectedIndex(0);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const dismiss = () => {
    activeReqIdRef.current = '';
    setMention(null);
    setSuggestions([]);
  };

  const refreshMentionState = (nextText: string, caretPos: number) => {
    const found = findActiveAtMention(nextText, caretPos);
    if (!found) {
      if (activeReqIdRef.current) dismiss();
      return;
    }
    setMention(found);
    const reqId = `${target}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    activeReqIdRef.current = reqId;
    postToHost({
      type: 'search_workspace_files',
      query: found.query,
      requestId: reqId,
    });
  };

  const acceptSuggestion = (item: FileSuggestionItem) => {
    const view = viewRef.current;
    if (!mention || !view) return;
    const insert = `@${item.relativePath} `;
    view.dispatch({
      changes: { from: mention.start, to: mention.end, insert },
      selection: { anchor: mention.start + insert.length },
      scrollIntoView: true,
    });
    view.focus();
    dismiss();

    postToHost({
      type: 'attach_by_path',
      path: item.absolutePath,
      target,
    });
  };

  const isPopupOpen = Boolean(mention && suggestions.length > 0);

  const handleKeyDown = (event: KeyboardEvent): boolean => {
    if (isPopupOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setSelectedIndex(index => (index + step + suggestions.length) % suggestions.length);
        return true;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const item = suggestions[selectedIndex];
        if (item) acceptSuggestion(item);
        return true;
      }
      if (event.key === 'Escape') {
        dismiss();
        return true;
      }
    }
    if (event.key !== 'Enter' || event.shiftKey) return false;
    const submit = event.ctrlKey || event.metaKey ? onCtrlSubmit : onSubmit;
    if (!submit) return false;
    dismiss();
    submit();
    return true;
  };

  return (
    <div className="dh-mention-wrap" style={style}>
      {isPopupOpen && (
        <div
          className={`dh-mention-popup ${popupPosition === 'below' ? 'below' : ''}`}
          role="listbox"
        >
          <div className="dh-mention-header">
            Workspace files matching <code>@{mention?.query || ''}</code> (Enter/Tab to attach)
          </div>
          {suggestions.map((item, idx) => (
            <button
              key={item.absolutePath}
              type="button"
              role="option"
              aria-selected={idx === selectedIndex}
              className={`dh-mention-item ${idx === selectedIndex ? 'selected' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                acceptSuggestion(item);
              }}
              onMouseEnter={() => setSelectedIndex(idx)}
            >
              <span className="dh-att-badge">
                {item.isImage ? <ImageIcon size={12} /> : <FileIcon size={12} />}
              </span>
              <span className="dh-mention-base">{item.basename}</span>
              <span className="dh-mention-path">{item.relativePath}</span>
            </button>
          ))}
        </div>
      )}

      <MarkdownInput
        viewRef={viewRef}
        value={value}
        placeholder={placeholder}
        target={target}
        onChange={onChange}
        onCaret={refreshMentionState}
        onKeyDown={handleKeyDown}
        onBlur={dismiss}
      />
    </div>
  );
};
