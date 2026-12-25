import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { HostToWebviewMessage } from '@drommedhar/shared';
import { StandaloneController } from './standaloneController.js';
import { upgradeWebSocket, type MinimalWebSocket } from './websocket.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

export interface StandaloneServerOptions {
  webviewDir: string;
  storageDir?: string;
  initialWorkspace?: string;
  port?: number;
  hasNativeDialogs?: boolean;
  disableDiscovery?: boolean;
  disableHelperLaunch?: boolean;
}

export interface StandaloneServerHandle {
  url: string;
  port: number;
  token: string;
  controller: StandaloneController;
  close: () => Promise<void>;
}

function safeTokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function buildStandaloneBridgeScript(token: string): string {
  return `<script>
(function () {
  window.__VEXIL_STANDALONE__ = true;
  var token = ${JSON.stringify(token)};
  var wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws?token=' + encodeURIComponent(token);
  var ws = null;
  var queue = [];
  var stateCache = undefined;
  var nativePending = {};

  function hasNativeHost() {
    return Boolean(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function')
      || Boolean(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.vexilNative);
  }

  function sendNative(payload) {
    if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(payload);
      return true;
    }
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.vexilNative) {
      window.webkit.messageHandlers.vexilNative.postMessage(payload);
      return true;
    }
    return false;
  }

  window.__vexilNativeResult = function (msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'folder_picked' && msg.path) {
      sendToServer(msg.mode === 'add'
        ? { type: 'standalone_add_workspace_folder', folderPath: msg.path }
        : { type: 'standalone_set_workspace', workspaceRoot: msg.path });
    } else if (msg.type === 'files_picked' && Array.isArray(msg.paths) && msg.paths.length > 0) {
      sendToServer({
        type: 'upload_attachments',
        target: msg.target || 'composer',
        files: msg.paths.map(function (p) {
          var parts = String(p).split(/[\\\\/]/);
          return { name: parts[parts.length - 1] || p, path: p };
        }),
      });
    } else if (msg.type === 'files_dropped' && Array.isArray(msg.paths) && msg.paths.length > 0) {
      sendToServer({
        type: 'upload_attachments',
        target: 'composer',
        files: msg.paths.map(function (p) {
          var parts = String(p).split(/[\\\\/]/);
          return { name: parts[parts.length - 1] || p, path: p };
        }),
      });
    }
  };

  if (window.chrome && window.chrome.webview && window.chrome.webview.addEventListener) {
    window.chrome.webview.addEventListener('message', function (ev) {
      if (ev && ev.data) window.__vexilNativeResult(ev.data);
    });
  }

  function connect() {
    ws = new WebSocket(wsUrl);
    ws.onopen = function () {
      var pending = queue.slice();
      queue = [];
      for (var i = 0; i < pending.length; i++) {
        ws.send(JSON.stringify(pending[i]));
      }
    };
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        window.dispatchEvent(new MessageEvent('message', { data: msg }));
      } catch (e) {}
    };
    ws.onclose = function () {
      ws = null;
      setTimeout(connect, 800);
    };
  }

  function sendToServer(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    } else {
      queue.push(msg);
    }
  }

  connect();

  window.acquireVsCodeApi = function () {
    return {
      postMessage: function (msg) {
        if (msg && hasNativeHost()) {
          if (msg.type === 'standalone_pick_workspace_folder') {
            if (sendNative({ action: 'pick_folder', mode: msg.mode || 'switch' })) return;
          }
          if (msg.type === 'pick_attachments' && (msg.source === 'workspace' || msg.source === 'external' || msg.source === 'images')) {
            if (sendNative({ action: 'pick_files', source: msg.source, target: msg.target || 'composer' })) return;
          }
        }
        sendToServer(msg);
      },
      getState: function () { return stateCache; },
      setState: function (s) { stateCache = s; },
    };
  };
})();
</script>`;
}

export async function startStandaloneServer(
  options: StandaloneServerOptions,
): Promise<StandaloneServerHandle> {
  const token = randomBytes(24).toString('hex');
  const webviewRoot = path.resolve(options.webviewDir);
  const clients = new Set<MinimalWebSocket>();

  const broadcast = (msg: HostToWebviewMessage) => {
    const payload = JSON.stringify(msg);
    for (const client of clients) {
      if (client.isOpen) {
        client.send(payload);
      }
    }
  };

  const controller = new StandaloneController({
    storageDir: options.storageDir,
    initialWorkspace: options.initialWorkspace,
    hasNativeDialogs: options.hasNativeDialogs,
    disableDiscovery: options.disableDiscovery,
    disableHelperLaunch: options.disableHelperLaunch,
    onPostMessage: broadcast,
  });

  await controller.initialize();

  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleHttp(req, res);
  });

  const handleHttp = async (req: IncomingMessage, res: ServerResponse) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsedUrl.pathname);

    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      const reqToken = parsedUrl.searchParams.get('token') ?? '';
      if (!safeTokenEquals(reqToken, token)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: invalid Vexil session token.');
        return;
      }
      try {
        const rawHtml = await fs.readFile(path.join(webviewRoot, 'index.html'), 'utf8');
        const shim = buildStandaloneBridgeScript(token);
        const injected = rawHtml.includes('</head>')
          ? rawHtml.replace('</head>', `${shim}\n</head>`)
          : `${shim}\n${rawHtml}`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(injected);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load Vexil UI: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    const rel = pathname.replace(/^\/+/, '');
    const resolved = path.resolve(webviewRoot, rel);
    const normRoot = process.platform === 'win32' ? webviewRoot.toLowerCase() : webviewRoot;
    const normTarget = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!normTarget.startsWith(normRoot + path.sep) && normTarget !== normRoot) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    try {
      const data = await fs.readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  };

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reqToken = parsedUrl.searchParams.get('token') ?? '';
    if (parsedUrl.pathname !== '/ws' || !safeTokenEquals(reqToken, token)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const ws = upgradeWebSocket(req, socket, head, {
      onMessage: (text) => {
        try {
          const parsed = JSON.parse(text);
          void controller.handleWebviewMessage(parsed);
        } catch {
          // Ignore malformed JSON frames.
        }
      },
      onClose: () => {
        if (ws) clients.delete(ws);
      },
    });
    if (ws) {
      clients.add(ws);
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        resolve(addr.port);
      } else {
        reject(new Error('Failed to determine bound standalone server port.'));
      }
    });
  });

  const url = `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;

  return {
    url,
    port,
    token,
    controller,
    close: async () => {
      for (const client of clients) {
        client.close();
      }
      clients.clear();
      controller.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
