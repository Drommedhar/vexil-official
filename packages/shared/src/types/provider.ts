import { z } from 'zod';

export const AccountNameSchema = z.string().max(48).regex(/^[a-z0-9][a-z0-9_-]*$/)
  .refine((name) => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name), 'Reserved device name');

export const ProviderAccountActionSchema = z.object({
  type: z.literal('provider_account'),
  provider: z.enum(['codex', 'claude']),
  action: z.enum(['add', 'remove', 'login']),
  name: AccountNameSchema,
});
export type ProviderAccountAction = z.infer<typeof ProviderAccountActionSchema>;

export const ProviderIdSchema = z.enum(['codex', 'claude', 'antigravity', 'lmstudio', 'colab']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const ALL_PROVIDERS: readonly ProviderId[] = ProviderIdSchema.options;

export function huggingFaceModelId(input: string): string | undefined {
  const match = /^(?:https:\/\/(?:huggingface\.co|hf\.co)\/)?([\w-]+\/[\w.-]+)\/?(?:[?#].*)?$/i.exec(input.trim());
  const id = match?.[1];
  if (!id || id.length > 96 || id.includes('..') || id.includes('--') || /\/[.-]|[.-]$/.test(id)) return;
  return id;
}

export const ColabModelCheckSchema = z.object({
  model: z.string(),
  status: z.enum(['checking', 'fits', 'error']),
  message: z.string(),
});
export type ColabModelCheck = z.infer<typeof ColabModelCheckSchema>;

export const ColabSessionSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/);

export const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
  lmstudio: 'LM Studio',
  colab: 'Google Colab',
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

export const VexilUpdateModeSchema = z.enum(['notify', 'auto_install', 'disabled']);
export type VexilUpdateMode = z.infer<typeof VexilUpdateModeSchema>;

export const VexilUpdateConfigSchema = z.object({
  mode: VexilUpdateModeSchema.default('notify'),
  repo: z.string().min(1).default('Drommedhar/Vexil'),
  checkIntervalMinutes: z.number().int().min(15).max(10080).default(60),
  hasGithubToken: z.boolean().default(false),
});
export type VexilUpdateConfig = z.infer<typeof VexilUpdateConfigSchema>;

export const DEFAULT_VEXIL_UPDATE_CONFIG: VexilUpdateConfig = {
  mode: 'notify',
  repo: 'Drommedhar/Vexil',
  checkIntervalMinutes: 60,
  hasGithubToken: false,
};

export const VexilUpdateStateSchema = z.enum([
  'idle',
  'checking',
  'up_to_date',
  'update_available',
  'downloading',
  'installing',
  'error',
]);
export type VexilUpdateState = z.infer<typeof VexilUpdateStateSchema>;

export const VexilUpdateStatusSchema = z.object({
  state: VexilUpdateStateSchema.default('idle'),
  currentVersion: z.string(),
  latestVersion: z.string().optional(),
  releaseUrl: z.string().optional(),
  releaseNotes: z.string().optional(),
  assetName: z.string().optional(),
  assetSizeBytes: z.number().nonnegative().optional(),
  downloadProgressPercent: z.number().min(0).max(100).optional(),
  lastCheckedAt: z.string().optional(),
  error: z.string().optional(),
  dismissedVersion: z.string().optional(),
});
export type VexilUpdateStatus = z.infer<typeof VexilUpdateStatusSchema>;
