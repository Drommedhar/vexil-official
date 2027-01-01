export const askUserTool = {
  name: 'ask_user',
  description:
    'Required for user decisions. Bundle related questions into one card. Wait for the reply before sending another card. Unattended mode saves the card and returns immediately.',
  inputSchema: {
    type: 'object',
    required: ['questions'],
    properties: {
      title: { type: 'string', description: 'Optional card title' },
      relayToSubagentQuestionId: {
        type: 'string',
        description: 'Optional pending subagent question ID to auto-unblock with the user answer',
      },
      questions: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['question'],
          properties: {
            id: { type: 'string' },
            question: { type: 'string' },
            allowMultiple: { type: 'boolean', default: false },
            options: {
              type: 'array',
              items: {
                type: 'object',
                required: ['label'],
                properties: {
                  label: { type: 'string' },
                  description: { type: 'string' },
                  recommended: { type: 'boolean' },
                },
              },
            },
          },
        },
      },
    },
  },
};
