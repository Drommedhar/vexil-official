import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from './connection.js';
import { launch } from './launcher.js';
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

async function main(): Promise<void> {
  const [action, root = '.', storage = defaultStorage()] = process.argv.slice(2);
  if (!action || !['start', 'status', 'stop'].includes(action)) {
    throw new Error('Usage: node vexil.js start|status|stop [workspace] [storage]');
  }
  const workspaceRoot = path.resolve(root);
  const storageDir = path.resolve(storage);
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
