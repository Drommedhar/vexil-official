import { describe, expect, it } from 'vitest';
import { formatToolCallDisplay, formatToolCallLine } from '../src/toolDisplay.js';

describe('formatToolCallDisplay', () => {
  it('formats wait_for_subagents with resolved role names and timeout', () => {
    const roles = new Map([['run-mxp7wk95-70f845', 'Code Reviewer']]);
    const line = formatToolCallLine(
      {
        name: 'mcp__vexil__wait_for_subagents',
        argsPreview: '{"runIds":["run-mxp7wk95-70f845"],"timeoutSec":280}',
        status: 'running',
      },
      { resolveRunRole: (id) => roles.get(id) },
    );
    expect(line).toBe('⚙ Wait for subagents: Code Reviewer · 280s timeout');

    const eventLine = formatToolCallLine({
      name: 'mcp__vexil__wait_for_subagents',
      argsPreview: '{"runIds":["run-a","run-b"],"waitMode":"any","timeoutSec":0}',
      status: 'running',
    });
    expect(eventLine).toBe('⚙ Wait for subagents: 2 subagents · any finishes · event-driven');
  });

  it('formats peer messaging and todo checklist tools', () => {
    expect(
      formatToolCallLine({
        name: 'mcp__vexil__message_peer',
        argsPreview: '{"targetRole":"UI Agent","message":"Do you own gameui.py?","expectReply":true}',
        status: 'running',
      }),
    ).toBe('⚙ Ask peer: UI Agent · Do you own gameui.py?');

    expect(
      formatToolCallLine({
        name: 'mcp__vexil__update_todo_list',
        argsPreview: '{"todos":[{"text":"Step 1","status":"completed"},{"text":"Step 2","status":"in_progress"}]}',
        status: 'completed',
      }),
    ).toBe('✓ Update checklist: 1/2 · Step 2');
  });

  it('formats spawn, steer, memory, and quota internal tools even with truncated JSON', () => {
    expect(
      formatToolCallLine({
        name: 'mcp__vexil__list_available_models',
        argsPreview: '{}',
        status: 'completed',
      }),
    ).toBe('✓ Check models & quotas');

    expect(
      formatToolCallLine({
        name: 'mcp__vexil__spawn_subagent',
        argsPreview:
          '{"role":"Engine Reviewer","provider":"codex","model":"gpt-6.3-astra","effort":"high","prompt":"Very long truncated',
        status: 'running',
      }),
    ).toBe('⚙ Spawn subagent: Engine Reviewer (codex/gpt-6.3-astra · high)');

    expect(
      formatToolCallLine(
        {
          name: 'mcp__vexil__update_subagent',
          argsPreview: '{"runId":"run-1","mode":"steer","message":"SLOT GRANTED until 18:17"}',
          status: 'completed',
        },
        { resolveRunRole: (id) => (id === 'run-1' ? 'UI Agent' : undefined) },
      ),
    ).toBe('✓ Steer subagent: UI Agent · SLOT GRANTED until 18:17');

    expect(
      formatToolCallLine({
        name: 'mcp__vexil__memory_read',
        argsPreview: '{"path":"handoffs/coordinator.md"}',
        status: 'completed',
      }),
    ).toBe('✓ Read memory: handoffs/coordinator.md');
  });

  it('preserves non-Vexil native tools unchanged', () => {
    const res = formatToolCallDisplay({
      name: 'read_file',
      argsPreview: 'src/index.ts',
    });
    expect(res).toEqual({
      isInternal: false,
      label: 'read_file',
      detail: 'src/index.ts',
    });
  });
});
