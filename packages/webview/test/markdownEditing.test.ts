import { describe, expect, it } from 'vitest';
import { EditorState, type StateCommand } from '@codemirror/state';
import { indentLess, indentMore, undo } from '@codemirror/commands';
import { markdownEditing, newMarkdownLine } from '../src/components/markdownEditing.js';

function draft(doc: string, anchor = doc.length) {
  let state = EditorState.create({
    doc, selection: { anchor, head: doc.length }, extensions: markdownEditing,
  });
  return (command: StateCommand) => {
    command({ state, dispatch: tr => { state = tr.state; } });
    return state.doc.toString();
  };
}

describe('composer Markdown', () => {
  it.each([
    ['- first', '- first\n- '],
    ['1. first', '1. first\n2. '],
    ['> quote', '> quote\n> '],
    ['- first\n- ', '- first\n'],
    ['- first\n  - nested', '- first\n  - nested\n  - '],
    ['  indented', '  indented\n  '],
    ['```\n- code', '```\n- code\n'],
  ])('continues or exits the current block in %j', (text, expected) => {
    expect(draft(text)(newMarkdownLine)).toBe(expected);
  });

  it('indents selected lines together, outdents and supports undo', () => {
    const apply = draft('- one\n- two', 0);
    expect(apply(indentMore)).toBe('  - one\n  - two');
    expect(apply(indentLess)).toBe('- one\n- two');
    expect(apply(undo)).toBe('  - one\n  - two');
  });
});
