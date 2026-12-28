import { z } from 'zod';

export interface ColabModel {
  id: string;
  name: string;
  minGiB: number;
  context: number;
  revision?: string;
  nativeTools: boolean;
}

export const GPU = z.object({ name: z.string().min(1), gib: z.number().finite().nonnegative() });
export type GpuInfo = z.infer<typeof GPU>;

const positiveInt = z.number().int().positive();
export const ModelMetadata = z.object({
  gpu: GPU,
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  parameters: positiveInt,
  layers: positiveInt,
  kvHeads: positiveInt,
  headDim: positiveInt,
  context: positiveInt,
  nativeTools: z.boolean(),
});

function memoryGiB(parameters: number, layers: number, kvWidth: number, context: number): number {
  const weights = parameters * 2;
  const kvCache = 2 * layers * kvWidth * context * 2;
  // Leave room for CUDA, temporary activations and allocator fragmentation.
  return Math.ceil(((weights + kvCache) / 2 ** 30 + 2.5) * 10) / 10;
}

export function estimateModel(id: string, info: z.infer<typeof ModelMetadata>): ColabModel {
  const context = Math.min(info.context, 16384);
  if (context < 4096) throw new Error('Vexil requires a chat model with at least 4096 context tokens.');
  const minGiB = memoryGiB(info.parameters, info.layers, info.kvHeads * info.headDim, context);
  return { id, name: id, minGiB, context, revision: info.revision, nativeTools: info.nativeTools };
}

function qwen(id: string, name: string, billions: number, layers: number): ColabModel {
  const context = 16384;
  const minGiB = memoryGiB(billions * 1e9, layers, 8 * 128, context);
  return { id: `Qwen/${id}`, name, minGiB, context, nativeTools: true };
}

export const SUGGESTIONS = [
  qwen('Qwen3-14B', 'Qwen3 14B', 14.8, 40),
  qwen('Qwen3-8B', 'Qwen3 8B', 8.2, 36),
  qwen('Qwen3-4B-Instruct-2507', 'Qwen3 4B Instruct', 4.1, 36),
  qwen('Qwen3-1.7B', 'Qwen3 1.7B', 1.8, 28),
];
