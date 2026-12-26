import { mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { ProviderAccountActionSchema, type ProviderAccountAction } from '@drommedhar/shared';
import { accountEnvironment, providerAccountsFile, readProviderAccounts } from './accounts.js';
import { atomicWriteFile } from '../process/atomicFile.js';

const pending = new Map<string, Promise<string[]>>();

export function updateProviderAccounts(input: ProviderAccountAction, file = providerAccountsFile) {
  const change = ProviderAccountActionSchema.parse(input);
  const previous = pending.get(file);
  const write = () => applyChange(change, file);
  const result = previous ? previous.then(write, write) : write();
  pending.set(file, result);
  const clear = () => {
    if (pending.get(file) === result) pending.delete(file);
  };
  void result.then(clear, clear);
  return result;
}

async function applyChange({ provider, action, name }: ProviderAccountAction, file: string) {
  const config = readProviderAccounts(file);
  const current = config[provider] ?? ['default'];
  if (action === 'add' && current.includes(name)) throw new Error('That profile already exists.');
  if (action !== 'add' && !current.includes(name)) throw new Error('Profile no longer exists.');
  if (action === 'login') return current;
  const names = action === 'add' ? [...current, name] : current.filter((value) => value !== name);
  if (!names.length) throw new Error('Keep at least one profile for this provider.');
  await atomicWriteFile(file, JSON.stringify({ ...config, [provider]: names }, null, 2) + '\n');
  return names;
}

function shellQuote(text: string) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

export async function openAccountLogin(input: ProviderAccountAction, cliPath?: string) {
  const { provider, name } = ProviderAccountActionSchema.parse(input);
  const env = accountEnvironment(provider, name) ?? { ...process.env };
  const key = provider === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const dir = env[key];
  if (dir && name !== 'default') await mkdir(dir, { recursive: true, mode: 0o700 });
  const cli = cliPath || provider;
  const args = provider === 'claude' ? 'auth login' : 'login';
  let child;
  if (process.platform === 'win32') {
    const launch = "Start-Process powershell.exe -ArgumentList '-NoProfile -NoExit -Command & $env:VEXIL_LOGIN_CLI " + args + "'";
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', launch], {
      env: { ...env, VEXIL_LOGIN_CLI: cli }, windowsHide: true, stdio: 'ignore',
    });
  } else if (process.platform === 'darwin') {
    const prefix = name !== 'default' && dir
      ? 'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN -u CODEX_API_KEY -u OPENAI_API_KEY ' +
        key + '=' + shellQuote(dir) + ' '
      : '';
    const script = 'on run argv\ntell application "Terminal" to do script (item 1 of argv)\nend run';
    child = spawn('osascript', ['-e', script, prefix + shellQuote(cli) + ' ' + args],
      { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('x-terminal-emulator', ['-e', cli, ...args.split(' ')],
      { env, detached: true, stdio: 'ignore' });
  }
  if (process.platform === 'linux') {
    await once(child, 'spawn');
    child.unref();
  } else {
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error('Could not launch the sign-in terminal.');
  }
}
