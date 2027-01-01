import { z } from 'zod';
import { EffortLevelSchema, PermissionModeSchema, ProviderIdSchema } from './provider.js';
import { AttachmentRefSchema } from './attachment.js';
import { ToolCallRecordSchema } from './subagent.js';

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  thoughts: z.string().optional(),
  provider: ProviderIdSchema.optional(),
  model: z.string().optional(),
  effort: EffortLevelSchema.optional(),
  createdAt: z.string(),
  attachments: z.array(AttachmentRefSchema).optional(),
  subagentIds: z.array(z.string()).optional(),
  toolCalls: z.array(ToolCallRecordSchema).optional(),
  isStreaming: z.boolean().optional(),
  isSteer: z.boolean().optional(),
  steerStatus: z.enum(['pending', 'accepted', 'rejected']).optional(),
  steerDelivery: z.string().optional(),
  steerError: z.string().optional(),
  error: z.string().optional(),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const QueuedChatMessageSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  effort: EffortLevelSchema,
  permissionMode: PermissionModeSchema,
  attachments: z.array(AttachmentRefSchema).optional(),
  queuedAt: z.string(),
});
export type QueuedChatMessage = z.infer<typeof QueuedChatMessageSchema>;

export const UserQuestionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type UserQuestionOption = z.infer<typeof UserQuestionOptionSchema>;

export const UserQuestionItemSchema = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  options: z.array(UserQuestionOptionSchema).default([]),
  allowMultiple: z.boolean().optional(),
});
export type UserQuestionItem = z.infer<typeof UserQuestionItemSchema>;

export const PendingUserQuestionSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  role: z.string().min(1),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  title: z.string().optional(),
  questions: z.array(UserQuestionItemSchema).min(1),
  forwardedFromSubagent: z
    .object({
      questionId: z.string().optional(),
      runId: z.string(),
      role: z.string(),
      provider: ProviderIdSchema,
      model: z.string(),
    })
    .optional(),
  createdAt: z.string(),
});
export type PendingUserQuestion = z.infer<typeof PendingUserQuestionSchema>;

export const PendingSubagentQuestionSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  parentRunId: z.string().optional(),
  role: z.string().min(1),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  question: z.string().min(1),
  context: z.string().optional(),
  options: z.array(UserQuestionOptionSchema).default([]),
  status: z.enum(['waiting_coordinator', 'escalated_to_user', 'answered']),
  answer: z.string().optional(),
  answeredBy: z.enum(['coordinator', 'user']).optional(),
  createdAt: z.string(),
});
export type PendingSubagentQuestion = z.infer<typeof PendingSubagentQuestionSchema>;

export const OrchestratorActivitySchema = z.object({
  phase: z.enum([
    'idle',
    'thinking',
    'streaming',
    'waiting_for_agents',
    'waiting_for_quota',
    'calling_tool',
    'waiting_for_user',
  ]),
  label: z.string(),
  detail: z.string().optional(),
  latestStep: z.string().optional(),
  startedAt: z.string().optional(),
  waitingRunIds: z.array(z.string()).optional(),
});
export type OrchestratorActivity = z.infer<typeof OrchestratorActivitySchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  provider: ProviderIdSchema,
  toolName: z.string().min(1),
  summary: z.string(),
  argsPreview: z.string(),
  createdAt: z.string(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ChatConversationMetaSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
  messageCount: z.number().int().min(0),
  lastProvider: ProviderIdSchema.optional(),
  lastModel: z.string().optional(),
  preview: z.string(),
});
export type ChatConversationMeta = z.infer<typeof ChatConversationMetaSchema>;

export const ChatConversationSchema = z.object({
  meta: ChatConversationMetaSchema,
  unattended: z.boolean().optional(),
  savedQuestions: z.array(PendingUserQuestionSchema).optional(),
  followUp: PendingUserQuestionSchema.optional(),
  messages: z.array(ChatMessageSchema),
  orchestratorSessionByProvider: z.object({
    codex: z.string().optional(),
    claude: z.string().optional(),
    antigravity: z.string().optional(),
    lmstudio: z.string().optional(),
    colab: z.string().optional(),
  }),
});
export type ChatConversation = z.infer<typeof ChatConversationSchema>;
