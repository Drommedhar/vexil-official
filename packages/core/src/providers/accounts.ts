import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { AccountNameSchema, type ModelDescriptor, type ProviderQuotaSnapshot } from '@drommedhar/shared';
import { bindModelsToBuckets } from '../quota/quotaAggregator.js';
import type { LiveRunHandle, ProviderAdapter, ProviderDiscoveryResult, StartRunOptions } from './base.js';

type Provider = 'claude' | 'codex';
type Publish = (snapshot: ProviderQuotaSnapshot) => void;

const names = z.array(AccountNameSchema).nonempty()
  .refine((list) => new Set(list).size === list.length, 'Duplicate account name');
const config = z.object({ codex: names.optional(), claude: names.optional() }).strict();

export const providerAccountsFile = path.join(os.homedir(), '.vexil', 'accounts.json');

export function readProviderAccounts(file = providerAccountsFile) {
  try {
    return config.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Invalid provider accounts in ${file}. Expected unique lowercase profile names.`, { cause: error });
  }
}

export function accountEnvironment(provider: Provider, name: string) {
  if (name === 'default') return undefined;
  const dir = path.join(os.homedir(), '.vexil', 'accounts', provider, name);
  const env = { ...process.env };
  const keys = provider === 'codex'
    ? ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_HOME']
    : ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'];
  for (const key of Object.keys(env)) {
    if (keys.includes(key.toUpperCase())) delete env[key];
  }
  env[provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'] = dir;
  return env;
}

interface Account {
  name: string;
  adapter: ProviderAdapter;
  result?: ProviderDiscoveryResult;
}

export function sessionOwner(id: string) {
  const match = /^vexil:([^:]+):(.+)$/.exec(id);
  return match ? { name: match[1], id: match[2] } : { name: 'default', id };
}

function eligible(account: Account, model: string) {
  const result = account.result;
  return result && bindModelsToBuckets(result.snapshot, result.models)
    .some((candidate) => candidate.id === model && candidate.isAvailable);
}

export class AccountPool implements ProviderAdapter {
  private accounts: Account[];
  private cursor = 0;

  constructor(
    readonly provider: Provider,
    profiles: readonly string[] = ['default'],
    private readonly create: (name: string, env: NodeJS.ProcessEnv | undefined, update: Publish) => ProviderAdapter,
    private readonly publish: Publish,
    private readonly loadProfiles?: () => readonly string[] | undefined,
  ) {
    this.accounts = profiles.map((name) => this.makeAccount(name));
  }

  private makeAccount(name: string): Account {
    const account: Account = {
      name,
      adapter: this.create(name, accountEnvironment(this.provider, name), (snapshot) => {
        if (!this.accounts.includes(account)) return;
        if (account.result) account.result.snapshot = snapshot;
        if (this.defaultOnly) this.publish(snapshot);
        else if (account.result) this.publish(this.catalog().snapshot);
      }),
    };
    return account;
  }

  async configure(names: readonly string[]) {
    const old = this.accounts;
    if (names.length === old.length && names.every((name, i) => old[i]?.name === name)) return;
    this.accounts = names.map((name) => old.find((a) => a.name === name) ?? this.makeAccount(name));
    this.cursor = 0;
    await Promise.all(old.filter((a) => !this.accounts.includes(a)).map((a) => a.adapter.dispose()));
  }

  private get defaultOnly() {
    return this.accounts.length === 1 && this.accounts[0]?.name === 'default';
  }

  private ordered() {
    return [...this.accounts.slice(this.cursor), ...this.accounts.slice(0, this.cursor)];
  }

  async discover(options?: { allowProbe?: boolean }) {
    const names = this.loadProfiles?.();
    if (names) await this.configure(names);
    if (this.defaultOnly) return this.accounts[0]!.adapter.discover(options);
    await Promise.all(this.accounts.map(async (account) => {
      try {
        account.result = await account.adapter.discover(options);
      } catch (error) {
        account.result = {
          models: [],
          snapshot: {
            provider: this.provider, availability: 'error', buckets: [],
            unavailableReason: error instanceof Error ? error.message : String(error),
            fetchedAt: new Date().toISOString(), source: 'live', isStale: false,
          },
        };
      }
    }));
    return this.catalog();
  }

  private catalog(): ProviderDiscoveryResult {
    const ordered = this.ordered();
    const available = ordered.filter(({ result }) =>
      ['available', 'partially_available'].includes(result?.snapshot.availability ?? ''));
    const primary = available[0] ?? ordered.find((a) => a.result?.snapshot.availability === 'rate_limited')
      ?? ordered.find((a) => a.result);
    if (!primary?.result) throw new Error('No accounts configured');
    const chosen = new Map<string, { account: Account; model: ModelDescriptor }>();
    for (const account of ordered) {
      if (!account.result) continue;
      const { snapshot, models } = account.result;
      for (const model of bindModelsToBuckets(snapshot, models)) {
        if (!chosen.get(model.id)?.model.isAvailable) chosen.set(model.id, { account, model });
      }
    }
    // Keep every profile visible, but only apply the selected account's limits to each model.
    const buckets = this.accounts.flatMap((account) => {
      const assigned = [...chosen.values()].filter((item) => item.account === account);
      const buckets = account.result?.snapshot.buckets ?? [];
      const priority = (bucket: ProviderQuotaSnapshot['buckets'][number]) =>
        bucket.status === 'exhausted' ? 0 : bucket.matchedModelIds === '*' ? 2 : 1;
      return [...buckets].sort((a, b) => priority(a) - priority(b)).map((bucket) => ({
        ...bucket,
        id: account.name + ':' + bucket.id,
        label: account.name + ' · ' + bucket.label,
        matchedModelIds: assigned.filter(({ model }) =>
          bucket.matchedModelIds === '*' || bucket.matchedModelIds.includes(model.id)
        ).map(({ model }) => model.id),
      }));
    });
    const labels = this.accounts.map(({ name, result }) =>
      name + ' (' + (result?.snapshot.accountLabel ?? result?.snapshot.availability ?? 'loading') + ')');
    return {
      models: [...chosen.values()].map(({ model, account }) => ({
        ...model,
        bucketId: model.bucketId && account.name + ':' + model.bucketId,
      })),
      snapshot: {
        ...primary.result.snapshot,
        buckets,
        accounts: this.accounts.flatMap((account) => {
          if (!account.result) return [];
          const { snapshot, models } = account.result;
          return [{
            name: account.name,
            accountLabel: snapshot.accountLabel,
            planLabel: snapshot.planLabel,
            availability: snapshot.availability,
            isStale: snapshot.isStale,
            buckets: snapshot.buckets,
            supportedModels: models.map((m) => m.id),
            availableModels: bindModelsToBuckets(snapshot, models).filter((m) => m.isAvailable).map((m) => m.id),
            nextForModels: [...chosen.values()].filter((entry) =>
              entry.account === account && entry.model.isAvailable).map((entry) => entry.model.id),
          }];
        }),
        accountLabel: labels.join(', '),
        planLabel: this.accounts.length > 1 ? `${available.length}/${this.accounts.length} available` : primary.result.snapshot.planLabel,
      },
    };
  }

  nextAccount(model: string, excluded: ReadonlySet<string>, allow?: StartRunOptions['allowAccount']) {
    return this.ordered().find((account) =>
      !excluded.has(account.name) && eligible(account, model) &&
      account.result && (!allow || allow(account.result)))?.name;
  }

  sessionReady(sessionId: string, model: string) {
    if (this.defaultOnly) return true;
    const owner = sessionOwner(sessionId);
    const account = this.accounts.find((entry) => entry.name === owner.name);
    return Boolean(account && eligible(account, model));
  }

  startRun(options: StartRunOptions): Promise<LiveRunHandle> {
    const owner = options.resumeSessionId ? sessionOwner(options.resumeSessionId) : undefined;
    if (this.defaultOnly && (!owner || owner.name === 'default')) {
      return this.accounts[0]!.adapter.startRun(options);
    }
    return this.startOnAccount(options, owner);
  }

  private async startOnAccount(options: StartRunOptions, owner?: ReturnType<typeof sessionOwner>): Promise<LiveRunHandle> {
    if (owner && !this.accounts.some((entry) => entry.name === owner.name)) {
      throw new Error(`Session requires missing ${this.provider} account "${owner.name}".`);
    }
    if (!this.accounts.some((account) => account.result)) await this.discover();
    const name = owner?.name ?? options.accountName ?? this.nextAccount(options.model, new Set(), options.allowAccount);
    const account = this.accounts.find((entry) => entry.name === name);
    if (!account) throw new Error(`No available ${this.provider} account for ${options.model}.`);
    options.onAccountSelected?.(account.name);
    if (!eligible(account, options.model)) {
      const status = account.result?.snapshot.availability;
      if (status === 'rate_limited' || account.result?.models.some((m) => m.id === options.model)) {
        throw new Error(`Quota exhausted for ${this.provider} account ${account.name} on ${options.model}.`);
      }
      throw new Error(`${options.model} unavailable on ${this.provider} account ${account.name} (${status}).`);
    }
    if (account.result && options.allowAccount && !options.allowAccount(account.result)) {
      throw new Error(`Account ${account.name} is restricted by the orchestrator policy.`);
    }
    if (!owner) {
      this.cursor = (this.accounts.indexOf(account) + 1) % this.accounts.length;
      this.publish(this.catalog().snapshot);
    }
    const tag = (id: string) => account.name === 'default' ? id : `vexil:${account.name}:${id}`;
    const handle = await account.adapter.startRun({
      ...options,
      resumeSessionId: owner?.id,
      systemPrompt: [options.systemPrompt, `Active Vexil ${this.provider} profile: ${account.name}.`]
        .filter(Boolean).join('\n'),
      claudeQuotaCacheFile: undefined,
      onEvent: (event) => options.onEvent(event.type === 'session_init'
        ? { ...event, sessionId: tag(event.sessionId) } : event),
    });
    return {
      provider: handle.provider,
      runId: handle.runId,
      cancel: () => handle.cancel(),
      isTurnActive: () => handle.isTurnActive(),
      sendLiveUpdate: (params) => handle.sendLiveUpdate(params),
      getSessionId: () => {
        const id = handle.getSessionId();
        return id && tag(id);
      },
      waitForCompletion: async () => {
        const result = await handle.waitForCompletion();
        return { ...result, sessionId: result.sessionId && tag(result.sessionId) };
      },
    };
  }

  async prepareForCliUpdate() {
    await Promise.all(this.accounts.map(({ adapter }) => adapter.prepareForCliUpdate?.()));
  }

  onCliUpdated() {
    for (const { adapter } of this.accounts) adapter.onCliUpdated?.();
  }

  async dispose() {
    await Promise.all(this.accounts.map(({ adapter }) => adapter.dispose()));
  }
}
