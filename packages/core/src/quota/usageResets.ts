import { z } from 'zod';
import type { CliProviderId, ProviderId, ProviderQuotaSnapshot, UsageReset } from '@drommedhar/shared';

const FEED_URL = 'https://resetchatgpt.com/api/v2/resets.json';
const REFRESH_MS = 10 * 60_000;
const TIMEOUT_MS = 15_000;
const MAX_BANKED = 3;

const FEED_PROVIDERS: Record<string, CliProviderId> = {
  codex: 'codex',
  claude: 'claude',
  gemini: 'antigravity',
};

const HttpsUrl = z.string().regex(/^https:\/\//);

const FeedEntrySchema = z.object({
  id: z.string(),
  provider: z.string(),
  type: z.enum(['global', 'banked']),
  stage: z.enum(['landed', 'announced']),
  announcement_status: z.string().optional(),
  date_utc: z.string().datetime(),
  scope: z.string().optional(),
  title_en: z.string(),
  summary_en: z.string().default(''),
  source_handle: z.string(),
  source_url: HttpsUrl,
  redemption: z.object({ expires_utc: z.string().datetime() }).optional(),
  provenance: z
    .object({
      discovered_by: z
        .array(z.object({
          credit: z.string().optional(),
          source: HttpsUrl.optional(),
          license_url: HttpsUrl.optional(),
          license: z.string().optional(),
        }))
        .default([]),
    })
    .optional(),
});

/** Per provider: announced resets, the latest forced one, and banked ones that can still be used. */
export function parseUsageResets(raw: unknown, nowMs = Date.now()): UsageReset[] {
  const { resets } = z.object({ resets: z.array(z.unknown()) }).parse(raw);
  const all: UsageReset[] = [];
  for (const item of resets) {
    // One entry in an unknown format must not hide the others.
    const entry = FeedEntrySchema.safeParse(item).data;
    const provider = entry && FEED_PROVIDERS[entry.provider];
    if (!entry || !provider || entry.announcement_status === 'expired') continue;
    all.push({
      id: entry.id,
      provider,
      kind: entry.type === 'global' ? 'forced' : 'banked',
      stage: entry.stage,
      at: entry.date_utc,
      expiresAt: entry.redemption?.expires_utc,
      scope: entry.scope,
      title: entry.title_en,
      summary: entry.summary_en,
      sourceLabel: entry.source_handle,
      sourceUrl: entry.source_url,
      credits: (entry.provenance?.discovered_by ?? []).flatMap(({ credit, source, license, license_url }) =>
        credit && source ? [{ label: credit, url: source, license, licenseUrl: license_url }] : []),
    });
  }
  all.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return Object.values(FEED_PROVIDERS).flatMap((provider) => {
    const own = all.filter((r) => r.provider === provider);
    const landed = own.filter((r) => r.stage === 'landed');
    const usable = landed.filter(
      (r) => r.kind === 'banked' && (!r.expiresAt || Date.parse(r.expiresAt) > nowMs),
    );
    return [
      ...own.filter((r) => r.stage === 'announced'),
      ...landed.filter((r) => r.kind === 'forced').slice(0, 1),
      ...usable.slice(0, MAX_BANKED),
    ];
  });
}

/** The user is signed in to it, whether or not it has quota left. */
export function isProviderInUse({ availability }: ProviderQuotaSnapshot): boolean {
  return !['loading', 'disabled', 'cli_missing', 'unauthenticated'].includes(availability);
}

export function activeUsageResets(
  resets: readonly UsageReset[],
  quotas: Record<ProviderId, ProviderQuotaSnapshot>,
): UsageReset[] {
  return resets.filter((r) => isProviderInUse(quotas[r.provider]));
}

let cached: UsageReset[] = [];
let checkedAt = Number.NEGATIVE_INFINITY;
let inFlight: Promise<UsageReset[]> | undefined;

/** Public resets from resetchatgpt.com; one request at most every ten minutes for all workspaces together. */
export function fetchUsageResets(): Promise<UsageReset[]> {
  if (inFlight) return inFlight;
  if (Date.now() - checkedAt < REFRESH_MS) return Promise.resolve(cached);
  checkedAt = Date.now();
  inFlight = (async () => {
    try {
      const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      cached = parseUsageResets(await res.json());
    } catch (err) {
      console.warn('[vexil] Could not load usage resets:', err);
    } finally {
      inFlight = undefined;
    }
    return cached;
  })();
  return inFlight;
}
