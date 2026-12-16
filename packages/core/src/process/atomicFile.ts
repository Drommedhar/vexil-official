import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [20, 50, 100, 200, 400];

const fileQueues = new Map<string, Promise<void>>();

function queueKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmpPath, targetPath);
      return;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const delayMs = RETRY_DELAYS_MS[attempt];
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || delayMs === undefined) {
        try {
          await fs.unlink(tmpPath);
        } catch {
          // Ignore cleanup errors on failed temp file.
        }
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Serialized, crash-safe atomic file write with unique temp filenames and Windows EPERM/EBUSY
 * rename retries so concurrent writers or transient AV/reader locks never crash the helper.
 */
export async function atomicWriteFile(
  filePath: string,
  content: string,
  options?: { mode?: number },
): Promise<void> {
  const key = queueKey(filePath);
  const previous = fileQueues.get(key) ?? Promise.resolve();

  const current = previous
    .catch(() => {
      // Previous failure must not block subsequent writes to this file.
    })
    .then(async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const suffix = crypto.randomBytes(4).toString('hex');
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${suffix}`;
      await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: options?.mode });
      await renameWithRetry(tmpPath, filePath);
    });

  fileQueues.set(key, current);
  try {
    await current;
  } finally {
    if (fileQueues.get(key) === current) {
      fileQueues.delete(key);
    }
  }
}
