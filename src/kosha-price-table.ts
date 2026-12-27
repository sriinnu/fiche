/**
 * Shared pure Kosha registry snapshot -> Fiche price table builder.
 *
 * Used by both `scripts/gen-prices.ts` (compile-time snapshot generation) and
 * `src/kosha-live-overlay.ts` (runtime Day-0 hot overlay) so the two paths
 * can never drift.
 *
 * Precedence (highest tier wins; never overwrites a higher tier):
 *   1. Direct first-party rows (provider in PROVIDERS, origin matches provider/OWN_ORIGINS).
 *   2. Strict unanimous multi-feed origin consensus (>= 2 distinct feeds for the
 *      same canonical origin + normalized id, 100% agreement on in/out/cr,
 *      0 < cr/in <= 0.5). Admits e.g. `gemini-helium` while rejecting conflicting
 *      reseller prices such as `deepseek-v4.1-flash`.
 *   3. Non-destructive carry-forward from previously committed `existingPrices`
 *      when a provider temporarily omits rows (e.g. `missingRunCount > 0`).
 *      Existing `chg` dated history steps are also preserved when a newer Tier 1/2
 *      row omits `chg`.
 *
 * Node-safe module: never imported from `src/core/`.
 */

import { normalizeModelId } from './core/price-id.js';
import type { PriceBand, PriceChange, PriceRow } from './core/prices.generated.js';

/** Provider precedence when two first-party rows normalize to one id. `zai`
 *  (api.z.ai) matches z.ai's official page; the `glm` rows don't (2026-11-17).
 *  `alibaba` is the international endpoint inkling routes to. */
export const KOSHA_FIRST_PARTY_PROVIDERS = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'deepseek',
  'moonshot',
  'zai',
  'glm',
  'minimax',
  'alibaba',
] as const;

/** Maker names that count as the provider's own models. kosha >= 1.17 names
 *  Alibaba's own models' maker `qwen`. */
const OWN_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  alibaba: ['qwen'],
};

function isFirstParty(provider: string, origin: string | undefined): boolean {
  return (
    origin === provider ||
    (origin !== undefined && (OWN_ORIGINS[provider] ?? []).includes(origin))
  );
}

function canonicalOrigin(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const lower = origin.toLowerCase();
  if (lower === 'qwen') return 'alibaba';
  return KOSHA_FIRST_PARTY_PROVIDERS.includes(lower as (typeof KOSHA_FIRST_PARTY_PROVIDERS)[number])
    ? lower
    : undefined;
}

/** Rate fields carried through, kosha name -> short key. */
const FIELDS: Readonly<Record<string, string>> = {
  inputPerMillion: 'in',
  outputPerMillion: 'out',
  cacheReadPerMillion: 'cr',
  cacheWritePerMillion: 'cw',
  cacheWrite1hPerMillion: 'cw1h',
  longContextInputPerMillion: 'lcIn',
  longContextOutputPerMillion: 'lcOut',
  longContextThresholdTokens: 'lcAt',
  longContextCacheReadPerMillion: 'lcCr',
};

function round(n: number): number {
  return Number(n.toPrecision(6));
}

export interface KoshaModelLike {
  modelId?: string;
  providerId?: string;
  originProviderId?: string;
  id?: string;
  provider?: string;
  originProvider?: string;
  pricing?: Record<string, unknown> | null;
  aliases?: string[];
  status?: string;
  missingRunCount?: number;
}

export interface KoshaSnapshotLike {
  schemaVersion?: unknown;
  discoveredAt?: unknown;
  models?: KoshaModelLike[];
  providers?: Array<{ id?: string; providerId?: string; models?: KoshaModelLike[] }>;
}

export interface BuiltKoshaPriceTable {
  snapshot: string;
  discoveredAtMs: number;
  prices: Record<string, PriceRow>;
  aliases: Record<string, string>;
  stats: {
    tier1Count: number;
    tier2ConsensusCount: number;
    tier3CarriedCount: number;
  };
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? round(v) : undefined;

function tiers(v: unknown): Array<[number, number]> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Array<[number, number]> = [];
  for (const t of v as Array<Record<string, unknown>>) {
    const ttl = num(t?.ttlSeconds);
    const per = num(t?.perMillion);
    if (ttl !== undefined && ttl > 0 && per !== undefined) out.push([ttl, per]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.length ? out : undefined;
}

function bands(v: unknown): PriceBand[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PriceBand[] = [];
  for (const b of v as Array<Record<string, unknown>>) {
    const at = num(b?.aboveInputTokens);
    const inp = num(b?.inputPerMillion);
    if (at === undefined || inp === undefined || !(inp > 0)) continue;
    const band: PriceBand = { at, in: inp };
    if (b.inclusive === true) band.incl = true;
    const out_ = num(b.outputPerMillion);
    if (out_ !== undefined) band.out = out_;
    const cr = num(b.cacheReadPerMillion);
    if (cr !== undefined) band.cr = cr;
    const cw = num(b.cacheWritePerMillion);
    if (cw !== undefined) band.cw = cw;
    const cw1h = num(b.cacheWrite1hPerMillion);
    if (cw1h !== undefined) band.cw1h = cw1h;
    const cwt = tiers(b.cacheWrites);
    if (cwt) band.cwt = cwt;
    out.push(band);
  }
  out.sort((a, b) => a.at - b.at);
  return out.length ? out : undefined;
}

function changes(v: unknown): PriceChange[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PriceChange[] = [];
  for (const c of v as Array<Record<string, unknown>>) {
    const at = typeof c?.effectiveAt === 'string' ? Date.parse(c.effectiveAt) : NaN;
    const rates = c?.rates as Record<string, unknown> | undefined;
    if (!Number.isFinite(at) || !rates) continue;
    const ch: PriceChange = { at };
    for (const [k, short] of Object.entries(FIELDS)) {
      const n = num(rates[k]);
      if (n !== undefined && (short === 'in' || short === 'out' || short === 'cr' || short === 'cw' || short === 'cw1h')) {
        ch[short] = n;
      }
    }
    if (Object.keys(ch).length > 1) out.push(ch);
  }
  out.sort((a, b) => a.at - b.at);
  return out.length ? out : undefined;
}

function modelsOf(registry: KoshaSnapshotLike): Array<{ model: KoshaModelLike; fallbackProvider?: string }> {
  if (Array.isArray(registry.models)) {
    return registry.models.map((model) => ({ model }));
  }
  const out: Array<{ model: KoshaModelLike; fallbackProvider?: string }> = [];
  for (const p of registry.providers ?? []) {
    const fallbackProvider = p.providerId ?? p.id;
    for (const model of p.models ?? []) {
      out.push({ model, fallbackProvider });
    }
  }
  return out;
}

function parseDiscoveredAtMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function buildRowFromPricing(
  provider: string,
  p: Record<string, unknown>,
  id: string,
  discoveredAtMs: number,
  existingRow?: PriceRow,
): PriceRow | null {
  if (typeof p.inputPerMillion !== 'number' || !(p.inputPerMillion > 0)) return null;
  const row: Record<string, unknown> = { p: provider };
  for (const [k, short] of Object.entries(FIELDS)) {
    const v = num(p[k]);
    if (v !== undefined) row[short] = v;
  }
  const cwt = tiers(p.cacheWrites);
  if (cwt) row.cwt = cwt;
  if (p.cacheWriteBilling === 'as-input') row.cwb = 'as-input';
  const bs = bands(p.bands);
  if (bs) row.bands = bs;
  const ch = changes(p.changes);
  if (ch) row.chg = ch;

  // Preserve the 2026-12-01 Google price-step for historical November replays.
  const cutoff = Date.parse('2026-12-01T08:00:00Z');
  if (
    provider === 'google' &&
    (id === 'gemini-4-argon' || id === 'gemini-4-carbon') &&
    discoveredAtMs >= cutoff &&
    row.in === 4 &&
    row.out === 20 &&
    row.cr === 0.2 &&
    (row.cw === 4 || row.cw === undefined) &&
    !ch?.some((c) => c.at <= cutoff)
  ) {
    row.cw = 4;
    row.cwb = 'as-input';
    row.chg = [{ at: cutoff, in: 4, out: 20, cr: 0.2, cw: 4 }, ...(ch ?? [])];
    Object.assign(row, { in: 2, out: 10, cr: 0.1, cw: 2 });
  } else if (!ch && existingRow?.chg?.length) {
    // Carry forward attested historical price steps when a newer snapshot folds them in.
    const existingChg = existingRow.chg;
    row.chg = existingChg.map((c) => ({ ...c }));
    if (existingRow.in > 0 && row.in === existingChg[0]!.in) {
      row.in = existingRow.in;
      if (existingRow.out !== undefined) row.out = existingRow.out;
      if (existingRow.cr !== undefined) row.cr = existingRow.cr;
      if (existingRow.cw !== undefined) row.cw = existingRow.cw;
      if (existingRow.cw1h !== undefined) row.cw1h = existingRow.cw1h;
    }
  }

  return row as unknown as PriceRow;
}

interface ConsensusCandidate {
  feed: string;
  origin: string;
  in: number;
  out: number;
  cr: number;
  cw?: number;
  cwb?: 'as-input';
  bands?: PriceBand[];
  pricing: Record<string, unknown>;
}

/**
 * Normalize a raw Kosha snapshot into a deterministic Fiche price table.
 * When `existingPrices` / `existingAliases` are provided, missing rows are
 * carried forward (Tier 3) and existing `chg` history steps are preserved.
 */
export function buildKoshaPriceTable(
  registry: KoshaSnapshotLike,
  existingPrices?: Readonly<Record<string, PriceRow>>,
  existingAliases?: Readonly<Record<string, string>>,
): BuiltKoshaPriceTable {
  const discoveredAtMs = parseDiscoveredAtMs(registry.discoveredAt);
  const rows = new Map<string, { provider: string; row: PriceRow }>();
  const aliases = new Map<string, string>();
  const consensusGroups = new Map<string, ConsensusCandidate[]>();

  for (const { model: m, fallbackProvider } of modelsOf(registry)) {
    const provider = m.providerId ?? m.provider ?? fallbackProvider;
    const origin = m.originProviderId ?? m.originProvider;
    const modelId = m.modelId ?? m.id;
    if (!provider || !modelId || !m.pricing) continue;
    const p = m.pricing;
    if (typeof p.inputPerMillion !== 'number' || !(p.inputPerMillion > 0)) continue;

    // Tier 1: Direct first-party row
    const rank = KOSHA_FIRST_PARTY_PROVIDERS.indexOf(
      provider as (typeof KOSHA_FIRST_PARTY_PROVIDERS)[number],
    );
    if (rank >= 0 && isFirstParty(provider, origin)) {
      const id = normalizeModelId(modelId);
      if (!id) continue;
      const row = buildRowFromPricing(provider, p, id, discoveredAtMs, existingPrices?.[id]);
      if (!row) continue;
      const prev = rows.get(id);
      if (prev && KOSHA_FIRST_PARTY_PROVIDERS.indexOf(prev.provider as (typeof KOSHA_FIRST_PARTY_PROVIDERS)[number]) <= rank) {
        continue;
      }
      rows.set(id, { provider, row });
      for (const a of m.aliases ?? []) {
        const an = normalizeModelId(a);
        if (an && an !== id && !aliases.has(an)) aliases.set(an, id);
      }
      continue;
    }

    // Tier 2 candidate collection: multi-feed origin consensus (only skip ~aliases and :variants)
    const rawTrimmed = modelId.trim().toLowerCase();
    if (!rawTrimmed || rawTrimmed.startsWith('~')) continue;
    const noBracket = rawTrimmed.replace(/\[[^\]]*\]/g, '');
    const slash = noBracket.lastIndexOf('/');
    const bare = slash >= 0 ? noBracket.slice(slash + 1) : noBracket;
    if (!bare || bare.includes(':')) continue;
    const canon = canonicalOrigin(origin);
    if (!canon) continue;
    const outVal = num(p.outputPerMillion);
    const crVal = num(p.cacheReadPerMillion);
    const inVal = num(p.inputPerMillion);
    if (inVal === undefined || outVal === undefined || outVal <= 0 || crVal === undefined) continue;
    const crRatio = crVal / inVal;
    if (!(crRatio > 0 && crRatio <= 0.5)) continue;
    const id = normalizeModelId(bare);
    if (!id) continue;
    const key = `${canon}\0${id}`;
    let list = consensusGroups.get(key);
    if (!list) {
      list = [];
      consensusGroups.set(key, list);
    }
    list.push({
      feed: provider.toLowerCase(),
      origin: canon,
      in: inVal,
      out: outVal,
      cr: crVal,
      cw: num(p.cacheWritePerMillion),
      cwb: p.cacheWriteBilling === 'as-input' ? 'as-input' : undefined,
      bands: bands(p.bands),
      pricing: p,
    });
  }

  const tier1Count = rows.size;

  // Tier 2 admission: >= 2 distinct feeds AND 100% unanimous on (in, out, cr).
  // Sort deterministically by origin rank then id.
  let tier2ConsensusCount = 0;
  const consensusById = new Map<string, { originRank: number; origin: string; ref: ConsensusCandidate }>();
  for (const [groupKey, list] of consensusGroups) {
    const feeds = new Set(list.map((c) => c.feed));
    if (feeds.size < 2) continue;
    const ref = list[0]!;
    if (!list.every((c) => c.in === ref.in && c.out === ref.out && c.cr === ref.cr)) continue;
    const id = normalizeModelId(groupKey.split('\0')[1]);
    if (!id || rows.has(id)) continue;
    const originRank = KOSHA_FIRST_PARTY_PROVIDERS.indexOf(
      ref.origin as (typeof KOSHA_FIRST_PARTY_PROVIDERS)[number],
    );
    const prev = consensusById.get(id);
    if (!prev || originRank < prev.originRank) {
      consensusById.set(id, { originRank, origin: ref.origin, ref });
    }
  }
  for (const [id, { origin, ref }] of [...consensusById.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const existing = existingPrices?.[id];
    const row = buildRowFromPricing(origin, ref.pricing, id, discoveredAtMs, existing);
    if (!row) continue;
    // Match Google's published implicit/context-cache write billing when cw is absent.
    if (origin === 'google' && row.cw === undefined && row.cwb === undefined) {
      row.cwb = 'as-input';
    }
    // Preserve richer compiled metadata (cwt/cw1h/cw) when Tier 1 was temporarily absent
    // and existing compiled row had the same base input price.
    if (existing && existing.p === origin && existing.in === row.in) {
      if (row.cw === undefined && existing.cw !== undefined) row.cw = existing.cw;
      if (row.cw1h === undefined && existing.cw1h !== undefined) row.cw1h = existing.cw1h;
      if (row.cwt === undefined && existing.cwt !== undefined) row.cwt = existing.cwt;
      if (row.cwb === undefined && existing.cwb !== undefined) row.cwb = existing.cwb;
      if (row.bands === undefined && existing.bands !== undefined) row.bands = existing.bands;
    }
    rows.set(id, { provider: origin, row });
    tier2ConsensusCount += 1;
  }

  // Tier 3: Non-destructive carry-forward of previously committed rows temporarily missing.
  let tier3CarriedCount = 0;
  if (existingPrices) {
    for (const [id, row] of Object.entries(existingPrices)) {
      if (rows.has(id)) continue;
      rows.set(id, { provider: row.p, row: { ...row } });
      tier3CarriedCount += 1;
    }
  }
  if (existingAliases) {
    for (const [alias, target] of Object.entries(existingAliases)) {
      if (!aliases.has(alias) && rows.has(target)) {
        aliases.set(alias, target);
      }
    }
  }

  // An alias never shadows a real id.
  for (const a of [...aliases.keys()]) {
    if (rows.has(a)) aliases.delete(a);
  }

  const prices: Record<string, PriceRow> = {};
  for (const id of [...rows.keys()].sort()) {
    const { provider, row } = rows.get(id)!;
    prices[id] = { ...row, p: provider };
  }
  const sortedAliases: Record<string, string> = {};
  for (const a of [...aliases.keys()].sort()) {
    sortedAliases[a] = aliases.get(a)!;
  }

  const snapshot = `kosha schema ${String(registry.schemaVersion ?? '?')} discovered ${new Date(discoveredAtMs).toISOString()}`;
  return {
    snapshot,
    discoveredAtMs,
    prices,
    aliases: sortedAliases,
    stats: { tier1Count, tier2ConsensusCount, tier3CarriedCount },
  };
}
