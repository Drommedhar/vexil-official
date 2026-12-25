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

  it('checks private GitHub releases with PAT, strips auth header on CDN redirect, and runs hot-handoff installer', async () => {
    const expectedPat = 'github_pat_test_secret_123';
    const fakeInstallerBytes = Buffer.from('MZ-fake-vexil-installer-binary-payload');
    let cdnSawAuthHeader = false;
    let apiAssetSawAuth = false;

    const server = http.createServer((req, res) => {
      if (req.url === '/repos/Drommedhar/Vexil/releases/latest') {
        if (req.headers.authorization !== `Bearer ${expectedPat}`) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        const host = req.headers.host;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            tag_name: 'v0.1.30',
            html_url: 'https://github.com/Drommedhar/Vexil/releases/tag/v0.1.30',
            body: 'Release notes for 0.1.30',
            assets: [
              {
                id: 99,
                name: 'VexilSetup-0.1.30.exe',
                url: `http://${host}/repos/Drommedhar/Vexil/releases/assets/99`,
                browser_download_url: `http://${host}/cdn/VexilSetup-0.1.30.exe`,
                size: fakeInstallerBytes.length,
              },
            ],
          }),
        );
        return;
      }

      if (req.url === '/repos/Drommedhar/Vexil/releases/assets/99') {
        if (req.headers.authorization !== `Bearer ${expectedPat}`) {
          res.writeHead(401);
          res.end();
          return;
        }
        apiAssetSawAuth = true;
        const host = req.headers.host;
        res.writeHead(302, { Location: `http://${host}/cdn/VexilSetup-0.1.30.exe` });
        res.end();
        return;
      }

      if (req.url === '/cdn/VexilSetup-0.1.30.exe') {
        if (req.headers.authorization) {
          cdnSawAuthHeader = true;
        }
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

    const launched: Array<{ filePath: string; args: string[]; showUi: boolean }> = [];
    const updater = new VexilSelfUpdater({
      storageDir: tmpDir,
      currentVersion: '0.1.29',
      apiBaseUrl: `http://127.0.0.1:${port}`,
      platform: 'win32',
      spawnInstaller: async (filePath, args, showUi) => {
        launched.push({ filePath, args, showUi });
      },
    });
    await updater.initialize();

    // 1. Without PAT, private repo returns 404 with actionable PAT hint
    const noAuth = await updater.checkForUpdate({ allowAutoInstall: false });
    expect(noAuth.state).toBe('error');
    expect(noAuth.error).toContain('GitHub PAT');

    // 2. Save PAT -> notify mode detects update without installing yet
    const cfg = await updater.updateConfig({ mode: 'notify', githubToken: expectedPat });
    expect(cfg.hasGithubToken).toBe(true);
    expect(JSON.stringify(cfg)).not.toContain(expectedPat);

    const notifyRes = await updater.checkForUpdate({ allowAutoInstall: true });
    expect(notifyRes.state).toBe('update_available');
    expect(notifyRes.latestVersion).toBe('0.1.30');
    expect(notifyRes.assetName).toBe('VexilSetup-0.1.30.exe');
    expect(launched).toHaveLength(0);

    // 3. Auto-install mode downloads asset (without leaking PAT to CDN) and launches --quiet --handoff
    await updater.updateConfig({ mode: 'auto_install' });
    const autoRes = await updater.checkForUpdate({ allowAutoInstall: true });
    expect(autoRes.state).toBe('installing');
    expect(apiAssetSawAuth).toBe(true);
    expect(cdnSawAuthHeader).toBe(false);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.args).toEqual(['--quiet', '--handoff']);
    const downloaded = await fs.readFile(launched[0]!.filePath);
    expect(downloaded.equals(fakeInstallerBytes)).toBe(true);
  });
});
