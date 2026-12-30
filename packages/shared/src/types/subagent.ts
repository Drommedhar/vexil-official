import { z } from 'zod';
import {
  EffortLevelSchema,
  PermissionModeSchema,
  ProviderIdSchema,
  WorkspaceModeSchema,
} from './provider.js';
import { AttachmentRefSchema } from './attachment.js';
import { RemotePlatformSchema } from './network.js';

export const SubagentStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'waiting_for_quota',
  'completed',
  'failed',
  'cancelled',
]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

export const LiveUpdateModeSchema = z.enum(['steer', 'interrupt_now', 'queue']);
export type LiveUpdateMode = z.infer<typeof LiveUpdateModeSchema>;

export const LiveUpdateStatusSchema = z.enum([
  'queued',
  'injected_mid_turn',
  'interrupted_and_resumed',
  'delivered_next_turn',
  'acknowledged',
  'failed',
]);
export type LiveUpdateStatus = z.infer<typeof LiveUpdateStatusSchema>;

export const LiveUpdateSourceSchema = z.enum(['user', 'orchestrator', 'broadcast', 'peer']);
export type LiveUpdateSource = z.infer<typeof LiveUpdateSourceSchema>;

export const LiveUpdateRecordSchema = z.object({
  updateId: z.string().min(1),
  runId: z.string().min(1),
  message: z.string().min(1),
  mode: LiveUpdateModeSchema,
  source: LiveUpdateSourceSchema,
  status: LiveUpdateStatusSchema,
  requestedAt: z.string(),
  deliveredAt: z.string().optional(),
  newModel: z.string().optional(),
  newEffort: EffortLevelSchema.optional(),
  attachments: z.array(AttachmentRefSchema).optional(),
  error: z.string().optional(),
});
export type LiveUpdateRecord = z.infer<typeof LiveUpdateRecordSchema>;

export const ToolCallRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  argsPreview: z.string(),
  status: z.enum(['running', 'completed', 'failed']),
  resultPreview: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const SubagentPresetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  effort: EffortLevelSchema,
  permissionMode: PermissionModeSchema,
  workspaceMode: WorkspaceModeSchema,
  systemPrompt: z.string().optional(),
});
export type SubagentPreset = z.infer<typeof SubagentPresetSchema>;

export const SubagentTodoStatusSchema = z.enum(['pending', 'in_progress', 'completed', 'blocked']);
export type SubagentTodoStatus = z.infer<typeof SubagentTodoStatusSchema>;

export const SubagentTodoItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  status: SubagentTodoStatusSchema.default('pending'),
});
export type SubagentTodoItem = z.infer<typeof SubagentTodoItemSchema>;

/** A folder outside the project that the orchestrator makes available to a subagent. */
export const SharedFolderGrantSchema = z.object({
  path: z.string().min(1),
  access: z.enum(['read-only', 'read-write']).default('read-only'),
});
export type SharedFolderGrant = z.infer<typeof SharedFolderGrantSchema>;

export const SpawnSubagentRequestSchema = z.object({
  role: z.string().min(1),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  effort: EffortLevelSchema.default('default'),
  prompt: z.string().min(1),
  systemPrompt: z.string().optional(),
  permissionMode: PermissionModeSchema.default('read-only'),
  workspaceMode: WorkspaceModeSchema.default('shared'),
  cwd: z.string().optional(),
  targetHost: z.string().optional(),
  targetWorkspaceRoot: z.string().optional(),
  parentRunId: z.string().optional(),
  conversationId: z.string().optional(),
  turnMessageId: z.string().optional(),
  attachments: z.array(AttachmentRefSchema).optional(),
  todos: z.array(SubagentTodoItemSchema).optional(),
  sharedFolders: z.array(SharedFolderGrantSchema).optional(),
});
export type SpawnSubagentRequest = z.infer<typeof SpawnSubagentRequestSchema>;

export const SubagentRunSchema = z.object({
  id: z.string().min(1),
  parentRunId: z.string().optional(),
  conversationId: z.string().optional(),
  turnMessageId: z.string().optional(),
  role: z.string().min(1),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  effort: EffortLevelSchema,
  permissionMode: PermissionModeSchema,
  workspaceMode: WorkspaceModeSchema,
  cwd: z.string(),
  hostId: z.string().optional(),
  hostname: z.string().optional(),
  hostPlatform: RemotePlatformSchema.optional(),
  remoteRunId: z.string().optional(),
  remoteWorkspaceRoot: z.string().optional(),
  /** Runs on another PC inside this PC's folder; `cwd` and `worktreePath` are paths on this PC. */
  sharedFolder: z.boolean().optional(),
  /** Folders outside the project that this subagent may use; paths on this PC. */
  sharedFolders: z.array(SharedFolderGrantSchema).optional(),
  worktreePath: z.string().optional(),
  sessionId: z.string().optional(),
  accountName: z.string().optional(),
  status: SubagentStatusSchema,
  prompt: z.string(),
  attachments: z.array(AttachmentRefSchema).optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  outputText: z.string(),
  thoughtsText: z.string(),
  lastActivityKind: z.enum(['thought', 'tool', 'text']).optional(),
  thoughtsUpdatedAt: z.string().optional(),
  latestStep: z.string().optional(),
  fallbackNotice: z.string().optional(),
  toolCalls: z.array(ToolCallRecordSchema),
  /** Set where toolCalls holds only the latest ones. */
  toolCallCount: z.number().int().min(0).optional(),
  updates: z.array(LiveUpdateRecordSchema),
  todos: z.array(SubagentTodoItemSchema).default([]),
  error: z.string().optional(),
  changedFiles: z.array(z.string()).optional(),
});
export type SubagentRun = z.infer<typeof SubagentRunSchema>;
