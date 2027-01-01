import { AssistantText } from '../assistantText.js';
import type { ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import type {
  EffortLevel,
  PermissionMode,
  ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import {
  execCapture,
  resolveBinary,
  spawnSafe,
  type ProcessRegistry,
} from '../../process/processRegistry.js';
import type {
  LiveRunHandle,
  ProviderAdapter,
  ProviderDiscoveryResult,
  StartRunOptions,
  StreamedRunEvent,
} from '../base.js';
import {
  parseAgyModelsOutput,
  parseAgyUsageJson,
  resolveAgyConcreteModelId,
  shouldPassAgyEffortFlag,
  type AgyModelCatalogEntry,
} from './quotaParser.js';

export interface AntigravityAdapterOptions {
  explicitCliPath?: string;
  registry?: ProcessRegistry;
  onQuotaUpdated?: (snapshot: ProviderQuotaSnapshot) => void;
}

function mapAgyModeFlags(mode: PermissionMode): string[] {
  switch (mode) {
    case 'read-only':
      return ['--mode', 'auto'];
    case 'accept-edits':
      return ['--mode', 'accept-edits', '--dangerously-skip-permissions'];
    case 'full-auto':
      return ['--mode', 'auto', '--dangerously-skip-permissions'];
    case 'ask-in-chat':
    default:
      return ['--mode', 'auto'];
  }
}

const AGY_MODELS_CACHE_TTL_MS = 10 * 60_000;

export function buildAgyChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...base,
    // Disable agy's internal 15-minute detached background auto-updater worker, which spawns an
    // unhidden child agy.exe console in Windows Terminal and steals focus from fullscreen apps.
    // Vexil handles CLI updates cleanly when idle via CliUpdateManager instead.
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
  };
}

export class AntigravityAdapter implements ProviderAdapter {
  readonly provider = 'antigravity' as const;
  private resolvedCliPath: string | undefined;
  private cliVersion: string | undefined;
  private catalog: AgyModelCatalogEntry[] = [];
  private modelsFetchedAt = 0;

  constructor(private readonly options: AntigravityAdapterOptions = {}) {}

  onCliUpdated(): void {
    this.resolvedCliPath = undefined;
    this.cliVersion = undefined;
    this.modelsFetchedAt = 0;
  }

  async discover(opts?: { allowProbe?: boolean }): Promise<ProviderDiscoveryResult> {
    this.resolvedCliPath = await resolveBinary('agy', this.options.explicitCliPath);
    if (!this.resolvedCliPath) {
      return {
        snapshot: {
          provider: 'antigravity',
          availability: 'cli_missing',
          unavailableReason: 'Antigravity CLI (`agy`) not found in PATH',
          remediationHint: 'Install Antigravity CLI or set `vexil.cliPaths.antigravity` in settings.',
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    }

    const env = buildAgyChildEnv();
    const shouldFetchModels =
      this.catalog.length === 0 ||
      Boolean(opts?.allowProbe) ||
      Date.now() - this.modelsFetchedAt >= AGY_MODELS_CACHE_TTL_MS;

    const [verRes, modelsRes, usageRes] = await Promise.all([
      this.cliVersion
        ? Promise.resolve({ stdout: this.cliVersion })
        : execCapture(this.resolvedCliPath, ['--version'], { timeoutMs: 5000, env }),
      shouldFetchModels
        ? execCapture(this.resolvedCliPath, ['models'], { timeoutMs: 12_000, env })
        : Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      execCapture(this.resolvedCliPath, ['usage', '--json'], { timeoutMs: 12_000, env }),
    ]);

    this.cliVersion = verRes.stdout.trim() || this.cliVersion;

    const combinedErr = `${modelsRes.stderr}\n${usageRes.stderr}`;
    if (
      usageRes.exitCode !== 0 &&
      /login|unauth|not signed in|credentials|token/i.test(`${combinedErr}\n${usageRes.stdout}`)
    ) {
      return {
        snapshot: {
          provider: 'antigravity',
          availability: 'unauthenticated',
          unavailableReason: 'Antigravity is not signed in',
          remediationHint: 'Run `agy login` in a terminal to sign in with your Google account.',
          cliPath: this.resolvedCliPath,
          cliVersion: this.cliVersion,
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    }

    if (shouldFetchModels && modelsRes.exitCode === 0 && modelsRes.stdout.trim()) {
      this.catalog = parseAgyModelsOutput(modelsRes.stdout);
      this.modelsFetchedAt = Date.now();
    }
    const models = this.catalog.map((c) => c.descriptor);

    const usageError = (unavailableReason: string): ProviderDiscoveryResult => ({
      snapshot: {
        provider: 'antigravity',
        availability: 'error',
        unavailableReason,
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
        buckets: [],
        fetchedAt: new Date().toISOString(),
        source: 'live',
        isStale: false,
      },
      models,
    });
    if (usageRes.exitCode !== 0 || !usageRes.stdout.trim()) {
      return usageError(usageRes.stderr.trim() || 'Failed to read `agy usage --json`');
    }

    try {
      const snapshot = parseAgyUsageJson(usageRes.stdout, models, {
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
      });
      return { snapshot, models };
    } catch (err: unknown) {
      return usageError(`Failed to parse agy usage JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    if (!this.resolvedCliPath) {
      this.resolvedCliPath = await resolveBinary('agy', this.options.explicitCliPath);
    }
    if (!this.resolvedCliPath) {
      throw new Error('Antigravity CLI (`agy`) not found in PATH');
    }
    const cliPath = this.resolvedCliPath;

    let conversationId = options.resumeSessionId;
    let currentModel = options.model;
    let currentEffort = options.effort;
    const output = new AssistantText(options.onEvent);
    let turnActive = true;
    let cancelled = false;
    let interruptingForResume = false;
    let child: ChildProcess | undefined;
    const queuedUpdates: Array<{ message: string; newModel?: string; newEffort?: EffortLevel }> = [];

    let resolveCompletion!: (res: { outputText: string; sessionId?: string }) => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<{ outputText: string; sessionId?: string }>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );

    const writeStdinTurn = (targetChild: ChildProcess, text: string): void => {
      if (!targetChild.stdin || targetChild.stdin.destroyed) return;
      const frame = JSON.stringify({
        event: 'user',
        message: { content: text },
      });
      targetChild.stdin.write(`${frame}\n`);
    };

    const spawnProcess = (
      promptText: string,
      resumeConvId?: string,
      modelOverride?: string,
      effortOverride?: EffortLevel,
    ): void => {
      if (modelOverride) currentModel = modelOverride;
      if (effortOverride) currentEffort = effortOverride;

      const concreteModel = resolveAgyConcreteModelId(this.catalog, currentModel, currentEffort);
      const args = [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--model',
        concreteModel,
        ...mapAgyModeFlags(options.permissionMode),
      ];

      if (shouldPassAgyEffortFlag(this.catalog, currentModel, concreteModel, currentEffort)) {
        args.push('--effort', currentEffort === 'ultra' ? 'max' : currentEffort);
      }
      if (resumeConvId) {
        args.push('--conversation', resumeConvId);
      }
      if (options.addDirs) {
        for (const dir of options.addDirs) {
          args.push('--add-dir', dir);
        }
      }
      // Attach empty value (`--print=`) so agy never consumes the following flag as its prompt.
      args.push('--print=');

      const spawned = spawnSafe(
        cliPath,
        args,
        { cwd: options.cwd, env: buildAgyChildEnv(), stdio: ['pipe', 'pipe', 'pipe'] },
        this.options.registry,
      );
      output.startBlock();
      let turnStart = output.text.length;
      const startedToolSteps = new Set<string>();
      child = spawned;
      turnActive = true;

      let stderrBuf = '';
      spawned.once('error', (err) => {
        stderrBuf += err.message;
      });
      spawned.stderr?.setEncoding('utf8');
      spawned.stderr?.on('data', (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-3000);
      });

      let fullPrompt =
        options.systemPrompt && !resumeConvId
          ? `${options.systemPrompt}\n\n---\n\n${promptText}`
          : promptText;

      // agy --settings cannot register a session-scoped MCP server.
      if (options.mcpServerScriptPath) {
        fullPrompt = `The Vexil MCP bridge is unavailable in this session. Use native tools. If you need user input, end your response with one "Question: ..." line per question so Vexil can group them on a single card.\n\n${fullPrompt}`;
      }

      if (spawned.stdout) {
        const rl = readline.createInterface({ input: spawned.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;

          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            return;
          }

          const frameEvent = typeof frame.event === 'string' ? frame.event : '';
          const frameType = typeof frame.type === 'string' ? frame.type : '';
          const stepUpdate =
            frame.step_update && typeof frame.step_update === 'object'
              ? (frame.step_update as Record<string, unknown>)
              : undefined;
          const resultObj =
            frame.result && typeof frame.result === 'object'
              ? (frame.result as Record<string, unknown>)
              : undefined;

          const convId =
            typeof frame.conversation_id === 'string'
              ? frame.conversation_id
              : typeof stepUpdate?.conversation_id === 'string'
                ? stepUpdate.conversation_id
                : typeof resultObj?.conversation_id === 'string'
                  ? resultObj.conversation_id
                  : typeof frame.session_id === 'string'
                    ? frame.session_id
                    : undefined;
          if (convId && !conversationId) {
            conversationId = convId;
            options.onEvent({ type: 'session_init', sessionId: convId });
          }

          if (frameEvent === 'step_update' && stepUpdate) {
            for (const ev of mapAgyStepUpdateToEvents(stepUpdate, startedToolSteps)) {
              if (ev.type === 'text_delta') {
                output.append(ev.text, stepUpdate.step_index);
              } else {
                options.onEvent(ev);
              }
            }
            return;
          }

          if (frameType === 'thought' || frameType === 'thinking' || frameType === 'thinking_delta') {
            const thoughtText = extractStringField(frame, ['text', 'thinking', 'delta', 'content']);
            if (thoughtText) options.onEvent({ type: 'thought_delta', text: thoughtText });
            return;
          }

          if (frameType === 'text' || frameType === 'text_delta' || frameType === 'assistant_delta') {
            const deltaText = extractStringField(frame, ['text', 'delta', 'content']);
            if (deltaText) {
              output.append(deltaText, frame.message_id);
            }
            return;
          }

          const result = frameEvent === 'result' && resultObj ? resultObj : frame;
          if (result !== frame || frameType === 'result' || typeof frame.status === 'string') {
            turnActive = false;
            if (result.status === 'ERROR' && typeof result.error === 'string' && result.error) {
              stderrBuf = result.error;
              options.onEvent({ type: 'error', message: result.error });
            } else if (output.text.length === turnStart) {
              output.append(extractStringField(result, ['response', 'result']) ?? '');
            }

            turnStart = output.text.length;
            output.startBlock();
            void this.discover().then((res) => {
              this.options.onQuotaUpdated?.(res.snapshot);
            });

            const next = queuedUpdates.shift();
            if (next && !cancelled) {
              if (next.newModel || next.newEffort) {
                interruptingForResume = true;
                spawned.stdin?.end();
                spawnProcess(next.message, conversationId, next.newModel, next.newEffort);
              } else {
                turnActive = true;
                writeStdinTurn(spawned, next.message);
              }
              return;
            }

            spawned.stdin?.end();
          }
        });
      }

      spawned.once('close', (code) => {
        if (interruptingForResume) {
          interruptingForResume = false;
          return;
        }
        turnActive = false;

        if (cancelled) {
          resolveCompletion({ outputText: output.text, sessionId: conversationId });
          return;
        }
        if (code !== 0 && !output.text) {
          const msg = stderrBuf.trim() || `Antigravity CLI exited with code ${String(code)}`;
          options.onEvent({ type: 'error', message: msg });
          rejectCompletion(new Error(msg));
          return;
        }
        options.onEvent({ type: 'turn_completed', finalText: output.text });
        resolveCompletion({ outputText: output.text, sessionId: conversationId });
      });

      writeStdinTurn(spawned, fullPrompt);
    };

    spawnProcess(options.prompt, conversationId);

    return {
      provider: 'antigravity',
      runId: options.runId,
      getSessionId: () => conversationId,
      isTurnActive: () => turnActive && !cancelled,
      sendLiveUpdate: async ({ message, mode, newModel, newEffort }) => {
        const formatted = `[LIVE UPDATE]\n${message}`;

        if (mode === 'queue') {
          if (turnActive) {
            queuedUpdates.push({ message: formatted, newModel, newEffort });
            return 'delivered_next_turn';
          }
        }

        if (mode === 'steer' && !turnActive && child?.stdin && !child.stdin.destroyed && !newModel && !newEffort) {
          writeStdinTurn(child, formatted);
          turnActive = true;
          return 'delivered_next_turn';
        }

        if (mode === 'steer' && turnActive && child?.stdin && !child.stdin.destroyed && !newModel && !newEffort) {
          // agy stream-json reads one NDJSON turn per line; writing immediately queues the next turn cleanly.
          writeStdinTurn(child, formatted);
          return 'injected_mid_turn';
        }

        // interrupt_now or model/effort change: stop active process and resume exact conversationId
        const previous = child;
        interruptingForResume = true;
        if (previous) {
          if (this.options.registry) {
            await this.options.registry.killProcess(previous, 800);
          } else {
            previous.kill();
          }
        }
        spawnProcess(
          `${formatted}\n\nIncorporate this update immediately and continue from your progress so far.`,
          conversationId,
          newModel,
          newEffort,
        );
        return 'interrupted_and_resumed';
      },
      cancel: async () => {
        cancelled = true;
        turnActive = false;
        if (child) {
          if (this.options.registry) {
            await this.options.registry.killProcess(child, 800);
          } else {
            child.kill();
          }
        }
      },
      waitForCompletion: () => completionPromise,
    };
  }

  async dispose(): Promise<void> {
    // Individual runs are tracked by ProcessRegistry.
  }
}

function extractStringField(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function formatAgyToolArgsPreview(raw: unknown, fallback: string): string {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const preferredKeys = [
      'CommandLine',
      'command',
      'Path',
      'TargetFile',
      'DirectoryPath',
      'SearchPath',
      'Query',
      'Url',
      'path',
      'query',
    ];
    for (const k of preferredKeys) {
      const v = rec[k];
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim().slice(0, 200);
      }
    }
  }
  try {
    const serialized = JSON.stringify(raw ?? fallback);
    return (serialized ?? fallback).slice(0, 200);
  } catch {
    return fallback.slice(0, 200);
  }
}

export function mapAgyStepUpdateToEvents(
  stepUpdate: Record<string, unknown>,
  startedToolSteps: Set<string>,
): StreamedRunEvent[] {
  const events: StreamedRunEvent[] = [];

  const thoughtDelta = extractStringField(stepUpdate, [
    'thinking_delta',
    'thought_delta',
    'thinking',
    'thought',
  ]);
  if (thoughtDelta) {
    events.push({ type: 'thought_delta', text: thoughtDelta });
  }

  const textDelta = extractStringField(stepUpdate, ['text_delta', 'delta']);
  if (textDelta) {
    events.push({ type: 'text_delta', text: textDelta });
  }

  const toolInfo =
    stepUpdate.tool_info && typeof stepUpdate.tool_info === 'object'
      ? (stepUpdate.tool_info as Record<string, unknown>)
      : undefined;
  const stepType = typeof stepUpdate.step_type === 'string' ? stepUpdate.step_type : '';
  const stepState = typeof stepUpdate.state === 'string' ? stepUpdate.state.toUpperCase() : '';
  const toolName =
    extractStringField(stepUpdate, ['tool_name', 'tool']) ??
    extractStringField(toolInfo, ['name', 'tool_name']);

  if (toolName) {
    const stepId = `agy-step-${String(stepUpdate.step_index ?? Date.now())}`;
    const argsSource =
      toolInfo?.parameters ??
      toolInfo?.args ??
      toolInfo?.input ??
      stepUpdate.args ??
      stepUpdate.input;
    const isStartState =
      stepState === 'ACTIVE' ||
      stepState === 'RUNNING' ||
      stepState === 'PENDING' ||
      stepState === 'IN_PROGRESS';
    const isEndState =
      stepState === 'DONE' ||
      stepState === 'COMPLETED' ||
      stepState === 'ERROR' ||
      stepState === 'FAILED' ||
      stepState === 'CANCELED' ||
      stepState === 'CANCELLED';

    const pushToolStart = (): void => {
      if (startedToolSteps.has(stepId)) return;
      startedToolSteps.add(stepId);
      events.push({
        type: 'tool_start',
        toolCall: {
          id: stepId,
          name: toolName,
          argsPreview: formatAgyToolArgsPreview(argsSource, stepType || toolName),
          status: 'running',
          startedAt: new Date().toISOString(),
        },
      });
    };

    if (isStartState) {
      pushToolStart();
    } else if (isEndState) {
      pushToolStart();
      const isFailure =
        stepState === 'ERROR' ||
        stepState === 'FAILED' ||
        stepState === 'CANCELED' ||
        stepState === 'CANCELLED';
      const resultPreview =
        extractStringField(toolInfo, ['error', 'output', 'summary']) ??
        extractStringField(stepUpdate, ['error', 'output', 'summary']) ??
        stepState.toLowerCase();
      events.push({
        type: 'tool_result',
        toolId: stepId,
        status: isFailure ? 'failed' : 'completed',
        resultPreview: resultPreview.slice(0, 250),
      });
    }
  }

  return events;
}
