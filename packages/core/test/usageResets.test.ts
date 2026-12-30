import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderId, ProviderQuotaSnapshot } from '@drommedhar/shared';
import { activeUsageResets, fetchUsageResets, parseUsageResets } from '../src/quota/usageResets.js';

const NOW = Date.parse('2026-12-30T12:00:00Z');

const entry = (id: string, provider: string, type: string, date: string, extra: object = {}) => ({
  id, provider, type, stage: 'landed', date_utc: date, title_en: id, summary_en: 'text',
  source_handle: '@x', source_url: `https://x.com/${id}`, ...extra,
});

const FEED = {
  schema_version: 2,
  resets: [
    entry('old-forced', 'codex', 'global', '2026-12-28T00:00:00Z'),
    entry('new-forced', 'codex', 'global', '2026-12-30T01:48:11Z', {
      provenance: {
        discovered_by: [
          { credit: 'Data from A', source: 'https://a.example/', license: 'CC BY 4.0', license_url: 'https://cc.example/' },
          { id: 'no-credit' },
        ],
      },
    }),
    entry('soon', 'codex', 'global', '2026-12-30T11:00:00Z', { stage: 'announced' }),
    entry('missed', 'codex', 'global', '2026-10-22T00:00:00Z', { stage: 'announced', announcement_status: 'expired' }),
    ...[1, 2, 3, 4].map((i) => entry(`banked-${i}`, 'codex', 'banked', `2026-11-0${i}T00:00:00Z`)),
    entry('used-up', 'claude', 'banked', '2026-12-21T19:00:00Z', { redemption: { expires_utc: '2026-12-25T07:59:00.000Z' } }),
    entry('usable', 'claude', 'banked', '2026-12-20T19:00:00Z', { redemption: { expires_utc: '2027-01-05T07:59:00.000Z' } }),
    entry('agy', 'gemini', 'global', '2026-12-28T21:11:06Z'),
    entry('other', 'grok', 'global', '2026-12-28T21:11:06Z'),
    entry('bad-link', 'gemini', 'global', '2026-12-29T00:00:00Z', { source_url: 'javascript:alert(1)' }),
    { id: 'unknown-format' },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('usage resets', () => {
  it('keeps announced, latest forced and still usable banked resets per provider', () => {
    const resets = parseUsageResets(FEED, NOW);
    expect(resets.map((r) => `${r.provider}:${r.kind}:${r.id}`)).toEqual([
      'codex:forced:soon', 'codex:forced:new-forced',
      'codex:banked:banked-4', 'codex:banked:banked-3', 'codex:banked:banked-2',
      'claude:banked:usable', 'antigravity:forced:agy',
    ]);
    expect(resets[1]!.credits).toEqual([
      { label: 'Data from A', url: 'https://a.example/', license: 'CC BY 4.0', licenseUrl: 'https://cc.example/' },
    ]);
    expect(resets[5]!.expiresAt).toBe('2027-01-05T07:59:00.000Z');
  });

  it('shows only providers in use, including rate-limited ones', () => {
    const quotas = Object.fromEntries(
      ([['codex', 'rate_limited'], ['claude', 'unauthenticated'], ['antigravity', 'available']] as const)
        .map(([provider, availability]) => [provider, { provider, availability }]),
    ) as unknown as Record<ProviderId, ProviderQuotaSnapshot>;
    const shown = activeUsageResets(parseUsageResets(FEED, NOW), quotas);
    expect([...new Set(shown.map((r) => r.provider))]).toEqual(['codex', 'antigravity']);
  });

  it('caches the feed and keeps the last data when it fails', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(FEED));
    const [a, b] = await Promise.all([fetchUsageResets(), fetchUsageResets()]);
    expect(a).toHaveLength(7);
    expect(b).toBe(a);
    await fetchUsageResets();
    expect(request).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW + 11 * 60_000);
    request.mockImplementation(async () => new Response('', { status: 503 }));
    expect(await fetchUsageResets()).toBe(a);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
