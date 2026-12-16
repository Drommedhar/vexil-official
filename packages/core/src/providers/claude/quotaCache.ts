import fs from 'node:fs/promises';
import { atomicWriteFile } from '../../process/atomicFile.js';

export interface CachedClaudeQuotaPayload {
  updatedAt: string;
  modelId?: string;
  rateLimits: Record<string, unknown>;
}

const DEFAULT_STALE_MS = 15 * 60 * 1000;

export class ClaudeQuotaCache {
  constructor(private readonly cacheFilePath: string) {}

  get filePath(): string {
    return this.cacheFilePath;
  }

  async read(): Promise<{ payload: CachedClaudeQuotaPayload; isStale: boolean } | undefined> {
    try {
      const raw = await fs.readFile(this.cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw) as CachedClaudeQuotaPayload;
      if (!parsed || typeof parsed !== 'object' || !parsed.rateLimits) {
        return undefined;
      }
      const ageMs = Date.now() - Date.parse(parsed.updatedAt);
      const isStale = Number.isNaN(ageMs) || ageMs > DEFAULT_STALE_MS;
      return { payload: parsed, isStale };
    } catch {
      return undefined;
    }
  }

  async write(payload: CachedClaudeQuotaPayload): Promise<void> {
    await atomicWriteFile(this.cacheFilePath, JSON.stringify(payload, null, 2));
  }
}
