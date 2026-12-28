import { execFile } from 'node:child_process';
import os from 'node:os';
import { ColabSessionSchema } from '@drommedhar/shared';
import { z } from 'zod';
import { resolveBinary } from '../../process/processRegistry.js';
import { RESULT_PREFIX } from './kernel.js';

export class ColabConnectionError extends Error {}

const Response = z.object({ result: z.unknown(), error: z.string().optional() });

export function parseColabOutput(stdout: string): unknown {
  const line = stdout.split(/\r?\n/).reverse().find(value => value.startsWith(RESULT_PREFIX));
  if (!line) throw new ColabConnectionError('No response from the Colab kernel. Check the session and reconnect.');
  const reply = Response.parse(JSON.parse(line.slice(RESULT_PREFIX.length)));
  if (reply.error !== undefined) throw new Error(`Colab GPU: ${reply.error}`);
  return reply.result;
}

export async function executeColab(session: string, script: string, signal: AbortSignal): Promise<unknown> {
  const args = ['exec', '-s', ColabSessionSchema.parse(session)];
  const windows = process.platform === 'win32';
  const command = windows ? 'wsl.exe' : await resolveBinary('colab');
  if (!command) throw new ColabConnectionError('Install google-colab-cli on the Vexil helper machine.');
  if (windows) {
    args.unshift('--cd', '~', '--exec', 'sh', '-c', 'export PATH="$HOME/.local/bin:$PATH"; exec colab "$@"', 'colab');
  }
  signal.throwIfAborted();
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(command, args, {
      signal, cwd: os.homedir(), windowsHide: true, timeout: 900_000, maxBuffer: 4 * 1024 * 1024,
    }, (error, output, stderr) => {
      if (!error) return resolve(output);
      const detail = error.killed ? 'Timed out or interrupted' : stderr.trim().slice(-500) || error.message.slice(0, 500);
      reject(new ColabConnectionError(`Colab CLI failed: ${detail}`));
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(script);
  });
  return parseColabOutput(stdout);
}
