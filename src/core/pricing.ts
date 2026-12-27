/**
 * One place every price ratio comes from.
 *
 * inkling compares token counts weighted by price ratios (cached input,
 * cache write and output, each divided by the uncached input price). The
 * compression gate and the savings math must use the same ratios for the same
 * model, so both ask here.
 *
 * Two sources, chosen by `INKLING_PRICES`:
 *  - `legacy` (default): the values inkling has always used. Profile fields
 *    for the savings math; Anthropic's 5-minute-tier ratios (1.25x write,
 *    0.1x read) for the gate, whatever the model. These are NOT the official
 *    per-model prices (Opus 5.5 reads at 0.05x). A model whose only profile
 *    is the OpenAI fallback (DEFAULT_GPT_PROFILE) without being an OpenAI id
 *    is UNPRICED here too: its ratios would be another provider's.
 *  - `kosha`: the build-time table in prices.generated.ts (first-party rows
 *    of a kosha snapshot; `pnpm prices:gen`). An explicit pricing field in
 *    INKLING_GPT_PROFILES still wins. A model with no sane row is UNPRICED:
 *    the gate passes it through untouched, the savings math gives it no
 *    weighted or USD credit, and payback gates refuse rewrites of bytes the
 *    upstream already cached. No profile ratios are substituted.
 *
 * Kosha mode also reads the snapshot's TTL write tiers, long-context bands and
 * dated changes through a {@link PriceContext}: the cache TTL the request
 * writes, its prompt size (cached tokens included) and the time. Bands keep
 * the ratios nearly flat (OpenAI, xAI and Haiku 5.5 double input, read and
 * write together); they matter for absolute dollars. The TTL tier matters for
 * the gate: an Anthropic 1h write costs 2x input, not 1.25x.
 *
 * Workers-safe: no node:, no fs. Reads process.env only behind a typeof guard,
 * like gpt-model-profiles.ts.
 */

import { CACHE_CREATE_RATE, CACHE_READ_RATE } from './baseline.js';
import { readBrandEnv } from './env.js';
import { envPricingOverride, hasOwnPricingProfile, resolveGptProfile } from './gpt-model-profiles.js';
import { FIRST_MISSING_AT, PREVIOUS_PRICES } from './price-history.js';
import { normalizeModelId } from './price-id.js';
import { PRICES, PRICE_ALIASES, PRICE_SNAPSHOT, type PriceRow } from './prices.generated.js';

/** What the request looks like, for picking a TTL tier, a band and a dated
 *  change. Every field is optional; an empty context prices the base row. */
export interface PriceContext {
  /** Offline reports may know which price table the recording proxy used. */
  recordedSource?: PriceSource;
  /** Cache TTL the request writes, in seconds (Anthropic `ttl: "1h"` = 3600). */
  ttlSec?: number;
  /** Prompt tokens, cached included: what a provider compares to a band line. */
  promptTokens?: number;
  /** Epoch ms the request is billed at. Default now. */
  at?: number;
}

/** Price ratios relative to the model's uncached input price. */
export interface PriceRates {
  /** Cached-input (cache read) price ÷ input price. */
  read: number;
  /** Shortest-TTL cache write price ÷ input price. 1 when the provider charges
   *  no write premium (the write bills as ordinary input). */
  write: number;
  /** Output price ÷ input price. */
  output: number;
}

export type PriceSource = 'legacy' | 'env' | 'kosha' | 'unpriced';

export { PRICE_SNAPSHOT };

/** The ratios the Anthropic gate has always priced with: 5-minute write tier,
 *  0.1x read, for every Claude model. */
export const ANTHROPIC_GATE_RATES: Readonly<PriceRates> = Object.freeze({
  read: CACHE_READ_RATE,
  write: CACHE_CREATE_RATE,
  output: 5,
});

/** An explicit local choice wins. Older events without a source retain legacy pricing. */
export function priceMode(ctx?: PriceContext): 'legacy' | 'kosha' {
  const raw = readBrandEnv('PRICES');
  if (raw === undefined) return ctx?.recordedSource === 'kosha' ? 'kosha' : 'legacy';
  return raw.trim().toLowerCase() === 'kosha' ? 'kosha' : 'legacy';
}

export interface RuntimePriceOverlay {
  readonly prices: Readonly<Record<string, PriceRow>>;
  readonly aliases: Readonly<Record<string, string>>;
  readonly snapshot: string;
  readonly discoveredAtMs: number;
  readonly source: string;
  readonly addedModels: number;
  readonly updatedModels: number;
}

let runtimeOverlay: RuntimePriceOverlay | null = null;
const PRICE_KEY_CACHE = new Map<string, string | null>();
let PRICE_KEYS = [...Object.keys(PRICES), ...Object.keys(PREVIOUS_PRICES)];

/** Install or clear a runtime Kosha price overlay (Node daemon Day-0 sync). */
export function setRuntimePriceOverlay(overlay: RuntimePriceOverlay | null): void {
  runtimeOverlay = overlay;
  PRICE_KEY_CACHE.clear();
  if (!overlay) {
    PRICE_KEYS = [...Object.keys(PRICES), ...Object.keys(PREVIOUS_PRICES)];
    return;
  }
  PRICE_KEYS = [...new Set([
    ...Object.keys(PRICES),
    ...Object.keys(PREVIOUS_PRICES),
    ...Object.keys(overlay.prices),
  ])];
}

export function getRuntimePriceOverlay(): RuntimePriceOverlay | null {
  return runtimeOverlay;
}

/** The snapshot row for a model: exact normalised id, then a kosha alias, then
 *  the longest snapshot id that prefixes it at a `-` boundary (a `-codex` or
 *  `-latest` variant prices as its base). Runtime overlay rows take precedence
 *  for newer/newly discovered ids while preserving compiled `chg` steps and
 *  `PREVIOUS_PRICES` for `at < FIRST_MISSING_AT`. */
export function priceRowFor(model: string | null | undefined, at?: number): PriceRow | undefined {
  const id = normalizeModelId(model);
  if (!id) return undefined;
  const ovPrices = runtimeOverlay?.prices;
  const ovAliases = runtimeOverlay?.aliases;
  // Cache the most specific key, not its time-dependent price. A missing
  // Realtime variant must still outrank the cheaper base for -latest.
  let key = PRICE_KEY_CACHE.get(id);
  if (key === undefined) {
    if (
      (ovPrices && Object.hasOwn(ovPrices, id)) ||
      Object.hasOwn(PRICES, id) ||
      Object.hasOwn(PREVIOUS_PRICES, id)
    ) {
      key = id;
    } else if (ovAliases && Object.hasOwn(ovAliases, id)) {
      key = ovAliases[id]!;
    } else if (Object.hasOwn(PRICE_ALIASES, id)) {
      key = PRICE_ALIASES[id]!;
    } else {
      key = null;
      for (const candidate of PRICE_KEYS) {
        if ((!key || candidate.length > key.length) && id.startsWith(candidate + '-')) key = candidate;
      }
    }
    if (PRICE_KEY_CACHE.size < 512) PRICE_KEY_CACHE.set(id, key);
  }
  if (!key) return undefined;
  if (at !== undefined && at < FIRST_MISSING_AT && PREVIOUS_PRICES[key]) return PREVIOUS_PRICES[key];
  const ovRow = ovPrices && Object.hasOwn(ovPrices, key) ? ovPrices[key] : undefined;
  const baseRow = Object.hasOwn(PRICES, key) ? PRICES[key] : undefined;
  if (!ovRow) return baseRow;
  if (!baseRow) return ovRow;
  if (!ovRow.chg && baseRow.chg) return { ...ovRow, chg: baseRow.chg };
  return ovRow;
}

/** The row as billed under `ctx`: due dated changes applied, then the band the
 *  prompt falls in (above `at`, or from `at` when `incl`) replacing the base
 *  rates. A band without its own read or write tiers scales the base ones by
 *  its input ratio. */
export function effectiveRow(row: PriceRow | undefined, ctx: PriceContext = {}): PriceRow | undefined {
  if (!row) return undefined;
  let r: PriceRow = { ...row };
  const at = ctx.at ?? Date.now();
  for (const c of row.chg ?? []) {
    if (c.at > at) continue;
    const { at: _at, ...rates } = c;
    r = { ...r, ...rates };
    // A dated write price supersedes the tier list it was cut from.
    if (rates.cw !== undefined || rates.cw1h !== undefined) delete r.cwt;
  }
  const n = ctx.promptTokens;
  if (typeof n === 'number' && Number.isFinite(n)) {
    let band: NonNullable<PriceRow['bands']>[number] | undefined;
    for (const b of r.bands ?? []) if (n > b.at || (b.incl === true && n >= b.at)) band = b;
    if (band && r.in > 0) {
      const k = band.in / r.in;
      const bandCw1h = band.cwt?.find(([ttl]) => ttl === 3600)?.[1] ?? band.cw1h;
      const bandCw = band.cw ?? band.cwt?.[0]?.[1];
      r = {
        ...r,
        in: band.in,
        out: band.out ?? (r.out !== undefined ? r.out * k : undefined),
        cr: band.cr ?? (r.cr !== undefined ? r.cr * k : undefined),
        cw: bandCw ?? (r.cw !== undefined ? r.cw * k : undefined),
        cw1h: bandCw1h ?? (r.cw1h !== undefined ? r.cw1h * k : undefined),
        cwt: band.cwt ?? r.cwt?.map(([ttl, per]) => [ttl, per * k] as [number, number]),
      };
    }
  }
  return r;
}

/** Write price for a TTL: explicit 3600s tier in `cwt` (e.g. band override) or `cw1h` first when ttlSec === 3600, else the shortest tier that lasts at least `ttlSec`, else `cw`. */
function writePriceFor(row: PriceRow, ttlSec: number | undefined): number | undefined {
  if (ttlSec === 3600) {
    const tier3600 = row.cwt?.find(([ttl]) => ttl === 3600)?.[1];
    if (typeof tier3600 === 'number') return tier3600;
    if (typeof row.cw1h === 'number') return row.cw1h;
    if (row.p === 'anthropic' && row.cwb !== 'as-input' && row.in > 0) return row.in * 2;
  }
  const tiers = row.cwt;
  if (!ttlSec || !tiers || tiers.length === 0) return row.cw;
  const sorted = [...tiers].sort((a, b) => a[0] - b[0]);
  return (sorted.find(([ttl]) => ttl >= ttlSec) ?? sorted[sorted.length - 1]!)[1];
}

/** Ratios from a snapshot row, or undefined when the row can't be trusted for
 *  ratios: no positive input or output, no cache read, a read at or above
 *  input, or a write outside [input, 3x input]. A write of 0 or none means no
 *  write premium (DeepSeek, z.ai, xAI bill the write as ordinary input). */
export function ratesFromRow(row: PriceRow | undefined, ttlSec?: number): PriceRates | undefined {
  if (!row || !(row.in > 0) || !(typeof row.out === 'number' && row.out > 0)) return undefined;
  if (typeof row.cr !== 'number') return undefined;
  const read = row.cr / row.in;
  if (!(read > 0 && read < 1)) return undefined;
  // `as-input`: the write bills as plain input (DeepSeek, xAI, z.ai, Google).
  const cw = writePriceFor(row, ttlSec);
  const write = row.cwb === 'as-input' ? 1
    : typeof cw === 'number' && cw > 0 ? cw / row.in : 1;
  if (!(write >= 1 && write <= 3)) return undefined;
  return { read, write, output: row.out / row.in };
}

function legacyTtlWriteRate(profileWrite: number | undefined, ttlSec: number | undefined): number {
  const baseWrite = profileWrite ?? 1;
  if (ttlSec === undefined) return baseWrite;
  if (ttlSec === 3600 || ttlSec > 300) return 2;
  if (ttlSec > 0) return Math.max(baseWrite, CACHE_CREATE_RATE);
  return baseWrite;
}

function profileRates(model: string | undefined, { ttlSec, at }: PriceContext = {}): PriceRates | null {
  // Never price a model with another provider's formula: an id whose profile
  // is only DEFAULT_GPT_PROFILE's OpenAI fallback has no own-family profile.
  // If it has a verified row in the built-in kosha price table (e.g.
  // gemini-2.5-pro, deepseek-chat), use those published ratios in legacy mode;
  // otherwise it is unpriced.
  if (!hasOwnPricingProfile(model)) {
    return ratesFromRow(effectiveRow(priceRowFor(model, at), { ttlSec, at }), ttlSec) ?? null;
  }
  const profile = resolveGptProfile(model);
  return {
    read: profile.cacheReadRate,
    write: legacyTtlWriteRate(profile.cacheWriteRate, ttlSec),
    output: profile.outputRate,
  };
}

let cachedEnvProfilesRaw = '';
const cachedEnvPricingMap = new Map<string, ReturnType<typeof envPricingOverride>>();

function memoizedEnvPricingOverride(model: string | null | undefined) {
  const raw = readBrandEnv('GPT_PROFILES') || '';
  if (!raw) return undefined;
  if (raw !== cachedEnvProfilesRaw) {
    cachedEnvProfilesRaw = raw;
    cachedEnvPricingMap.clear();
  }
  const key = model ?? '';
  if (cachedEnvPricingMap.has(key)) return cachedEnvPricingMap.get(key);
  const resolved = envPricingOverride(model);
  if (cachedEnvPricingMap.size >= 256) cachedEnvPricingMap.clear();
  cachedEnvPricingMap.set(key, resolved);
  return resolved;
}

/** Kosha-mode ratios with their source; env fields override field by field. */
function koshaRates(model: string | undefined, ctx: PriceContext = {}): { rates: PriceRates; source: PriceSource } | undefined {
  const env = memoizedEnvPricingOverride(model);
  const fromRow = ratesFromRow(effectiveRow(priceRowFor(model, ctx.at), ctx), ctx.ttlSec);
  if (!env) return fromRow ? { rates: fromRow, source: 'kosha' } : undefined;
  const base = fromRow ?? profileRates(model, { at: ctx.at });
  const read = env.cacheReadRate ?? base?.read;
  const write = env.cacheWriteRate ?? base?.write;
  const output = env.outputRate ?? base?.output;
  if (read === undefined || write === undefined || output === undefined) {
    return fromRow ? { rates: fromRow, source: 'kosha' } : undefined;
  }
  return { rates: { read, write, output }, source: 'env' };
}

/** A model's ratios and where they come from, or `priced: false` when no
 *  trustworthy source exists. Unpriced models get no weighted-token or USD
 *  credit, and no cache-invalidating rewrite may be authorized on their behalf. */
export type ResolvedPricing =
  | { readonly priced: true; readonly source: Exclude<PriceSource, 'unpriced'>; readonly rates: PriceRates }
  | { readonly priced: false; readonly source: 'unpriced'; readonly rates: null };

const UNPRICED: ResolvedPricing = Object.freeze({ priced: false, source: 'unpriced', rates: null });

/**
 * Ratios for a model under the active mode:
 *  - kosha: the snapshot row (env fields override), else unpriced.
 *  - legacy: the model's own-family profile ratios, else unpriced.
 * Neither mode substitutes another provider's ratios: an id that only reaches
 * DEFAULT_GPT_PROFILE without being an OpenAI id is unpriced in both.
 */
export function resolvePricing(model: string | undefined, ctx?: PriceContext): ResolvedPricing {
  if (priceMode(ctx) === 'kosha') {
    const k = koshaRates(model, ctx);
    if (!k) return UNPRICED;
    return { priced: true, source: k.source as Exclude<PriceSource, 'unpriced'>, rates: k.rates };
  }
  const rates = profileRates(model, ctx);
  return rates ? { priced: true, source: 'legacy', rates } : UNPRICED;
}

/** Where this model's savings ratios come from under the active mode. */
export function priceSourceFor(model: string | undefined): PriceSource {
  return resolvePricing(model).source;
}

/** True when the model has ratios of its own under the active mode. */
export function isPricedModel(model: string | undefined): boolean {
  return resolvePricing(model).priced;
}

/** Ratios for a model, or null when it is unpriced ({@link resolvePricing}).
 *  Callers decide explicitly what an unknown price means for them: no credit
 *  in accounting, no authorization in a payback gate. */
export function resolvePriceRates(model: string | undefined, ctx?: PriceContext): PriceRates | null {
  return resolvePricing(model, ctx).rates;
}

/** Thrown by {@link requirePriceRates} when accounting reaches an unpriced model. */
export class UnpricedModelError extends Error {
  constructor(readonly model: string | undefined) {
    super(`fiche: no verified price ratios for model ${JSON.stringify(model ?? null)}; ` +
      'weighted accounting must check isPricedModel() first');
    this.name = 'UnpricedModelError';
  }
}

/** Ratios for accounting code whose caller has already checked
 *  {@link isPricedModel}. Throws rather than inventing a number. */
export function requirePriceRates(model: string | undefined, ctx?: PriceContext): PriceRates {
  const rates = resolvePriceRates(model, ctx);
  if (!rates) throw new UnpricedModelError(model);
  return rates;
}

/** Ratios the image/text gate in transform.ts prices with, or null when the
 *  model is unpriced in kosha mode (the gate then passes the text through).
 *  Legacy mode keeps the historical Anthropic ratios for every model. */
export function gateRatesFor(model: string | undefined, ctx?: PriceContext): Readonly<PriceRates> | null {
  if (priceMode(ctx) === 'legacy') return ANTHROPIC_GATE_RATES;
  return koshaRates(model, ctx)?.rates ?? null;
}

/** Cache-read ratio for the Anthropic savings math (baseline.ts). Legacy and
 *  unpriced models keep the historical 0.1x. Writes stay at Anthropic's
 *  published 1.25x (5m) / 2x (1h), which hold for every Claude model. */
export function anthropicReadRate(model: string | undefined, ctx?: PriceContext): number {
  if (priceMode(ctx) === 'legacy') return CACHE_READ_RATE;
  return gateRatesFor(model, ctx)?.read ?? CACHE_READ_RATE;
}

/**
 * 5-minute / base cache-write ratio for Anthropic-wire accounting.
 * Models whose published pricing bills cache writes as plain input (`cwb: 'as-input'`,
 * e.g. DeepSeek) return `1.0`; Claude and unpriced models keep `CACHE_CREATE_RATE` (`1.25`).
 */
export function anthropicWriteRate5m(model: string | undefined, ctx?: PriceContext): number {
  if (priceMode(ctx) === 'kosha') {
    const row = effectiveRow(priceRowFor(model, ctx?.at), ctx);
    if (row?.cwb === 'as-input') return 1;
  }
  return CACHE_CREATE_RATE;
}

/** USD per 1M uncached input tokens for converting saved token-equivalents to
 *  dollars, at the band and date in `ctx`, or undefined when legacy mode or
 *  the model is unpriced. */
export function inputUsdPerMtok(model: string | undefined, ctx?: PriceContext): number | undefined {
  if (priceMode(ctx) === 'legacy' || !koshaRates(model, ctx)) return undefined;
  const row = effectiveRow(priceRowFor(model, ctx?.at), ctx);
  return row && row.in > 0 ? row.in : undefined;
}

/** True for OpenAI GPT/o-series models whose standard prompt cache bills uncached writes at 1.0x. */
export function isAutoCacheOpenAIModel(model: string | null | undefined): boolean {
  if (!model) return false;
  return /^(?:(?:[^/]+\/)?(?:gpt-|o[134](?=[-.0-9]|$)))/i.test(model.trim());
}

/**
 * True for models that use implicit automatic prefix caching with `1.0x` write cost
 * and no explicit `cache_control` breakpoints (OpenAI GPT/o-series and `cwb: 'as-input'`
 * providers such as DeepSeek).
 */
export function isImplicitAutoCacheModel(model: string | null | undefined): boolean {
  if (!model) return false;
  if (isAutoCacheOpenAIModel(model)) return true;
  if (/^(?:[^/]+\/)?deepseek/i.test(model.trim())) return true;
  return priceRowFor(model)?.cwb === 'as-input';
}

export interface CliffSavingsEval {
  readonly crossesCliff: boolean;
  readonly cliffAt: number;
  readonly multiplier: number;
  readonly inputUsdBefore: number;
  readonly inputUsdAfter: number;
  /** Immediate single-turn USD saved assuming the unproxied path stayed warm on the higher tier. */
  readonly netSingleTurnUsd: number;
  /** Input+output band-step savings across the remaining prompt alone. */
  readonly cliffSavedUsd: number;
}

function bandWriteUsdPerMtok(row: PriceRow, ttlSec?: number): number {
  if (row.cwb === 'as-input') return row.in;
  const cw = writePriceFor(row, ttlSec);
  return typeof cw === 'number' && cw > 0 ? cw : row.in;
}

/**
 * Evaluate whether shrinking a prompt from `promptTokensBefore` to
 * `promptTokensAfter` drops the entire request below a long-context pricing
 * cliff (e.g. OpenAI 272K, Gemini/Grok 200K, Haiku 5.5 100K, MiniMax M3 512K),
 * turning an amortized multi-turn trade-off into an immediate turn-1 win.
 *
 * Returns null in legacy mode, on unpriced models, or if no cliff is crossed.
 */
export function evaluateCliffAvoidance(
  model: string | null | undefined,
  args: {
    promptTokensBefore: number;
    promptTokensAfter: number;
    collapsedBaselineTokens?: number;
    collapsedActualTokens?: number;
    downstreamCachedTokens?: number;
    expectedOutputTokens?: number;
    ttlSec?: number;
    at?: number;
  },
): CliffSavingsEval | null {
  if (priceMode() === 'legacy') return null;
  const baseRow = priceRowFor(model, args.at);
  if (!baseRow) return null;
  const { promptTokensBefore: beforeTok, promptTokensAfter: afterTok } = args;
  if (!(beforeTok > afterTok) || afterTok < 0) return null;
  const rowBefore = effectiveRow(baseRow, { promptTokens: beforeTok, at: args.at });
  const rowAfter = effectiveRow(baseRow, { promptTokens: afterTok, at: args.at });
  if (!rowBefore || !rowAfter || !(rowAfter.in > 0) || !(rowBefore.in > rowAfter.in)) return null;
  if (typeof rowBefore.cr !== 'number' || typeof rowAfter.cr !== 'number') return null;

  const baseDated = effectiveRow(baseRow, { at: args.at });
  let cliffAt = 0;
  for (const b of baseDated?.bands ?? []) {
    const inBefore = beforeTok > b.at || (b.incl === true && beforeTok >= b.at);
    const inAfter = afterTok > b.at || (b.incl === true && afterTok >= b.at);
    if (inBefore && !inAfter && b.at > cliffAt) cliffAt = b.at;
  }

  const collapsedBase = Math.max(0, args.collapsedBaselineTokens ?? (beforeTok - afterTok));
  const collapsedActual = Math.max(0, args.collapsedActualTokens ?? Math.max(0, afterTok - (beforeTok - collapsedBase)));
  const downstreamCached = Math.max(0, Math.min(args.downstreamCachedTokens ?? 0, Math.max(0, beforeTok - collapsedBase)));
  const keptPrefix = Math.max(0, beforeTok - collapsedBase - downstreamCached);
  const outTok = Math.max(0, args.expectedOutputTokens ?? 0);

  // Conservative comparison: unproxied path reads 100% of prompt at the upper
  // tier's cache-read rate, while compressed path pays write rate on the
  // newly imaged/emitted section plus any invalidated downstream suffix, and
  // lower-tier cache-read on kept prefix tokens.
  const unproxiedUsd =
    (beforeTok * rowBefore.cr + outTok * (rowBefore.out ?? 0)) / 1e6;
  const writeUsd = bandWriteUsdPerMtok(rowAfter, args.ttlSec);
  const compressedUsd =
    (keptPrefix * rowAfter.cr + (collapsedActual + downstreamCached) * writeUsd + outTok * (rowAfter.out ?? 0)) / 1e6;
  const netSingleTurnUsd = unproxiedUsd - compressedUsd;
  const cliffSavedUsd =
    (keptPrefix * (rowBefore.cr - rowAfter.cr) + outTok * Math.max(0, (rowBefore.out ?? 0) - (rowAfter.out ?? 0))) / 1e6;

  return {
    crossesCliff: true,
    cliffAt,
    multiplier: rowBefore.in / rowAfter.in,
    inputUsdBefore: rowBefore.in,
    inputUsdAfter: rowAfter.in,
    netSingleTurnUsd,
    cliffSavedUsd,
  };
}

/**
 * Exact kosha USD bill for one request's token buckets at its billed prompt band,
 * or undefined in legacy mode or when the model lacks input/output/read rates.
 */
export function estimateBillUsd(
  model: string | null | undefined,
  args: {
    uncachedTokens: number;
    cachedTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    ttlSec?: number;
    promptTokens?: number;
    at?: number;
  },
): number | undefined {
  if (priceMode() === 'legacy') return undefined;
  const base = priceRowFor(model, args.at);
  if (!base || memoizedEnvPricingOverride(model ?? undefined)) return undefined;
  const totalPrompt =
    args.promptTokens ??
    Math.max(0, (args.uncachedTokens || 0) + (args.cachedTokens || 0) + (args.cacheWriteTokens || 0));
  const row = effectiveRow(base, { promptTokens: totalPrompt, at: args.at });
  if (!row || !(row.in > 0)) return undefined;
  const uncached = Math.max(0, args.uncachedTokens || 0);
  const cached = Math.max(0, args.cachedTokens || 0);
  const write = Math.max(0, args.cacheWriteTokens || 0);
  const output = Math.max(0, args.outputTokens || 0);
  const crRate = typeof row.cr === 'number' ? row.cr : row.in;
  const cwRate = bandWriteUsdPerMtok(row, args.ttlSec);
  const outRate = typeof row.out === 'number' ? row.out : 0;
  return (uncached * row.in + cached * crRate + write * cwRate + output * outRate) / 1e6;
}
