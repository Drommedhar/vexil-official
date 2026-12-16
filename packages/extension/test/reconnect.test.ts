import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { build } from 'esbuild';
import { expect, it, vi } from 'vitest';
import { connect, type ServerMessage } from '../src/connection.js';
import { endpoint, sendFrame, type HelperOptions } from '../src/transport.js';

async function buildFixture(root: string) {
  await build({
    entryPoints: [path.join(__dirname, 'fixture.ts')],
    bundle: true, platform: 'node', outfile: path.join(root, 'helper.cjs'),
    alias: {
      '@drommedhar/core': path.resolve(__dirname, '../../core/src/index.ts'),
      '@drommedhar/shared': path.resolve(__dirname, '../../shared/src/index.ts'),
    },
  });
}

it('keeps an active turn through disconnects and rejects shutdown until completion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-reconnect-'));
  const config: HelperOptions = {
    storageDir: root, workspaceRoot: root, memoryDir: 'memory', enableGlobalMemory: false,
    usageDisplayMode: 'remaining', cliPaths: {}, preferences: {}, usagePollIntervalSeconds: 60,
  };
  await fs.writeFile(path.join(root, 'options.json'), JSON.stringify(config));
  await buildFixture(root);
  const [address, concurrent] = await Promise.all([endpoint(root, root), endpoint(root, root)]);
  expect(address).toEqual(concurrent);
  const child = spawn(process.execPath, ['helper.cjs', 'options.json'], { cwd: root, stdio: 'inherit' });
  const closed = once(child, 'close');
  const events: ServerMessage[] = [];
  const attach = () => connect(address, event => events.push(event));
  try {
    const first = await vi.waitFor(attach, { timeout: 5000 });
    await expect(connect({ ...address, key: 'wrong' }, () => {})).rejects.toThrow();
    sendFrame(first, { type: 'subscribe', enabled: true });
    sendFrame(first, {
      type: 'send_chat', text: '  - indented', provider: 'claude', model: 'opus',
      effort: 'high', permissionMode: 'read-only',
    });
    await vi.waitFor(() => expect(events.some(event => event.type === 'stream_delta')).toBe(true));
    sendFrame(first, {
      type: 'send_chat', text: 'queued', provider: 'claude', model: 'opus',
      effort: 'high', permissionMode: 'read-only',
    });
    await vi.waitFor(() => expect(events.some(event =>
      event.type === 'state_snapshot' && event.state.queuedMessages.length === 1)).toBe(true));
    first.destroy();
    events.length = 0;
    const second = await attach();
    sendFrame(second, { type: 'shutdown' });
    sendFrame(second, { type: 'subscribe', enabled: true });
    await vi.waitFor(() => {
      expect(events).toContainEqual(expect.objectContaining({ type: 'health', busy: true, pid: child.pid }));
      expect(events.some(event => event.type === 'state_snapshot' && event.state.isOrchestratorBusy &&
        event.state.messages[0]?.content === '  - indented' &&
        event.state.queuedMessages[0]?.text === 'queued' && event.state.messages.at(-1)?.content === 'first')).toBe(true);
    });
    sendFrame(second, { type: 'clear_queued_messages' });
    await vi.waitFor(() => expect(events.some(event =>
      event.type === 'state_snapshot' && event.state.queuedMessages.length === 0)).toBe(true));
    second.destroy();
    await fs.writeFile(path.join(root, 'continue'), '');
    await vi.waitFor(async () => {
      const [dir] = await fs.readdir(path.join(root, 'conversations'));
      const location = path.join(root, 'conversations', dir!);
      const files = await fs.readdir(location);
      const saved = await Promise.all(files.map(file => fs.readFile(path.join(location, file), 'utf8')));
      expect(saved.join('')).toContain('first second');
    });
    const third = await attach();
    sendFrame(third, { type: 'subscribe', enabled: true });
    await vi.waitFor(() => expect(events.some(event => event.type === 'state_snapshot' &&
      !event.state.isOrchestratorBusy && event.state.messages.at(-1)?.content === 'first second')).toBe(true));
    sendFrame(third, { type: 'shutdown' });
    expect((await closed)[0]).toBe(0);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('shares a service across simultaneous workspace launches and isolates shutdown', async () => {
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-shared-'));
  const roots = ['one', 'two'].map(name => path.join(storageDir, name));
  const children: ReturnType<typeof spawn>[] = [];
  try {
    await buildFixture(storageDir);
    const addresses = await Promise.all(roots.map(async workspaceRoot => {
      const address = await endpoint(storageDir, workspaceRoot);
      const config: HelperOptions = {
        storageDir, workspaceRoot, memoryDir: 'memory', enableGlobalMemory: false,
        usageDisplayMode: 'remaining', cliPaths: {}, preferences: {}, usagePollIntervalSeconds: 60,
      };
      await fs.writeFile(path.join(address.dir, 'options.json'), JSON.stringify(config));
      return address;
    }));
    for (const address of addresses) {
      children.push(spawn(process.execPath, ['helper.cjs', path.join(address.dir, 'options.json')],
        { cwd: storageDir, stdio: 'inherit' }));
    }
    const events: ServerMessage[] = [];
    const [one, two] = await Promise.all(addresses.map(address =>
      vi.waitFor(() => connect(address, event => events.push(event)), { timeout: 5000 })));
    sendFrame(one!, { type: 'health' });
    sendFrame(two!, { type: 'health' });
    await vi.waitFor(() => expect(events.filter(event => event.type === 'health')).toHaveLength(2));
    const health = events.filter(event => event.type === 'health');
    expect(health.map(event => event.workspace).sort()).toEqual(roots);
    expect(health[0]?.pid).toEqual(health[1]?.pid);
    const stop = async (socket: NonNullable<typeof one>) => {
      await vi.waitFor(async () => {
        if (!socket.destroyed) sendFrame(socket, { type: 'shutdown' });
        expect(socket.destroyed).toBe(true);
      });
    };
    await stop(one!);
    events.length = 0;
    sendFrame(two!, { type: 'health' });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ workspace: roots[1] })));
    await stop(two!);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }));
    await fs.rm(storageDir, { recursive: true, force: true });
  }
});
