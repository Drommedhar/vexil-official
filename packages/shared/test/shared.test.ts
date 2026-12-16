import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ORCHESTRATOR_POLICY,
  evaluateSpawnAgainstPolicy,
  formatDurationUntil,
  resolveValidEffort,
  WebviewToHostMessageSchema,
  type ModelDescriptor,
  type ProviderId,
  type ProviderQuotaSnapshot,
} from '@drommedhar/shared';

describe('effort resolution', () => {
  const model: ModelDescriptor = {
    provider: 'codex',
    id: 'gpt-5-codex',
    displayName: 'GPT-5 Codex',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    isAvailable: true,
  };

  it('returns exact effort when supported', () => {
    expect(resolveValidEffort(model, 'high')).toBe('high');
  });

  it('falls back to nearest supported effort when unsupported', () => {
    expect(resolveValidEffort(model, 'max')).toBe('high');
    expect(resolveValidEffort(model, 'none')).toBe('low');
    expect(resolveValidEffort(model, 'default')).toBe('medium');
  });

  it('formats countdown durations cleanly', () => {
    const base = Date.parse('2026-12-12T14:00:00Z');
    expect(formatDurationUntil('2026-12-12T14:45:00Z', base)).toBe('45m');
    expect(formatDurationUntil('2026-12-12T18:30:00Z', base)).toBe('4h 30m');
    expect(formatDurationUntil('2026-12-14T16:00:00Z', base)).toBe('2d 2h');
    expect(formatDurationUntil('2026-12-12T18:30:00Z', base, true)).toBe('4h30m');
    expect(formatDurationUntil('2026-12-14T16:00:00Z', base, true)).toBe('2d2h');
    expect(formatDurationUntil('2026-12-12T13:59:00Z', base)).toBe('now');
  });

  it('enforces orchestrator reserve quota on the orchestrator bucket without blocking other buckets or providers', () => {
    const now = new Date().toISOString();
    const quotas: Record<ProviderId, ProviderQuotaSnapshot> = {
      codex: {
        provider: 'codex',
        availability: 'available',
        buckets: [
          {
            id: 'codex-main',
            label: 'Codex',
            provider: 'codex',
            scope: 'shared',
            matchedModelIds: '*',
            window5h: { usedPercent: 50, remainingPercent: 50, windowMins: 300 },
            status: 'ok',
          },
        ],
        fetchedAt: now,
        source: 'live',
        isStale: false,
      },
      claude: {
        provider: 'claude',
        availability: 'available',
        buckets: [
          {
            id: 'claude-shared',
            label: 'Claude',
            provider: 'claude',
            scope: 'shared',
            matchedModelIds: '*',
            window5h: { usedPercent: 92, remainingPercent: 8, windowMins: 300 },
            status: 'warning',
          },
        ],
        fetchedAt: now,
        source: 'live',
        isStale: false,
      },
      antigravity: {
        provider: 'antigravity',
        availability: 'available',
        buckets: [
          {
            id: 'agy-gemini',
            label: 'Gemini Models',
            provider: 'antigravity',
            scope: 'model_group',
            matchedModelIds: ['gemini-4-neon', 'gemini-4-carbon'],
            window5h: { usedPercent: 91, remainingPercent: 9, windowMins: 300 },
            status: 'warning',
          },
          {
            id: 'agy-3p',
            label: 'Claude and GPT models',
            provider: 'antigravity',
            scope: 'model_group',
            matchedModelIds: ['claude-opus-5-5'],
            window5h: { usedPercent: 10, remainingPercent: 90, windowMins: 300 },
            status: 'ok',
          },
        ],
        fetchedAt: now,
        source: 'live',
        isStale: false,
      },
    };
    const models: ModelDescriptor[] = [
      {
        provider: 'codex',
        id: 'gpt-5-codex',
        displayName: 'GPT-5 Codex',
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'medium',
        isAvailable: true,
        bucketId: 'codex-main',
      },
      {
        provider: 'claude',
        id: 'sonnet',
        displayName: 'Sonnet',
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'medium',
        isAvailable: true,
        bucketId: 'claude-shared',
      },
      {
        provider: 'antigravity',
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        supportedEfforts: ['high'],
        defaultEffort: 'high',
        isAvailable: true,
        bucketId: 'agy-gemini',
      },
      {
        provider: 'antigravity',
        id: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon',
        supportedEfforts: ['high'],
        defaultEffort: 'high',
        isAvailable: true,
        bucketId: 'agy-gemini',
      },
      {
        provider: 'antigravity',
        id: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        supportedEfforts: ['high'],
        defaultEffort: 'high',
        isAvailable: true,
        bucketId: 'agy-3p',
      },
    ];

    const policy = { ...DEFAULT_ORCHESTRATOR_POLICY, orchestratorReserveQuotaPercent: 10 };

    // Same bucket as orchestrator (9% <= 10%) -> blocked for subagents
    const sameBucket = evaluateSpawnAgainstPolicy({
      policy,
      presets: [],
      quotas,
      models,
      activeSubagentCount: 0,
      orchestratorTarget: { provider: 'antigravity', model: 'gemini-4-neon' },
      request: {
        provider: 'antigravity',
        model: 'gemini-4-carbon',
        effort: 'high',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      },
    });
    expect(sameBucket.allowed).toBe(false);
    expect(sameBucket.reason).toMatch(/reserved for the Orchestrator/i);

    // Different split bucket on the SAME multi-bucket provider (90% > 10%) -> allowed!
    const otherBucket = evaluateSpawnAgainstPolicy({
      policy,
      presets: [],
      quotas,
      models,
      activeSubagentCount: 0,
      orchestratorTarget: { provider: 'antigravity', model: 'gemini-4-neon' },
      request: {
        provider: 'antigravity',
        model: 'claude-opus-5-5',
        effort: 'high',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      },
    });
    expect(otherBucket.allowed).toBe(true);

    // Different provider (claude at 8% when orchestrator is on antigravity) -> allowed!
    const otherProvider = evaluateSpawnAgainstPolicy({
      policy,
      presets: [],
      quotas,
      models,
      activeSubagentCount: 0,
      orchestratorTarget: { provider: 'antigravity', model: 'gemini-4-neon' },
      request: {
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium',
        permissionMode: 'read-only',
        workspaceMode: 'shared',
      },
    });
    expect(otherProvider.allowed).toBe(true);
  });

  it('validates live subagent update RPC payloads', () => {
    const parsed = WebviewToHostMessageSchema.parse({
      type: 'update_subagent',
      runId: 'run-1',
      message: 'Use the v2 API schema instead',
      mode: 'steer',
    });
    expect(parsed.type).toBe('update_subagent');
  });

  it('validates main-chat queue and steer RPC payloads', () => {
    const sendQueued = WebviewToHostMessageSchema.parse({
      type: 'send_chat',
      text: 'Also write docs after tests pass',
      provider: 'claude',
      model: 'sonnet',
      effort: 'medium',
      permissionMode: 'accept-edits',
      busyMode: 'queue',
    });
    expect(sendQueued.type).toBe('send_chat');

    const steer = WebviewToHostMessageSchema.parse({
      type: 'steer_orchestrator',
      text: 'Actually skip the legacy endpoint',
      queuedMessageId: 'qmsg-123',
    });
    expect(steer.type).toBe('steer_orchestrator');

    expect(
      WebviewToHostMessageSchema.parse({ type: 'remove_queued_message', id: 'qmsg-123' }).type,
    ).toBe('remove_queued_message');
    expect(
      WebviewToHostMessageSchema.parse({ type: 'run_queued_now', id: 'qmsg-123' }).type,
    ).toBe('run_queued_now');
    expect(WebviewToHostMessageSchema.parse({ type: 'clear_queued_messages' }).type).toBe(
      'clear_queued_messages',
    );
  });
});
