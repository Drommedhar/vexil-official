import { nativePlan } from '../nativePlan.js';
import { randomUUID } from 'node:crypto';
import { AssistantText } from '../assistantText.js';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type {
  AttachmentRef,
  EffortLevel,
  ModelDescriptor,
  PermissionMode,
  ProviderQuotaSnapshot,
} from '@drommedhar/shared';
import {
  execCapture,
  resolveBinary,
  resolveNodeRuntime,
  spawnSafe,
  type ProcessRegistry,
} from '../../process/processRegistry.js';
import type {
  LiveRunHandle,
  ProviderAdapter,
  ProviderDiscoveryResult,
  StartRunOptions,
} from '../base.js';
import { ClaudeQuotaCache } from './quotaCache.js';
import {
  DEFAULT_CLAUDE_MODELS,
  formatClaudePlanLabel,
  mergeClaudeRateLimitEvent,
  normalizeClaudeEffort,
  parseClaudeAuthStatus,
  parseClaudeControlModels,
  parseClaudeGetUsageResponse,
  parseClaudeRateLimitsObject,
  type ClaudeAuthStatusRaw,
  type ClaudeControlInitializeResponseRaw,
  type ClaudeGetUsageResponseRaw,
  type ClaudeRateLimitEventRaw,
} from './quotaParser.js';

export interface ClaudeAdapterOptions {
  getContextWindow?: () => number | undefined;
  accountEnv?: NodeJS.ProcessEnv;
  explicitCliPath?: string;
  quotaCacheFile: string;
  statusLineScriptPath?: string;
  registry?: ProcessRegistry;
  onQuotaUpdated?: (snapshot: ProviderQuotaSnapshot) => void;
}

export function mapClaudePermissionMode(
  mode: PermissionMode,
  restrictToCoordination = false,
): {
  permissionMode: string;
  extraArgs: string[];
} {
  if (restrictToCoordination) {
    return {
      permissionMode: 'default',
      extraArgs: [
        '--allowedTools',
        'Read,Glob,Grep,WebFetch,WebSearch,mcp__vexil__*',
        '--disallowedTools',
        'Bash,Edit,Write,MultiEdit,NotebookEdit,Agent,Task',
      ],
    };
  }
  switch (mode) {
    case 'read-only':
      return {
        permissionMode: 'default',
        extraArgs: ['--allowedTools', 'Read,Glob,Grep,WebFetch,WebSearch,mcp__vexil__*'],
      };
    case 'accept-edits':
      return {
        permissionMode: 'acceptEdits',
        extraArgs: [
          '--allowedTools',
          'Read,Edit,Write,MultiEdit,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Bash,mcp__vexil__*',
        ],
      };
    case 'full-auto':
      return {
        permissionMode: 'bypassPermissions',
        extraArgs: ['--dangerously-skip-permissions'],
      };
    case 'ask-in-chat':
    default:
      return {
        permissionMode: 'default',
        extraArgs: ['--allowedTools', 'Read,Glob,Grep,WebFetch,WebSearch,mcp__vexil__*'],
      };
  }
}

function buildClaudeToolArgsPreview(input: unknown): string {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if (typeof obj.description === 'string' && 'command' in obj) {
      const ordered: Record<string, unknown> = { description: obj.description };
      for (const [k, v] of Object.entries(obj)) {
        if (k !== 'description') ordered[k] = v;
      }
      return JSON.stringify(ordered).slice(0, 500);
    }
  }
  return JSON.stringify(input ?? {}).slice(0, 500);
}

function buildClaudeChildEnv(env = process.env, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...env,
    DISABLE_AUTOUPDATER: '1',
    MCP_TOOL_TIMEOUT: '3600000',
    ...extra,
  };
}

export class ClaudeAdapter implements ProviderAdapter {
  readonly provider = 'claude' as const;
  private readonly cache: ClaudeQuotaCache;
  private resolvedCliPath: string | undefined;
  private cliVersion: string | undefined;
  private lastAuth: ClaudeAuthStatusRaw | undefined;
  private lastSnapshot: ProviderQuotaSnapshot | undefined;
  private models: ModelDescriptor[] = [...DEFAULT_CLAUDE_MODELS];

  constructor(private readonly options: ClaudeAdapterOptions) {
    this.cache = new ClaudeQuotaCache(options.quotaCacheFile);
  }

  onCliUpdated(): void {
    this.resolvedCliPath = undefined;
    this.cliVersion = undefined;
  }

  private launchSettings(model: string, quotaFile: string) {
    const env = buildClaudeChildEnv(this.options.accountEnv, { DROMMEDHAR_CLAUDE_QUOTA_FILE: quotaFile });
    const tokens = this.options.getContextWindow?.();
    if (tokens === undefined) return { model, env };

    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(tokens);
    env.CLAUDE_CODE_DISABLE_1M_CONTEXT = tokens <= 200_000 ? '1' : '0';
    if (tokens <= 200_000) return { model: model.replace(/\[1m\]$/i, ''), env };

    // Only Opus/Sonnet 4.6 need a separate model variant for extended context.
    const resolved = this.models.find((m) => m.id === model)?.resolvedModelId ?? model;
    const needsVariant = /^claude-(opus|sonnet)-4-6$/.test(resolved) && !/\[1m\]$/i.test(model);
    return { model: needsVariant ? `${model}[1m]` : model, env };
  }

  async discover(opts?: { allowProbe?: boolean }): Promise<ProviderDiscoveryResult> {
    this.resolvedCliPath = await resolveBinary('claude', this.options.explicitCliPath);
    if (!this.resolvedCliPath) {
      return {
        snapshot: {
          provider: 'claude',
          availability: 'cli_missing',
          unavailableReason: 'Claude Code CLI (`claude`) not found in PATH',
          remediationHint: 'Install Claude Code CLI or set `vexil.cliPaths.claude` in settings.',
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [],
      };
    }

    const claudeEnv = buildClaudeChildEnv(this.options.accountEnv);
    const [verRes, authRes] = await Promise.all([
      this.cliVersion
        ? Promise.resolve({ stdout: this.cliVersion })
        : execCapture(this.resolvedCliPath, ['--version'], { timeoutMs: 5000, env: claudeEnv }),
      execCapture(this.resolvedCliPath, ['auth', 'status'], { timeoutMs: 8000, env: claudeEnv }),
    ]);

    this.cliVersion = verRes.stdout.trim() || this.cliVersion;
    const auth = parseClaudeAuthStatus(authRes.stdout);
    this.lastAuth = auth;

    if (!auth?.loggedIn) {
      return {
        snapshot: {
          provider: 'claude',
          availability: 'unauthenticated',
          unavailableReason: 'Claude Code is not signed in',
          remediationHint: 'Run `claude auth login` in a terminal to sign in with your Claude subscription.',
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

    // Zero-token official control_request discovery: fetches ALL subscription models + live 5h/7d/per-model usage!
    const liveControl = await this.queryControlInitAndUsage(this.resolvedCliPath);
    if (liveControl.models && liveControl.models.length > 0) {
      this.models = liveControl.models;
    }

    if (liveControl.usage) {
      const snapshot = parseClaudeGetUsageResponse(liveControl.usage, this.models, {
        auth,
        controlSubType: liveControl.subscriptionType,
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
      });
      this.lastSnapshot = snapshot;
      if (liveControl.usage.rate_limits) {
        await this.cache.write({
          updatedAt: snapshot.fetchedAt,
          rateLimits: liveControl.usage.rate_limits as Record<string, unknown>,
        });
      }
      return { snapshot, models: this.models };
    }

    if (opts?.allowProbe) {
      await this.runMinimalUsageProbe(this.resolvedCliPath);
    }

    const cached = await this.cache.read();
    if (cached) {
      const snapshot = parseClaudeRateLimitsObject(cached.payload.rateLimits, this.models, {
        auth,
        controlSubType: liveControl.subscriptionType,
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
        fetchedAt: cached.payload.updatedAt,
        source: opts?.allowProbe ? 'live' : 'cache',
        isStale: opts?.allowProbe ? false : cached.isStale,
      });
      this.lastSnapshot = snapshot;
      return { snapshot, models: this.models };
    }

    const placeholder: ProviderQuotaSnapshot = {
      provider: 'claude',
      availability: 'available',
      planLabel: formatClaudePlanLabel(auth, liveControl.subscriptionType),
      accountLabel: auth.email,
      cliPath: this.resolvedCliPath,
      cliVersion: this.cliVersion,
      buckets: [
        {
          id: 'claude-shared',
          label: 'Claude (Awaiting usage refresh)',
          provider: 'claude',
          scope: 'shared',
          matchedModelIds: '*',
          status: 'unknown',
        },
      ],
      fetchedAt: new Date().toISOString(),
      source: 'cache',
      isStale: true,
    };
    this.lastSnapshot = placeholder;
    return { snapshot: placeholder, models: this.models };
  }

  private async queryControlInitAndUsage(cliPath: string): Promise<{
    models?: ModelDescriptor[];
    usage?: ClaudeGetUsageResponseRaw;
    subscriptionType?: string;
  }> {
    return new Promise((resolve) => {
      const child = spawnSafe(
        cliPath,
        [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--no-session-persistence',
          '--disable-slash-commands',
        ],
        { env: buildClaudeChildEnv(this.options.accountEnv), stdio: ['pipe', 'pipe', 'pipe'] },
        this.options.registry,
      );

      let models: ModelDescriptor[] | undefined;
      let usage: ClaudeGetUsageResponseRaw | undefined;
      let subscriptionType: string | undefined;
      let initDone = false;
      let usageDone = false;
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin?.end();
        } catch {
          // Ignore.
        }
        if (this.options.registry) {
          void this.options.registry.killProcess(child, 500);
        } else {
          try {
            child.kill();
          } catch {
            // Ignore.
          }
        }
        resolve({ models, usage, subscriptionType });
      };

      const timer = setTimeout(finish, 9000);

      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;
          try {
            const msg = JSON.parse(trimmed) as {
              type?: string;
              response?: {
                subtype?: string;
                request_id?: string;
                response?: unknown;
              };
            };
            if (msg.type !== 'control_response' || !msg.response) return;

            if (msg.response.request_id === 'dh-init') {
              initDone = true;
              const initData = msg.response.response as ClaudeControlInitializeResponseRaw | undefined;
              if (initData?.models) {
                models = parseClaudeControlModels(initData.models);
              }
              if (initData?.account?.subscriptionType) {
                subscriptionType = initData.account.subscriptionType;
              }
              // Now immediately request live zero-token usage!
              child.stdin?.write(
                `${JSON.stringify({
                  type: 'control_request',
                  request_id: 'dh-usage',
                  request: { subtype: 'get_usage' },
                })}\n`,
              );
            } else if (msg.response.request_id === 'dh-usage') {
              usageDone = true;
              if (msg.response.subtype === 'success' && msg.response.response) {
                usage = msg.response.response as ClaudeGetUsageResponseRaw;
              }
            }

            if (initDone && usageDone) {
              finish();
            }
          } catch {
            // Ignore non-control lines.
          }
        });
      }

      child.once('error', finish);
      child.once('exit', finish);

      child.stdin?.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'dh-init',
          request: { subtype: 'initialize' },
        })}\n`,
      );
    });
  }

  private async runMinimalUsageProbe(cliPath: string): Promise<void> {
    const tempFiles: string[] = [];
    try {
      const args = [
        '-p',
        '--model',
        'haiku',
        '--effort',
        'low',
        '--output-format',
        'stream-json',
        '--verbose',
        '--tools',
        '',
        '--no-session-persistence',
      ];

      const env = buildClaudeChildEnv(this.options.accountEnv);
      if (this.options.statusLineScriptPath) {
        const settingsFile = await this.writeTempStatusLineSettings(this.options.statusLineScriptPath);
        tempFiles.push(settingsFile);
        args.push('--settings', settingsFile);
        env.DROMMEDHAR_CLAUDE_QUOTA_FILE = this.options.quotaCacheFile;
      }

      args.push('Reply with OK');
      const res = await execCapture(cliPath, args, { env, timeoutMs: 25_000 }, this.options.registry);
      for (const line of res.stdout.split(/\r?\n/)) {
        this.tryIngestStreamRateLimitLine(line);
      }
    } finally {
      await cleanupTempFiles(tempFiles);
    }
  }

  private async writeTempStatusLineSettings(scriptPath: string): Promise<string> {
    const filePath = path.join(
      os.tmpdir(),
      `drommedhar-claude-settings-${randomUUID()}.json`,
    );
    const nodeRuntime = await resolveNodeRuntime();
    const cmd = `"${nodeRuntime.command}" "${scriptPath}"`;
    await fs.writeFile(
      filePath,
      JSON.stringify({ statusLine: { type: 'command', command: cmd } }),
      'utf8',
    );
    return filePath;
  }

  private async writeTempMcpConfig(
    scriptPath: string,
    env?: Record<string, string>,
  ): Promise<string> {
    const filePath = path.join(
      os.tmpdir(),
      `vexil-claude-mcp-${randomUUID()}.json`,
    );
    const nodeRuntime = await resolveNodeRuntime();
    await fs.writeFile(
      filePath,
      JSON.stringify({
        mcpServers: {
          vexil: {
            command: nodeRuntime.command,
            args: [scriptPath],
            env: { ...nodeRuntime.extraEnv, ...env },
          },
        },
      }),
      'utf8',
    );
    return filePath;
  }

  private tryIngestStreamRateLimitLine(line: string): ProviderQuotaSnapshot | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      const frame = JSON.parse(trimmed) as ClaudeRateLimitEventRaw;
      if (frame.type !== 'rate_limit_event' || !frame.rate_limit_info) return undefined;

      const base: ProviderQuotaSnapshot = this.lastSnapshot ?? {
        provider: 'claude',
        availability: 'available',
        planLabel: formatClaudePlanLabel(this.lastAuth),
        accountLabel: this.lastAuth?.email,
        cliPath: this.resolvedCliPath,
        cliVersion: this.cliVersion,
        buckets: [],
        fetchedAt: new Date().toISOString(),
        source: 'passive_stream',
        isStale: false,
      };
      const merged = mergeClaudeRateLimitEvent(base, frame, this.models);
      this.lastSnapshot = merged;
      this.options.onQuotaUpdated?.(merged);
      return merged;
    } catch {
      return undefined;
    }
  }

  async startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    if (!this.resolvedCliPath) {
      this.resolvedCliPath = await resolveBinary('claude', this.options.explicitCliPath);
    }
    if (!this.resolvedCliPath) {
      throw new Error('Claude Code CLI (`claude`) not found in PATH');
    }
    const cliPath = this.resolvedCliPath;

    let sessionId = options.resumeSessionId;
    let currentModel = options.model;
    let currentEffort = options.effort;
    const output = new AssistantText(options.onEvent);
    let turnStart = 0;
    let turnActive = true;
    let cancelled = false;
    let child: ChildProcess | undefined;
    let interruptingForResume = false;
    const queuedUpdates: Array<{ message: string; newModel?: string; newEffort?: EffortLevel }> = [];
    const tempFiles: string[] = [];

    let resolveCompletion!: (res: { outputText: string; sessionId?: string }) => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<{ outputText: string; sessionId?: string }>(
      (resolve, reject) => {
        resolveCompletion = resolve;
        rejectCompletion = reject;
      },
    );

    const statusLinePath = options.claudeStatusLineScriptPath ?? this.options.statusLineScriptPath;
    let settingsFile: string | undefined;
    if (statusLinePath) {
      settingsFile = await this.writeTempStatusLineSettings(statusLinePath);
      tempFiles.push(settingsFile);
    }

    let mcpFile: string | undefined;
    if (options.mcpServerScriptPath) {
      mcpFile = await this.writeTempMcpConfig(options.mcpServerScriptPath, options.mcpServerEnv);
      tempFiles.push(mcpFile);
    }

    const writeUserTurn = async (
      targetChild: ChildProcess,
      text: string,
      attachments?: readonly AttachmentRef[],
    ): Promise<void> => {
      if (!targetChild.stdin || targetChild.stdin.destroyed) return;

      const imageBlocks: Array<{
        type: 'image';
        source: { type: 'base64'; media_type: string; data: string };
      }> = [];

      for (const att of attachments ?? []) {
        if (att.kind !== 'image' || !att.path) continue;
        try {
          const buf = await fs.readFile(att.path);
          const mediaType = att.mimeType || guessImageMime(att.path);
          imageBlocks.push({
            type: 'image',
            source: { type: 'base64', media_type: mediaType, data: buf.toString('base64') },
          });
        } catch {
          // Fallback: path is still listed in <attached_references>.
        }
      }

      const content =
        imageBlocks.length > 0
          ? [...imageBlocks, { type: 'text', text }]
          : text;

      const frame = JSON.stringify({
        type: 'user',
        message: { role: 'user', content },
      });
      targetChild.stdin.write(`${frame}\n`);
    };

    const spawnProcess = (
      initialPrompt: string,
      resumeId?: string,
      modelOverride?: string,
      effortOverride?: EffortLevel,
      attachments?: readonly AttachmentRef[],
    ): void => {
      if (modelOverride) currentModel = modelOverride;
      if (effortOverride) currentEffort = effortOverride;

      const { permissionMode, extraArgs } = mapClaudePermissionMode(
        options.permissionMode,
        Boolean(options.restrictToCoordination),
      );
      const { model, env } = this.launchSettings(
        currentModel, options.claudeQuotaCacheFile ?? this.options.quotaCacheFile,
      );
      const args = [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--model',
        model,
        '--permission-mode',
        permissionMode,
        ...extraArgs,
      ];

      const effortArg = normalizeClaudeEffort(currentEffort);
      if (effortArg) {
        args.push('--effort', effortArg);
      }
      if (resumeId) {
        args.push('--resume', resumeId);
      }
      if (options.systemPrompt && !resumeId) {
        args.push('--append-system-prompt', options.systemPrompt);
      }
      if (mcpFile) {
        args.push('--mcp-config', mcpFile);
      }
      if (settingsFile) {
        args.push('--settings', settingsFile);
      }
      if (options.addDirs) {
        for (const dir of options.addDirs) {
          args.push('--add-dir', dir);
        }
      }

      const spawned = spawnSafe(
        cliPath,
        args,
        { cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
        this.options.registry,
      );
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

      if (spawned.stdout) {
        const rl = readline.createInterface({ input: spawned.stdout, crlfDelay: Infinity });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;

          const rateSnap = this.tryIngestStreamRateLimitLine(trimmed);
          if (rateSnap) {
            options.onEvent({ type: 'rate_limit_update', snapshot: rateSnap });
            return;
          }

          let frame: Record<string, unknown>;
          try {
            frame = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            return;
          }

          if (typeof frame.session_id === 'string' && !sessionId) {
            sessionId = frame.session_id;
            options.onEvent({ type: 'session_init', sessionId });
          }

          if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
            options.onEvent({ type: 'context_compacted' });
            return;
          }

          if (frame.type === 'stream_event' && frame.event && typeof frame.event === 'object') {
            const ev = frame.event as Record<string, unknown>;
            if (ev.type === 'message_start' || ev.type === 'content_block_start') output.startBlock();
            if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
              const delta = ev.delta as Record<string, unknown>;
              if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                output.append(delta.text, ev.index);
              } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                options.onEvent({ type: 'thought_delta', text: delta.thinking });
              }
            }
            return;
          }

          if (frame.type === 'assistant' && frame.message && typeof frame.message === 'object') {
            const msg = frame.message as { content?: Array<Record<string, unknown>> };
            for (const block of msg.content ?? []) {
              if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
                if (block.name === 'TodoWrite' && block.input && typeof block.input === 'object' && 'todos' in block.input) {
                  const todos = nativePlan(block.input.todos);
                  if (todos) options.onEvent({ type: 'plan_updated', todos });
                }
                options.onEvent({
                  type: 'tool_start',
                  toolCall: {
                    id: block.id,
                    name: block.name,
                    argsPreview: buildClaudeToolArgsPreview(block.input),
                    status: 'running',
                    startedAt: new Date().toISOString(),
                  },
                });
              }
            }
            return;
          }

          if (frame.type === 'user' && frame.message && typeof frame.message === 'object') {
            const msg = frame.message as { content?: Array<Record<string, unknown>> };
            for (const block of msg.content ?? []) {
              if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
                const preview =
                  typeof block.content === 'string'
                    ? block.content.slice(0, 250)
                    : JSON.stringify(block.content ?? '').slice(0, 250);
                options.onEvent({
                  type: 'tool_result',
                  toolId: block.tool_use_id,
                  status: block.is_error ? 'failed' : 'completed',
                  resultPreview: preview,
                });
              }
            }
            return;
          }

          if (frame.type === 'result') {
            turnActive = false;
            if (output.text.length === turnStart && typeof frame.result === 'string') {
              output.append(frame.result);
            }

            turnStart = output.text.length;
            output.startBlock();

            // Refresh cached quota written by statusLineCollector after turn completes.
            void this.refreshFromDiskCache();

            const next = queuedUpdates.shift();
            if (next && !cancelled) {
              if (next.newModel || next.newEffort) {
                interruptingForResume = true;
                spawned.stdin?.end();
                spawnProcess(next.message, sessionId, next.newModel, next.newEffort);
              } else {
                turnActive = true;
                void writeUserTurn(spawned, next.message);
              }
              return;
            }

            // No more queued turns — close stdin so claude exits cleanly.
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
        void cleanupTempFiles(tempFiles);

        if (cancelled) {
          resolveCompletion({ outputText: output.text, sessionId });
          return;
        }
        if (code !== 0 && !output.text) {
          const errMsg = stderrBuf.trim() || `Claude Code exited with code ${String(code)}`;
          options.onEvent({ type: 'error', message: errMsg });
          rejectCompletion(new Error(errMsg));
          return;
        }
        options.onEvent({ type: 'turn_completed', finalText: output.text });
        resolveCompletion({ outputText: output.text, sessionId });
      });

      void writeUserTurn(spawned, initialPrompt, attachments);
    };

    spawnProcess(options.prompt, sessionId, undefined, undefined, options.attachments);

    return {
      provider: 'claude',
      runId: options.runId,
      getSessionId: () => sessionId,
      isTurnActive: () => turnActive && !cancelled,
      sendLiveUpdate: async ({ message, mode, newModel, newEffort, attachments }) => {
        const formatted = `[LIVE UPDATE]\n${message}`;

        if (mode === 'queue') {
          if (turnActive) {
            queuedUpdates.push({ message: formatted, newModel, newEffort });
            return 'delivered_next_turn';
          }
        }

        if (mode === 'steer' && child?.stdin && !child.stdin.destroyed && !newModel && !newEffort) {
          await writeUserTurn(child, formatted, attachments);
          turnActive = true;
          return 'injected_mid_turn';
        }

        // interrupt_now or model/effort change: stop current child and resume same sessionId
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
          sessionId,
          newModel,
          newEffort,
          attachments,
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
        await cleanupTempFiles(tempFiles);
      },
      waitForCompletion: () => completionPromise,
    };
  }

  private async refreshFromDiskCache(): Promise<void> {
    const cached = await this.cache.read();
    if (!cached) return;
    const snap = parseClaudeRateLimitsObject(cached.payload.rateLimits, this.models, {
      auth: this.lastAuth,
      cliPath: this.resolvedCliPath,
      cliVersion: this.cliVersion,
      fetchedAt: cached.payload.updatedAt,
      source: 'passive_stream',
      isStale: false,
    });
    this.lastSnapshot = snap;
    this.options.onQuotaUpdated?.(snap);
  }

  async dispose(): Promise<void> {
    // Individual runs are tracked by ProcessRegistry.
  }
}

async function cleanupTempFiles(paths: readonly string[]): Promise<void> {
  await Promise.all(
    paths.map(async (p) => {
      try {
        await fs.unlink(p);
      } catch {
        // Ignore already removed temp files.
      }
    }),
  );
}

function guessImageMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}
