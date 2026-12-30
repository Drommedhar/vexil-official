import {
  evaluateSpawnAgainstPolicy,
  formatDurationMinutes,
  formatDurationUntil,
  getModelRemainingQuota,
  isEffortAllowedByPolicy,
  type AccountQuota,
  type ClusterNodeInfo,
  type OrchestratorPolicy,
  type ProviderId,
  type SubagentPreset,
  type SubagentRun,
} from '@drommedhar/shared';
import type { AggregatedProviderState } from '../quota/quotaAggregator.js';

export function activeWorkers(runs: Iterable<SubagentRun>): SubagentRun[] {
  return Array.from(runs).filter(run => run.role !== 'Orchestrator' &&
    ['running', 'waiting_approval', 'waiting_for_quota'].includes(run.status));
}

/** Workers that use this PC's slots. Runs on another PC count towards that PC's limit instead. */
export function localActiveWorkers(runs: Iterable<SubagentRun>): SubagentRun[] {
  return activeWorkers(runs).filter(run => !run.hostId);
}

function remoteWorkerNodes(nodes: readonly ClusterNodeInfo[]): ClusterNodeInfo[] {
  return nodes.filter((n) => !n.isLocal && n.online && n.paired && n.enabledForCluster);
}

export function delegationOptions(
  policy: OrchestratorPolicy,
  state: AggregatedProviderState,
  presets: readonly SubagentPreset[],
  coordinator: ProviderId | undefined,
  runs: Iterable<SubagentRun>,
  coordinatorModel?: string,
  clusterNodes: readonly ClusterNodeInfo[] = [],
) {
  const allRuns = Array.from(runs);
  const workers = activeWorkers(allRuns);
  const localCount = localActiveWorkers(allRuns).length;
  const slots = policy.allowSubagents
    ? Math.max(0, policy.maxConcurrentSubagents - localCount) : 0;
  const remoteSlots = policy.allowSubagents
    ? remoteWorkerNodes(clusterNodes).reduce(
        (sum, n) => sum + Math.max(0, n.maxConcurrentSubagents - n.activeSubagents), 0)
    : 0;
  const orchestratorTarget = coordinator
    ? { provider: coordinator, model: coordinatorModel }
    : undefined;
  const candidates = state.models.flatMap(model => {
    const { provider, id } = model;
    const availability = state.quotas[provider].availability;
    if (!(slots + remoteSlots) || !model.isAvailable || model.isHidden ||
        !['available', 'partially_available'].includes(availability)) return [];

    const efforts = model.supportedEfforts.filter(e => isEffortAllowedByPolicy(e, policy.maxEffort));
    const effort = efforts[0];
    if (!effort) return [];
    const permissions = policy.allowedPermissionModes.filter(permissionMode =>
      evaluateSpawnAgainstPolicy({
        policy,
        presets,
        ...state,
        activeSubagentCount: slots ? localCount : 0,
        orchestratorTarget,
        request: { provider, model: id, effort, permissionMode, workspaceMode: 'shared' },
      }).allowed);
    if (!permissions.length) return [];

    const roles = presets.filter(p => p.provider === provider && p.model === id &&
      permissions.includes(p.permissionMode)).map(p => ({ role: p.role, permissionMode: p.permissionMode }));
    const isLocal = provider === 'lmstudio';
    const quota = getModelRemainingQuota(provider, id, state.quotas, state.models);
    const runwaySummary = isLocal
      ? 'local · unlimited (0% cloud quota)'
      : formatCandidateRunwaySummary(quota);
    return [{
      provider,
      model: id,
      efforts,
      permissions,
      roles,
      isLocal,
      bucketLabel: quota.bucketLabel,
      remaining5hPercent: isLocal ? undefined : quota.remaining5hPercent,
      remainingWeeklyPercent: isLocal ? undefined : quota.remainingWeeklyPercent,
      resets5hAt: quota.resets5hAt,
      resetsWeeklyAt: quota.resetsWeeklyAt,
      minRemainingPercent: quota.minRemainingPercent,
      burnRatePerHour: isLocal ? 0 : quota.burnRatePerHour,
      effectiveRunwayMinutes: isLocal ? undefined : quota.effectiveRunwayMinutes,
      limitingWindow: isLocal ? undefined : quota.limitingWindow,
      lastsUntilReset: isLocal ? true : quota.lastsUntilReset,
      runwaySummary,
      activeWorkers: workers.filter(worker => worker.provider === provider).length,
    }];
  });
  candidates.sort((a, b) => {
    const aTightRunway =
      a.lastsUntilReset === false &&
      a.effectiveRunwayMinutes !== undefined &&
      a.effectiveRunwayMinutes < 45
        ? 1
        : 0;
    const bTightRunway =
      b.lastsUntilReset === false &&
      b.effectiveRunwayMinutes !== undefined &&
      b.effectiveRunwayMinutes < 45
        ? 1
        : 0;
    return (
      aTightRunway - bTightRunway ||
      Number(a.provider === coordinator) - Number(b.provider === coordinator) ||
      a.activeWorkers - b.activeWorkers ||
      b.minRemainingPercent - a.minRemainingPercent
    );
  });
  return { coordinator, slots, remoteSlots, candidates };
}

export function formatCandidateRunwaySummary(quota: {
  effectiveRunwayMinutes?: number;
  limitingWindow?: '5h' | 'weekly';
  burnRatePerHour?: number;
  lastsUntilReset?: boolean;
  runwaySource?: 'observed' | 'window_avg' | 'idle';
}): string | undefined {
  if (!quota.runwaySource || quota.runwaySource === 'idle') return undefined;
  const dur = formatDurationMinutes(quota.effectiveRunwayMinutes);
  const rate =
    quota.burnRatePerHour !== undefined && quota.burnRatePerHour > 0
      ? `${quota.burnRatePerHour}%/h`
      : undefined;
  const win = quota.limitingWindow === 'weekly' ? '7d' : '5h';
  const approx = quota.runwaySource === 'window_avg' ? ' avg' : '';
  if (quota.lastsUntilReset === true) {
    return rate ? `safe until reset (${win} @ ${rate}${approx})` : 'safe until reset';
  }
  if (dur) {
    return rate ? `~${dur} left (${win} @ ${rate}${approx})` : `~${dur} left (${win})`;
  }
  return undefined;
}

export function buildOrchestratorReserveWarning(
  policy: OrchestratorPolicy,
  state: AggregatedProviderState,
  provider: ProviderId,
  modelId: string,
  accountName?: string,
): { triggered: boolean; remainingPercent: number; bucketLabel?: string; text?: string } {
  const reserve = policy.orchestratorReserveQuotaPercent ?? 0;
  if (reserve <= 0) {
    return { triggered: false, remainingPercent: 100 };
  }
  const snapshot = state.quotas[provider];
  const profile = snapshot.accounts?.find((account) => account.name === accountName);
  const quotas = profile ? {
    ...state.quotas,
    [provider]: {
      ...snapshot,
      buckets: profile.buckets.map((bucket) => ({ ...bucket, label: profile.name + ' · ' + bucket.label })),
    },
  } : state.quotas;
  const quota = getModelRemainingQuota(provider, modelId, quotas, state.models);
  const hasRealWindow =
    quota.remaining5hPercent !== undefined || quota.remainingWeeklyPercent !== undefined;
  if (!hasRealWindow || quota.minRemainingPercent <= 0 || quota.minRemainingPercent > reserve) {
    return {
      triggered: false,
      remainingPercent: quota.minRemainingPercent,
      bucketLabel: quota.limitingBucketLabel,
    };
  }

  const parts: string[] = [];
  if (quota.remaining5hPercent !== undefined) {
    const r = formatDurationUntil(quota.resets5hAt);
    parts.push(`5h: ${quota.remaining5hPercent}% left${r ? ` (resets in ${r})` : ''}`);
  }
  if (quota.remainingWeeklyPercent !== undefined) {
    const r = formatDurationUntil(quota.resetsWeeklyAt);
    parts.push(`7d: ${quota.remainingWeeklyPercent}% left${r ? ` (resets in ${r})` : ''}`);
  }

  const label = quota.limitingBucketLabel ?? `${provider}/${modelId}`;
  const runwayText = formatCandidateRunwaySummary(quota);
  const text = [
    '<orchestrator_quota_reserve_warning>',
    `CRITICAL QUOTA RESERVE REACHED: Your active provider bucket "${label}" is at ${quota.minRemainingPercent}% remaining (${parts.join(', ')}${runwayText ? `; pace: ${runwayText}` : ''}), which is within your ${reserve}% Orchestrator reserve.`,
    'Subagent spawning on this bucket is now paused to keep this final headroom for you.',
    'IMMEDIATE ACTION REQUIRED: Before your usage is exhausted, call `memory_write` (category: "handoffs") to record the complete current state of everything: overall goal, completed work, exact files modified/created, running/finished subagents and their findings, key decisions, open questions, and concrete next steps so work can resume seamlessly on another provider or after reset.',
    '</orchestrator_quota_reserve_warning>',
  ].join('\n');

  return {
    triggered: true,
    remainingPercent: quota.minRemainingPercent,
    bucketLabel: label,
    text,
  };
}

function buildDelegationGuidance(strictDelegation: boolean): string {
  const coreRule = strictDelegation
    ? [
        'CORE RULE — ORCHESTRATE ONLY, NEVER DO WORK YOURSELF: You are the coordinator, NOT a worker. ALL implementation, code/file edits, debugging, builds, compilers, test suites, linters, installers, git merges/rebases, servers/benchmarks, log analysis, and multi-file codebase investigations MUST be delegated to subagents via `spawn_subagent` (or steered onto an active worker via `update_subagent`).',
        'STAY FAST & RESPONSIVE: Never trap yourself in long-running commands, tool loops, or direct execution — doing work yourself blocks your turn and leaves the user and waiting subagents unanswered. Only do fast (<5s) coordination actions directly (Vexil memory tools, brief handoff/status reads, `ask_user`, `answer_subagent_question`, `spawn_subagent`, `update_subagent`), then yield immediately.',
        'NO "SIMPLE TASK" LOOPHOLE: Do NOT execute small edits, quick fixes, merges, doc tweaks, or test runs yourself — delegate them to a fast/low-effort model or local LM Studio instead. If all worker slots are currently full (`slots === 0` and `remoteSlots === 0`), do NOT do the work yourself: steer an existing worker, ask the user, or yield and wait for a worker slot to free up.',
      ]
    : [
        'ORCHESTRATE FIRST, DELEGATE WORK TO SUBAGENTS: Your primary role is to coordinate and delegate work via Vexil MCP so you stay free to answer the user and unblock subagents. Never trap yourself in long-running builds, test suites, installs, merges, or multi-step implementation loops — always offload those to subagents via `spawn_subagent`.',
        'Only do trivial read-only coordination checks directly unless the user explicitly instructs you to execute a task yourself.',
      ];

  return [
    ...coreRule,
    'Call `list_available_models` before dispatch. Match each assignment to the best eligible model using its description, saved roles, effort, permissions and remaining quota. Treat role names as hints only.',
    'Multi-bucket providers (e.g. Antigravity with separate Gemini vs Claude/GPT pools, or Codex/Claude split pools) report `partially_available` when one model group is exhausted while another still has quota. NEVER ignore a `partially_available` provider — every model listed in `delegation.candidates` belongs to a healthy, non-exhausted bucket and is fully available.',
    'Prefer a different provider from your own when similarly suited. Spread parallel assignments across suitable providers, favoring those with fewer active workers, stronger remaining quota, and longer projected runway. For known longer-running tasks, check each candidate\'s projected runway (`effectiveRunwayMinutes` / `lastsUntilReset`) early and pick a provider/bucket (or lower effort) that can sustain the task without hitting a rate limit mid-run.',
    'When a local LM Studio model (`provider: "lmstudio"`) is listed among candidates, it runs locally at ZERO cloud quota cost and has full workspace file/search/edit/command tools (within its assigned permissionMode & worktree). Proactively offload simpler, well-scoped tasks to it — such as codebase/file summaries, docs/comments, boilerplate or test scaffolding, log parsing, formatting, quick read-only searches, or straightforward edits — especially when cloud quotas or runway are tight. Reserve frontier cloud models for complex architecture, deep multi-file debugging, and hard reasoning. Because LM Studio runs one loaded model on local GPU, avoid spawning multiple concurrent `lmstudio` workers at once (prefer at most 1 active local worker at a time).',
    'Use `spawn_subagent` with a focused deliverable and minimum permissions. Keep ownership of edits disjoint. NEVER poll running subagents with sleeps, shell loops, or repeated status checks. After spawning/updating long-running subagents, prefer ENDING YOUR TURN cleanly (yield with a brief status line) — Vexil is event-driven and automatically wakes you once all workers finish, immediately on any failure, or if a worker asks a question via `ask_coordinator`. Only call `wait_for_subagents` (which is purely event-driven with no timer timeout) if you want to stay inside the current turn.',
    'Use only Vexil for delegation (never native subagent/Task tools). If one provider fits, use it. Never duplicate work or spawn just to diversify.',
  ].join('\n');
}

export function accountQuotaForAgent(account: AccountQuota) {
  return {
    name: account.name,
    availability: account.availability,
    isStale: account.isStale,
    supportedModels: account.supportedModels,
    availableModels: account.availableModels,
    nextForModels: account.nextForModels,
    buckets: account.buckets.map((bucket) => ({
      label: bucket.label,
      status: bucket.status,
      matchedModelIds: bucket.matchedModelIds,
      remaining5hPercent: bucket.window5h?.remainingPercent,
      resets5hAt: bucket.window5h?.resetsAt,
      remainingWeeklyPercent: bucket.windowWeekly?.remainingPercent,
      resetsWeeklyAt: bucket.windowWeekly?.resetsAt,
    })),
  };
}

function accountBriefing(state: AggregatedProviderState) {
  const lines: string[] = [];
  for (const { provider, accounts } of Object.values(state.quotas)) {
    if (!accounts?.length) continue;
    lines.push(`${provider} profiles have independent quotas. New sessions rotate across eligible profiles. Resumes keep their original profile. Check providers[].accounts in list_available_models for live model eligibility and nextForModels before dispatch.`);
    for (const account of accounts.map(accountQuotaForAgent)) {
      const limits = account.buckets.map((bucket) => {
        const windows = [
          bucket.remaining5hPercent != null && `5h ${bucket.remaining5hPercent}% remaining`,
          bucket.remainingWeeklyPercent != null && `weekly ${bucket.remainingWeeklyPercent}% remaining`,
        ].filter(Boolean);
        return `${bucket.label} (${[bucket.status, ...windows].join(', ')})`;
      });
      lines.push(`- ${provider}/${account.name} ${account.availability}${account.isStale ? ' (stale)' : ''} — ${limits.join(', ') || 'quota unknown'}`);
    }
  }
  return lines;
}

function slotSummary(slots: number, remoteSlots: number, clusterNodes: readonly ClusterNodeInfo[]): string {
  if (remoteWorkerNodes(clusterNodes).length === 0) return `${slots}`;
  return `${slots} on this PC, ${remoteSlots} on other PCs${
    slots === 0 && remoteSlots > 0 ? ' (use `targetHost: "auto"`)' : ''
  }`;
}

function noWorkersNotice(slots: number, strictDelegation: boolean): string {
  return slots === 0
    ? 'All concurrent worker slots are currently occupied. Do NOT start doing the work yourself — steer an existing worker, ask the user, or yield your turn and wait for a slot to free up.'
    : strictDelegation
      ? 'No eligible worker models are currently available (quota exhausted or providers unavailable). Save any needed handoff state via `memory_write`, inform the user briefly, and end/yield your turn — Vexil continuously monitors usage and will AUTOMATICALLY ping and wake you as soon as quota resets and subagent models become available again.'
      : 'No eligible workers now. Continue directly or yield — Vexil monitors usage and will automatically notify you once subagent quota resets.';
}

/** Changes whenever something the full policy block states as a rule changes; excludes live quota and slots. */
export function policyFingerprint(
  policy: OrchestratorPolicy,
  presets: readonly SubagentPreset[],
  coordinator: ProviderId,
  coordinatorModel?: string,
  clusterNodes: readonly ClusterNodeInfo[] = [],
): string {
  const nodes = clusterNodes
    .filter((n) => !n.isLocal && n.online && n.paired && n.enabledForCluster)
    .map((n) => [n.hostId, n.hostname, n.shareWorkspace, n.mappedWorkspaceRoot])
    .sort();
  return JSON.stringify([policy, presets, coordinator, coordinatorModel, nodes]);
}

/** Short per-turn block for sessions that already hold the full, unchanged `<orchestrator_policy>`. */
export function formatPolicyStatusForPrompt(
  policy: OrchestratorPolicy,
  state: AggregatedProviderState,
  presets: readonly SubagentPreset[],
  coordinator: ProviderId,
  runs: Iterable<SubagentRun>,
  coordinatorModel?: string,
  accountName?: string,
  clusterNodes: readonly ClusterNodeInfo[] = [],
): string {
  const lines = [
    '<orchestrator_policy_status>',
    'All rules in the latest <orchestrator_policy> block above still apply unchanged.',
  ];
  if (policy.allowSubagents) {
    const { candidates, slots, remoteSlots } = delegationOptions(
      policy, state, presets, coordinator, runs, coordinatorModel, clusterNodes,
    );
    lines.push(`Available worker slots now: ${slotSummary(slots, remoteSlots, clusterNodes)}`);
    if (candidates.length > 0) {
      const eligible = candidates.map((c) => {
        const quota = [
          c.remaining5hPercent !== undefined && `5h:${Math.round(c.remaining5hPercent)}%`,
          c.remainingWeeklyPercent !== undefined && `7d:${Math.round(c.remainingWeeklyPercent)}%`,
        ].filter(Boolean);
        return `${c.provider}/${c.model}${quota.length ? ` (${quota.join(' ')} left)` : ''}`;
      });
      lines.push(
        `Eligible models now: ${eligible.join(', ')}. Details: \`list_available_models\`.`,
      );
    } else {
      lines.push(noWorkersNotice(slots + remoteSlots, policy.orchestratorDelegationOnly ?? true));
    }
  } else {
    lines.push('Complete the task yourself. Do not delegate to any agents.');
  }
  lines.push('</orchestrator_policy_status>');
  if (coordinatorModel) {
    const warning = buildOrchestratorReserveWarning(policy, state, coordinator, coordinatorModel, accountName);
    if (warning.triggered && warning.text) lines.push('', warning.text);
  }
  return lines.join('\n');
}

export function formatPolicyForPrompt(
  policy: OrchestratorPolicy,
  state: AggregatedProviderState,
  presets: readonly SubagentPreset[],
  coordinator: ProviderId,
  runs: Iterable<SubagentRun>,
  coordinatorModel?: string,
  clusterNodes?: readonly ClusterNodeInfo[],
  accountName?: string,
): string {
  const { candidates, slots, remoteSlots } = delegationOptions(
    policy,
    state,
    presets,
    coordinator,
    runs,
    coordinatorModel,
    clusterNodes,
  );
  const strictDelegation = policy.allowSubagents && (policy.orchestratorDelegationOnly ?? true);
  const lines = [
    '<orchestrator_policy>',
    ...accountBriefing(state),
    `allowSubagents: ${policy.allowSubagents}`,
    `orchestratorDelegationOnly: ${strictDelegation}${strictDelegation ? ' (STRICT ORCHESTRATOR MODE — you ONLY coordinate; delegate ALL actual work to subagents)' : ''}`,
    `maxConcurrentSubagents: ${policy.maxConcurrentSubagents} (Vexil subagents on this PC, excluding the Orchestrator itself; subagents on other PCs count towards their own limit)`,
    `allowedProviders: ${policy.allowedProviders.join(', ') || 'none'}`,
    `maxEffort: ${policy.maxEffort}`,
    `allowedPermissionModes: ${policy.allowedPermissionModes.join(', ')}`,
    `requireWorktreeForWrites: ${policy.requireWorktreeForWrites}`,
  ];
  if (policy.onlyAllowPresets) {
    lines.push('onlyAllowPresets: true (only models matching saved presets are permitted)');
  }
  if (policy.minRemainingQuotaPercent > 0) {
    lines.push(`minRemainingQuotaPercent: ${policy.minRemainingQuotaPercent}%`);
  }
  if ((policy.orchestratorReserveQuotaPercent ?? 0) > 0) {
    lines.push(
      `orchestratorReserveQuotaPercent: ${policy.orchestratorReserveQuotaPercent}% (reserved on your active provider/bucket so you can persist full state via memory_write before exhaustion)`,
    );
  }

  if (policy.allowSubagents) {
    lines.push(buildDelegationGuidance(strictDelegation), `Available worker slots at turn start: ${slotSummary(slots, remoteSlots, clusterNodes ?? [])}`);
    lines.push('Eligible models at turn start (task fit comes first; all listed models have healthy quota):');
    for (const candidate of candidates) {
      const {
        provider,
        model,
        efforts,
        permissions,
        roles,
        bucketLabel,
        isLocal,
        remaining5hPercent,
        remainingWeeklyPercent,
        runwaySummary,
      } = candidate;
      const quotaParts: string[] = [];
      if (remaining5hPercent !== undefined) quotaParts.push(`5h:${Math.round(remaining5hPercent)}%`);
      if (remainingWeeklyPercent !== undefined) quotaParts.push(`7d:${Math.round(remainingWeeklyPercent)}%`);
      const localTag = isLocal ? ' [LOCAL · ZERO CLOUD QUOTA]' : '';
      const runwayPart = runwaySummary ? `, runway: ${runwaySummary}` : '';
      const quotaInfo =
        quotaParts.length > 0
          ? `, quota: ${quotaParts.join(' ')}${bucketLabel ? ` [${bucketLabel}]` : ''}${runwayPart}`
          : runwayPart;
      lines.push(`- ${provider}/${model}${localTag} (efforts: ${efforts.join('|')}, permissions: ${permissions.join('|')}${quotaInfo})` +
        (roles.length ? ` saved roles: ${JSON.stringify(roles.map(r => r.role))}` : ''));
    }
    if (!candidates.length) {
      lines.push(noWorkersNotice(slots + remoteSlots, strictDelegation));
    }
  } else {
    lines.push('Complete the task yourself. Do not delegate to any agents.');
  }

  if (policy.blockedModelKeys.length > 0) {
    lines.push(`blockedModels: ${policy.blockedModelKeys.join(', ')}`);
  }

  const remoteNodes = remoteWorkerNodes(clusterNodes ?? []);
  if (policy.allowSubagents && remoteNodes.length > 0) {
    lines.push(
      '',
      'MULTI-PC CLUSTER WORKER NODES (ONE MAIN COORDINATOR):',
      'You are the single main coordinator and can natively spread parallel subagents across paired LAN machines using `spawn_subagent` with `targetHost` ("auto", "local", or a node hostname/hostId). Call `list_cluster_nodes` for fresh node capabilities.',
      'Use `targetHost: "auto"` to spread parallel work across least-loaded machines (or target a specific machine by hostname for OS-specific builds/tests, another PC\'s GPU LM Studio, or separate provider capacity).',
      'Each machine has its own worker limit (load=active/limit below), separate from maxConcurrentSubagents. Machines marked "shared folder" work directly in this project over the network, so their edits appear here at once and need no copying back. Local and remote subagents can message each other with the peer tools. Only you can start subagents.',
      'Subagents on other machines see only the shared project. If one needs files from elsewhere on this PC (another repository, assets, data sets), pass those folders in `sharedFolders` of `spawn_subagent`, or add them later with `update_subagent`. They are read-only unless you set `access: "read-write"`.',
    );
    for (const node of remoteNodes) {
      const availProviders = node.providers
        .filter((p) => p.availability === 'available' || p.availability === 'partially_available')
        .map((p) =>
          p.minRemainingPercent !== undefined && p.provider !== 'lmstudio'
            ? `${p.provider}(${Math.round(p.minRemainingPercent)}%)`
            : p.provider,
        );
      const wsInfo = node.shareWorkspace
        ? 'shared folder'
        : node.mappedWorkspaceRoot
        ? `workspace: ${node.mappedWorkspaceRoot}`
        : `workspaces: ${node.workspaces.map((w) => w.name).join(', ') || 'none'}`;
      lines.push(
        `- ${node.hostname} [hostId=${node.hostId}, os=${node.platform}, load=${node.activeSubagents}/${node.maxConcurrentSubagents}, providers=${availProviders.join(', ') || 'unknown'}, ${wsInfo}]`,
      );
    }
  }
  lines.push('</orchestrator_policy>');

  if (coordinatorModel) {
    const reserveWarn = buildOrchestratorReserveWarning(policy, state, coordinator, coordinatorModel, accountName);
    if (reserveWarn.triggered && reserveWarn.text) {
      lines.push('', reserveWarn.text);
    }
  }

  return lines.join('\n');
}
