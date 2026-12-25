import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostToWebviewMessage } from '@drommedhar/shared';
import { startStandaloneServer } from '../src/server.js';

function openTestWebSocket(
  port: number,
  token: string,
): Promise<{
  send: (obj: unknown) => void;
  nextMessage: <T extends HostToWebviewMessage['type']>(
    type: T,
    timeoutMs?: number,
  ) => Promise<Extract<HostToWebviewMessage, { type: T }>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let rawBuf: Buffer = Buffer.alloc(0);
    const messages: HostToWebviewMessage[] = [];
    const waiters: Array<(msg: HostToWebviewMessage) => boolean> = [];

    const dispatch = (msg: HostToWebviewMessage) => {
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i]!(msg)) return;
      }
      messages.push(msg);
    };

    const parseFrames = () => {
      while (rawBuf.length >= 2) {
        const opcode = rawBuf[0]! & 0x0f;
        let len = rawBuf[1]! & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (rawBuf.length < 4) return;
          len = rawBuf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (rawBuf.length < 10) return;
          len = Number(rawBuf.readBigUInt64BE(2));
          offset = 10;
        }
        if (rawBuf.length < offset + len) return;
        const payload = rawBuf.subarray(offset, offset + len);
        rawBuf = rawBuf.subarray(offset + len);
        if (opcode === 0x1) {
          dispatch(JSON.parse(payload.toString('utf8')) as HostToWebviewMessage);
        }
      }
    };

    socket.on('error', reject);
    socket.on('connect', () => {
      socket.write(
        [
          `GET /ws?token=${encodeURIComponent(token)} HTTP/1.1`,
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n'),
      );
    });

    socket.on('data', (chunk: Buffer) => {
      rawBuf = rawBuf.length === 0 ? chunk : Buffer.concat([rawBuf, chunk]);
      if (!upgraded) {
        const idx = rawBuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const header = rawBuf.subarray(0, idx).toString('utf8');
        if (!header.includes('101 Switching Protocols')) {
          reject(new Error(`WebSocket upgrade failed: ${header}`));
          return;
        }
        upgraded = true;
        rawBuf = rawBuf.subarray(idx + 4);
        resolve({
          send: (obj: unknown) => {
            const payload = Buffer.from(JSON.stringify(obj), 'utf8');
            const mask = crypto.randomBytes(4);
            const masked = Buffer.allocUnsafe(payload.length);
            for (let i = 0; i < payload.length; i++) {
              masked[i] = payload[i]! ^ mask[i & 3]!;
            }
            let headerBuf: Buffer;
            if (payload.length < 126) {
              headerBuf = Buffer.alloc(2);
              headerBuf[0] = 0x81;
              headerBuf[1] = 0x80 | payload.length;
            } else {
              headerBuf = Buffer.alloc(4);
              headerBuf[0] = 0x81;
              headerBuf[1] = 0x80 | 126;
              headerBuf.writeUInt16BE(payload.length, 2);
            }
            socket.write(Buffer.concat([headerBuf, mask, masked]));
          },
          nextMessage: <T extends HostToWebviewMessage['type']>(
            type: T,
            timeoutMs = 5000,
          ) => {
            const existingIdx = messages.findIndex((m) => m.type === type);
            if (existingIdx >= 0) {
              const [found] = messages.splice(existingIdx, 1);
              return Promise.resolve(found as Extract<HostToWebviewMessage, { type: T }>);
            }
            return new Promise<Extract<HostToWebviewMessage, { type: T }>>((res, rej) => {
              const timer = setTimeout(
                () => rej(new Error(`Timed out waiting for WS message ${type}`)),
                timeoutMs,
              );
              const listener = (msg: HostToWebviewMessage) => {
                if (msg.type === type) {
                  clearTimeout(timer);
                  const idx = waiters.indexOf(listener);
                  if (idx >= 0) waiters.splice(idx, 1);
                  res(msg as Extract<HostToWebviewMessage, { type: T }>);
                  return true;
                }
                return false;
              };
              waiters.push(listener);
            });
          },
          close: () => socket.destroy(),
        });
      }
      parseFrames();
    });
  });
}

describe('Vexil Standalone Desktop App Server', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it('serves authenticated standalone UI, manages multi-folder workspaces, searches files, and attaches images/files', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-standalone-test-'));
    const storageDir = path.join(tmpRoot, 'storage');
    const webviewDir = path.join(tmpRoot, 'webview');
    const ws1 = path.join(tmpRoot, 'project-alpha');
    const ws2 = path.join(tmpRoot, 'shared-lib');
    await fs.mkdir(webviewDir, { recursive: true });
    await fs.mkdir(ws1, { recursive: true });
    await fs.mkdir(ws2, { recursive: true });
    await fs.writeFile(path.join(webviewDir, 'index.html'), '<html><head></head><body>Vexil</body></html>');
    await fs.writeFile(path.join(ws1, 'alpha.ts'), 'export const alpha = 1;\n');
    await fs.writeFile(path.join(ws2, 'libHelper.ts'), 'export const helper = 2;\n');

    cleanups.push(async () => {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const server = await startStandaloneServer({
      webviewDir,
      storageDir,
      disableDiscovery: true,
      disableHelperLaunch: true,
    });
    cleanups.push(async () => server.close());

    // Reject unauthenticated access
    const denied = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(denied.status).toBe(403);

    // Serve authenticated standalone HTML with injected shim
    const okResp = await fetch(server.url);
    expect(okResp.status).toBe(200);
    const html = await okResp.text();
    expect(html).toContain('window.__VEXIL_STANDALONE__ = true');
    expect(html).toContain('window.acquireVsCodeApi');

    // Connect over WebSocket and test workspace folder management + file/image attachments
    const ws = await openTestWebSocket(server.port, server.token);
    cleanups.push(async () => ws.close());

    ws.send({ type: 'ready' });
    const initialWsState = await ws.nextMessage('standalone_workspace_state');
    expect(initialWsState.workspace.isStandalone).toBe(true);
    expect(initialWsState.workspace.workspaceFolders).toEqual([]);

    // Add primary & secondary workspace folders
    await server.controller.addWorkspaceFolder(ws1);
    const afterPrimary = await ws.nextMessage('standalone_workspace_state');
    expect(afterPrimary.workspace.workspaceRoot).toBe(path.resolve(ws1));

    ws.send({ type: 'standalone_add_workspace_folder', folderPath: ws2 });
    const afterExtra = await ws.nextMessage('standalone_workspace_state');
    expect(afterExtra.workspace.workspaceFolders).toHaveLength(2);
    expect(afterExtra.workspace.workspaceFolders).toContain(path.resolve(ws2));

    // Search @ files across BOTH workspace folders
    ws.send({ type: 'search_workspace_files', query: 'libHelper', requestId: 'req-1' });
    const suggestions = await ws.nextMessage('workspace_file_suggestions');
    expect(suggestions.requestId).toBe('req-1');
    expect(suggestions.items.some((i) => i.basename === 'libHelper.ts')).toBe(true);

    // Save a pasted PNG image and verify thumbnail & saved file on disk
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    ws.send({
      type: 'save_pasted_image',
      dataUrl: `data:image/png;base64,${tinyPngBase64}`,
      mimeType: 'image/png',
      filename: 'diagram.png',
      target: 'composer',
    });
    const pasted = await ws.nextMessage('attachments_added');
    expect(pasted.target).toBe('composer');
    expect(pasted.attachments).toHaveLength(1);
    expect(pasted.attachments[0]?.kind).toBe('image');
    const savedImgStat = await fs.stat(pasted.attachments[0]!.path);
    expect(savedImgStat.size).toBeGreaterThan(0);

    // Attach a file via drag-and-drop upload
    ws.send({
      type: 'upload_attachments',
      target: 'dispatch',
      files: [{ name: 'alpha.ts', path: path.join(ws1, 'alpha.ts') }],
    });
    const dropped = await ws.nextMessage('attachments_added');
    expect(dropped.target).toBe('dispatch');
    expect(dropped.attachments[0]?.kind).toBe('workspace_file');
    expect(dropped.attachments[0]?.path).toBe(path.resolve(ws1, 'alpha.ts'));
  });
});
