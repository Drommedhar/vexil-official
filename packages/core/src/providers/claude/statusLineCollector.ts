import fs from 'node:fs';
import path from 'node:path';

/**
 * Standalone script invoked by Claude Code's session-scoped `statusLine` hook.
 * Reads Claude's JSON status payload from stdin, captures `rate_limits`, and atomically writes
 * it to the cache file specified by `DROMMEDHAR_CLAUDE_QUOTA_FILE`.
 */
function main(): void {
  const targetFile = process.env.DROMMEDHAR_CLAUDE_QUOTA_FILE;
  if (!targetFile) return;

  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    raw += chunk;
  });
  process.stdin.on('end', () => {
    try {
      const parsed = JSON.parse(raw) as {
        model?: { id?: string; display_name?: string };
        rate_limits?: Record<string, unknown>;
      };
      if (!parsed.rate_limits || typeof parsed.rate_limits !== 'object') {
        return;
      }
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      const tmp = `${targetFile}.tmp.${process.pid}`;
      const payload = {
        updatedAt: new Date().toISOString(),
        modelId: parsed.model?.id ?? parsed.model?.display_name,
        rateLimits: parsed.rate_limits,
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, targetFile);
    } catch {
      // Never crash Claude Code's statusLine hook.
    }
  });
}

main();
