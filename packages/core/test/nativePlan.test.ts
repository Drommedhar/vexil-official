import { expect, it } from 'vitest';
import { nativePlan } from '../src/providers/nativePlan.js';

it('normalizes Codex and Claude plans without accepting malformed partial updates', () => {
  const expected = [{ id: 'todo-1', text: 'Verify', status: 'in_progress' }];
  expect(nativePlan([{ step: 'Verify', status: 'inProgress' }])).toEqual(expected);
  expect(nativePlan([{ content: 'Verify', status: 'in_progress' }])).toEqual(expected);
  expect(nativePlan([{ step: 'Verify', status: 'completed' }, {}])).toBeUndefined();
  expect(nativePlan([])).toBeUndefined();
});
