import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CliUpdateManager, extractCliVersion } from '../src/process/cliUpdater.js';
import { buildAgyChildEnv } from '../src/providers/antigravity/antigravityAdapter.js';

describe('CliUpdateManager and agy anti-popup env', () => {
  it('sets AGY_CLI_DISABLE_AUTO_UPDATE=1 so agy never spawns unhidden background update consoles', () => {
    const env = buildAgyChildEnv({ PATH: 'C:\\bin' });
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('1');
    expect(env.PATH).toBe('C:\\bin');
  });

  it('extracts semver strings from codex, claude, and agy --version outputs', () => {
    expect(extractCliVersion('codex-cli 0.174.0\n')).toBe('0.174.0');
    expect(extractCliVersion('2.1.349 (Claude Code)\n')).toBe('2.1.349');
    expect(extractCliVersion('1.5.32\n')).toBe('1.5.32');
  });

  it('defers updates while a provider is busy and runs them automatically once idle', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-cli-upd-'));
    const stateFile = path.join(tmpDir, 'cli-updates.json');

    let agyBusy = true;
    let agyVersion = '1.5.31';
    const updatedEvents: Array<{ provider: string; prev: string; next: string }> = [];
    const seenEnvs: Array<Record<string, string | undefined>> = [];

    const mgr = new CliUpdateManager({
      stateFilePath: stateFile,
      isProviderBusy: (p) => p === 'antigravity' && agyBusy,
      locateBinary: async (bin) => `/mock/bin/${bin}`,
      runCommand: async (_cmd, args, opts) => {
        if (opts?.env) {
          seenEnvs.push({ AGY_CLI_DISABLE_AUTO_UPDATE: opts.env.AGY_CLI_DISABLE_AUTO_UPDATE });
        }
        if (args[0] === '--version') {
          return { exitCode: 0, stdout: `${agyVersion}\n`, stderr: '', timedOut: false };
        }
        if (args[0] === 'update') {
          agyVersion = '1.5.32';
          return { exitCode: 0, stdout: 'Updated to 1.5.32\n', stderr: '', timedOut: false };
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      },
      onProviderUpdated: (provider, prev, next) => {
        updatedEvents.push({ provider, prev, next });
      },
    });

    const deferred = await mgr.checkAndUpdateProvider('antigravity', { force: true });
    expect(deferred.state).toBe('deferred_busy');
    expect(updatedEvents).toHaveLength(0);

    // Provider becomes idle -> deferred update runs automatically
    agyBusy = false;
    mgr.onProviderIdle('antigravity');
    await new Promise((r) => setTimeout(r, 30));

    const status = mgr.getStatuses().antigravity;
    expect(status.state).toBe('updated');
    expect(status.previousVersion).toBe('1.5.31');
    expect(status.currentVersion).toBe('1.5.32');
    expect(updatedEvents).toEqual([{ provider: 'antigravity', prev: '1.5.31', next: '1.5.32' }]);
    expect(seenEnvs.every((e) => e.AGY_CLI_DISABLE_AUTO_UPDATE === '1')).toBe(true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('calls prepareForUpdate before running codex update and reports up_to_date when unchanged', async () => {
    const prepared: string[] = [];
    const mgr = new CliUpdateManager({
      isProviderBusy: () => false,
      locateBinary: async (bin) => `/mock/bin/${bin}`,
      prepareForUpdate: async (p) => {
        prepared.push(p);
      },
      runCommand: async (_cmd, args) => {
        if (args[0] === '--version') {
          return { exitCode: 0, stdout: 'codex-cli 0.174.0\n', stderr: '', timedOut: false };
        }
        return { exitCode: 0, stdout: 'Already up to date\n', stderr: '', timedOut: false };
      },
    });

    const res = await mgr.checkAndUpdateProvider('codex', { force: true });
    expect(prepared).toEqual(['codex']);
    expect(res.state).toBe('up_to_date');
    expect(res.currentVersion).toBe('0.174.0');
  });
});
