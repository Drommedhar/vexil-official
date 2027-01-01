export const TODO_LIST_ITEMS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['text', 'status'],
    properties: {
      id: { type: 'string' },
      text: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
    },
  },
};

export const workerChecklistTool = {
  name: 'update_todo_list',
  description: 'Set todos once. For sequential work send only completedThrough (number of finished steps, starting at 0). The next step becomes active. Send full todos for blockers or changes.',
  inputSchema: {
    type: 'object',
    properties: {
      todos: TODO_LIST_ITEMS_SCHEMA,
      completedThrough: { type: 'integer', minimum: 0 },
    },
  },
};
