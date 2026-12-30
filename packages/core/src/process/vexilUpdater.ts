import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_VEXIL_UPDATE_CONFIG,
  VexilUpdateModeSchema,
  type VexilUpdateConfig,
  type VexilUpdateMode,
  type VexilUpdateStatus,
} from '@drommedhar/shared';
import { atomicWriteFile } from './atomicFile.js';

interface PersistedVexilUpdateFile {
  mode?: VexilUpdateMode;
  repo?: string;
  checkIntervalMinutes?: number;
  dismissedVersion?: string;
}

interface GitHubReleaseAsset {
  id: number;
  name: string;
  url: string;
  browser_download_url: string;
  size: number;
}

interface GitHubReleaseResponse {
  tag_name?: string;
  name?: string;
  html_url?: string;
  body?: string;
  assets?: GitHubReleaseAsset[];
}

export interface VexilSelfUpdaterOptions {
  storageDir: string;
  currentVersion: string;
  apiBaseUrl?: string;
  platform?: NodeJS.Platform;
  onChange?: () => void;
  onNotice?: (level: 'info' | 'warning' | 'error', message: string) => void;
  spawnInstaller?: (filePath: string, args: string[], showUi: boolean) => Promise<void>;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((part) => parseInt(part, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function selectPlatformAsset(
  assets: readonly GitHubReleaseAsset[],
  platform: NodeJS.Platform,
): GitHubReleaseAsset | undefined {
  if (platform === 'win32') {
    return (
      assets.find((a) => /^VexilSetup-.*\.exe$/i.test(a.name)) ??
      assets.find((a) => /\.exe$/i.test(a.name))
    );
  }
  if (platform === 'darwin') {
    return (
      assets.find((a) => /^VexilSetup-.*\.dmg$/i.test(a.name)) ??
      assets.find((a) => /^VexilSetup-.*\.zip$/i.test(a.name)) ??
      assets.find((a) => /\.dmg$/i.test(a.name))
    );
  }
  return assets.find((a) => /linux|appimage|tar\.gz/i.test(a.name));
}

export class VexilSelfUpdater {
  private readonly configFile: string;
  private readonly updatesDir: string;
  private readonly apiBaseUrl: string;
  private readonly platform: NodeJS.Platform;

  private mode: VexilUpdateMode = DEFAULT_VEXIL_UPDATE_CONFIG.mode;
  private repo: string = DEFAULT_VEXIL_UPDATE_CONFIG.repo;
  private checkIntervalMinutes: number = DEFAULT_VEXIL_UPDATE_CONFIG.checkIntervalMinutes;
  private dismissedVersion: string | undefined;

  private status: VexilUpdateStatus;
  private latestAsset: GitHubReleaseAsset | undefined;
  private startupTimer: NodeJS.Timeout | undefined;
  private intervalTimer: NodeJS.Timeout | undefined;
  private checking = false;
  private installing = false;

  constructor(private readonly options: VexilSelfUpdaterOptions) {
    this.configFile = path.join(options.storageDir, 'vexil-update-config.json');
    this.updatesDir = path.join(options.storageDir, 'updates');
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.platform = options.platform ?? process.platform;
    this.status = {
      state: 'idle',
      currentVersion: options.currentVersion.replace(/^v/i, ''),
    };
  }

  async initialize(): Promise<void> {
    await this.loadConfig();
    this.status.dismissedVersion = this.dismissedVersion;
  }

  startScheduler(): void {
    this.stopScheduler();
    if (process.env.VITEST || this.mode === 'disabled') return;

    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.checkForUpdate({ allowAutoInstall: true });
    }, 20_000);
    this.startupTimer.unref();

    const intervalMs = Math.max(15, this.checkIntervalMinutes) * 60_000;
    this.intervalTimer = setInterval(() => {
      void this.checkForUpdate({ allowAutoInstall: true });
    }, intervalMs);
    this.intervalTimer.unref();
  }

  stopScheduler(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  getConfig(): VexilUpdateConfig {
    return {
      mode: this.mode,
      repo: this.repo,
      checkIntervalMinutes: this.checkIntervalMinutes,
    };
  }

  getStatus(): VexilUpdateStatus {
    return { ...this.status, dismissedVersion: this.dismissedVersion };
  }

  async updateConfig(patch: {
    mode?: VexilUpdateMode;
    repo?: string;
    checkIntervalMinutes?: number;
  }): Promise<VexilUpdateConfig> {
    if (patch.mode !== undefined) {
      const parsed = VexilUpdateModeSchema.safeParse(patch.mode);
      if (parsed.success) this.mode = parsed.data;
    }
    if (typeof patch.repo === 'string' && patch.repo.trim()) {
      const cleaned = patch.repo
        .trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\/+$/, '')
        .replace(/\/releases(?:\/latest)?$/i, '');
      if (/^[^/\s]+\/[^/\s]+$/.test(cleaned)) {
        this.repo = cleaned;
      }
    }
    if (
      typeof patch.checkIntervalMinutes === 'number' &&
      Number.isFinite(patch.checkIntervalMinutes)
    ) {
      this.checkIntervalMinutes = Math.max(15, Math.min(10080, Math.round(patch.checkIntervalMinutes)));
    }

    await this.saveConfig();
    this.startScheduler();
    this.emit();
    return this.getConfig();
  }

  async dismissVersion(version: string): Promise<void> {
    this.dismissedVersion = version.replace(/^v/i, '');
    this.status.dismissedVersion = this.dismissedVersion;
    await this.saveConfig();
    this.emit();
  }

  async checkForUpdate(opts?: { allowAutoInstall?: boolean }): Promise<VexilUpdateStatus> {
    if (this.checking || this.installing) return this.getStatus();
    this.checking = true;
    this.status = {
      ...this.status,
      state: 'checking',
      error: undefined,
    };
    this.emit();

    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': `Vexil-Updater/${this.status.currentVersion}`,
      };

      const resp = await fetch(`${this.apiBaseUrl}/repos/${this.repo}/releases/latest`, {
        method: 'GET',
        headers,
      });

      if (resp.status === 403 || resp.status === 404 || resp.status === 429) {
        const hint =
          resp.status === 404
            ? `No published release found for ${this.repo}. Check the repository name in Settings → Vexil App Updates. It must be public.`
            : `GitHub is limiting update checks from this network (HTTP ${resp.status}). Vexil will try again at the next check.`;
        this.status = {
          ...this.status,
          state: 'error',
          lastCheckedAt: new Date().toISOString(),
          error: hint,
        };
        this.emit();
        return this.getStatus();
      }

      if (!resp.ok) {
        throw new Error(`GitHub API error HTTP ${resp.status}`);
      }

      const release = (await resp.json()) as GitHubReleaseResponse;
      const latestTag = (release.tag_name ?? release.name ?? '').trim();
      const latestVersion = latestTag.replace(/^v/i, '');
      if (!latestVersion) {
        throw new Error('Latest GitHub release is missing a tag_name.');
      }

      const assets = Array.isArray(release.assets) ? release.assets : [];
      const asset = selectPlatformAsset(assets, this.platform);
      const isNewer = compareSemver(latestVersion, this.status.currentVersion) > 0;
      const checkedAt = new Date().toISOString();

      if (!isNewer) {
        this.latestAsset = undefined;
        this.status = {
          state: 'up_to_date',
          currentVersion: this.status.currentVersion,
          latestVersion,
          releaseUrl: release.html_url,
          lastCheckedAt: checkedAt,
          dismissedVersion: this.dismissedVersion,
        };
        this.emit();
        return this.getStatus();
      }

      this.latestAsset = asset;
      this.status = {
        state: 'update_available',
        currentVersion: this.status.currentVersion,
        latestVersion,
        releaseUrl: release.html_url,
        releaseNotes: release.body?.slice(0, 2000),
        assetName: asset?.name,
        assetSizeBytes: asset?.size,
        lastCheckedAt: checkedAt,
        dismissedVersion: this.dismissedVersion,
      };
      this.emit();

      if (opts?.allowAutoInstall && this.mode === 'auto_install' && asset) {
        this.checking = false;
        return this.downloadAndInstall('handoff');
      }

      return this.getStatus();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.status = {
        ...this.status,
        state: 'error',
        lastCheckedAt: new Date().toISOString(),
        error: message,
      };
      this.emit();
      return this.getStatus();
    } finally {
      this.checking = false;
    }
  }

  async downloadAndInstall(
    strategy: 'handoff' | 'wait' | 'gui' = 'handoff',
  ): Promise<VexilUpdateStatus> {
    if (this.installing) return this.getStatus();

    if (!this.latestAsset) {
      await this.checkForUpdate({ allowAutoInstall: false });
    }
    const asset = this.latestAsset;
    if (!asset) {
      this.status = {
        ...this.status,
        state: 'error',
        error: `No downloadable installer asset found for ${this.platform} on the latest GitHub release.`,
      };
      this.emit();
      return this.getStatus();
    }

    this.installing = true;
    this.status = {
      ...this.status,
      state: 'downloading',
      downloadProgressPercent: 0,
      error: undefined,
    };
    this.emit();

    try {
      const downloadedPath = await this.downloadAsset(asset);

      this.status = {
        ...this.status,
        state: 'installing',
        downloadProgressPercent: 100,
      };
      this.emit();

      const args =
        this.platform === 'win32'
          ? strategy === 'gui'
            ? []
            : strategy === 'wait'
              ? ['--quiet', '--wait']
              : ['--quiet', '--handoff']
          : [];

      this.options.onNotice?.(
        'info',
        `Downloaded Vexil v${this.status.latestVersion} — starting ${
          strategy === 'handoff'
            ? 'hot-handoff update (sessions will resume automatically)'
            : strategy === 'wait'
              ? 'idle-safe update'
              : 'installer'
        }…`,
      );

      if (this.options.spawnInstaller) {
        await this.options.spawnInstaller(downloadedPath, args, strategy === 'gui');
      } else {
        await this.launchPlatformInstaller(downloadedPath, args, strategy === 'gui');
      }

      return this.getStatus();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.status = {
        ...this.status,
        state: 'error',
        error: `Update install failed: ${message}`,
      };
      this.options.onNotice?.('error', this.status.error!);
      this.emit();
      return this.getStatus();
    } finally {
      this.installing = false;
    }
  }

  private async downloadAsset(asset: GitHubReleaseAsset): Promise<string> {
    await fs.mkdir(this.updatesDir, { recursive: true, mode: 0o700 });
    const safeName = path.basename(asset.name).replace(/[^a-zA-Z0-9._-]/g, '_');
    const targetPath = path.join(this.updatesDir, safeName);
    const partPath = `${targetPath}.part`;

    const downloadResp = await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': `Vexil-Updater/${this.status.currentVersion}` },
    });

    if (!downloadResp.ok || !downloadResp.body) {
      throw new Error(`Failed to download ${asset.name} (HTTP ${downloadResp.status})`);
    }

    const totalBytes = Number(downloadResp.headers.get('content-length')) || asset.size || 0;
    const reader = downloadResp.body.getReader();
    const handle = await fs.open(partPath, 'w', 0o700);
    let received = 0;
    let lastReportedPct = -1;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          await handle.write(value);
          received += value.byteLength;
          if (totalBytes > 0) {
            const pct = Math.min(99, Math.round((received / totalBytes) * 100));
            if (pct - lastReportedPct >= 5) {
              lastReportedPct = pct;
              this.status.downloadProgressPercent = pct;
              this.emit();
            }
          }
        }
      }
    } finally {
      await handle.close();
    }

    await fs.rename(partPath, targetPath);
    return targetPath;
  }

  private async launchPlatformInstaller(
    filePath: string,
    args: string[],
    showUi: boolean,
  ): Promise<void> {
    if (this.platform === 'win32') {
      const child = spawn(filePath, args, {
        detached: true,
        windowsHide: !showUi,
        stdio: 'ignore',
      });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      child.unref();
      return;
    }

    if (this.platform === 'darwin') {
      const child = spawn('open', [filePath], { detached: true, stdio: 'ignore' });
      child.unref();
      return;
    }

    throw new Error(`Automatic installer launch is not supported on ${this.platform}. Downloaded to ${filePath}`);
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = JSON.parse(await fs.readFile(this.configFile, 'utf8')) as PersistedVexilUpdateFile;
      if (raw.mode && VexilUpdateModeSchema.safeParse(raw.mode).success) {
        this.mode = raw.mode;
      }
      if (typeof raw.repo === 'string' && /^[^/\s]+\/[^/\s]+$/.test(raw.repo.trim())) {
        this.repo = raw.repo.trim();
      }
      // Versions up to 0.1.38 stored the former repository, which stays private.
      const formerRepo = this.repo.toLowerCase() === 'drommedhar/vexil';
      if (formerRepo) this.repo = DEFAULT_VEXIL_UPDATE_CONFIG.repo;
      if (typeof raw.checkIntervalMinutes === 'number' && Number.isFinite(raw.checkIntervalMinutes)) {
        this.checkIntervalMinutes = Math.max(15, Math.min(10080, Math.round(raw.checkIntervalMinutes)));
      }
      if (typeof raw.dismissedVersion === 'string' && raw.dismissedVersion.trim()) {
        this.dismissedVersion = raw.dismissedVersion.trim();
      }
      // Versions up to 0.1.38 could store a GitHub token here. Remove it from disk.
      if (formerRepo || 'githubToken' in raw) await this.saveConfig();
    } catch {
      // Fresh config — keep defaults.
    }
  }

  private async saveConfig(): Promise<void> {
    const payload: PersistedVexilUpdateFile = {
      mode: this.mode,
      repo: this.repo,
      checkIntervalMinutes: this.checkIntervalMinutes,
      dismissedVersion: this.dismissedVersion,
    };
    await fs.mkdir(path.dirname(this.configFile), { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.configFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  private emit(): void {
    this.options.onChange?.();
  }
}
