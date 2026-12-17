import { z } from 'zod';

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
});
export type RemoteWorkspaceSummary = z.infer<typeof RemoteWorkspaceSummarySchema>;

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
