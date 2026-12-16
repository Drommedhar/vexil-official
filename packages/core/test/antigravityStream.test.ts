import { describe, expect, it } from 'vitest';
import { mapAgyStepUpdateToEvents } from '../src/providers/antigravity/antigravityAdapter.js';

describe('Antigravity stream-json step_update mapping', () => {
  it('emits tool_start on ACTIVE state with tool_info.parameters and tool_result on DONE', () => {
    const started = new Set<string>();

    const startEvents = mapAgyStepUpdateToEvents(
      {
        conversation_id: 'conv-1',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: {
          name: 'read_file',
          parameters: { Path: 'd:\\git\\repo\\src\\index.ts' },
        },
      },
      started,
    );

    expect(startEvents).toHaveLength(1);
    expect(startEvents[0]).toMatchObject({
      type: 'tool_start',
      toolCall: {
        id: 'agy-step-2',
        name: 'read_file',
        argsPreview: 'd:\\git\\repo\\src\\index.ts',
        status: 'running',
      },
    });

    // Repeated ACTIVE updates for the same step_index must not duplicate tool_start
    const repeatEvents = mapAgyStepUpdateToEvents(
      {
        conversation_id: 'conv-1',
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
      },
      started,
    );
    expect(repeatEvents).toHaveLength(0);

    const doneEvents = mapAgyStepUpdateToEvents(
      {
        conversation_id: 'conv-1',
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: {
          name: 'read_file',
          parameters: { Path: 'd:\\git\\repo\\src\\index.ts' },
          output: '9 lines, 310 bytes',
        },
      },
      started,
    );

    expect(doneEvents).toEqual([
      {
        type: 'tool_result',
        toolId: 'agy-step-2',
        status: 'completed',
        resultPreview: '9 lines, 310 bytes',
      },
    ]);
  });

  it('backfills tool_start if a tool completes in a single DONE frame without prior ACTIVE', () => {
    const started = new Set<string>();
    const events = mapAgyStepUpdateToEvents(
      {
        step_index: 5,
        state: 'ERROR',
        step_type: 'tool',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'git status -s' },
          error: 'exit code 1',
        },
      },
      started,
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'tool_start',
      toolCall: { id: 'agy-step-5', name: 'run_command', argsPreview: 'git status -s' },
    });
    expect(events[1]).toEqual({
      type: 'tool_result',
      toolId: 'agy-step-5',
      status: 'failed',
      resultPreview: 'exit code 1',
    });
  });
});
