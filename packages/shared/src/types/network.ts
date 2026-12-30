import { z } from 'zod';
import { ProviderIdSchema } from './provider.js';
import { ProviderAvailabilitySchema } from './quota.js';

export const RemotePlatformSchema = z.enum(['win32', 'darwin', 'linux', 'unknown']);
export type RemotePlatform = z.infer<typeof RemotePlatformSchema>;

export const RemoteWorkspaceSummarySchema = z.object({
  id: z.string(),
  workspaceRoot: z.string(),
  name: z.string(),
  running: z.boolean(),
  busy: z.boolean(),
  activeAgents: z.number().int().min(0),
  pending: z.number().int().min(0),
  queued: z.number().int().min(0),
  pid: z.number().int().optional(),
  gitRemoteUrl: z.string().optional(),
});
export type RemoteWorkspaceSummary = z.infer<typeof RemoteWorkspaceSummarySchema>;

export const ClusterNodeProviderSummarySchema = z.object({
  provider: ProviderIdSchema,
  availability: ProviderAvailabilitySchema,
  availableModels: z.array(z.string()),
  minRemainingPercent: z.number().min(0).max(100).optional(),
});
export type ClusterNodeProviderSummary = z.infer<typeof ClusterNodeProviderSummarySchema>;

export const ClusterNodeInfoSchema = z.object({
  hostId: z.string(),
  hostname: z.string(),
  platform: RemotePlatformSchema,
  address: z.string(),
  port: z.number().int().min(1).max(65535),
  online: z.boolean(),
  paired: z.boolean(),
  isLocal: z.boolean().default(false),
  enabledForCluster: z.boolean().default(true),
  maxConcurrentSubagents: z.number().int().min(1).max(20).default(4),
  /** Limit configured on that PC itself, which it enforces regardless of this coordinator's setting. */
  hostMaxConcurrentSubagents: z.number().int().min(1).optional(),
  /** Subagents there work in this PC's project folder through an automatic network mount. */
  shareWorkspace: z.boolean().default(true),
  activeSubagents: z.number().int().min(0).default(0),
  workspaces: z.array(RemoteWorkspaceSummarySchema).default([]),
  mappedWorkspaceRoot: z.string().optional(),
  providers: z.array(ClusterNodeProviderSummarySchema).default([]),
  lastSyncedAt: z.string().optional(),
  error: z.string().optional(),
});
export type ClusterNodeInfo = z.infer<typeof ClusterNodeInfoSchema>;

export const ClusterNodeOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  workspaceRoot: z.string().optional(),
  maxConcurrent: z.number().int().min(1).max(20).optional(),
  shareWorkspace: z.boolean().optional(),
});
export type ClusterNodeOverride = z.infer<typeof ClusterNodeOverrideSchema>;

export const ClusterConfigSchema = z.object({
  enabled: z.boolean().default(true),
  autoSpread: z.boolean().default(true),
  nodeOverrides: z.record(z.string(), ClusterNodeOverrideSchema).default({}),
});
export type ClusterConfig = z.infer<typeof ClusterConfigSchema>;

export const DEFAULT_CLUSTER_CONFIG: ClusterConfig = {
  enabled: true,
  autoSpread: true,
  nodeOverrides: {},
};

export const StandaloneWorkspaceStateSchema = z.object({
  isStandalone: z.boolean(),
  workspaceRoot: z.string().optional(),
  workspaceFolders: z.array(z.string()),
  recentWorkspaces: z.array(z.string()),
  hasNativeDialogs: z.boolean().default(false),
});
export type StandaloneWorkspaceState = z.infer<typeof StandaloneWorkspaceStateSchema>;

export const DiscoveredHostSchema = z.object({
  hostId: z.string(),
  hostname: z.string(),
  platform: RemotePlatformSchema,
  version: z.string(),
  address: z.string(),
  addresses: z.array(z.string()),
  port: z.number().int().min(1).max(65535),
  paired: z.boolean(),
  manual: z.boolean(),
  online: z.boolean(),
  lastSeenAt: z.string(),
  workspaces: z.array(RemoteWorkspaceSummarySchema),
});
export type DiscoveredHost = z.infer<typeof DiscoveredHostSchema>;

export const TrustedClientInfoSchema = z.object({
  clientId: z.string(),
  clientName: z.string(),
  pairedAt: z.string(),
  lastSeenAt: z.string().optional(),
});
export type TrustedClientInfo = z.infer<typeof TrustedClientInfoSchema>;

export const HostNetworkStatusSchema = z.object({
  enabled: z.boolean(),
  hostId: z.string(),
  hostname: z.string(),
  platform: RemotePlatformSchema,
  port: z.number().int().min(0).max(65535),
  configuredPort: z.number().int().min(1).max(65535),
  addresses: z.array(z.string()),
  pairingCode: z.string(),
  pairingEnabled: z.boolean(),
  trustedClients: z.array(TrustedClientInfoSchema),
});
export type HostNetworkStatus = z.infer<typeof HostNetworkStatusSchema>;

export const ActiveConnectionTargetSchema = z.object({
  mode: z.enum(['local', 'remote']),
  hostId: z.string().optional(),
  hostname: z.string(),
  platform: RemotePlatformSchema,
  address: z.string().optional(),
  port: z.number().int().optional(),
  workspaceId: z.string().optional(),
  workspaceRoot: z.string(),
  workspaceName: z.string(),
  connected: z.boolean(),
  stopped: z.boolean().optional(),
  error: z.string().optional(),
});
export type ActiveConnectionTarget = z.infer<typeof ActiveConnectionTargetSchema>;

export const RemoteStateSnapshotSchema = z.object({
  activeTarget: ActiveConnectionTargetSchema,
  localHostId: z.string(),
  localNetwork: HostNetworkStatusSchema.optional(),
  discoveredHosts: z.array(DiscoveredHostSchema),
});
export type RemoteStateSnapshot = z.infer<typeof RemoteStateSnapshotSchema>;
