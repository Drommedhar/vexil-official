import { useMemo } from 'react';
import { createToolDisplayOptions, type SubagentRun, type ToolDisplayOptions } from '@drommedhar/shared';

/** Stays the same object while nothing that affects tool labels changes. */
export function useToolDisplayOptions(subagents: readonly SubagentRun[]): ToolDisplayOptions {
  const relevant = JSON.stringify(
    subagents.map(({ id, role, status, worktreePath }) => ({ id, role, status, worktreePath })),
  );
  return useMemo(() => createToolDisplayOptions(JSON.parse(relevant)), [relevant]);
}
