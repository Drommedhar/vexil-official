import { SubagentTodoStatusSchema, type SubagentTodoItem } from '@drommedhar/shared';

export function nativePlan(items: unknown): SubagentTodoItem[] | undefined {
  if (!Array.isArray(items) || !items.length) return;
  const todos: SubagentTodoItem[] = [];
  for (const item of items) {
    const text = item?.step ?? item?.content;
    const status = SubagentTodoStatusSchema.safeParse(
      item?.status === 'inProgress' ? 'in_progress' : item?.status,
    );
    if (typeof text !== 'string' || !text.trim() || !status.success) return;
    todos.push({ id: `todo-${todos.length + 1}`, text: text.trim(), status: status.data });
  }
  return todos;
}
