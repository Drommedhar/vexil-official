import path from 'node:path';
import { attachWorkspace } from './serviceClient.js';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { WebviewToHostMessageSchema } from '@drommedhar/shared';
import { startTray } from './tray.js';
import { HarnessSession } from './harnessSession.js';
import { endpoint, serviceEndpoint, proof, receiveFrames, sendFrame, type HelperOptions, type HelperEvent } from './transport.js';

function createServer(
  clients: Map<Socket, boolean>,
  key: string,
  dispatch: (frame: unknown, socket: Socket) => void,
) {
  const server = net.createServer(socket => {
    socket.on('error', error => console.warn(error.message));
    socket.on('close', () => clients.delete(socket));
    socket.setTimeout(5000, () => socket.destroy());
    const challenge = randomBytes(32).toString('hex');
    sendFrame(socket, { challenge });
    receiveFrames(socket, line => {
      const frame = JSON.parse(line);
      if (!clients.has(socket)) {
        const nonce = challenge + frame.nonce;
        if (frame.proof !== proof(key, 'client', nonce)) return socket.destroy();
        socket.setTimeout(0);
        clients.set(socket, false);
        sendFrame(socket, { proof: proof(key, 'server', nonce) });
        return;
      }
      dispatch(frame, socket);
    }, 8 * 1024 * 1024);
  });
  server.maxConnections = 32;
  return server;
}

function openWorkspace(
  options: HelperOptions,
  { host, port, key }: Awaited<ReturnType<typeof endpoint>>,
  remove: () => void,
) {
  const clients = new Map<Socket, boolean>();
  const publish = (event: HelperEvent) => {
    for (const [socket, subscribed] of clients) {
      if (subscribed || event.type === 'status' || event.type === 'preference') sendFrame(socket, event);
    }
  };
  const session = new HarnessSession(options, publish);
  let ready: Promise<void>;
  let lastActive = Date.now();
  let requests = 0;
  let stopping = false;
  const health = () => {
    const state = session.health();
    return { ...state, busy: state.busy || requests > 0 };
  };

  function shutdown(failed = false) {
    if (stopping || (!failed && health().busy)) return false;
    stopping = true;
    clearInterval(idle);
    if (server.listening) server.close();
    for (const socket of clients.keys()) {
      sendFrame(socket, { type: 'stopping' });
      socket.end();
    }
    session.dispose();
    remove();
    return true;
  }

  function dispatch(frame: unknown, socket?: Socket) {
    if (stopping) return;
    if (typeof frame === 'object' && frame && 'type' in frame) {
      if (frame.type === 'health' || frame.type === 'shutdown') {
        if (frame.type === 'shutdown' && shutdown()) return;
        if (socket) sendFrame(socket, health());
        return;
      }
      if (frame.type === 'subscribe' && socket) {
        clients.set(socket, 'enabled' in frame && frame.enabled === true);
        void ready.then(() => session.sendSnapshot(event => {
          if (clients.get(socket) || event.type === 'status') sendFrame(socket, event);
        }));
        return;
      }
    }
    const message = WebviewToHostMessageSchema.parse(frame);
    requests++;
    void ready.then(() => session.handleWebviewMessage(message, event => {
      if (socket) sendFrame(socket, event);
    })).finally(() => { requests--; });
  }

  const server = createServer(clients, key, dispatch);
  const idle = setInterval(() => {
    if (clients.size || health().busy) lastActive = Date.now();
    else if (Date.now() - lastActive >= 600_000) shutdown();
  }, 15_000);
  function failed(error: unknown) {
    console.error(options.workspaceRoot, error);
    shutdown(true);
  }
  server.on('error', failed);
  server.listen(port, host, () => {
    requests++;
    ready = session.initialize().finally(() => { requests--; }).catch(failed);
  });
  return { health, dispatch, tray: options.tray };
}

async function start(options: HelperOptions) {
  const { storageDir } = options;
  const address = await serviceEndpoint(storageDir);
  const sessions = new Map<string, ReturnType<typeof openWorkspace>>();
  let trayStarted = false;
  let opening = 0;

  function stopIfEmpty() {
    if (sessions.size || opening) return;
    service.close();
    setTimeout(() => process.exit(0), 2000).unref();
  }

  function trayCommand(line: string) {
    try {
      const { workspace, command } = JSON.parse(line);
      const target = sessions.get(workspace);
      if (target?.tray) target.dispatch(command);
    } catch (error) {
      console.error('Invalid tray command', error);
    }
  }

  async function register(root: string, initial?: HelperOptions) {
    opening++;
    try {
      const target = await endpoint(storageDir, root);
      const saved: HelperOptions = initial ?? JSON.parse(
        await fs.readFile(path.join(target.dir, 'options.json'), 'utf8'),
      );
      const workspace = saved.workspaceRoot;
      if (path.relative(root, workspace) || path.relative(storageDir, saved.storageDir)) {
        throw new Error('Workspace configuration does not match request');
      }
      if ([...sessions.keys()].some(key => !path.relative(key, workspace))) return;
      const session = openWorkspace(saved, target, () => {
        sessions.delete(workspace);
        stopIfEmpty();
      });
      sessions.set(workspace, session);
      if (session.tray && !trayStarted) {
        trayStarted = true;
        startTray(() => [...sessions.values()].filter(item => item.tray).map(item => item.health()), trayCommand);
      }
    } catch (error) {
      console.error('Cannot open workspace', error);
    } finally {
      opening--;
      stopIfEmpty();
    }
  }

  const service = createServer(new Map(), address.key, (frame, socket) => {
    if (frame && typeof frame === 'object' && 'workspaceRoot' in frame &&
        typeof frame.workspaceRoot === 'string' && path.isAbsolute(frame.workspaceRoot)) {
      void register(frame.workspaceRoot);
    }
    socket.end();
  });
  service.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE') throw error;
    // Another IDE won the simultaneous startup race.
    void attachWorkspace(storageDir, options.workspaceRoot).catch(console.error);
  });
  service.listen(address.port, address.host, () => void register(options.workspaceRoot, options));
}

async function main(): Promise<void> {
  const config = process.argv[2];
  if (!config) throw new Error('Usage: node helper.js <options.json>');
  await start(JSON.parse(await fs.readFile(config, 'utf8')));
}

process.on('unhandledRejection', (reason) => {
  console.error('[vexil-helper] Unhandled promise rejection (kept daemon alive):', reason);
});

process.on('uncaughtException', (error) => {
  console.error('[vexil-helper] Uncaught exception (kept daemon alive):', error);
});

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
