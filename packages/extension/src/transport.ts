import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Socket } from 'node:net';
import type { HarnessStateSnapshot, HostToWebviewMessage, ProviderId, UsageDisplayMode } from '@drommedhar/shared';

export interface HelperOptions {
  tray?: boolean;
  workspaceRoot: string;
  storageDir: string;
  memoryDir: string;
  usageDisplayMode: UsageDisplayMode;
  enableGlobalMemory: boolean;
  usagePollIntervalSeconds: number;
  cliPaths: Partial<Record<ProviderId, string>>;
  network?: {
    enabled?: boolean;
    port?: number;
  };
  preferences: Partial<Pick<HarnessStateSnapshot, 'presets' | 'orchestratorConfig' |
    'orchestratorPolicy' | 'usageCapPolicy' | 'showHiddenModels' | 'lmStudioConfig' | 'cliUpdateConfig'>>;
}

export type HelperEvent = HostToWebviewMessage
  | { type: 'preference'; key: string; value: unknown }
  | { type: 'diff'; content: string }
  | { type: 'status'; quotas: HarnessStateSnapshot['quotas']; mode: UsageDisplayMode; running: number };

export function workspaceHash(root: string): string {
  const resolved = path.resolve(root);
  return createHash('sha256').update(process.platform === 'win32' ? resolved.toLowerCase() : resolved)
    .digest('hex');
}

export async function endpoint(storageDir: string, root: string) {
  const id = workspaceHash(root);
  return addressFor(path.join(storageDir, 'helpers', id), 20000, 26000);
}

export function serviceEndpoint(storageDir: string) {
  return addressFor(path.join(storageDir, 'service'), 10000, 10000);
}

async function addressFor(dir: string, base: number, range: number) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(dir, 'key');
  let key: string;
  try {
    key = await fs.readFile(keyFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    key = randomBytes(32).toString('hex');
    const temp = path.join(dir, randomBytes(16).toString('hex'));
    await fs.writeFile(temp, key, { flag: 'wx', mode: 0o600 });
    try {
      await fs.link(temp, keyFile);
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== 'EEXIST') throw linkError;
      key = await fs.readFile(keyFile, 'utf8');
    } finally {
      await fs.unlink(temp);
    }
  }
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid Vexil helper key');
  const port = base + (parseInt(key.slice(0, 8), 16) % range);
  return { host: '127.0.0.1', port, key, dir };
}

export function proof(key: string, role: 'client' | 'server', nonce: string): string {
  return createHmac('sha256', key).update(`vexil/1/${role}/${nonce}`).digest('hex');
}

export function sendFrame(socket: Socket, message: unknown, maxQueuedBytes = 16 * 1024 * 1024): void {
  if (socket.destroyed) return;
  if (socket.writableLength > maxQueuedBytes) {
    socket.destroy(new Error('Vexil connection stalled'));
    return;
  }
  socket.write(JSON.stringify(message) + '\n');
}

export function receiveFrames(socket: Socket, receive: (frame: string) => void, limit: number): void {
  let pending = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    const lines = chunk.split('\n');
    lines[0] = pending + lines[0];
    pending = lines.pop() ?? '';
    if (pending.length > limit) return socket.destroy();
    for (const line of lines) {
      if (socket.destroyed || line.length > limit) return socket.destroy();
      try {
        receive(line);
      } catch (error) {
        socket.destroy(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  });
}
