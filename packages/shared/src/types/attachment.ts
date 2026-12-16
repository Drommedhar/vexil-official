import { z } from 'zod';

export const AttachmentKindSchema = z.enum(['workspace_file', 'external_file', 'image']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1),
  kind: AttachmentKindSchema,
  label: z.string().min(1),
  path: z.string().min(1),
  mimeType: z.string().optional(),
  lineRange: z.string().optional(),
  previewDataUrl: z.string().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;
