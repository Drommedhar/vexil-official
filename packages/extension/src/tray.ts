import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Health } from './connection.js';

export function startTray(
  health: () => Health[],
  command: (line: string) => void,
  storageDir?: string,
): void {
  let trayBinary: string | undefined;
  if (process.platform === 'win32') {
    trayBinary = path.join(__dirname, 'VexilTray.exe');
  } else if (process.platform === 'darwin') {
    trayBinary = path.join(__dirname, 'VexilTray');
  } else {
    return;
  }

  if (!fs.existsSync(trayBinary)) return;

  const tray = spawn(trayBinary, ['--managed'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      ...(storageDir ? { VEXIL_STORAGE_DIR: storageDir } : {}),
    },
  });
  tray.on('error', error => console.error('Tray unavailable', error));
  tray.stdin.on('error', error => console.warn(error.message));
  const lines = createInterface({ input: tray.stdout });
  lines.on('line', command);
  let previous = '';
  const update = () => {
    if (!tray.stdin.writable || tray.stdin.writableNeedDrain) return;
    const current = JSON.stringify(health());
    if (previous !== current) tray.stdin.write(current + '\n');
    previous = current;
  };
  tray.once('spawn', update);
  const timer = setInterval(update, 1000);
  tray.once('close', () => clearInterval(timer));
}
