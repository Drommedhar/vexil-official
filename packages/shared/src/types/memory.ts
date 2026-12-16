import { z } from 'zod';
import { ProviderIdSchema } from './provider.js';

export const MemoryScopeSchema = z.enum(['workspace', 'global']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryCategorySchema = z.enum([
  'project',
  'decisions',
  'preferences',
  'handoffs',
  'entries',
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export const MemoryAuthorProviderSchema = z.union([ProviderIdSchema, z.literal('user')]);
export type MemoryAuthorProvider = z.infer<typeof MemoryAuthorProviderSchema>;

export const MemoryEntryMetaSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  relativePath: z.string().min(1),
  absolutePath: z.string().min(1),
  scope: MemoryScopeSchema,
  category: MemoryCategorySchema,
  tags: z.array(z.string()),
  updatedAt: z.string(),
  authorProvider: MemoryAuthorProviderSchema,
  authorModel: z.string().optional(),
  runId: z.string().optional(),
  summary: z.string(),
});
export type MemoryEntryMeta = z.infer<typeof MemoryEntryMetaSchema>;

export const MemoryEntrySchema = z.object({
  meta: MemoryEntryMetaSchema,
  content: z.string(),
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

export const MemoryWriteInputSchema = z.object({
  title: z.string().min(1),
  category: MemoryCategorySchema.default('entries'),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
  scope: MemoryScopeSchema.default('workspace'),
  authorProvider: MemoryAuthorProviderSchema.default('user'),
  authorModel: z.string().optional(),
  runId: z.string().optional(),
  filename: z.string().optional(),
});
export type MemoryWriteInput = z.infer<typeof MemoryWriteInputSchema>;
