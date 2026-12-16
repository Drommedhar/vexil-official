import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { HelperClient } from '../src/helperClient.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  launch: vi.fn(),
  sendFrame: vi.fn(),
}));

vi.mock('../src/connection.js', () => ({ connect: mocks.connect }));
vi.mock('../src/launcher.js', () => ({ launch: mocks.launch }));
vi.mock('../src/transport.js', () => ({ endpoint: async () => ({}), sendFrame: mocks.sendFrame }));
vi.mock('@drommedhar/core', () => ({ resolveNodeRuntime: async () => ({}) }));

function setup() {
  vi.useFakeTimers();
  const first = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const second = Object.assign(new EventEmitter(), { destroy: vi.fn() });
  const settings = { get: (_name: string, value: unknown) => value };
  const client = new HelperClient(
    { globalState: settings, globalStorageUri: { fsPath: 'storage' } } as never,
    'workspace', settings as never, vi.fn(), vi.fn(),
  );
  mocks.connect.mockResolvedValueOnce(first)
    .mockRejectedValueOnce(Object.assign(new Error('Stopped'), { code: 'ECONNREFUSED' }))
    .mockResolvedValue(second);
  client.subscribe(true);
  return { client, first, second };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('reattaches after an external restart without undoing an intentional stop', async () => {
  const { client, first, second } = setup();
  await client.initialize();
  mocks.connect.mock.calls[0]![1]({ type: 'stopping' });
  first.emit('close');
  await vi.advanceTimersByTimeAsync(12000);
  expect(mocks.launch).not.toHaveBeenCalled();
  expect(mocks.sendFrame).toHaveBeenCalledWith(second, { type: 'subscribe', enabled: true });
  client.dispose();
});

it('honors an explicit restart even before the old socket closes', async () => {
  const { client, first, second } = setup();
  await client.initialize();
  mocks.connect.mock.calls[0]![1]({ type: 'stopping' });
  client.subscribe(true);
  first.emit('close');
  await vi.advanceTimersByTimeAsync(12000);
  expect(mocks.launch).toHaveBeenCalledTimes(1);
  expect(mocks.sendFrame).toHaveBeenCalledWith(second, { type: 'subscribe', enabled: true });
  client.dispose();
});
