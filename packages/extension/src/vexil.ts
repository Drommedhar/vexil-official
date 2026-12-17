import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from './connection.js';
import { DiscoveryBrowser } from './discovery.js';
import { launch } from './launcher.js';
import { NetworkStore, generatePairingCode } from './networkConfig.js';
import {
  getLocalNetworkStatus,
  regenerateLocalPairingCode,
  updateLocalNetworkConfig,
} from './serviceClient.js';
import { endpoint, sendFrame, type HelperOptions } from './transport.js';

async function workspaceOptions(dir: string, storageDir: string, workspaceRoot: string): Promise<HelperOptions> {
  try {
    const saved: HelperOptions = JSON.parse(await fs.readFile(path.join(dir, 'options.json'), 'utf8'));
    return { ...saved, workspaceRoot, storageDir };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {
      workspaceRoot, storageDir, tray: true, memoryDir: '.vexil/memory',
      enableGlobalMemory: true, usageDisplayMode: 'remaining',
      usagePollIntervalSeconds: 60, cliPaths: {}, preferences: {},
    };
  }
}

function defaultStorage(): string {
  const base = process.env.APPDATA ?? (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library/Application Support')
    : process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'));
  return path.join(base, 'Code/User/globalStorage/vexil.vexil-harness');
}

async function runDaemon(storageArg?: string): Promise<void> {
  const storageDir = path.resolve(storageArg ?? defaultStorage());
  await fs.mkdir(storageDir, { recursive: true, mode: 0o700 });
  const existing = await getLocalNetworkStatus(storageDir);
  if (existing) {
    process.stdout.write(JSON.stringify(existing, null, 2) + '\n');
    return;
  }

  const log = await fs.open(path.join(storageDir, 'daemon.log'), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [path.join(__dirname, 'helper.js'), '--daemon', storageDir], {
      detached: true,
      windowsHide: true,
      cwd: storageDir,
      stdio: ['ignore', log.fd, log.fd],
      env: process.env,
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  } finally {
    await log.close();
  }

  for (let i = 0; i < 25; i++) {
    await delay(200);
    const status = await getLocalNetworkStatus(storageDir);
    if (status) {
      process.stdout.write(JSON.stringify(status, null, 2) + '\n');
      return;
    }
  }
  throw new Error('Vexil daemon failed to start. Check ' + path.join(storageDir, 'daemon.log'));
}

async function runDiscover(): Promise<void> {
  const browser = new DiscoveryBrowser({
    localHostId: 'cli-discover',
    includeSelf: true,
    onChange: () => {},
  });
  await browser.start();
  await delay(800);
  browser.scan();
  await delay(1500);
  const peers = browser.getPeers();
  browser.close();
  process.stdout.write(JSON.stringify(peers, null, 2) + '\n');
}

async function runNetwork(sub = 'status', storageArg?: string): Promise<void> {
  const storageDir = path.resolve(storageArg ?? defaultStorage());
  const store = new NetworkStore(storageDir);
  let status = await getLocalNetworkStatus(storageDir).catch(() => undefined);

  if (sub === 'enable' || sub === 'disable') {
    const enabled = sub === 'enable';
    status = await updateLocalNetworkConfig(storageDir, { enabled }).catch(() => undefined);
    if (!status) {
      const cfg = await store.loadConfig();
      cfg.enabled = enabled;
      await store.saveConfig(cfg);
      status = await store.buildStatus(cfg, 0);
    }
  } else if (sub === 'regen' || sub === 'regenerate') {
    status = await regenerateLocalPairingCode(storageDir).catch(() => undefined);
    if (!status) {
      const cfg = await store.loadConfig();
      cfg.pairingCode = generatePairingCode();
      await store.saveConfig(cfg);
      status = await store.buildStatus(cfg, 0);
    }
  } else if (!status) {
    const cfg = await store.loadConfig();
    status = await store.buildStatus(cfg, 0);
  }

  process.stdout.write(JSON.stringify(status, null, 2) + '\n');
}

async function main(): Promise<void> {
  const [action, arg1, arg2] = process.argv.slice(2);
  if (action === 'daemon') {
    return runDaemon(arg1);
  }
  if (action === 'discover') {
    return runDiscover();
  }
  if (action === 'pair') {
    return runNetwork('status', arg1);
  }
  if (action === 'network') {
    return runNetwork(arg1 ?? 'status', arg2);
  }

  if (!action || !['start', 'status', 'stop'].includes(action)) {
    throw new Error(
      'Usage: node vexil.js start|status|stop [workspace] [storage]\n' +
      '       node vexil.js daemon [storage]\n' +
      '       node vexil.js discover\n' +
      '       node vexil.js pair [storage]\n' +
      '       node vexil.js network [status|enable|disable|regen] [storage]',
    );
  }
  const workspaceRoot = path.resolve(arg1 ?? '.');
  const storageDir = path.resolve(arg2 ?? defaultStorage());
  const address = await endpoint(storageDir, workspaceRoot);
  const request = async () => {
    const socket = await connect(address, event => {
      if (event.type === 'health') {
        process.stdout.write(JSON.stringify(event, null, 2) + '\n');
        if (action === 'stop') {
          console.error('Helper is busy. Finish or cancel pending work first.');
          process.exitCode = 1;
        }
      } else if (event.type === 'stopping') {
        process.stdout.write('Stopping Vexil helper.\n');
      } else return;
      socket.end();
    });
    socket.setTimeout(5000, () => socket.destroy(new Error('No helper response')));
    socket.on('error', error => {
      console.error(error.message);
      process.exitCode = 1;
    });
    sendFrame(socket, { type: action === 'stop' ? 'shutdown' : 'health' });
  };

  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
      if (action !== 'start') throw new Error('No helper running for ' + workspaceRoot);
      if (attempt === 0) {
        const options = await workspaceOptions(address.dir, storageDir, workspaceRoot);
        await launch(options, { command: process.execPath, extraEnv: {} });
      }
      if (attempt >= 25) throw new Error('Helper failed to start. Check ' + address.dir);
      await delay(200);
    }
  }
}

void main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
