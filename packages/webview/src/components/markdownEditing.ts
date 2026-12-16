import { history, historyKeymap, indentWithTab, insertNewlineAndIndent, isolateHistory, standardKeymap } from '@codemirror/commands';
import { commonmarkLanguage, deleteMarkupBackward, insertNewlineContinueMarkupCommand } from '@codemirror/lang-markdown';
import { HighlightStyle, indentUnit, Language, syntaxHighlighting } from '@codemirror/language';
import { EditorState, type StateCommand } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { styleTags, tags } from '@lezer/highlight';
import { GFM, MarkdownParser } from '@lezer/markdown';

const bullet = tags.special(tags.list);
const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

export const newMarkdownLine: StateCommand = target =>
  continueMarkup(target) || insertNewlineAndIndent(target);

const { data, parser } = commonmarkLanguage;
if (!(parser instanceof MarkdownParser)) throw new Error('Expected the CommonMark parser');

export const markdownEditing = [
  new Language(data, parser.configure([
    GFM, { props: [styleTags({ 'BulletList/ListItem/ListMark': bullet })] },
  ])),
  syntaxHighlighting(HighlightStyle.define([
    { tag: bullet, class: 'vx-md-bullet' },
    { tag: tags.heading, class: 'vx-md-heading' },
    { tag: tags.strong, class: 'vx-md-strong' },
    { tag: tags.emphasis, class: 'vx-md-emphasis' },
    { tag: tags.strikethrough, class: 'vx-md-strike' },
    { tag: tags.monospace, class: 'vx-md-code' },
    { tag: tags.quote, class: 'vx-md-quote' },
    { tag: [tags.link, tags.url], class: 'vx-md-link' },
    { tag: tags.processingInstruction, class: 'vx-md-mark' },
  ])),
  EditorView.lineWrapping,
  EditorState.tabSize.of(2),
  indentUnit.of('  '),
  history(),
  EditorState.transactionExtender.of(tr =>
    tr.isUserEvent('input.indent') || tr.isUserEvent('delete.dedent')
      ? { annotations: isolateHistory.of('full') }
      : null),
  keymap.of([
    { key: 'Enter', run: newMarkdownLine, shift: newMarkdownLine },
    { key: 'Backspace', run: deleteMarkupBackward },
    indentWithTab,
    ...historyKeymap,
    ...standardKeymap,
  ]),
];
