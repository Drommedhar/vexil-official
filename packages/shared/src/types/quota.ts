import { z } from 'zod';
import { ProviderIdSchema } from './provider.js';

export const ProviderAvailabilitySchema = z.enum([
  'loading',
  'disabled',
  'available',
  'partially_available',
  'rate_limited',
  'unauthenticated',
  'cli_missing',
  'error',
]);
export type ProviderAvailability = z.infer<typeof ProviderAvailabilitySchema>;

export const BucketStatusSchema = z.enum(['ok', 'warning', 'exhausted', 'unknown']);
export type BucketStatus = z.infer<typeof BucketStatusSchema>;

export const QuotaForecastSourceSchema = z.enum(['observed', 'window_avg', 'idle']);
export type QuotaForecastSource = z.infer<typeof QuotaForecastSourceSchema>;

export const QuotaForecastConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type QuotaForecastConfidence = z.infer<typeof QuotaForecastConfidenceSchema>;

export const QuotaForecastSchema = z.object({
  burnRatePerHour: z.number().min(0),
  estimatedRunwayMinutes: z.number().min(0).optional(),
  estimatedExhaustsAt: z.string().optional(),
  lastsUntilReset: z.boolean().optional(),
  source: QuotaForecastSourceSchema,
  confidence: QuotaForecastConfidenceSchema,
  sampleSpanMinutes: z.number().min(0).optional(),
});
export type QuotaForecast = z.infer<typeof QuotaForecastSchema>;

export const QuotaWindowSchema = z.object({
  usedPercent: z.number().min(0).max(100),
  remainingPercent: z.number().min(0).max(100),
  resetsAt: z.string().optional(),
  windowMins: z.number().positive(),
  description: z.string().optional(),
  forecast: QuotaForecastSchema.optional(),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

export const BucketRunwaySummarySchema = z.object({
  effectiveRunwayMinutes: z.number().min(0).optional(),
  limitingWindow: z.enum(['5h', 'weekly']).optional(),
  burnRatePerHour: z.number().min(0).optional(),
  lastsUntilReset: z.boolean().optional(),
  source: QuotaForecastSourceSchema.optional(),
  confidence: QuotaForecastConfidenceSchema.optional(),
  activeAgentCount: z.number().int().min(0).optional(),
  activeBaselineEffortWeight: z.number().positive().optional(),
});
export type BucketRunwaySummary = z.infer<typeof BucketRunwaySummarySchema>;

export const QuotaBucketScopeSchema = z.enum(['shared', 'model_group', 'model']);
export type QuotaBucketScope = z.infer<typeof QuotaBucketScopeSchema>;

export const QuotaBucketSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  provider: ProviderIdSchema,
  scope: QuotaBucketScopeSchema,
  matchedModelIds: z.union([z.literal('*'), z.array(z.string())]),
  modelHints: z.array(z.string()).optional(),
  window5h: QuotaWindowSchema.optional(),
  windowWeekly: QuotaWindowSchema.optional(),
  status: BucketStatusSchema,
  unavailableReason: z.string().optional(),
  runway: BucketRunwaySummarySchema.optional(),
});
export type QuotaBucket = z.infer<typeof QuotaBucketSchema>;

export const QuotaSourceSchema = z.enum(['live', 'passive_stream', 'cache']);
export type QuotaSource = z.infer<typeof QuotaSourceSchema>;

export const AccountQuotaSchema = z.object({
  name: z.string(),
  accountLabel: z.string().optional(),
  planLabel: z.string().optional(),
  availability: ProviderAvailabilitySchema,
  isStale: z.boolean(),
  buckets: z.array(QuotaBucketSchema),
  supportedModels: z.array(z.string()),
  availableModels: z.array(z.string()),
  nextForModels: z.array(z.string()),
});
export type AccountQuota = z.infer<typeof AccountQuotaSchema>;

export const ProviderQuotaSnapshotSchema = z.object({
  provider: ProviderIdSchema,
  availability: ProviderAvailabilitySchema,
  unavailableReason: z.string().optional(),
  remediationHint: z.string().optional(),
  planLabel: z.string().optional(),
  accountLabel: z.string().optional(),
  accounts: z.array(AccountQuotaSchema).optional(),
  cliPath: z.string().optional(),
  cliVersion: z.string().optional(),
  buckets: z.array(QuotaBucketSchema),
  fetchedAt: z.string(),
  source: QuotaSourceSchema,
  isStale: z.boolean(),
});
export type ProviderQuotaSnapshot = z.infer<typeof ProviderQuotaSnapshotSchema>;

export const UsageDisplayModeSchema = z.enum(['used', 'remaining']);
export type UsageDisplayMode = z.infer<typeof UsageDisplayModeSchema>;
