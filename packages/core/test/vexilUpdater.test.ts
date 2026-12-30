import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VexilSelfUpdater, compareSemver } from '../src/process/vexilUpdater.js';

describe('VexilSelfUpdater', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('compares semver strings accurately', () => {
    expect(compareSemver('0.1.29', '0.1.28')).toBeGreaterThan(0);
    expect(compareSemver('v0.1.29', '0.1.29')).toBe(0);
    expect(compareSemver('0.1.28', '0.1.29')).toBeLessThan(0);
    expect(compareSemver('0.2.0', '0.1.99')).toBeGreaterThan(0);
  });

  it('checks public GitHub releases without credentials, drops a stored token, and runs hot-handoff installer', async () => {
    const fakeInstallerBytes = Buffer.from('MZ-fake-vexil-installer-binary-payload');
    let sawAuthHeader = false;
    let released = false;

    const server = http.createServer((req, res) => {
      if (req.headers.authorization) sawAuthHeader = true;
      if (req.url === '/repos/Drommedhar/vexil-official/releases/latest') {
        if (!released) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        const host = req.headers.host;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.30',
            html_url: 'https://github.com/Drommedhar/vexil-official/releases/tag/v0.1.30',
            body: 'Release notes for 0.1.30',
            assets: [
              {
                id: 99,
                name: 'VexilSetup-0.1.30.exe',
                url: `http://${host}/repos/Drommedhar/vexil-official/releases/assets/99`,
                browser_download_url: `http://${host}/download/VexilSetup-0.1.30.exe`,
                size: fakeInstallerBytes.length,
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/download/VexilSetup-0.1.30.exe') {
        res.writeHead(302, { Location: `http://${req.headers.host}/cdn/VexilSetup-0.1.30.exe` });
        res.end();
        return;
      }

      if (req.url === '/cdn/VexilSetup-0.1.30.exe') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(fakeInstallerBytes.length),
        });
        res.end(fakeInstallerBytes);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vexil-updater-test-'));
    cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));

    const configFile = path.join(tmpDir, 'vexil-update-config.json');
    await fs.writeFile(
      configFile,
      JSON.stringify({ mode: 'notify', repo: 'Drommedhar/Vexil', checkIntervalMinutes: 180, githubToken: 'old-token' }),
    );
    const launched: Array<{ filePath: string; args: string[]; showUi: boolean }> = [];
    const previousToken = process.env.GITHUB_TOKEN;
    const updater = new VexilSelfUpdater({
      storageDir: tmpDir,
      currentVersion: '0.1.29',
      apiBaseUrl: `http://127.0.0.1:${port}`,
      platform: 'win32',
      spawnInstaller: async (filePath, args, showUi) => {
        launched.push({ filePath, args, showUi });
      },
    });
    process.env.GITHUB_TOKEN = 'env-token';
    cleanups.push(async () => {
      if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousToken;
    });
    await updater.initialize();
    expect(updater.getConfig().checkIntervalMinutes).toBe(180);
    const migrated = await fs.readFile(configFile, 'utf8');
    expect(migrated).not.toContain('oken');
    expect(JSON.parse(migrated).repo).toBe('Drommedhar/vexil-official');

    // 1. No release yet
    const missing = await updater.checkForUpdate({ allowAutoInstall: false });
    expect(missing.state).toBe('error');
    expect(missing.error).toContain('No published release');

    // 2. Notify mode detects the update without installing yet
    released = true;

    const notifyRes = await updater.checkForUpdate({ allowAutoInstall: true });
    expect(notifyRes.state).toBe('update_available');
    expect(notifyRes.latestVersion).toBe('0.1.30');
    expect(notifyRes.assetName).toBe('VexilSetup-0.1.30.exe');
    expect(launched).toHaveLength(0);

    // 3. Auto-install mode downloads the asset and launches --quiet --handoff
    await updater.updateConfig({ mode: 'auto_install' });
    const autoRes = await updater.checkForUpdate({ allowAutoInstall: true });
    expect(autoRes.state).toBe('installing');
    expect(sawAuthHeader).toBe(false);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.args).toEqual(['--quiet', '--handoff']);
    const downloaded = await fs.readFile(launched[0]!.filePath);
    expect(downloaded.equals(fakeInstallerBytes)).toBe(true);
  });
});
