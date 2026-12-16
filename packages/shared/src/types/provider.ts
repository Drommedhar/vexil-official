import { z } from 'zod';

export const ProviderIdSchema = z.enum(['codex', 'claude', 'antigravity', 'lmstudio']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ALL_PROVIDERS: readonly ProviderId[] = [
  'codex',
  'claude',
  'antigravity',
  'lmstudio',
] as const;

export const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  lmstudio: 'LM Studio',
};

export const CliProviderIdSchema = z.enum(['codex', 'claude', 'antigravity']);
export type CliProviderId = z.infer<typeof CliProviderIdSchema>;

export const CLI_PROVIDERS: readonly CliProviderId[] = ['codex', 'claude', 'antigravity'] as const;

export const CliUpdateStateSchema = z.enum([
  'idle',
  'checking',
  'updating',
  'up_to_date',
  'updated',
  'deferred_busy',
  'missing',
  'error',
]);
export type CliUpdateState = z.infer<typeof CliUpdateStateSchema>;

export const CliProviderUpdateStatusSchema = z.object({
  provider: CliProviderIdSchema,
  state: CliUpdateStateSchema,
  currentVersion: z.string().optional(),
  previousVersion: z.string().optional(),
  lastCheckedAt: z.string().optional(),
  lastUpdatedAt: z.string().optional(),
  message: z.string().optional(),
});
export type CliProviderUpdateStatus = z.infer<typeof CliProviderUpdateStatusSchema>;

export const CliUpdateConfigSchema = z.object({
  autoUpdateEnabled: z.boolean().default(true),
  checkIntervalMinutes: z.number().int().min(15).max(1440).default(180),
});
export type CliUpdateConfig = z.infer<typeof CliUpdateConfigSchema>;

export const DEFAULT_CLI_UPDATE_CONFIG: CliUpdateConfig = {
  autoUpdateEnabled: true,
  checkIntervalMinutes: 180,
};

export const LmStudioConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: z.string().default('http://127.0.0.1:1234'),
  apiKey: z.string().optional(),
  selectedModelId: z.string().optional(),
  contextLength: z.number().int().min(1024).max(1_048_576).optional(),
  singleLoadedModel: z.boolean().default(true),
  maxToolTurns: z.number().int().min(4).max(80).default(24),
});
export type LmStudioConfig = z.infer<typeof LmStudioConfigSchema>;

export const DEFAULT_LMSTUDIO_CONFIG: LmStudioConfig = {
  enabled: false,
  baseUrl: 'http://127.0.0.1:1234',
  singleLoadedModel: true,
  maxToolTurns: 24,
};

export const LmStudioModelInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  loaded: z.boolean(),
  instanceId: z.string().optional(),
  quantization: z.string().optional(),
  architecture: z.string().optional(),
  maxContextLength: z.number().int().positive().optional(),
  loadedContextLength: z.number().int().positive().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  supportsToolUse: z.boolean().optional(),
});
export type LmStudioModelInfo = z.infer<typeof LmStudioModelInfoSchema>;

export const EffortLevelSchema = z.enum([
  'default',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);
export type EffortLevel = z.infer<typeof EffortLevelSchema>;

export const PermissionModeSchema = z.enum([
  'read-only',
  'accept-edits',
  'ask-in-chat',
  'full-auto',
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const WorkspaceModeSchema = z.enum(['shared', 'worktree']);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const ModelDescriptorSchema = z.object({
  provider: ProviderIdSchema,
  id: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string().optional(),
  supportedEfforts: z.array(EffortLevelSchema).min(1),
  defaultEffort: EffortLevelSchema,
  bucketId: z.string().optional(),
  isDefault: z.boolean().optional(),
  isHidden: z.boolean().optional(),
  resolvedModelId: z.string().optional(),
  isAvailable: z.boolean(),
  unavailableReason: z.string().optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;
