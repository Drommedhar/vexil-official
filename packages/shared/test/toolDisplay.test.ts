import { describe, expect, it } from 'vitest';
import {
  createToolDisplayOptions,
  formatToolCallDisplay,
  formatToolCallLine,
} from '../src/toolDisplay.js';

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

  it('resolves agent names from Bash worktree paths, truncated run IDs, and wait commands', () => {
    const opts = createToolDisplayOptions([
      {
        id: 'run-mxrp3dq2-92ffba',
        role: 'UI Agent',
        status: 'running',
        worktreePath: 'D:\\git\\EnhancedSCCTEngine\\.vexil\\worktrees\\run-mxrp3dq2-92ffba',
      },
      {
        id: 'run-mxrp9999-abcdef',
        role: 'Merge Worker',
        status: 'running',
      },
    ]);

    // Truncated Bash JSON line with prefix-truncated run ID (exact pattern seen in live UI)
    const truncatedBash = formatToolCallLine(
      {
        name: 'Bash',
        argsPreview: '{"command":"P=/d/git/EnhancedSCCTEngine/.vexil/worktrees/run-mxrp3dq2-92ffb',
        status: 'running',
      },
      opts,
    );
    expect(truncatedBash).toBe('⚙ Bash: UI Agent · P=[UI Agent worktree]');
    expect(truncatedBash).not.toContain('{"command"');

    // Bash wait/poll loop referencing an agent worktree clearly states "Waiting on <Agent>"
    const waitingBash = formatToolCallLine(
      {
        name: 'Bash',
        argsPreview:
          '{"description":"Wait for UI build","command":"P=/d/git/EnhancedSCCTEngine/.vexil/worktrees/run-mxrp3dq2-92ffba && while [ ! -f $P/done ]; do sleep 5; done"}',
        status: 'running',
      },
      opts,
    );
    expect(waitingBash).toBe('⚙ Bash: Waiting on UI Agent · Wait for UI build');

    // File tool targeting a subagent worktree surfaces the agent name and relative path
    const readWorktree = formatToolCallLine(
      {
        name: 'Read',
        argsPreview:
          '{"file_path":"D:/git/EnhancedSCCTEngine/.vexil/worktrees/run-mxrp3dq2-92ffba/src/ui.cpp"}',
        status: 'running',
      },
      opts,
    );
    expect(readWorktree).toBe('⚙ Read: UI Agent · [UI Agent]/src/ui.cpp');

    // wait_for_subagents with empty runIds still lists the active running agents
    const waitAll = formatToolCallLine(
      {
        name: 'mcp__vexil__wait_for_subagents',
        argsPreview: '{}',
        status: 'running',
      },
      opts,
    );
    expect(waitAll).toBe('⚙ Wait for subagents: UI Agent, Merge Worker · event-driven');
  });
});
