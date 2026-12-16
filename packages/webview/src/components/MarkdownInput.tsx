import { useLayoutEffect, useRef } from 'react';
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, placeholder } from '@codemirror/view';
import { handleImageTransfer } from './AttachmentStrip.js';
import { markdownEditing } from './markdownEditing.js';

interface MarkdownInputProps {
  viewRef: React.RefObject<EditorView | null>;
  value: string;
  placeholder: string;
  target: 'composer' | 'dispatch';
  onChange: (value: string) => void;
  onCaret: (text: string, position: number) => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
  onBlur: () => void;
}

export function MarkdownInput(props: MarkdownInputProps) {
  const parent = useRef<HTMLDivElement>(null);
  const latest = useRef(props);
  const hint = useRef(new Compartment());
  const extensions = useRef<Extension>([]);
  const { viewRef, value, placeholder: hintText } = props;

  useLayoutEffect(() => {
    latest.current = props;
  });

  useLayoutEffect(() => {
    if (!parent.current) return;
    extensions.current = [
      markdownEditing,
      hint.current.of(placeholder(latest.current.placeholder)),
      EditorView.contentAttributes.of({
        'aria-label': latest.current.target === 'composer' ? 'Message the orchestrator' : 'Subagent prompt',
        'aria-multiline': 'true',
        'aria-description': 'Shift+Enter for a new line. Tab to indent, Shift+Tab to outdent. Escape then Tab to leave.',
      }),
      Prec.highest(EditorView.domEventHandlers({
        keydown: (event, editor) =>
          !event.isComposing && !editor.composing && latest.current.onKeyDown(event),
        paste: event => handleImageTransfer(event, latest.current.target),
        drop: event => handleImageTransfer(event, latest.current.target),
        blur: () => latest.current.onBlur(),
      })),
      EditorView.updateListener.of(update => {
        if (!update.docChanged && !update.selectionSet) return;
        const text = update.state.doc.toString();
        if (update.docChanged) latest.current.onChange(text);
        const range = update.state.selection.main;
        latest.current.onCaret(text, range.empty ? range.head : 0);
      }),
    ];
    const view = new EditorView({
      parent: parent.current,
      doc: latest.current.value,
      extensions: extensions.current,
    });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
  }, [viewRef]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || view.state.doc.toString() === value) return;
    // A sent draft must not reappear when undoing edits to the next message.
    view.setState(EditorState.create({ doc: value, extensions: extensions.current }));
    view.dispatch({ effects: hint.current.reconfigure(placeholder(latest.current.placeholder)) });
  }, [value, viewRef]);

  useLayoutEffect(() => {
    viewRef.current?.dispatch({ effects: hint.current.reconfigure(placeholder(hintText)) });
  }, [hintText, viewRef]);

  return <div ref={parent} className="vx-markdown-input" />;
}
