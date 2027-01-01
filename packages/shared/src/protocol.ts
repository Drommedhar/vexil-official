import { z } from 'zod';
import {
  CliProviderIdSchema,
  CliProviderUpdateStatusSchema,
  CliUpdateConfigSchema,
  ColabSessionSchema,
  ColabModelCheckSchema,
  EffortLevelSchema,
  LmStudioConfigSchema,
  LmStudioModelInfoSchema,
  ModelDescriptorSchema,
  PermissionModeSchema,
  ProviderIdSchema,
  ProviderAccountActionSchema,
  VexilUpdateConfigSchema,
  VexilUpdateModeSchema,
  VexilUpdateStatusSchema,
  WorkspaceModeSchema,
} from './types/provider.js';
import { ProviderQuotaSnapshotSchema, UsageDisplayModeSchema, UsageResetSchema } from './types/quota.js';
import {
  LiveUpdateModeSchema,
  SpawnSubagentRequestSchema,
  SubagentPresetSchema,
  SubagentRunSchema,
} from './types/subagent.js';
import { MemoryEntryMetaSchema, MemoryScopeSchema, MemoryWriteInputSchema } from './types/memory.js';
import { AttachmentRefSchema } from './types/attachment.js';
import {
  ApprovalRequestSchema,
  ChatConversationMetaSchema,
  ChatMessageSchema,
  OrchestratorActivitySchema,
  PendingSubagentQuestionSchema,
  PendingUserQuestionSchema,
  QueuedChatMessageSchema,
} from './types/chat.js';
import { OrchestratorPolicySchema, UsageCapPolicySchema } from './types/policy.js';
import {
  ClusterConfigSchema,
  ClusterNodeInfoSchema,
  RemoteStateSnapshotSchema,
  StandaloneWorkspaceStateSchema,
} from './types/network.js';

export const HarnessStateSnapshotSchema = z.object({
  quotas: z.object({
    codex: ProviderQuotaSnapshotSchema,
    claude: ProviderQuotaSnapshotSchema,
    antigravity: ProviderQuotaSnapshotSchema,
    lmstudio: ProviderQuotaSnapshotSchema,
    colab: ProviderQuotaSnapshotSchema.default({
      provider: 'colab', availability: 'disabled', buckets: [],
      fetchedAt: new Date(0).toISOString(), source: 'cache', isStale: true,
    }),
  }),
  usageResets: z.array(UsageResetSchema).optional(),
  models: z.array(ModelDescriptorSchema),
  colabModelCheck: ColabModelCheckSchema.optional(),
  lmStudioConfig: LmStudioConfigSchema,
  lmStudioCatalog: z.array(LmStudioModelInfoSchema),
  cliUpdateConfig: CliUpdateConfigSchema,
  cliUpdates: z.object({
    codex: CliProviderUpdateStatusSchema,
    claude: CliProviderUpdateStatusSchema,
    antigravity: CliProviderUpdateStatusSchema,
  }),
  vexilUpdateConfig: VexilUpdateConfigSchema.optional(),
  vexilUpdateStatus: VexilUpdateStatusSchema.optional(),
  activeConversationId: z.string(),
  workspaceRoot: z.string().optional(),
  unattended: z.boolean().optional(),
  savedQuestions: z.array(PendingUserQuestionSchema).optional(),
  conversations: z.array(ChatConversationMetaSchema),
  messages: z.array(ChatMessageSchema),
  /** Older messages of the conversation that `messages` leaves out. */
  earlierMessageCount: z.number().int().min(0).optional(),
  queuedMessages: z.array(QueuedChatMessageSchema),
  subagents: z.array(SubagentRunSchema),
  presets: z.array(SubagentPresetSchema),
  pendingApprovals: z.array(ApprovalRequestSchema),
  pendingQuestions: z.array(PendingUserQuestionSchema),
  pendingSubagentQuestions: z.array(PendingSubagentQuestionSchema),
  orchestratorActivity: OrchestratorActivitySchema,
  initialQuotaSyncDone: z.boolean(),
  memoryEntries: z.array(MemoryEntryMetaSchema),
  memoryWorkspaceDir: z.string(),
  memoryGlobalDir: z.string().optional(),
  usageDisplayMode: UsageDisplayModeSchema,
  orchestratorConfig: z.object({
    provider: ProviderIdSchema,
    model: z.string(),
    effort: EffortLevelSchema,
    permissionMode: PermissionModeSchema,
  }),
  orchestratorPolicy: OrchestratorPolicySchema,
  usageCapPolicy: UsageCapPolicySchema,
  clusterConfig: ClusterConfigSchema.optional(),
  clusterNodes: z.array(ClusterNodeInfoSchema).optional(),
  showHiddenModels: z.boolean(),
  isOrchestratorBusy: z.boolean(),
  activeOrchestratorRun: z
    .object({
      runId: z.string(),
      provider: ProviderIdSchema,
      model: z.string(),
      effort: EffortLevelSchema,
    })
    .optional(),
  cleanStopState: z
    .object({
      active: z.boolean(),
      phase: z.enum(['stopping_subagents', 'stopping_orchestrator']),
      remainingSubagentIds: z.array(z.string()),
      startedAt: z.string(),
    })
    .optional(),
});
export type HarnessStateSnapshot = z.infer<typeof HarnessStateSnapshotSchema>;

export const WebviewToHostMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }),
  ProviderAccountActionSchema,
  z.object({
    type: z.literal('refresh_usage'),
    provider: ProviderIdSchema.optional(),
    allowProbe: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('send_chat'),
    text: z.string(),
    provider: ProviderIdSchema,
    model: z.string().min(1),
    effort: EffortLevelSchema,
    permissionMode: PermissionModeSchema,
    attachments: z.array(AttachmentRefSchema).optional(),
    busyMode: z.enum(['queue', 'steer']).optional(),
  }),
  z.object({
    type: z.literal('steer_orchestrator'),
    text: z.string(),
    attachments: z.array(AttachmentRefSchema).optional(),
    queuedMessageId: z.string().optional(),
  }),
  z.object({ type: z.literal('show_earlier_messages') }),
  z.object({
    type: z.literal('remove_queued_message'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('run_queued_now'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('clear_queued_messages'),
  }),
  z.object({
    type: z.literal('stop_orchestrator'),
  }),
  z.object({
    type: z.literal('clean_stop_session'),
    note: z.string().optional(),
  }),
  z.object({
    type: z.literal('force_switch_orchestrator'),
    provider: ProviderIdSchema,
    model: z.string().min(1),
    effort: EffortLevelSchema,
    permissionMode: PermissionModeSchema.optional(),
    note: z.string().optional(),
  }),
  z.object({
    type: z.literal('clear_chat'),
  }),
  z.object({
    type: z.literal('new_conversation'),
  }),
  z.object({
    type: z.literal('select_conversation'),
    conversationId: z.string().min(1),
  }),
  z.object({
    type: z.literal('rename_conversation'),
    conversationId: z.string().min(1),
    title: z.string().min(1),
  }),
  z.object({
    type: z.literal('delete_conversation'),
    conversationId: z.string().min(1),
  }),
  z.object({
    type: z.literal('spawn_subagent'),
    request: SpawnSubagentRequestSchema,
  }),
  z.object({
    type: z.literal('fanout_subagents'),
    requests: z.array(SpawnSubagentRequestSchema).min(1),
  }),
  z.object({
    type: z.literal('update_subagent'),
    runId: z.string().min(1),
    message: z.string().min(1),
    mode: LiveUpdateModeSchema,
    newProvider: ProviderIdSchema.optional(),
    newModel: z.string().optional(),
    newEffort: EffortLevelSchema.optional(),
    attachments: z.array(AttachmentRefSchema).optional(),
  }),
  z.object({
    type: z.literal('broadcast_update'),
    runIds: z.union([z.literal('all_running'), z.array(z.string().min(1))]),
    message: z.string().min(1),
    mode: LiveUpdateModeSchema,
  }),
  z.object({
    type: z.literal('cancel_subagent'),
    runId: z.string().min(1),
  }),
  z.object({
    type: z.literal('respond_approval'),
    approvalId: z.string().min(1),
    approved: z.boolean(),
  }),
  z.object({
    type: z.literal('set_unattended'),
    enabled: z.boolean(),
  }),
  z.object({
    type: z.literal('preview_workspace_image'),
    path: z.string().min(1),
    requestId: z.string().min(1),
  }),
  z.object({
    type: z.literal('answer_user_question'),
    questionId: z.string().min(1),
    answers: z.array(
      z.object({
        itemId: z.string().min(1),
        selectedOptions: z.array(z.string()),
        customAnswer: z.string().optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal('open_worktree_diff'),
    runId: z.string().min(1),
  }),
  z.object({
    type: z.literal('apply_worktree'),
    runId: z.string().min(1),
    destination: z.enum(['local', 'remote']).optional(),
  }),
  z.object({
    type: z.literal('save_preset'),
    preset: SubagentPresetSchema,
  }),
  z.object({
    type: z.literal('delete_preset'),
    presetId: z.string().min(1),
  }),
  z.object({
    type: z.literal('memory_refresh'),
    query: z.string().optional(),
    scope: MemoryScopeSchema.optional(),
  }),
  z.object({
    type: z.literal('memory_write'),
    input: MemoryWriteInputSchema,
  }),
  z.object({
    type: z.literal('memory_open_file'),
    absolutePath: z.string().min(1),
  }),
  z.object({
    type: z.literal('memory_import_existing'),
  }),
  z.object({
    type: z.literal('run_login_in_terminal'),
    provider: ProviderIdSchema.exclude(['colab']),
  }),
  z.object({
    type: z.literal('set_usage_display_mode'),
    mode: UsageDisplayModeSchema,
  }),
  z.object({
    type: z.literal('update_orchestrator_config'),
    provider: ProviderIdSchema,
    model: z.string().min(1),
    effort: EffortLevelSchema,
    permissionMode: PermissionModeSchema,
    workspaceMode: WorkspaceModeSchema.optional(),
  }),
  z.object({
    type: z.literal('update_orchestrator_policy'),
    policy: OrchestratorPolicySchema,
  }),
  z.object({
    type: z.literal('update_usage_cap_policy'),
    policy: UsageCapPolicySchema,
  }),
  z.object({
    type: z.literal('check_colab_model'),
    model: z.string().min(1).max(512),
  }),
  z.object({
    type: z.literal('set_colab_session'),
    session: ColabSessionSchema.nullable(),
  }),
  z.object({
    type: z.literal('update_lmstudio_config'),
    config: LmStudioConfigSchema,
  }),
  z.object({
    type: z.literal('lmstudio_load_model'),
    modelId: z.string().min(1),
  }),
  z.object({
    type: z.literal('update_cli_update_config'),
    config: CliUpdateConfigSchema,
  }),
  z.object({
    type: z.literal('check_cli_updates'),
    provider: CliProviderIdSchema.optional(),
  }),
  z.object({
    type: z.literal('update_vexil_update_config'),
    mode: VexilUpdateModeSchema.optional(),
    repo: z.string().min(1).optional(),
    checkIntervalMinutes: z.number().int().min(15).max(10080).optional(),
  }),
  z.object({
    type: z.literal('check_vexil_update'),
  }),
  z.object({
    type: z.literal('install_vexil_update'),
    strategy: z.enum(['handoff', 'wait', 'gui']).optional(),
  }),
  z.object({
    type: z.literal('dismiss_vexil_update'),
    version: z.string().min(1),
  }),
  z.object({
    type: z.literal('set_show_hidden_models'),
    showHidden: z.boolean(),
  }),
  z.object({
    type: z.literal('pick_attachments'),
    source: z.enum(['workspace', 'external', 'active_editor', 'images']),
    target: z.enum(['composer', 'dispatch']),
  }),
  z.object({
    type: z.literal('upload_attachments'),
    target: z.enum(['composer', 'dispatch']),
    files: z.array(
      z.object({
        name: z.string().min(1),
        mimeType: z.string().optional(),
        dataUrl: z.string().optional(),
        path: z.string().optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal('save_pasted_image'),
    dataUrl: z.string().min(1),
    mimeType: z.string().min(1),
    filename: z.string().optional(),
    target: z.enum(['composer', 'dispatch']),
  }),
  z.object({
    type: z.literal('open_attachment'),
    path: z.string().min(1),
  }),
  z.object({
    type: z.literal('reveal_in_explorer'),
    path: z.string().min(1),
  }),
  z.object({
    type: z.literal('search_workspace_files'),
    query: z.string(),
    requestId: z.string().min(1),
  }),
  z.object({
    type: z.literal('attach_by_path'),
    path: z.string().min(1),
    target: z.enum(['composer', 'dispatch']),
  }),
  z.object({
    type: z.literal('remote_scan'),
  }),
  z.object({
    type: z.literal('remote_pair'),
    address: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    pairingCode: z.string().min(1),
    hostId: z.string().optional(),
  }),
  z.object({
    type: z.literal('remote_connect_manual'),
    address: z.string().min(1),
    port: z.number().int().min(1).max(65535),
  }),
  z.object({
    type: z.literal('remote_select_target'),
    mode: z.enum(['local', 'remote']),
    hostId: z.string().optional(),
    address: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    workspaceId: z.string().optional(),
    workspaceRoot: z.string().optional(),
  }),
  z.object({
    type: z.literal('remote_open_workspace'),
    hostId: z.string().min(1),
    workspaceRoot: z.string().min(1),
  }),
  z.object({
    type: z.literal('remote_stop_workspace'),
    hostId: z.string().min(1),
    workspaceId: z.string().min(1),
  }),
  z.object({
    type: z.literal('remote_forget_host'),
    hostId: z.string().min(1),
  }),
  z.object({
    type: z.literal('network_update_config'),
    enabled: z.boolean().optional(),
    port: z.number().int().min(1024).max(65535).optional(),
    pairingEnabled: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('network_regenerate_code'),
  }),
  z.object({
    type: z.literal('network_revoke_client'),
    clientId: z.string().min(1),
  }),
  z.object({
    type: z.literal('update_cluster_config'),
    config: ClusterConfigSchema,
  }),
  z.object({
    type: z.literal('refresh_cluster_nodes'),
  }),
  z.object({
    type: z.literal('standalone_pick_workspace_folder'),
    mode: z.enum(['switch', 'add']),
  }),
  z.object({
    type: z.literal('standalone_set_workspace'),
    workspaceRoot: z.string().min(1),
    extraFolders: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal('standalone_add_workspace_folder'),
    folderPath: z.string().min(1),
  }),
  z.object({
    type: z.literal('standalone_remove_workspace_folder'),
    folderPath: z.string().min(1),
  }),
  z.object({
    type: z.literal('standalone_remove_recent_workspace'),
    workspaceRoot: z.string().min(1),
  }),
]);
export type WebviewToHostMessage = z.infer<typeof WebviewToHostMessageSchema>;

export const HostToWebviewMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state_snapshot'),
    state: HarnessStateSnapshotSchema,
  }),
  z.object({
    type: z.literal('stream_delta'),
    target: z.enum(['orchestrator', 'subagent']),
    runId: z.string().min(1),
    messageId: z.string().optional(),
    kind: z.enum(['text', 'thought']),
    delta: z.string(),
    latestStep: z.string().optional(),
    activity: OrchestratorActivitySchema.optional(),
  }),
  z.object({
    type: z.literal('toast'),
    level: z.enum(['info', 'warning', 'error']),
    message: z.string(),
  }),
  z.object({
    type: z.literal('attachments_added'),
    target: z.enum(['composer', 'dispatch']),
    attachments: z.array(AttachmentRefSchema),
  }),
  z.object({
    type: z.literal('workspace_image'),
    requestId: z.string().min(1),
    dataUrl: z.string().optional(),
  }),
  z.object({
    type: z.literal('workspace_file_suggestions'),
    requestId: z.string().min(1),
    items: z.array(
      z.object({
        relativePath: z.string(),
        absolutePath: z.string(),
        basename: z.string(),
        isImage: z.boolean(),
      }),
    ),
  }),
  z.object({
    type: z.literal('remote_state'),
    remote: RemoteStateSnapshotSchema,
  }),
  z.object({
    type: z.literal('standalone_workspace_state'),
    workspace: StandaloneWorkspaceStateSchema,
  }),
  z.object({
    type: z.literal('diff_content'),
    runId: z.string().optional(),
    title: z.string().optional(),
    content: z.string(),
    isRemote: z.boolean().optional(),
    hostname: z.string().optional(),
  }),
]);
export type HostToWebviewMessage = z.infer<typeof HostToWebviewMessageSchema>;
