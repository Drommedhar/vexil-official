import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Health } from './connection.js';

export function startTray(health: () => Health[], command: (line: string) => void): void {
  if (process.platform !== 'win32') return;
  const tray = spawn(path.join(__dirname, 'VexilTray.exe'), ['--managed'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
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
