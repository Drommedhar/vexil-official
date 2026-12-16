import fs from 'node:fs/promises';
import {
  CLI_PROVIDERS,
  DEFAULT_CLI_UPDATE_CONFIG,
  type CliProviderId,
  type CliProviderUpdateStatus,
  type CliUpdateConfig,
} from '@drommedhar/shared';
import { atomicWriteFile } from './atomicFile.js';
import {
  execCapture,
  resolveBinary,
  type ExecCaptureOptions,
  type ExecCaptureResult,
} from './processRegistry.js';

const CLI_BINARY_NAMES: Record<CliProviderId, string> = {
  codex: 'codex',
  claude: 'claude',
  antigravity: 'agy',
};

const SCHEDULER_TICK_MS = 15 * 60_000;
const STARTUP_CHECK_DELAY_MS = 12_000;
const UPDATE_TIMEOUT_MS = 180_000;

export interface CliUpdateManagerOptions {
  stateFilePath?: string;
  explicitCliPaths?: Partial<Record<CliProviderId, string>>;
  initialConfig?: CliUpdateConfig;
  isProviderBusy: (provider: CliProviderId) => boolean;
  prepareForUpdate?: (provider: CliProviderId) => Promise<void>;
  onProviderUpdated?: (
    provider: CliProviderId,
    previousVersion: string,
    currentVersion: string,
  ) => Promise<void> | void;
  onChange?: (statuses: Record<CliProviderId, CliProviderUpdateStatus>) => void;
  runCommand?: (
    command: string,
    args: readonly string[],
    options?: ExecCaptureOptions,
  ) => Promise<ExecCaptureResult>;
  locateBinary?: (binaryName: string, explicitPath?: string) => Promise<string | undefined>;
}

interface PersistedCliUpdateState {
  version: 1;
  config?: CliUpdateConfig;
  statuses?: Partial<Record<CliProviderId, CliProviderUpdateStatus>>;
}

export function extractCliVersion(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const semver = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(trimmed);
  if (semver?.[1]) return semver[1];
  return trimmed.split(/\r?\n/)[0]?.trim() || undefined;
}

function summarizeCliError(res: ExecCaptureResult): string {
  if (res.timedOut) return 'Update command timed out.';
  const raw = (res.stderr || res.stdout || '').trim();
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (firstLine) {
    return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine;
  }
  return `Exited with code ${res.exitCode ?? 'unknown'}.`;
}

function buildUpdateEnv(provider: CliProviderId): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (provider === 'antigravity') {
    // Keep foreground `agy update` from also spawning the detached background auto-updater worker.
    env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';
  } else if (provider === 'claude') {
    // Ensure explicit `claude update` is not blocked by DISABLE_AUTOUPDATER.
    delete env.DISABLE_AUTOUPDATER;
  }
  return env;
}

function createInitialStatus(provider: CliProviderId): CliProviderUpdateStatus {
  return {
    provider,
    state: 'idle',
  };
}

export class CliUpdateManager {
  private config: CliUpdateConfig;
  private readonly statuses: Record<CliProviderId, CliProviderUpdateStatus>;
  private readonly inFlight = new Set<CliProviderId>();
  private readonly deferred = new Set<CliProviderId>();
  private readonly runCommand: NonNullable<CliUpdateManagerOptions['runCommand']>;
  private readonly locateBinary: NonNullable<CliUpdateManagerOptions['locateBinary']>;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private periodicTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: CliUpdateManagerOptions) {
    this.config = { ...DEFAULT_CLI_UPDATE_CONFIG, ...options.initialConfig };
    this.statuses = {
      codex: createInitialStatus('codex'),
      claude: createInitialStatus('claude'),
      antigravity: createInitialStatus('antigravity'),
    };
    this.runCommand = options.runCommand ?? ((cmd, args, opts) => execCapture(cmd, args, opts));
    this.locateBinary = options.locateBinary ?? resolveBinary;
  }

  async initialize(): Promise<void> {
    if (!this.options.stateFilePath) return;
    try {
      const raw = await fs.readFile(this.options.stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedCliUpdateState>;
      if (parsed.version !== 1) return;
      if (parsed.config) {
        this.config = { ...this.config, ...parsed.config };
      }
      for (const provider of CLI_PROVIDERS) {
        const saved = parsed.statuses?.[provider];
        if (!saved) continue;
        const normalizedState =
          saved.state === 'checking' || saved.state === 'updating' ? 'idle' : saved.state;
        this.statuses[provider] = {
          ...createInitialStatus(provider),
          ...saved,
          provider,
          state: normalizedState,
        };
      }
    } catch {
      // Missing or invalid state file — start with defaults.
    }
  }

  startScheduler(): void {
    this.stopScheduler();
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.checkDueProviders();
    }, STARTUP_CHECK_DELAY_MS);
    this.startupTimer.unref?.();

    this.periodicTimer = setInterval(() => {
      void this.checkDueProviders();
    }, SCHEDULER_TICK_MS);
    this.periodicTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }

  getConfig(): CliUpdateConfig {
    return { ...this.config };
  }

  async setConfig(next: CliUpdateConfig): Promise<void> {
    this.config = { ...DEFAULT_CLI_UPDATE_CONFIG, ...next };
    await this.persist();
    this.emit();
    if (this.config.autoUpdateEnabled) {
      void this.checkDueProviders();
    }
  }

  getStatuses(): Record<CliProviderId, CliProviderUpdateStatus> {
    return {
      codex: { ...this.statuses.codex },
      claude: { ...this.statuses.claude },
      antigravity: { ...this.statuses.antigravity },
    };
  }

  onProviderIdle(provider: CliProviderId): void {
    if (!this.deferred.has(provider)) return;
    if (this.options.isProviderBusy(provider)) return;
    this.deferred.delete(provider);
    void this.checkAndUpdateProvider(provider, { force: true });
  }

  async checkDueProviders(): Promise<void> {
    if (!this.config.autoUpdateEnabled) return;
    const now = Date.now();
    const intervalMs = this.config.checkIntervalMinutes * 60_000;

    for (const provider of CLI_PROVIDERS) {
      const lastMs = this.statuses[provider].lastCheckedAt
        ? Date.parse(this.statuses[provider].lastCheckedAt)
        : 0;
      const isDue = !lastMs || Number.isNaN(lastMs) || now - lastMs >= intervalMs;
      if (isDue || this.deferred.has(provider)) {
        await this.checkAndUpdateProvider(provider, { force: false });
      }
    }
  }

  async checkAllNow(): Promise<Record<CliProviderId, CliProviderUpdateStatus>> {
    await Promise.all(
      CLI_PROVIDERS.map((provider) => this.checkAndUpdateProvider(provider, { force: true })),
    );
    return this.getStatuses();
  }

  async checkAndUpdateProvider(
    provider: CliProviderId,
    options: { force?: boolean } = {},
  ): Promise<CliProviderUpdateStatus> {
    if (!options.force && !this.config.autoUpdateEnabled) {
      return { ...this.statuses[provider] };
    }
    if (this.inFlight.has(provider)) {
      return { ...this.statuses[provider] };
    }

    if (this.options.isProviderBusy(provider)) {
      this.deferred.add(provider);
      this.statuses[provider] = {
        ...this.statuses[provider],
        state: 'deferred_busy',
        message: 'Deferred until active runs finish.',
      };
      this.emit();
      return { ...this.statuses[provider] };
    }

    this.inFlight.add(provider);
    this.deferred.delete(provider);
    const nowIso = new Date().toISOString();

    try {
      this.statuses[provider] = {
        ...this.statuses[provider],
        state: 'checking',
        message: 'Checking for CLI updates…',
      };
      this.emit();

      const binPath = await this.locateBinary(
        CLI_BINARY_NAMES[provider],
        this.options.explicitCliPaths?.[provider],
      );
      if (!binPath) {
        this.statuses[provider] = {
          provider,
          state: 'missing',
          lastCheckedAt: nowIso,
          message: `${CLI_BINARY_NAMES[provider]} CLI not found in PATH.`,
        };
        await this.persist();
        this.emit();
        return { ...this.statuses[provider] };
      }

      const env = buildUpdateEnv(provider);
      const beforeRes = await this.runCommand(binPath, ['--version'], {
        timeoutMs: 8000,
        env,
      });
      const beforeVersion = extractCliVersion(beforeRes.stdout) ?? this.statuses[provider].currentVersion;

      if (this.options.isProviderBusy(provider)) {
        this.deferred.add(provider);
        this.statuses[provider] = {
          ...this.statuses[provider],
          currentVersion: beforeVersion,
          state: 'deferred_busy',
          message: 'Deferred until active runs finish.',
        };
        this.emit();
        return { ...this.statuses[provider] };
      }

      await this.options.prepareForUpdate?.(provider);

      this.statuses[provider] = {
        ...this.statuses[provider],
        currentVersion: beforeVersion,
        state: 'updating',
        message: 'Checking / installing update…',
      };
      this.emit();

      const updateRes = await this.runCommand(binPath, ['update'], {
        timeoutMs: UPDATE_TIMEOUT_MS,
        env,
      });

      const afterRes = await this.runCommand(binPath, ['--version'], {
        timeoutMs: 8000,
        env,
      });
      const afterVersion = extractCliVersion(afterRes.stdout) ?? beforeVersion;
      const checkedAt = new Date().toISOString();

      if (afterVersion && beforeVersion && afterVersion !== beforeVersion) {
        this.statuses[provider] = {
          provider,
          state: 'updated',
          previousVersion: beforeVersion,
          currentVersion: afterVersion,
          lastCheckedAt: checkedAt,
          lastUpdatedAt: checkedAt,
          message: `Updated ${beforeVersion} → ${afterVersion}`,
        };
        await this.persist();
        this.emit();
        await this.options.onProviderUpdated?.(provider, beforeVersion, afterVersion);
      } else if (updateRes.exitCode === 0) {
        this.statuses[provider] = {
          ...this.statuses[provider],
          provider,
          state: 'up_to_date',
          currentVersion: afterVersion,
          lastCheckedAt: checkedAt,
          message: 'Up to date',
        };
        await this.persist();
        this.emit();
      } else {
        this.statuses[provider] = {
          ...this.statuses[provider],
          provider,
          state: 'error',
          currentVersion: afterVersion,
          lastCheckedAt: checkedAt,
          message: summarizeCliError(updateRes),
        };
        await this.persist();
        this.emit();
      }

      return { ...this.statuses[provider] };
    } catch (err: unknown) {
      const checkedAt = new Date().toISOString();
      this.statuses[provider] = {
        ...this.statuses[provider],
        provider,
        state: 'error',
        lastCheckedAt: checkedAt,
        message: err instanceof Error ? err.message : String(err),
      };
      await this.persist();
      this.emit();
      return { ...this.statuses[provider] };
    } finally {
      this.inFlight.delete(provider);
    }
  }

  private emit(): void {
    this.options.onChange?.(this.getStatuses());
  }

  private async persist(): Promise<void> {
    if (!this.options.stateFilePath) return;
    const payload: PersistedCliUpdateState = {
      version: 1,
      config: this.config,
      statuses: this.statuses,
    };
    try {
      await atomicWriteFile(this.options.stateFilePath, JSON.stringify(payload, null, 2));
    } catch {
      // Best-effort state persistence.
    }
  }
}
