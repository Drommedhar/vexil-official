import { attachWorkspace } from './serviceClient.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '@drommedhar/core';
import { endpoint, type HelperOptions } from './transport.js';

export async function launch(options: HelperOptions, runtime: { command: string; extraEnv: NodeJS.ProcessEnv }) {
  const { dir } = await endpoint(options.storageDir, options.workspaceRoot);
  const config = path.join(dir, 'options.json');
  await atomicWriteFile(config, JSON.stringify(options), { mode: 0o600 });
  if (await attachWorkspace(options.storageDir, options.workspaceRoot)) return;
  const log = await fs.open(path.join(dir, 'helper.log'), 'a', 0o600);
  try {
    const child = spawn(runtime.command, [path.join(__dirname, 'helper.js'), config], {
      detached: true,
      windowsHide: true,
      cwd: options.storageDir,
      stdio: ['ignore', log.fd, log.fd],
      env: { ...process.env, ...runtime.extraEnv },
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  } finally {
    await log.close();
  }
}
