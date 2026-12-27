/**
 * Live dashboard for the Node host. Serves the main HTML page and JSON
 * polling endpoints. All "/api/*.json" endpoints recompute from disk on
 * every request — inkling doesn't have a query layer, but a 1.5 MB JSONL
 * streams in well under 100 ms.
 *
 * Legacy live-poll endpoints (left in place, the existing tick() loop uses
 * them):
 *
 *   GET  /, /dashboard               → main HTML page
 *   GET  /proxy-stats                → JSON aggregate over the in-mem ring
 *   GET  /proxy-recent               → JSON ring buffer of recent requests
 *   GET  /proxy-latest-png[?crop=N]  → raw PNG of the latest rendered image
 *
 * Session endpoints (read-only local metrics — no destructive operations):
 *
 *   GET  /api/sessions.json          → grouped sessions (sha8 + project + counts)
 *   GET  /api/stats.json             → full-history aggregate (formerly `inkling stats`)
 *
 * Metric formulas and HTML shell originally ported from the Python reference
 * implementation (deleted after live cache-rate validation hit 98.7% by tokens).
 *
 * Node-only by design. Workers host has no dashboard; use Workers Logs.
 *
 * Memory bound: ring buffer cap 50 events + a parallel ring of the last 50
 * rendered PNGs (images are never persisted to disk, so this ring is the
 * only place to view them). At a typical 75 KB PNG that's ~3-4 MB resident;
 * a process restart starts the image ring empty.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ProxyEvent } from './core/proxy.js';
import type { TrackEvent } from './core/tracker.js';
import { anthropicReadRate, anthropicWriteRate5m, estimateBillUsd, getRuntimePriceOverlay, inputUsdPerMtok, isPricedModel, priceMode, priceSourceFor, PRICE_SNAPSHOT, resolvePricing, type PriceSource } from './core/pricing.js';
import { imagingHealthIssues } from './core/imaging-health.js';
import { observeRsiOutcome, resetRsiState, rsiGovernorSummary } from './core/rsi-governor.js';
import { scheduleRsiSave } from './rsi-store.js';
import { FICHE_VERSION } from './core/version.js';
import { CohortAccumulator, type Cohort, type CohortAccumulatorState } from './core/holdout.js';
import type { BaselineSource } from './core/transform.js';
import { readTurnReport } from './turn-report.js';
import {
  computeActualInputEffWithCacheTier,
  computeBaselineInputEffWithCacheTier,
  deriveBaselineWarmth,
  isUsableAnthropicBaselineProbe,
  observedCacheTtlSec,
  type BaselineWarmthPrev,
} from './core/baseline.js';
import {
  computeOpenAIActualInputEff,
  countsOpenAITextDelta,
  computeOpenAIBaselineRawTokens,
  computeOpenAISessionBaselineInputEff,
  deriveOpenAIBaselineWarmth,
  OPENAI_CACHE_TTL_SEC,
  type OpenAIWarmthPrev,
} from './core/openai-savings.js';
import { renderCacheMaxBytes, renderCacheStats } from './core/render.js';
import {
  aggregateSessions,
  claudeCodeMap,
  filterSessions,
  type AggregateResult,
  type ClaudeCodeSessionRef,
  type ListOptions,
  type SessionsPaths,
} from './sessions.js';
import {
  aggregateEventsFile,
  recordStageLatencyMap,
  summarizeStageLatencies,
  summaryToJson,
} from './stats.js';
// Server-rendered UI (htmx + Alpine, vendored). No client bundle - the
// fragments module renders finished HTML from the same payloads the JSON
// endpoints serve.
import {
  FICHE_ICON_SVG,
  renderPage,
  renderToggleFragment,
  renderModelsFragment,
  renderPluginsFragment,
  renderContextMapFragment,
  renderSessionSummaryFragment,
  renderHeaderFragment,
  renderAnalyticsFragment,
  renderRecentFragment,
  renderLatestFragment,
  renderSessionsFragment,
  renderStatsTableFragment,
  type ContextMapData,
} from './dashboard/fragments.js';
export { FICHE_ICON_SVG };
import { readBrandEnv } from './core/env.js';
import { getCalibratedProfile, listCalibratedProfiles } from './core/calibration.js';
import { getGlobalMmuStore } from './core/context-mmu.js';
import { getGlobalPrefixTape } from './core/prefix-tape.js';
import { readerTier } from './core/reader-tier.js';
import { isTextHygieneActive } from './core/text-hygiene.js';
import { resolveOpticalHistoryPolicy } from './core/transform.js';
import {
  getAllowedModelBases,
  getConfiguredModelBases,
  isFicheSupportedModel,
  isInConfiguredModelBases,
  setAllowedModelBases,
} from './core/applicability.js';
import {
  getEnabledProviders,
  listProviderStatuses,
  normalizeProviderId,
  parseProvidersSpec,
  setEnabledProviders,
  type ProviderId,
} from './core/upstream-hosts.js';
import {
  isThirdPartyPlugin,
  mergeStagePlugins,
  type PluginOverrides,
  type StagePluginDescriptor,
} from './core/stage-plugins.js';
import type {
  DailySavingsPoint,
  HourlySavingsPoint,
  ModelStatsPayload,
  RollupRelayInfo,
  StatsPayload,
  RecentPayload,
  SessionsPayload,
  FullStatsPayload,
  CurrentSessionPayload,
} from './dashboard/types.js';
import {
  DAILY_ROLLUP_ACCOUNTING_VERSION,
  DAILY_ROLLUP_FORMAT,
  type DailyBucket,
  type DailyRollupFile,
  type RollupWarmthSnapshot,
  type SealedDayRecord,
  type SessionTotals,
  type Totals,
  addDailyBucketInPlace,
  addTotalsInPlace,
  currentLocalTimeZone,
  emptyDailyBucket,
  emptyTotals,
  loadDailyRollupFile,
  rollupPathForEventsFile,
  saveDailyRollupFileAtomic,
} from './daily-rollup.js';

const RECENT_CAP = 50;
const DAILY_CHART_DAYS = 14;
const MAX_DAILY_BUCKETS = 3650;
const MAX_MODEL_KEYS = 256;

async function isByteLineBoundary(filePath: string, offset: number): Promise<boolean> {
  if (offset === 0) return true;
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(1);
    const { bytesRead } = await fh.read(buf, 0, 1, offset - 1);
    return bytesRead === 1 && buf[0] === 0x0a;
  } catch {
    return false;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function* readJsonlLinesWithByteOffsets(
  filePath: string,
  startOffset: number,
): AsyncGenerator<{ line: string; offset: number; nextOffset: number }> {
  const stream = fs.createReadStream(
    filePath,
    startOffset > 0 ? { start: startOffset } : undefined,
  );
  let carry = Buffer.alloc(0);
  let baseOffset = startOffset;
  for await (const rawChunk of stream) {
    const chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    const buf = carry.length > 0 ? Buffer.concat([carry, chunkBuf]) : chunkBuf;
    let lineStart = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        const lineEnd = i > lineStart && buf[i - 1] === 0x0d ? i - 1 : i;
        const line = buf.toString('utf8', lineStart, lineEnd);
        yield {
          line,
          offset: baseOffset + lineStart,
          nextOffset: baseOffset + i + 1,
        };
        lineStart = i + 1;
      }
    }
    carry = lineStart < buf.length ? Buffer.from(buf.subarray(lineStart)) : Buffer.alloc(0);
    baseOffset += lineStart;
  }
  if (carry.length > 0) {
    const lineEnd = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
    const line = carry.toString('utf8', 0, lineEnd);
    yield {
      line,
      offset: baseOffset,
      nextOffset: baseOffset + carry.length,
    };
  }
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  const year = String(d.getFullYear()).padStart(4, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** How many rendered PNGs to keep in the in-memory image ring. Matches
 *  RECENT_CAP so every visible recent-requests row can still resolve its
 *  image. Images are never written to disk — this ring is the only store. */
const IMAGE_RING_CAP = 50;

/** One rendered image held in the in-memory ring. `id` is a monotonic
 *  counter (never reused) so a RecentRow can reference its image even after
 *  older entries are evicted; the dashboard pulls it via
 *  /proxy-latest-png?id=${id}. */
interface ImageEntry {
  id: number;
  png: Uint8Array;
  /** Human-readable "WxH · NN KB · N images total" line for the caption. */
  meta: string;
  width: number;
  height: number;
  ts: number;
  /** The source text this PNG was rendered from (shared across all pages of
   *  one render; capped upstream at 64 KiB). Lets the dashboard show the
   *  text → image pair so the operator can see what got converted. */
  sourceText?: string;
}

/** One row in the dashboard's "recent requests" table. Compact on purpose —
 *  this lives in memory and gets serialized on every poll.
 *
 *  The "input" numbers (`actual_input`, `baseline_input`) are input-side
 *  only — input + cache_create×1.25 + cache_read×0.10 — because that's
 *  the slice the proxy can move. `output_tokens` is reported separately so
 *  the operator can see what fraction of the bill is unaffected by
 *  compression (and decide whether the headline % makes sense for their
 *  workload). */
export interface RecentRow {
  ts: number;
  method: string;
  path: string;
  model?: string;
  status: number;
  size_in?: number;
  compressed: boolean;
  cc_added?: number;
  image_count?: number;
  compression_mode?: 'optical' | 'text' | 'none';
  text_hygiene_stages?: string[];
  input_tokens?: number;
  /** From /v1/messages `usage.output_tokens`. Identical with/without
   *  compression — shown so the operator can see why an output-heavy
   *  turn moves the headline less than a cache-create-heavy one. */
  output_tokens?: number;
  cache_create?: number;
  cache_read?: number;
  /** input + cache_create×1.25 + cache_read×0.10, from the upstream usage
   *  block. Missing when the request 4xx'd or wasn't /v1/messages. */
  actual_input?: number;
  /** /v1/messages/count_tokens(originalBody).input_tokens. Missing when the
   *  side-probe failed or the request body wasn't an Anthropic Messages payload. */
  baseline_input?: number;
  /** How much the running "saved" total moved on this request. */
  session_saved_so_far_delta?: number;
  /** Id of the image rendered for this request, if any — resolves against
   *  the image ring via /proxy-latest-png?id=${img_id}. Absent when the
   *  request rendered no image, or once the image has been evicted from the
   *  ring (the id stays on the row but no longer fetches). */
  img_id?: number;
  img_ids?: number[];
}

/** Aggregate over the whole session. Reset on process restart unless
 *  replay() is called to seed from the JSONL file.
 *
 *  The savings numerator is input-only — output is identical with and
 *  without compression, so it cancels. The denominator is the FULL bill
 *  (input + output×5 in input-token-equivalents) so the headline percentage
 *  drops honestly toward zero on output-heavy workloads instead of hiding
 *  the fact that the proxy only moves part of the cost.
 *
 *    Per event (see src/core/baseline.ts for the derivation):
 *      cacheable = baseline_cacheable_tokens || 0     (tokens up to last cache_control)
 *      cold_tail = baseline_tokens − cacheable        (always-cold input on both paths)
 *      warm      = did THIS request read a warm cache? (cache_read > 0)
 *      The text counterfactual is WARMTH-AWARE and grounded in OBSERVED cache
 *      state: inkling images the cached prefix in place (moves the caller's
 *      cache_control marker onto the image), so image and text share cache fate.
 *      cache_read>0 ⇒ a warm cache existed for both paths; cache_read===0 ⇒ cold
 *      for both, so text re-creates its prefix too (no phantom warm read on a
 *      cold turn — that would fabricate a loss out of a real token win):
 *        warm:  baseline_input_eff = reused×0.10 + grown×observed_create_rate + cold_tail×1.0
 *               where reused = min(prevCacheable, cacheable), grown = cacheable − reused
 *        cold:  baseline_input_eff = cacheable×observed_create_rate + cold_tail×1.0
 *      actual_input_eff   = input + cache_create_5m×1.25 + cache_create_1h×2 + cache_read×0.10
 *      output_equiv       = output × 5                (input-token-equivalent at the 5× output rate)
 *      saved              = baseline_input_eff − actual_input_eff
 *      baseline_total     = baseline_input_eff + output_equiv
 *      actual_total       = actual_input_eff + output_equiv
 *
 *    Roll-up:
 *      saved_pct = Σ saved / Σ baseline_total × 100
 *
 *  This is what Anthropic's weekly-limit meter actually counts — input +
 *  output×5 in input-token-equivalents. The dashboard headline matches it
 *  so a "20% saved" number means weekly-limit consumption dropped by 20%,
 *  not "20% off the slice we touched while the other half stayed full." */
/**
 * Per-session aggregate. Same dollar-weighted savings math as the global
 * `Totals` block, but partitioned by `info.firstUserSha8` so the dashboard
 * can show "what's happening RIGHT NOW" instead of stale lifetime numbers.
 * Field names mirror the JSON wire shape served by `serveCurrentSessionJson`.
 */
// SessionTotals, Totals, and emptyTotals live in ./daily-rollup.ts so sealed day records share the exact canonical shape.

/*
 * ─────────────────────────────────────────────────────────────────────────
 *  PROVENANCE — every magic number below should trace to one of these:
 *
 *  [docs-pricing]   docs.anthropic.com/en/docs/about-claude/pricing
 *                   Verified 2026-05-19 via WebFetch. The page lists per-model
 *                   per-million-token rates and the cache-tier multipliers.
 *
 *  [count_tokens]   docs.anthropic.com/en/api/messages-count-tokens
 *                   The dashboard's baseline number comes from a free side
 *                   call to /v1/messages/count_tokens on the PRE-COMPRESSION
 *                   body. No estimation, no α, no regression.
 * ─────────────────────────────────────────────────────────────────────────
 */

/** Output-token rate multiplier (referenced to the input base rate).
 *  Source: [docs-pricing] — Opus 4.7 lists $5/Mtok input and $25/Mtok
 *  output (5×); Sonnet 4.7 lists $3/Mtok input and $15/Mtok output (5×).
 *  Same ratio holds on Haiku 4.5 ($1/$5). */
const OUTPUT_TOKEN_RATE = 5.0;

/** Per-million-token input rate ASSUMED for the headline dollar figure.
 *  Source: https://docs.claude.com/en/docs/about-claude/pricing — Opus 4.7
 *  input is $5/Mtok (same as Opus 4.5 / 4.6; the previous "$2.50" value
 *  here was a regression). Cache-write 5m = $6.25/Mtok (1.25×),
 *  cache-read = $0.50/Mtok (0.10×).
 *
 *  This is exposed on /proxy-stats as `pricing_assumptions.input_per_mtok`
 *  so the operator can see what we assumed and override if they're
 *  running against a non-default deployment (Bedrock/Vertex add a 10%
 *  premium; Sonnet would be $3/Mtok, etc.).
 *
 *  NOTE: Opus 4.7 uses a different tokenizer than 4.5/4.6 (per
 *  docs.claude.com/en/docs/about-claude/pricing), so even at the same
 *  $/Mtok rate, the same string maps to a different token count. The
 *  honest oracle for "tokens in this body" is `count_tokens` against the
 *  actual target model; do not trust hardcoded chars-per-token or
 *  tokens-per-image constants on 4.7 without verifying against the
 *  upstream probe. */
// 2026-06-09: gate is Fable-5-only and Fable 5 bills $10/MTok input,
// so the dashboard dollar figure uses that rate. Output tokens are
// excluded entirely (the proxy can't move them), so this still
// understates the real bill - treat it as "input-side $ saved".
export const ASSUMED_INPUT_USD_PER_MTOK = 10.0;

/** Route per-event accounting by upstream. OpenAI paths use the GPT cost
 *  model (vision-token imaging, automatic 0.1× prefix cache, no count_tokens
 *  probe, 8× output); everything else uses the Anthropic cache-aware baseline.
 *  Anthropic paths are `/v1/messages[/count_tokens]`; neither word appears. */
function isOpenAIEvent(
  path: string | undefined,
  accountingProvider?: 'anthropic' | 'openai' | 'google',
): boolean {
  if (accountingProvider) return accountingProvider === 'openai';
  if (!path) return false;
  return path.includes('responses') || path.includes('chat/completions');
}

function isGoogleEvent(
  path: string | undefined,
  accountingProvider?: 'anthropic' | 'openai' | 'google',
): boolean {
  if (accountingProvider) return accountingProvider === 'google';
  if (!path) return false;
  if (isOpenAIEvent(path, undefined)) return false;
  return path.includes('google-ai-studio') || path.toLowerCase().includes('generatecontent');
}

function googleEff(args: {
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  compressed: boolean;
  baselineTokens: number;
  baselineProbeStatus: string | undefined;
  imageTokens: number;
  baselineImagedTokens: number;
  nativeInjectedTokens: number;
  textHygieneSavedTokens?: number;
  hydrationTokens?: number;
  warmth?: { warm: boolean; selfBusted: boolean; prevPrefixTokens: number };
}): {
  haveUsage: boolean;
  haveBaseline: boolean;
  creditSaving: boolean;
  creditRawSaving: boolean;
  priced: boolean;
  priceSource: PriceSource;
  actualInputEff: number;
  baselineInputEff: number;
  outputEquiv: number;
  rawBaseline: number;
  warmForRow: boolean;
} {
  const { inputTokens: inp, outputTokens: out, compressed } = args;
  const haveUsage = inp > 0 || out > 0;
  const measuredBaseline = args.baselineProbeStatus === 'ok' && args.baselineTokens > 0
    ? args.baselineTokens
    : 0;
  const hygieneTok = Math.max(0, args.textHygieneSavedTokens ?? 0);
  const hydTok = Math.max(0, args.hydrationTokens ?? 0);
  const estimatedBaseline = compressed
    && ((args.imageTokens > 0 && args.baselineImagedTokens > 0) || hygieneTok > 0 || hydTok > 0)
    ? Math.max(0, inp - args.imageTokens - args.nativeInjectedTokens - hydTok + args.baselineImagedTokens + hygieneTok)
    : 0;
  const baseline = measuredBaseline || estimatedBaseline;
  const haveBaseline = baseline > 0;
  const creditRawSaving = haveBaseline && haveUsage && compressed;
  const cached = Math.min(inp, Math.max(0, args.cachedTokens ?? 0));
  const pricing = resolvePricing(args.model, { promptTokens: inp });
  if (!pricing.priced) {
    // Unpriced models (e.g. gemini-4-neon-high) keep raw token counts but receive
    // zero weighted-token or USD savings credit (E2).
    return {
      haveUsage,
      haveBaseline,
      creditSaving: false,
      creditRawSaving,
      priced: false,
      priceSource: pricing.source,
      actualInputEff: 0,
      baselineInputEff: 0,
      outputEquiv: 0,
      rawBaseline: creditRawSaving ? baseline : inp,
      warmForRow: cached > 0 || Boolean(args.warmth?.warm),
    };
  }
  const creditSaving = creditRawSaving;
  if (priceMode() === 'kosha') {
    const rates = pricing.rates;
    const actualInputEff = haveUsage ? (inp - cached) + cached * rates.read : 0;
    let baselineInputEff = actualInputEff;
    if (creditSaving) {
      if (args.warmth?.selfBusted) {
        const reused = Math.min(baseline, args.warmth.prevPrefixTokens);
        baselineInputEff = reused * rates.read + (baseline - reused) * 1.0;
      } else {
        const delta = baseline - inp;
        baselineInputEff = actualInputEff + delta * (cached > 0 ? rates.read : 1);
      }
    }
    const outputEquiv = haveUsage ? out * rates.output : 0;
    return {
      haveUsage,
      haveBaseline,
      creditSaving,
      creditRawSaving,
      priced: true,
      priceSource: pricing.source,
      actualInputEff,
      baselineInputEff,
      outputEquiv,
      rawBaseline: creditRawSaving ? baseline : inp,
      warmForRow: cached > 0 || Boolean(args.warmth?.warm),
    };
  }
  let baselineInputEff = creditSaving ? baseline : inp;
  if (creditSaving && args.warmth?.selfBusted) {
    const rates = pricing.rates;
    const reused = Math.min(baseline, args.warmth.prevPrefixTokens);
    baselineInputEff = reused * rates.read + (baseline - reused) * 1.0;
  }
  return {
    haveUsage,
    haveBaseline,
    creditSaving,
    creditRawSaving,
    priced: true,
    priceSource: pricing.source,
    actualInputEff: inp,
    baselineInputEff,
    outputEquiv: out,
    rawBaseline: creditRawSaving ? baseline : inp,
    warmForRow: cached > 0 || Boolean(args.warmth?.warm),
  };
}

function gptEff(args: {
  model: string | undefined;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  imageTokens: number;
  baselineImagedTokens: number;
  nativeInjectedTokens: number;
  textHygieneSavedTokens?: number;
  hydrationTokens?: number;
  warmth?: { warm: boolean; selfBusted: boolean; prevPrefixTokens: number };
  compressed: boolean;
}): {
  haveUsage: boolean;
  haveBaseline: boolean;
  creditSaving: boolean;
  creditRawSaving: boolean;
  priced: boolean;
  priceSource: PriceSource;
  actualInputEff: number;
  baselineInputEff: number;
  outputEquiv: number;
  rawActual: number;
  rawBaseline: number;
} {
  const { model, inputTokens: inp, outputTokens: out, cachedTokens: cached } = args;
  const imageTokens = args.compressed ? args.imageTokens : 0;
  const baselineImagedTokens = args.compressed ? args.baselineImagedTokens : 0;
  const nativeInjectedTokens = args.compressed ? args.nativeInjectedTokens : 0;
  const hygieneTok = Math.max(0, args.textHygieneSavedTokens ?? 0);
  const hydTok = Math.max(0, args.hydrationTokens ?? 0);
  const haveUsage = inp > 0 || out > 0;
  const haveBaseline = baselineImagedTokens > 0 || hygieneTok > 0 || hydTok > 0;
  const creditRawSaving = haveBaseline && haveUsage;
  const rawActual = inp;
  const rawBaseline = computeOpenAIBaselineRawTokens(
    inp, imageTokens, baselineImagedTokens, nativeInjectedTokens, hygieneTok, hydTok,
  );
  const pricing = resolvePricing(model, { promptTokens: inp });
  if (!pricing.priced) {
    return {
      haveUsage,
      haveBaseline,
      creditSaving: false,
      creditRawSaving,
      priced: false,
      priceSource: pricing.source,
      actualInputEff: 0,
      baselineInputEff: 0,
      outputEquiv: 0,
      rawActual,
      rawBaseline,
    };
  }
  const actualInputEff = haveUsage ? computeOpenAIActualInputEff(inp, cached, model, args.cacheWriteTokens) : 0;
  const creditSaving = creditRawSaving;
  const baselineInputEff = creditSaving
    ? computeOpenAISessionBaselineInputEff({
        inputTokens: inp,
        cachedTokens: cached,
        imageTokens,
        baselineImagedTokens,
        nativeInjectedTokens,
        textHygieneSavedTokens: hygieneTok,
        hydrationTokens: hydTok,
        cacheWriteTokens: args.cacheWriteTokens,
        model,
        warmth: args.warmth,
      })
    : actualInputEff;
  const outputEquiv = haveUsage ? out * pricing.rates.output : 0;
  return {
    haveUsage,
    haveBaseline,
    creditSaving,
    creditRawSaving,
    priced: true,
    priceSource: pricing.source,
    actualInputEff,
    baselineInputEff,
    outputEquiv,
    rawActual,
    rawBaseline,
  };
}

function defaultDashboardVersion(): string {
  return FICHE_VERSION;
}

export interface DashboardHooks {
  readonly version?: string;
  readonly host?: string;
  readonly listPlugins?: () => StagePluginDescriptor[];
  readonly setPluginEnabled?: (
    id: string,
    enabled: boolean,
  ) => { plugin: StagePluginDescriptor; plugins: StagePluginDescriptor[] } | null;
  readonly setThirdPartyPluginsEnabled?: (
    enabled: boolean,
  ) => { updatedCount: number; enabled: boolean; plugins: StagePluginDescriptor[] };
  readonly onProvidersPersist?: (providers: readonly ProviderId[]) => void;
  readonly onShutdown?: () => void;
  readonly getActiveRequests?: () => number;
  readonly controlToken?: string;
  readonly verifyControlToken?: (token: string | undefined) => boolean;
}

export type DashboardOptions = DashboardHooks;

export class DashboardState {
  private recent: RecentRow[] = [];
  /** Per-session dollar-weighted totals, keyed by `info.firstUserSha8`. The
   *  dashboard surfaces ONLY the most-recently-active session via the
   *  `serveCurrentSessionJson` endpoint — older sessions linger in the Map
   *  so a tab refresh during a brief lull still finds the previous session,
   *  but get evicted at `SESSION_CAP` to bound memory in long-running hosts. */
  private sessions: Map<string, SessionTotals> = new Map();
  /** sha8 of the most-recently-active session id. null when no events have
   *  ever carried a `firstUserSha8` (e.g. a cold start with only passthrough
   *  hits that the upstream probe never tagged). */
  private currentSessionId: string | null = null;
  /** Per-session prior row for the cache-aware TEXT baseline. A fresh
   *  same-prefix prior makes the text path warm (see deriveBaselineWarmth) and
   *  sizes its reused vs grown prefix tokens. Reconstructed identically in
   *  replay() from persisted timestamps, so live and restored numbers agree.
   *  Capped with sessions. */
  private baselineWarmth: Map<string, BaselineWarmthPrev & { observedCachedTokens?: number }> = new Map();
  private openaiWarmth: Map<string, OpenAIWarmthPrev> = new Map();
  private googleWarmth: Map<string, OpenAIWarmthPrev> = new Map();
  /** Default max age of a prior row that can still make the text path warm.
   *  A prior that wrote 1h-tier tokens carries its own 3600 s window instead. */
  private static readonly CACHE_TTL_SEC = 300;
  /** Hard cap on `sessions` Map entries. Keeps memory bounded in
   *  long-running deployments. 50 sessions × ~13 numeric fields each is
   *  comfortably under a MB even with fat bucket/passthrough histograms. */
  private static readonly SESSION_CAP = 50;
  private readonly startedAt = Date.now() / 1000;
  /** Lifetime accounting partitioned by exact model id. The dashboard sums
   * only currently enabled model families, so toggling a model updates the
   * overall numbers without discarding its history. */
  private readonly totalsByModel = new Map<string, Totals>();
  private otherHasSupportedModel = false;
  /** Daily accounting partitioned by local YYYY-MM-DD and exact model id.
   *  Capped to MAX_DAILY_BUCKETS days in memory. */
  private readonly dailyByDateModel = new Map<string, Map<string, DailyBucket>>();
  private readonly dailyOtherSupported = new Map<string, boolean>();
  private readonly baselineSources = new Map<string, number>();
  private readonly cohortComparison = new CohortAccumulator();
  private readonly stageLatencies = new Map<string, { values: number[]; seen: number }>();
  private budgetExceededEvents = 0;
  /** Immutable past-day rollup relay state: completed days freeze once and never recalculate. */
  private activeDateKey = localDateKey(Date.now());
  private readonly sealedDays = new Map<string, SealedDayRecord>();
  private liveDayTotalsByModel = new Map<string, Totals>();
  private liveDayOtherSupported = false;
  private liveDayBaselineSources = new Map<string, number>();
  private liveDayBudgetExceeded = 0;
  private hourlyTodayByModel: Array<Map<string, DailyBucket>> = Array.from(
    { length: 24 },
    () => new Map<string, DailyBucket>(),
  );
  private hourlyTodayOtherSupported: boolean[] = Array.from({ length: 24 }, () => false);
  private rollupFilePath: string | null = null;
  private eventsFileInode: number | null = null;
  private eventsSizeAtSeal = 0;
  private todayByteOffset = 0;
  private rollupCacheHit = false;
  private rollupLastSealedDate: string | null = null;
  private preservedPreRotationDays = 0;
  private rollupWriteChain: Promise<void> = Promise.resolve();
  private sealedRecentTail: RecentRow[] | undefined = undefined;
  private sealedWarmth: RollupWarmthSnapshot | undefined = undefined;
  private sealedCohort: CohortAccumulatorState | undefined = undefined;
  private sealedSessions: Array<[string, SessionTotals]> | undefined = undefined;
  private sealedCurrentSessionId: string | null | undefined = undefined;
  private sealedStageLatencies: Record<string, { values: number[]; seen: number }> | undefined = undefined;
  private apiStatsCache: { sig: string; body: Record<string, unknown> } | null = null;
  private apiStatsInFlight: { sig: string; promise: Promise<Record<string, unknown> | null> } | null = null;
  private apiSessionsCache: { sig: string; result: AggregateResult } | null = null;
  private apiSessionsInFlight: { sig: string; promise: Promise<AggregateResult> } | null = null;
  /** Bounded ring of the most recently rendered images (last IMAGE_RING_CAP).
   *  Each request that rendered an image pushes one entry; the matching
   *  RecentRow carries `img_id` so the dashboard can pull any image still in
   *  the ring via /proxy-latest-png?id=N. In-memory only — images are never
   *  persisted, so a restart starts this empty. */
  private images: ImageEntry[] = [];
  /** Monotonic image id source. Never reset, never reused — an evicted id
   *  stays dangling on its RecentRow rather than pointing at a new image. */
  private nextImageId = 1;
  /** Runtime kill switch for compression. When false, the proxy forwards
   *  /v1/messages unchanged to upstream — pure passthrough, no images,
   *  no transforms. Controlled by the dashboard "passthrough" toggle so
   *  the operator can toggle the proxy's transform instantly.
   *
   *  Defaults to TRUE since 2026-06-09: scope is Fable 5 only, which reads
   *  renders at 100/100 (no Opus read tax) with the same image billing, and
   *  the live proxy record measured ~68% real input-token savings on dense
   *  traffic — the old off-default rationale ("cache-illusory savings")
   *  cited the superseded dead verdict. Grok stays opt-in until quality
   *  matches Fable. Verbatim recall is still lossy; the dashboard toggle
   *  remains the kill switch. See FINDINGS.md. */
  private compressionEnabled = true;
  /** Recent requests' transform breakdowns, for the Context Map panel + its
   *  history selector. In-memory ring, newest last. */
  private contextHistory: ContextMapData[] = [];
  setCompressionEnabled(on: boolean): void {
    this.compressionEnabled = on;
  }
  getCompressionEnabled(): boolean {
    return this.compressionEnabled;
  }
  /** Resolved disk paths for the events.jsonl + 4xx-bodies sidecar dir. The
   *  new sessions / cleanup endpoints need this; legacy callers that don't
   *  pass `paths` opt out of those endpoints by returning 503. */
  private readonly paths: SessionsPaths | undefined;

  /** Test hook: when set, /api/sessions.json and /api/sessions/${id}.json
   *  call this instead of `claudeCodeMap()` with the real `~/.claude/projects/`
   *  path. Lets unit tests run in tens of ms instead of scanning hundreds of
   *  the developer's actual Claude Code session files. */
  private readonly ccMapFn: () => Promise<Map<string, ClaudeCodeSessionRef>>;

  /** Host-provided persistence hook for the runtime model scope. The core
   *  override stays in-memory (Edge-safe); a Node host passes a saver that
   *  writes the `models` key of the config file so chip toggles survive a
   *  restart. Best-effort: failures are the hook's problem, never the API's. */
  private readonly persistModelBases: ((bases: readonly string[]) => void) | undefined;
  private readonly hooks: DashboardHooks;
  private pluginOverrides: PluginOverrides = {};

  constructor(
    paths?: SessionsPaths,
    ccMapFn?: () => Promise<Map<string, ClaudeCodeSessionRef>>,
    persistModelBases?: (bases: readonly string[]) => void,
    hooks: DashboardHooks = {},
  ) {
    this.paths = paths;
    this.ccMapFn = ccMapFn ?? (() => claudeCodeMap());
    this.persistModelBases = persistModelBases;
    this.hooks = hooks;
  }

  private lruGet<V>(map: Map<string, V>, key: string): V | undefined {
    const val = map.get(key);
    if (val !== undefined) {
      map.delete(key);
      map.set(key, val);
    }
    return val;
  }

  private lruSet<V>(map: Map<string, V>, key: string, val: V, cap: number): void {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > cap) {
      const firstKey = map.keys().next().value;
      if (firstKey === undefined) break;
      map.delete(firstKey);
    }
  }

  private isModelIncludedInStats(
    model: string,
    textHygieneSavedTokens: number,
    otherSupported = false,
  ): boolean {
    return (
      isInConfiguredModelBases(model) ||
      isFicheSupportedModel(model) ||
      textHygieneSavedTokens > 0 ||
      (model === 'other' && otherSupported)
    );
  }

  private totalsForModel(model: string | undefined): Totals {
    const res = this.totalsForModelInMap(this.totalsByModel, model, this.otherHasSupportedModel);
    this.otherHasSupportedModel = res.otherSupported;
    return res.totals;
  }

  private totalsForModelInMap(
    map: Map<string, Totals>,
    model: string | undefined,
    otherSupported: boolean,
  ): { totals: Totals; otherSupported: boolean } {
    const rawKey = model ?? '';
    let key = rawKey;
    let nextOther = otherSupported;
    if (
      !map.has(rawKey) &&
      (map.size >= MAX_MODEL_KEYS ||
        (map.size === MAX_MODEL_KEYS - 1 && !map.has('other')))
    ) {
      key = 'other';
      if (isInConfiguredModelBases(rawKey) || isFicheSupportedModel(rawKey)) {
        nextOther = true;
      }
    }
    let totals = map.get(key);
    if (!totals) {
      totals = emptyTotals(this.startedAt);
      map.set(key, totals);
    }
    return { totals, otherSupported: nextOther };
  }

  private enabledTotals(): Totals {
    const combined = emptyTotals(this.startedAt);
    for (const [model, totals] of this.totalsByModel) {
      if (!this.isModelIncludedInStats(model, totals.textHygieneSavedTokens, this.otherHasSupportedModel)) continue;
      addTotalsInPlace(combined, totals);
    }
    return combined;
  }

  private hourlyBucketFor(hour: number, model: string | undefined): DailyBucket {
    const safeHour = Math.min(23, Math.max(0, hour));
    const byModel = this.hourlyTodayByModel[safeHour]!;
    const rawKey = model ?? '';
    let modelKey = rawKey;
    if (
      !byModel.has(rawKey) &&
      (byModel.size >= MAX_MODEL_KEYS ||
        (byModel.size === MAX_MODEL_KEYS - 1 && !byModel.has('other')))
    ) {
      modelKey = 'other';
      if (isInConfiguredModelBases(rawKey) || isFicheSupportedModel(rawKey)) {
        this.hourlyTodayOtherSupported[safeHour] = true;
      }
    }
    let bucket = byModel.get(modelKey);
    if (!bucket) {
      bucket = emptyDailyBucket();
      byModel.set(modelKey, bucket);
    }
    return bucket;
  }

  private buildSealedDayRecord(
    dateKey: string,
    byModelMap: Map<string, DailyBucket> | undefined,
    dayOtherSupported: boolean,
    modelTotalsMap: Map<string, Totals>,
    totalsOtherSupported: boolean,
    baselineSources: Map<string, number>,
    budgetExceededEvents: number,
  ): SealedDayRecord {
    const byModel: Record<string, DailyBucket> = {};
    if (byModelMap) {
      for (const [m, b] of byModelMap) {
        byModel[m] = { ...b };
      }
    }
    const modelTotals: Record<string, Totals> = {};
    for (const [m, t] of modelTotalsMap) {
      modelTotals[m] = { ...t };
    }
    return {
      date: dateKey,
      sealedAtMs: Date.now(),
      otherSupported: dayOtherSupported,
      totalsOtherSupported,
      byModel,
      modelTotals,
      baselineSources: Object.fromEntries(baselineSources),
      budgetExceededEvents,
    };
  }

  private captureSealBoundarySnapshots(): void {
    this.sealedRecentTail = this.recent.slice(-RECENT_CAP).map((r) => ({ ...r }));
    this.sealedWarmth = {
      baseline: [...this.baselineWarmth.entries()].map(([k, v]) => [k, { ...v }]),
      openai: [...this.openaiWarmth.entries()].map(([k, v]) => [k, { ...v }]),
      google: [...this.googleWarmth.entries()].map(([k, v]) => [k, { ...v }]),
    };
    this.sealedCohort = this.cohortComparison.exportState();
    this.sealedSessions = [...this.sessions.entries()].map(([k, v]) => [k, { ...v }]);
    this.sealedCurrentSessionId = this.currentSessionId;
    const stageLatencies: Record<string, { values: number[]; seen: number }> = {};
    for (const [k, b] of this.stageLatencies) {
      if (b.values.length > 0 || b.seen > 0) {
        stageLatencies[k] = { values: [...b.values], seen: b.seen };
      }
    }
    this.sealedStageLatencies = Object.keys(stageLatencies).length > 0 ? stageLatencies : undefined;
  }

  private buildRollupSnapshot(): DailyRollupFile {
    const days: Record<string, SealedDayRecord> = {};
    let lastSealedDate: string | null = null;
    for (const [dateKey, rec] of [...this.sealedDays.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      days[dateKey] = rec;
      lastSealedDate = dateKey;
    }
    this.rollupLastSealedDate = lastSealedDate;
    return {
      format: DAILY_ROLLUP_FORMAT,
      accountingVersion: DAILY_ROLLUP_ACCOUNTING_VERSION,
      priceMode: priceMode(),
      timeZone: currentLocalTimeZone(),
      lastSealedDate,
      eventsInode: this.eventsFileInode,
      eventsSizeAtSeal: this.eventsSizeAtSeal,
      todayByteOffset: this.todayByteOffset,
      ...(this.preservedPreRotationDays > 0
        ? { preservedPreRotationDays: this.preservedPreRotationDays }
        : {}),
      days,
      ...(this.sealedRecentTail ? { recentTail: this.sealedRecentTail } : {}),
      ...(this.sealedWarmth ? { warmth: this.sealedWarmth } : {}),
      ...(this.sealedCohort ? { cohort: this.sealedCohort } : {}),
      ...(this.sealedCurrentSessionId !== undefined ? { currentSessionId: this.sealedCurrentSessionId } : {}),
      ...(this.sealedSessions ? { sessions: this.sealedSessions } : {}),
      ...(this.sealedStageLatencies ? { stageLatencies: this.sealedStageLatencies } : {}),
    };
  }

  private persistRollupsAsync(): void {
    const targetPath = this.rollupFilePath;
    if (!targetPath || this.sealedDays.size === 0) return;
    const snapshot = this.buildRollupSnapshot();
    this.rollupWriteChain = this.rollupWriteChain
      .then(() => saveDailyRollupFileAtomic(targetPath, snapshot))
      .catch(() => undefined);
  }

  private maybeRolloverDay(targetDateKey: string, persist = true): void {
    if (!targetDateKey || targetDateKey <= this.activeDateKey) return;
    const prevDate = this.activeDateKey;
    const prevDaily = this.dailyByDateModel.get(prevDate);
    let sealedPrev = false;
    if ((prevDaily && prevDaily.size > 0) || this.liveDayTotalsByModel.size > 0) {
      const sealed = this.buildSealedDayRecord(
        prevDate,
        prevDaily,
        this.dailyOtherSupported.get(prevDate) === true,
        this.liveDayTotalsByModel,
        this.liveDayOtherSupported,
        this.liveDayBaselineSources,
        this.liveDayBudgetExceeded,
      );
      this.sealedDays.set(prevDate, sealed);
      this.rollupLastSealedDate = prevDate;
      sealedPrev = true;
    }
    this.captureSealBoundarySnapshots();
    this.activeDateKey = targetDateKey;
    this.liveDayTotalsByModel = new Map<string, Totals>();
    this.liveDayOtherSupported = false;
    this.liveDayBaselineSources = new Map<string, number>();
    this.liveDayBudgetExceeded = 0;
    this.hourlyTodayByModel = Array.from({ length: 24 }, () => new Map<string, DailyBucket>());
    this.hourlyTodayOtherSupported = Array.from({ length: 24 }, () => false);
    let offsetAdvanced = false;
    if (this.paths?.eventsFile) {
      try {
        const st = fs.statSync(this.paths.eventsFile);
        const inodeChanged = st.ino !== this.eventsFileInode;
        this.eventsFileInode = st.ino;
        this.eventsSizeAtSeal = st.size;
        if ((inodeChanged || st.size > this.todayByteOffset) && st.size !== this.todayByteOffset) {
          this.todayByteOffset = st.size;
          offsetAdvanced = true;
        }
      } catch {
        // Ignore stat failures on uncreated or ephemeral test logs.
      }
    }
    if (persist && (sealedPrev || offsetAdvanced)) {
      this.persistRollupsAsync();
    }
  }

  private hydrateSealedRollups(
    rollup: DailyRollupFile,
    beforeDateKey: string,
    options?: { daysOnly?: boolean },
  ): void {
    const sortedEntries = Object.entries(rollup.days)
      .filter(([dateKey]) => dateKey < beforeDateKey)
      .sort((a, b) => a[0].localeCompare(b[0]));
    const trimmedEntries =
      sortedEntries.length > MAX_DAILY_BUCKETS
        ? sortedEntries.slice(-MAX_DAILY_BUCKETS)
        : sortedEntries;
    for (const [dateKey, rec] of trimmedEntries) {
      this.sealedDays.set(dateKey, rec);
      this.rollupLastSealedDate =
        this.rollupLastSealedDate === null || dateKey > this.rollupLastSealedDate
          ? dateKey
          : this.rollupLastSealedDate;
      const byModel = new Map<string, DailyBucket>();
      for (const [model, b] of Object.entries(rec.byModel)) {
        byModel.set(model, { ...b });
      }
      this.dailyByDateModel.set(dateKey, byModel);
      if (rec.otherSupported) {
        this.dailyOtherSupported.set(dateKey, true);
      }
      for (const [model, t] of Object.entries(rec.modelTotals)) {
        const res = this.totalsForModelInMap(
          this.totalsByModel,
          model,
          this.otherHasSupportedModel || rec.totalsOtherSupported,
        );
        this.otherHasSupportedModel = res.otherSupported;
        addTotalsInPlace(res.totals, t);
      }
      for (const [bsKey, bsCount] of Object.entries(rec.baselineSources)) {
        this.baselineSources.set(bsKey, (this.baselineSources.get(bsKey) ?? 0) + bsCount);
      }
      this.budgetExceededEvents += rec.budgetExceededEvents;
    }
    if (options?.daysOnly) return;
    if (rollup.warmth) {
      for (const [k, v] of rollup.warmth.baseline) {
        this.lruSet(this.baselineWarmth, k, { ...v }, DashboardState.SESSION_CAP);
      }
      for (const [k, v] of rollup.warmth.openai) {
        this.lruSet(this.openaiWarmth, k, { ...v }, DashboardState.SESSION_CAP);
      }
      for (const [k, v] of rollup.warmth.google) {
        this.lruSet(this.googleWarmth, k, { ...v }, DashboardState.SESSION_CAP);
      }
    }
    if (rollup.cohort) {
      this.cohortComparison.hydrateState(rollup.cohort);
    }
    if (Array.isArray(rollup.sessions)) {
      for (const [k, v] of rollup.sessions) {
        this.lruSet(this.sessions, k, { ...v }, DashboardState.SESSION_CAP);
      }
    }
    if (rollup.currentSessionId !== undefined) {
      this.currentSessionId = rollup.currentSessionId ?? null;
    }
    if (rollup.stageLatencies) {
      for (const [k, b] of Object.entries(rollup.stageLatencies)) {
        this.stageLatencies.set(k, { values: [...b.values], seen: b.seen });
      }
    }
    this.sealedWarmth = rollup.warmth
      ? {
          baseline: rollup.warmth.baseline.map(([k, v]) => [k, { ...v }]),
          openai: rollup.warmth.openai.map(([k, v]) => [k, { ...v }]),
          google: rollup.warmth.google.map(([k, v]) => [k, { ...v }]),
        }
      : undefined;
    this.sealedCohort = rollup.cohort;
    this.sealedSessions = rollup.sessions?.map(([k, v]) => [k, { ...v }]);
    this.sealedCurrentSessionId = rollup.currentSessionId;
    this.sealedStageLatencies = rollup.stageLatencies
      ? Object.fromEntries(
          Object.entries(rollup.stageLatencies).map(([k, b]) => [
            k,
            { values: [...b.values], seen: b.seen },
          ]),
        )
      : undefined;
  }

  private dailyBucketFor(dateKey: string, model: string | undefined): DailyBucket {
    let byModel = this.dailyByDateModel.get(dateKey);
    if (!byModel) {
      byModel = new Map<string, DailyBucket>();
      this.dailyByDateModel.set(dateKey, byModel);
      if (this.dailyByDateModel.size > MAX_DAILY_BUCKETS) {
        let oldestKey: string | undefined;
        for (const k of this.dailyByDateModel.keys()) {
          if (oldestKey === undefined || k < oldestKey) oldestKey = k;
        }
        if (oldestKey !== undefined) {
          this.dailyByDateModel.delete(oldestKey);
          this.dailyOtherSupported.delete(oldestKey);
        }
      }
    }
    const rawKey = model ?? '';
    let modelKey = rawKey;
    if (
      !byModel.has(rawKey) &&
      (byModel.size >= MAX_MODEL_KEYS ||
        (byModel.size === MAX_MODEL_KEYS - 1 && !byModel.has('other')))
    ) {
      modelKey = 'other';
      if (isInConfiguredModelBases(rawKey) || isFicheSupportedModel(rawKey)) {
        this.dailyOtherSupported.set(dateKey, true);
      }
    }
    let bucket = byModel.get(modelKey);
    if (!bucket) {
      bucket = emptyDailyBucket();
      byModel.set(modelKey, bucket);
    }
    return bucket;
  }

  private classifyCompressionMode(
    compressed: boolean,
    imageCount: number,
    hygieneTok: number,
    hygieneStages?: readonly string[],
    reason?: string,
  ): {
    opticalCompressed: boolean;
    textOnlyCompressed: boolean;
    compressionMode: 'optical' | 'text' | 'none';
  } {
    const textOnlyCompressed =
      compressed &&
      imageCount === 0 &&
      (hygieneTok > 0 || (hygieneStages?.length ?? 0) > 0 || reason === 'text_hygiene');
    const opticalCompressed = compressed && !textOnlyCompressed;
    const compressionMode: 'optical' | 'text' | 'none' = opticalCompressed
      ? 'optical'
      : textOnlyCompressed
        ? 'text'
        : 'none';
    return { opticalCompressed, textOnlyCompressed, compressionMode };
  }

  private recordAccumulators(args: {
    model: string | undefined;
    eventMs: number;
    compressed: boolean;
    opticalCompressed: boolean;
    textOnlyCompressed: boolean;
    haveUsage: boolean;
    creditSaving: boolean;
    creditRawSaving: boolean;
    priced: boolean;
    dollarEligible: boolean;
    actualInputEff: number;
    baselineInputEff: number;
    outputEquiv: number;
    rawActual: number;
    rawBaseline: number;
    inp: number;
    out: number;
    cc: number;
    cr: number;
    cc1h: number;
    cachedTok: number;
    writeTok: number;
    googleOrGpt: boolean;
    sid: string | undefined;
    hygieneTok: number;
    hygieneChars: number;
    hydrationTok: number;
    baselineSource?: BaselineSource;
    cliffAvoided: boolean;
    cliffUsd: number;
    cohort?: Cohort;
    sessionKey?: string;
    statusOk?: boolean;
    rawInputTokens?: number;
    rawCacheReadTokens?: number;
    prefixAttribution?: string;
    stageMs?: Record<string, number>;
    budgetExceeded?: boolean;
    transformMs?: number;
    measurement?: {
      textChars: number;
      thinkingChars: number;
      toolUseChars: number;
      redactedBlockCount: number;
    };
    replayDayCollector?: Map<
      string,
      {
        modelTotals: Map<string, Totals>;
        otherSupported: boolean;
        baselineSources: Map<string, number>;
        budgetExceededEvents: number;
      }
    >;
    liveDateKey?: string;
  }): void {
    const {
      model,
      eventMs,
      compressed,
      opticalCompressed,
      textOnlyCompressed,
      haveUsage,
      creditSaving,
      creditRawSaving,
      priced,
      dollarEligible,
      actualInputEff,
      baselineInputEff,
      outputEquiv,
      rawActual,
      rawBaseline,
      inp,
      out,
      cc,
      cr,
      cc1h,
      cachedTok,
      writeTok,
      googleOrGpt,
      sid,
      hygieneTok,
      hygieneChars,
      hydrationTok,
      baselineSource,
      cliffAvoided,
      cliffUsd,
      cohort,
      sessionKey,
      statusOk,
      rawInputTokens,
      rawCacheReadTokens,
      prefixAttribution,
      stageMs,
      budgetExceeded,
      measurement,
      replayDayCollector,
      liveDateKey,
    } = args;

    const eventDate = new Date(eventMs);
    const eventDateKey = localDateKey(eventMs);
    if (!replayDayCollector) {
      this.maybeRolloverDay(eventDateKey);
    }

    let dayTotalsTarget: Totals | null = null;
    let dayMeta:
      | {
          baselineSources: Map<string, number>;
          budgetExceededEvents: number;
        }
      | null = null;
    if (replayDayCollector) {
      if (liveDateKey && eventDateKey < liveDateKey) {
        let entry = replayDayCollector.get(eventDateKey);
        if (!entry) {
          entry = {
            modelTotals: new Map<string, Totals>(),
            otherSupported: false,
            baselineSources: new Map<string, number>(),
            budgetExceededEvents: 0,
          };
          replayDayCollector.set(eventDateKey, entry);
        }
        const dayRes = this.totalsForModelInMap(entry.modelTotals, model, entry.otherSupported);
        entry.otherSupported = dayRes.otherSupported;
        dayTotalsTarget = dayRes.totals;
        dayMeta = entry;
      } else if (!liveDateKey || eventDateKey === liveDateKey) {
        const liveRes = this.totalsForModelInMap(
          this.liveDayTotalsByModel,
          model,
          this.liveDayOtherSupported,
        );
        this.liveDayOtherSupported = liveRes.otherSupported;
        dayTotalsTarget = liveRes.totals;
        dayMeta = {
          baselineSources: this.liveDayBaselineSources,
          budgetExceededEvents: 0,
        };
      }
    } else if (eventDateKey === this.activeDateKey) {
      const liveRes = this.totalsForModelInMap(
        this.liveDayTotalsByModel,
        model,
        this.liveDayOtherSupported,
      );
      this.liveDayOtherSupported = liveRes.otherSupported;
      dayTotalsTarget = liveRes.totals;
    }

    if (stageMs) {
      recordStageLatencyMap(this.stageLatencies, stageMs);
    }
    if (budgetExceeded) {
      this.budgetExceededEvents += 1;
      if (replayDayCollector) {
        if (dayMeta && liveDateKey && eventDateKey < liveDateKey) {
          dayMeta.budgetExceededEvents += 1;
        } else if (!liveDateKey || eventDateKey === liveDateKey) {
          this.liveDayBudgetExceeded += 1;
        }
      } else if (eventDateKey === this.activeDateKey) {
        this.liveDayBudgetExceeded += 1;
      }
    }

    const totals = this.totalsForModel(model);
    const daily = this.dailyBucketFor(eventDateKey, model);
    const activeTodayKey = liveDateKey ?? this.activeDateKey;
    const hourly =
      eventDateKey === activeTodayKey
        ? this.hourlyBucketFor(eventDate.getHours(), model)
        : null;

    const totalsTargets = dayTotalsTarget ? [totals, dayTotalsTarget] : [totals];
    const dailyTargets = hourly ? [daily, hourly] : [daily];

    for (const tTarget of totalsTargets) {
      tTarget.requests += 1;
      if (compressed) tTarget.compressedRequests += 1;
      if (opticalCompressed) tTarget.imagedRequests += 1;
      if (textOnlyCompressed) tTarget.textCompressedRequests += 1;
      if (hygieneTok > 0) tTarget.textHygieneSavedTokens += hygieneTok;
      if (hygieneChars > 0) tTarget.textHygieneSavedChars += hygieneChars;
      if (hydrationTok > 0) tTarget.hydrationTokens += hydrationTok;
      if (cliffAvoided) {
        tTarget.cliffAvoidedEvents += 1;
        tTarget.cliffSavedUsd += cliffUsd;
      }
    }
    for (const dTarget of dailyTargets) {
      dTarget.requests += 1;
      if (compressed) dTarget.compressed += 1;
      if (opticalCompressed) dTarget.imaged += 1;
      if (textOnlyCompressed) dTarget.textCompressed += 1;
      if (hygieneTok > 0) dTarget.textHygieneSavedTokens += hygieneTok;
      if (hydrationTok > 0) dTarget.hydrationTokens += hydrationTok;
      if (cliffAvoided) {
        dTarget.cliffAvoidedEvents += 1;
        dTarget.cliffSavedUsd += cliffUsd;
      }
    }

    if (baselineSource) {
      this.baselineSources.set(baselineSource, (this.baselineSources.get(baselineSource) ?? 0) + 1);
      if (replayDayCollector) {
        if (dayMeta && liveDateKey && eventDateKey < liveDateKey) {
          dayMeta.baselineSources.set(baselineSource, (dayMeta.baselineSources.get(baselineSource) ?? 0) + 1);
        } else if (!liveDateKey || eventDateKey === liveDateKey) {
          this.liveDayBaselineSources.set(
            baselineSource,
            (this.liveDayBaselineSources.get(baselineSource) ?? 0) + 1,
          );
        }
      } else if (eventDateKey === this.activeDateKey) {
        this.liveDayBaselineSources.set(
          baselineSource,
          (this.liveDayBaselineSources.get(baselineSource) ?? 0) + 1,
        );
      }
    }

    const rawSaved = creditRawSaving && rawBaseline > 0 ? rawBaseline - rawActual : 0;
    if (rawSaved !== 0) {
      for (const tTarget of totalsTargets) tTarget.rawSavedTokens += rawSaved;
      for (const dTarget of dailyTargets) dTarget.rawSavedTokens += rawSaved;
    }

    let recordedUsdDisposition = false;
    if (creditSaving && priced) {
      for (const tTarget of totalsTargets) {
        tTarget.baselineInputWeighted += baselineInputEff;
        tTarget.actualInputWeighted += actualInputEff;
        tTarget.outputWeighted += outputEquiv;
      }
      for (const dTarget of dailyTargets) {
        dTarget.baselineInputWeighted += baselineInputEff;
        dTarget.actualInputWeighted += actualInputEff;
      }

      if (dollarEligible) {
        for (const tTarget of totalsTargets) {
          tTarget.pricedBaselineInputWeighted += baselineInputEff;
          tTarget.pricedActualInputWeighted += actualInputEff;
          tTarget.pricedOutputWeighted += outputEquiv;
        }
        for (const dTarget of dailyTargets) {
          dTarget.pricedBaselineInputWeighted += baselineInputEff;
          dTarget.pricedActualInputWeighted += actualInputEff;
        }

        const usdPerMtok = inputUsdPerMtok(model, { promptTokens: inp + cc + cr, at: eventMs });
        if (usdPerMtok !== undefined) {
          const rowUsd = ((baselineInputEff - actualInputEff) * usdPerMtok) / 1e6;
          const effectiveRowUsd = rowUsd < 0
            ? rowUsd
            : (cliffAvoided && cliffUsd > 0 ? Math.max(rowUsd, cliffUsd) : rowUsd);
          for (const tTarget of totalsTargets) {
            tTarget.pricedSavedUsd += effectiveRowUsd;
            tTarget.usdPricedRequests += 1;
          }
          for (const dTarget of dailyTargets) {
            dTarget.pricedSavedUsd += effectiveRowUsd;
            dTarget.usdPricedRequests += 1;
          }
        } else {
          for (const tTarget of totalsTargets) tTarget.usdUnpricedRequests += 1;
          for (const dTarget of dailyTargets) dTarget.usdUnpricedRequests += 1;
        }
        recordedUsdDisposition = true;
      }
    }

    if (haveUsage && !priced && !recordedUsdDisposition) {
      for (const tTarget of totalsTargets) tTarget.usdUnpricedRequests += 1;
      for (const dTarget of dailyTargets) dTarget.usdUnpricedRequests += 1;
    }

    if (haveUsage && dollarEligible && priced) {
      for (const tTarget of totalsTargets) {
        tTarget.allBaselineEquivalentWeighted += baselineInputEff;
        tTarget.allActualInputWeighted += actualInputEff;
        tTarget.allOutputWeighted += outputEquiv;
        tTarget.allUsageRequests += 1;
      }
      let rowActualUsdKosha = 0;
      if (priceMode() === 'kosha') {
        const bill = googleOrGpt
          ? estimateBillUsd(model, {
              uncachedTokens: Math.max(0, inp - cachedTok - writeTok),
              cachedTokens: cachedTok,
              cacheWriteTokens: writeTok,
              outputTokens: out,
              promptTokens: inp,
              at: eventMs,
            })
          : estimateBillUsd(model, {
              uncachedTokens: inp,
              cachedTokens: cr,
              cacheWriteTokens: cc,
              outputTokens: out,
              ttlSec: cc1h > 0 && cc1h >= cc ? 3600 : 300,
              promptTokens: inp + cc + cr,
              at: eventMs,
            });
        rowActualUsdKosha = bill ?? ((actualInputEff + outputEquiv) * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
      }
      if (cohort) {
        this.cohortComparison.record({
          cohort,
          sessionKey: sessionKey ?? sid,
          statusOk,
          hasUsage: haveUsage,
          inputTokens: rawInputTokens ?? rawActual,
          cacheReadTokens: rawCacheReadTokens ?? cr,
          prefixAttribution,
          priced: priced && priceMode() === 'kosha',
          billedUsd: rowActualUsdKosha,
        });
      }
      if (compressed) {
        for (const tTarget of totalsTargets) {
          tTarget.compressedPaidRequests += 1;
          tTarget.compressedActualInputWeighted += actualInputEff;
          tTarget.compressedOutputWeighted += outputEquiv;
          tTarget.compressedActualUsdKosha += rowActualUsdKosha;
        }
      } else {
        for (const tTarget of totalsTargets) {
          tTarget.passthroughPaidRequests += 1;
          tTarget.passthroughActualInputWeighted += actualInputEff;
          tTarget.passthroughOutputWeighted += outputEquiv;
          tTarget.passthroughActualUsdKosha += rowActualUsdKosha;
        }
      }
    } else if (cohort) {
      this.cohortComparison.record({
        cohort,
        sessionKey: sessionKey ?? sid,
        statusOk,
        hasUsage: haveUsage,
        inputTokens: rawInputTokens ?? rawActual,
        cacheReadTokens: rawCacheReadTokens ?? cr,
        prefixAttribution,
        priced: false,
      });
    }

    if (typeof sid === 'string' && sid.length > 0) {
      this.currentSessionId = sid;
      let s = this.lruGet(this.sessions, sid);
      if (!s) {
        s = {
          sessionId: sid,
          baselineInputWeighted: 0,
          actualInputWeighted: 0,
          baselineMeasuredCount: 0,
          allActualInputWeighted: 0,
          allOutputWeighted: 0,
          rawActualTokens: 0,
          rawBaselineTokens: 0,
          rawOutputTokens: 0,
        };
        this.lruSet(this.sessions, sid, s, DashboardState.SESSION_CAP);
      }
      if (creditSaving && dollarEligible) {
        s.baselineInputWeighted += baselineInputEff;
        s.actualInputWeighted += actualInputEff;
        s.baselineMeasuredCount += 1;
        s.rawActualTokens += rawActual;
        s.rawBaselineTokens += rawBaseline;
        s.rawOutputTokens += out;
      }
      if (haveUsage && dollarEligible) {
        s.allActualInputWeighted += actualInputEff;
        s.allOutputWeighted += outputEquiv;
      }
    }

    if (haveUsage && args.model) {
      observeRsiOutcome({
        model: args.model,
        compressed,
        imaged: opticalCompressed,
        weightedSaved: creditSaving && dollarEligible ? baselineInputEff - actualInputEff : 0,
        rawBaseline: creditRawSaving ? rawBaseline : (rawInputTokens ?? rawActual),
        cliffSavedUsd: cliffUsd > 0 ? cliffUsd : undefined,
        ficheBust: prefixAttribution === 'fiche',
        budgetExceeded: args.budgetExceeded === true,
        transformMs: args.transformMs,
        nowMs: eventMs,
      });
    }

    if (measurement) {
      for (const tTarget of totalsTargets) {
        tTarget.textCharsMeasured += measurement.textChars;
        tTarget.thinkingCharsMeasured += measurement.thinkingChars;
        tTarget.toolUseCharsMeasured += measurement.toolUseChars;
        tTarget.redactedBlockCountMeasured += measurement.redactedBlockCount;
        tTarget.eventsWithMeasurement += 1;
      }
    }
  }

  /** Stash every rendered image into the ring (called from onRequest with the
   *  raw ProxyEvent before info.firstImagePng is dropped by toTrackEvent).
   *  Returns the assigned image ids in render order; empty array when there
   *  are no images. The caller stamps ids[0] onto the RecentRow as `img_id`
   *  for back-compat and the full list as `img_ids`. */
  captureImage(info: NonNullable<ProxyEvent['info']>): number[] {
    const pngs = info.imagePngs ?? (info.firstImagePng ? [info.firstImagePng] : []);
    if (pngs.length === 0) return [];
    const dims =
      info.imageDims ??
      (info.firstImagePng
        ? [{ width: info.firstImageWidth ?? 0, height: info.firstImageHeight ?? 0 }]
        : []);
    const ids: number[] = [];
    for (let i = 0; i < pngs.length; i++) {
      const id = this.nextImageId++;
      const width = dims[i]?.width ?? 0;
      const height = dims[i]?.height ?? 0;
      const kb = (pngs[i]!.length / 1024).toFixed(1);
      const meta = `${width}×${height} · ${kb} KB · image ${i + 1}/${pngs.length}`;
      this.images.push({
        id,
        png: pngs[i]!,
        meta,
        width,
        height,
        ts: Date.now() / 1000,
        sourceText: info.imageSourceTexts?.[i] ?? info.imageSourceText,
      });
      ids.push(id);
    }
    // Evict the oldest entries past the cap. splice() keeps insertion order
    // so images[images.length - 1] is always the latest render.
    if (this.images.length > IMAGE_RING_CAP) {
      this.images.splice(0, this.images.length - IMAGE_RING_CAP);
    }
    return ids;
  }

  /** Fold one event into the running totals + ring buffer.
   *
   *  Savings math is gated on a per-request `baseline_tokens` measurement
   *  from the parallel count_tokens probe or model-profile estimation (Google/GPT),
   *  plus an upstream usage block. When both probe and estimation are missing,
   *  we still count the request but skip its savings contribution. */
  update(ev: ProxyEvent): void {
    // Stash the image bytes before they get GC'd by the request finishing.
    // The returned id (if any) is stamped onto this request's RecentRow so
    // the dashboard can pull the exact image that request rendered.
    const imgIds = ev.info?.compressed ? this.captureImage(ev.info) : [];
    const imgId = imgIds[0];

    const u = ev.usage;
    const info = ev.info;
    const eventMs =
      typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : Date.now();

    const inp = u?.input_tokens ?? 0;
    const out = u?.output_tokens ?? 0;
    const cc = u?.cache_creation_input_tokens ?? 0;
    const cc5m = u?.cache_creation?.ephemeral_5m_input_tokens;
    const cc1h = u?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    const cr = u?.cache_read_input_tokens ?? 0;
    const gpt = isOpenAIEvent(ev.path, ev.accountingProvider);
    const google = isGoogleEvent(ev.path, ev.accountingProvider);

    // Unified per-row accounting, filled by the provider branch below. The
    // downstream totals / per-session / recent-row code reads only these —
    // it never re-derives cache math, so Anthropic and GPT can't drift.
    let haveUsage: boolean;
    let haveBaseline: boolean;
    let creditSaving: boolean;
    let creditRawSaving: boolean;
    let priced: boolean;
    let actualInputEff: number;
    let baselineInputEff: number;
    let outputEquiv: number;
    let rawActual: number; // raw tokens sent (session ratio + Details realInput)
    let rawBaseline: number; // raw text-only counterfactual tokens
    let baselineForRow: number; // baseline token count for contextHistory/recent
    let cacheReadForRow: number; // tokens to surface in the "Cache hits" column
    let warmForRow: boolean; // did the TEXT baseline read warm? Server-observed:
    // Anthropic cr>0 or GPT cached_tokens>0. Drives Context Map narration.
    const useText = !gpt || countsOpenAITextDelta(info?.compressed, info?.reason, info?.hygieneOutcome, info?.cohort);
    const hygieneTok = useText ? info?.textHygieneSavedTokens ?? 0 : 0;
    const compressed = info?.compressed === true || (gpt && hygieneTok > 0);
    const hydrationTok = useText ? Math.max(0, info?.hydrationTokens ?? 0) : 0;

    if (google) {
      const sidGoogle = info?.firstUserSha8;
      const cachedGoogle = u?.cached_tokens ?? 0;
      const completionSecGoogle = eventMs / 1000;
      const requestStartSecGoogle = completionSecGoogle - Math.max(0, ev.durationMs || 0) / 1000;
      const googlePrev = typeof sidGoogle === 'string' && sidGoogle.length > 0
        ? this.lruGet(this.googleWarmth, sidGoogle)
        : undefined;
      const pxShaGoogle = info?.cachePrefixSha8 ?? info?.historyImageSha;
      const warmthGoogle = deriveOpenAIBaselineWarmth(
        googlePrev,
        requestStartSecGoogle,
        cachedGoogle,
        info?.systemSha8,
        ev.model,
        DashboardState.CACHE_TTL_SEC,
        pxShaGoogle,
        info?.prefixAttribution,
      );
      const e = googleEff({
        model: ev.model,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cachedGoogle,
        compressed,
        baselineTokens: info?.baselineTokens ?? 0,
        baselineProbeStatus: info?.baselineProbeStatus,
        imageTokens: info?.imageTokens ?? 0,
        baselineImagedTokens: info?.baselineImagedTokens ?? 0,
        nativeInjectedTokens: info?.nativeInjectedTokens ?? 0,
        textHygieneSavedTokens: hygieneTok,
        hydrationTokens: hydrationTok,
        warmth: warmthGoogle,
      });
      if (typeof sidGoogle === 'string' && sidGoogle.length > 0 && e.haveUsage) {
        this.lruSet(
          this.googleWarmth,
          sidGoogle,
          {
            ts: completionSecGoogle,
            cachedOrPrefixTokens: cachedGoogle > 0 ? cachedGoogle : 0,
            prefixSha: info?.systemSha8 ?? googlePrev?.prefixSha,
            pxPrefixSha: pxShaGoogle ?? googlePrev?.pxPrefixSha,
            model: ev.model ?? googlePrev?.model,
          },
          DashboardState.SESSION_CAP,
        );
      }
      haveUsage = e.haveUsage;
      haveBaseline = e.haveBaseline;
      creditSaving = e.creditSaving;
      creditRawSaving = e.creditRawSaving;
      priced = e.priced;
      actualInputEff = e.actualInputEff;
      baselineInputEff = e.baselineInputEff;
      outputEquiv = e.outputEquiv;
      rawActual = inp;
      rawBaseline = e.rawBaseline;
      baselineForRow = e.creditRawSaving ? e.rawBaseline : 0;
      cacheReadForRow = cachedGoogle;
      warmForRow = e.warmForRow;
    } else if (gpt) {
      const sidGpt = info?.firstUserSha8;
      const cachedGpt = u?.cached_tokens ?? 0;
      const completionSecGpt = Date.now() / 1000;
      const requestStartSecGpt = completionSecGpt - Math.max(0, ev.durationMs || 0) / 1000;
      const gptPrev = typeof sidGpt === 'string' && sidGpt.length > 0
        ? this.lruGet(this.openaiWarmth, sidGpt)
        : undefined;
      const pxShaGpt = info?.cachePrefixSha8 ?? info?.historyImageSha;
      const warmthGpt = deriveOpenAIBaselineWarmth(
        gptPrev,
        requestStartSecGpt,
        cachedGpt,
        info?.systemSha8,
        ev.model,
        OPENAI_CACHE_TTL_SEC,
        pxShaGpt,
        info?.prefixAttribution,
      );
      const e = gptEff({
        model: ev.model,
        inputTokens: inp,
        outputTokens: out,
        cachedTokens: cachedGpt,
        cacheWriteTokens: u?.cache_write_tokens ?? 0,
        imageTokens: info?.imageTokens ?? 0,
        baselineImagedTokens: info?.baselineImagedTokens ?? 0,
        nativeInjectedTokens: info?.nativeInjectedTokens ?? 0,
        textHygieneSavedTokens: hygieneTok,
        hydrationTokens: hydrationTok,
        warmth: warmthGpt,
        compressed: info?.compressed === true,
      });
      if (typeof sidGpt === 'string' && sidGpt.length > 0 && e.haveUsage) {
        this.lruSet(
          this.openaiWarmth,
          sidGpt,
          {
            ts: completionSecGpt,
            cachedOrPrefixTokens: cachedGpt > 0 ? cachedGpt : 0,
            prefixSha: info?.systemSha8 ?? gptPrev?.prefixSha,
            pxPrefixSha: pxShaGpt ?? gptPrev?.pxPrefixSha,
            model: ev.model ?? gptPrev?.model,
          },
          DashboardState.SESSION_CAP,
        );
      }
      haveUsage = e.haveUsage;
      haveBaseline = e.haveBaseline;
      creditSaving = e.creditSaving;
      creditRawSaving = e.creditRawSaving;
      priced = e.priced;
      actualInputEff = e.actualInputEff;
      baselineInputEff = e.baselineInputEff;
      outputEquiv = e.outputEquiv;
      rawActual = e.rawActual;
      rawBaseline = e.rawBaseline;
      baselineForRow = e.rawBaseline;
      cacheReadForRow = cachedGpt;
      warmForRow = warmthGpt.warm;
    } else {
      haveUsage = u !== undefined && (inp > 0 || out > 0 || cc > 0 || cr > 0);
      const baseline = info?.baselineTokens;
      const aPricing = resolvePricing(ev.model, { promptTokens: inp + cc + cr, at: eventMs });
      // Legacy pre-model-field Anthropic /v1/messages rows share Anthropic's
      // uniform 1.25x / 0.1x cache policy; named unpriced models stay unpriced.
      priced = aPricing.priced || (!ev.model && priceMode() === 'legacy');

      const probeOk = isUsableAnthropicBaselineProbe({
        baselineTokens: baseline,
        probeStatus: info?.baselineProbeStatus,
        threadContinue: info?.threadContinue,
        cacheReadTokens: cr,
      });
      haveBaseline = typeof baseline === 'number' && baseline > 0 && probeOk;

      const writeRateNow = anthropicWriteRate5m(ev.model);
      actualInputEff = haveUsage && priced
        ? computeActualInputEffWithCacheTier(inp, cc, cr, cc1h, cc5m, anthropicReadRate(ev.model), writeRateNow)
        : 0;

      creditRawSaving = haveBaseline && haveUsage && compressed;
      creditSaving = creditRawSaving && priced;

      const cacheable = info?.baselineCacheableTokens ?? 0;
      const sidNow = info?.firstUserSha8;
      const prefixShaNow = info?.systemSha8;
      const completionSec = Date.now() / 1000;
      const requestStartSec = completionSec - Math.max(0, ev.durationMs || 0) / 1000;
      const warmthPrev =
        typeof sidNow === 'string' && sidNow.length > 0
          ? this.lruGet(this.baselineWarmth, sidNow)
          : undefined;
      const toolsShaNow = info?.cachePrefixToolsSha8;
      const { warm, prevCacheable } = deriveBaselineWarmth(
        warmthPrev,
        requestStartSec,
        cacheable,
        cr,
        DashboardState.CACHE_TTL_SEC,
        prefixShaNow,
        toolsShaNow,
        { pxPrefixSha: info?.cachePrefixSha8, model: ev.model, cacheCreateTokens: cc },
      );
      const readRateNow = anthropicReadRate(ev.model);
      baselineInputEff = creditSaving
        ? computeBaselineInputEffWithCacheTier(
            baseline as number,
            cacheable,
            inp,
            cc,
            cr,
            warm,
            prevCacheable,
            cc1h,
            cc5m,
            readRateNow,
            writeRateNow,
          )
        : actualInputEff;
      let syntheticRawBaseline = 0;
      if (!haveBaseline && compressed && haveUsage && (hygieneTok > 0 || hydrationTok > 0) && (info?.imageCount ?? 0) === 0) {
        haveBaseline = true;
        creditRawSaving = true;
        syntheticRawBaseline = Math.max(0, inp + cc + cr + hygieneTok - hydrationTok);
        if (priced) {
          creditSaving = true;
          if (warm && cr === 0) {
            const unproxiedRaw = Math.max(0, inp + cc + hygieneTok - hydrationTok);
            const reusedTarget = prevCacheable > 0 ? prevCacheable : (warmthPrev?.observedCachedTokens ?? 0);
            if (reusedTarget > 0) {
              const reused = Math.min(unproxiedRaw, reusedTarget);
              const createRate = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateNow) : 1.0;
              baselineInputEff = reused * readRateNow + (unproxiedRaw - reused) * createRate;
            } else {
              const createRate = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateNow) : 1.0;
              baselineInputEff = actualInputEff + hygieneTok * readRateNow - hydrationTok * createRate;
            }
          } else {
            const deltaWeight = cr > 0
              ? readRateNow
              : cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateNow) : 1.0;
            const newRate = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateNow) : 1.0;
            baselineInputEff = actualInputEff + hygieneTok * deltaWeight - hydrationTok * newRate;
          }
        }
      }
      if (typeof sidNow === 'string' && sidNow.length > 0 && haveUsage) {
        this.lruSet(
          this.baselineWarmth,
          sidNow,
          {
            ts: completionSec,
            cacheable: probeOk && cacheable > 0 ? cacheable : (warmthPrev?.cacheable ?? 0),
            prefixSha: prefixShaNow ?? warmthPrev?.prefixSha,
            toolsSha: toolsShaNow ?? warmthPrev?.toolsSha,
            pxPrefixSha: info?.cachePrefixSha8 ?? warmthPrev?.pxPrefixSha,
            model: ev.model ?? warmthPrev?.model,
            ttlSec: observedCacheTtlSec(cc1h, warmthPrev?.ttlSec),
            observedCachedTokens: cr > 0 || cc > 0 ? cr + cc : warmthPrev?.observedCachedTokens,
          },
          DashboardState.SESSION_CAP,
        );
      }

      outputEquiv = haveUsage && aPricing.priced ? out * aPricing.rates.output : 0;
      rawActual = inp + cc + cr;
      rawBaseline = probeOk && typeof baseline === 'number'
        ? baseline
        : (creditRawSaving && (hygieneTok > 0 || hydrationTok > 0) ? syntheticRawBaseline : 0);
      baselineForRow = rawBaseline;
      cacheReadForRow = cr;
      warmForRow = warm; // server-observed cache read (cr>0)
    }

    // Record the request's transform breakdown for the Context Map panel. This
    // runs AFTER the eff-tokens are computed so the Details headline reads the
    // SAME cache-weighted pair as the recent row's As-text / Sent / Saved
    // columns (baselineInputEff / actualInputEff) — the two panels can no longer
    // disagree. Raw counts are kept for the cache-blind sub-line. Gate on
    // haveUsage so an in-flight request doesn't render a bogus "-100%".
    if (info && haveUsage && imgId !== undefined) {
      // Key by the request's first image id so the recent table's "view" link
      // (which carries that id) maps straight to this breakdown.
      this.contextHistory.push({
        id: imgId,
        baselineTokens: baselineForRow,
        realInput: rawActual,
        baselineInputEff,
        actualInputEff,
        haveBaseline,
        cacheRead: cacheReadForRow,
        warm: warmForRow,
        output: out,
        imageCount: info.imageCount ?? 0,
        nativeImages: info.nativeImages,
        wireImages: info.wireImages,
        imageBudgetSkips: info.imageBudgetSkips,
        baselineImagedTokens: info.baselineImagedTokens,
        buckets: { ...(info.bucketChars ?? {}) },
        imageIds: [...imgIds],
        compressed,
        model: ev.model,
        responsesComposition: info.responsesComposition,
        responsesUnexplainedTokens: info.responsesComposition
          ? Math.max(0, rawBaseline - info.responsesComposition.totalLocal)
          : undefined,
      });
      // Keep in lockstep with RECENT_CAP so every "view" link in the recent
      // table resolves to a real breakdown (was 30 < 50, so older visible rows
      // silently fell back to the latest request's data).
      if (this.contextHistory.length > RECENT_CAP) {
        this.contextHistory.splice(0, this.contextHistory.length - RECENT_CAP);
      }
    }

    const imageCount = info?.imageCount ?? 0;
    const hygieneChars = useText ? info?.textHygieneSavedChars ?? 0 : 0;
    const hygieneStages = info?.textHygieneStages;
    const { opticalCompressed, textOnlyCompressed, compressionMode } = this.classifyCompressionMode(
      compressed,
      imageCount,
      hygieneTok,
      hygieneStages,
      info?.reason,
    );
    const dollarEligible = !google || priceMode() === 'kosha';

    this.recordAccumulators({
      model: ev.model,
      eventMs,
      compressed,
      opticalCompressed,
      textOnlyCompressed,
      haveUsage,
      creditSaving,
      creditRawSaving,
      priced,
      dollarEligible,
      actualInputEff,
      baselineInputEff,
      outputEquiv,
      rawActual,
      rawBaseline,
      inp,
      out,
      cc,
      cr,
      cc1h,
      cachedTok: u?.cached_tokens ?? 0,
      writeTok: u?.cache_write_tokens ?? 0,
      googleOrGpt: google || gpt,
      sid: info?.firstUserSha8,
      hygieneTok,
      hygieneChars,
      hydrationTok,
      baselineSource: info?.baselineSource,
      cliffAvoided: Boolean(info?.cliffAvoided),
      cliffUsd: info?.cliffAvoided?.savedUsd ?? 0,
      cohort: info?.cohort,
      sessionKey: info?.sessionKey,
      statusOk: ev.status >= 200 && ev.status < 300,
      rawInputTokens: rawActual,
      rawCacheReadTokens: google || gpt ? (u?.cached_tokens ?? 0) : cr,
      prefixAttribution: info?.prefixAttribution,
      stageMs: info?.stageMs,
      budgetExceeded: info?.transformBudgetExceeded,
      transformMs: ev.transformMs,
      measurement: ev.measurement,
    });
    scheduleRsiSave();

    const row: RecentRow = {
      ts: eventMs / 1000,
      method: ev.method,
      path: ev.path,
      model: ev.model,
      status: ev.status,
      compressed,
      cc_added: opticalCompressed ? 1 : undefined,
      image_count: imageCount,
      compression_mode: compressionMode,
      ...(hygieneStages && hygieneStages.length > 0 ? { text_hygiene_stages: [...hygieneStages] } : {}),
      input_tokens: haveUsage ? inp : undefined,
      output_tokens: haveUsage ? out : undefined,
      cache_create: haveUsage ? cc : undefined,
      cache_read: haveUsage ? cacheReadForRow : undefined,
      actual_input: haveUsage ? round1(actualInputEff) : undefined,
      baseline_input: creditSaving ? round1(baselineInputEff) : undefined,
      session_saved_so_far_delta:
        creditSaving ? round1(baselineInputEff - actualInputEff) : undefined,
      img_id: imgId,
      img_ids: imgIds,
    };
    this.recent.push(row);
    if (this.recent.length > RECENT_CAP) this.recent.splice(0, this.recent.length - RECENT_CAP);
  }


  /** On startup, stream historical JSONL logs (`${filePath}.1` then `filePath`)
   *  line-by-line to restore full lifetime, per-model, daily, and active-session
   *  accumulators across restarts while keeping `recent` & `contextHistory`
   *  bounded to `RECENT_CAP`. */
  async replay(filePath: string, options?: { forceRebuild?: boolean }): Promise<void> {
    const todayKey = localDateKey(Date.now());
    let replayLiveDateKey = todayKey;
    this.activeDateKey = todayKey;
    this.rollupFilePath = rollupPathForEventsFile(filePath);
    this.sealedDays.clear();
    this.totalsByModel.clear();
    this.otherHasSupportedModel = false;
    this.dailyByDateModel.clear();
    this.dailyOtherSupported.clear();
    this.baselineSources.clear();
    this.budgetExceededEvents = 0;
    this.cohortComparison.reset();
    this.stageLatencies.clear();
    this.sessions.clear();
    this.currentSessionId = null;
    this.baselineWarmth.clear();
    this.openaiWarmth.clear();
    this.googleWarmth.clear();
    this.recent = [];
    this.contextHistory = [];
    this.apiStatsCache = null;
    this.apiSessionsCache = null;
    this.liveDayTotalsByModel = new Map<string, Totals>();
    this.liveDayOtherSupported = false;
    this.liveDayBaselineSources = new Map<string, number>();
    this.liveDayBudgetExceeded = 0;
    this.hourlyTodayByModel = Array.from({ length: 24 }, () => new Map<string, DailyBucket>());
    this.hourlyTodayOtherSupported = Array.from({ length: 24 }, () => false);
    this.rollupCacheHit = false;
    this.rollupLastSealedDate = null;
    this.preservedPreRotationDays = 0;
    this.todayByteOffset = 0;
    this.sealedRecentTail = undefined;
    this.sealedWarmth = undefined;
    this.sealedCohort = undefined;
    this.sealedSessions = undefined;
    this.sealedCurrentSessionId = undefined;
    this.sealedStageLatencies = undefined;

    let mainStat: fs.Stats | null = null;
    try {
      mainStat = await fs.promises.stat(filePath);
      this.eventsFileInode = mainStat.ino;
      this.eventsSizeAtSeal = mainStat.size;
    } catch {
      this.eventsFileInode = null;
      this.eventsSizeAtSeal = 0;
    }

    const existingRollup = options?.forceRebuild
      ? null
      : loadDailyRollupFile(
          this.rollupFilePath,
          priceMode(),
          currentLocalTimeZone(),
        );
    const canHydrateSealed = Boolean(
      existingRollup &&
      existingRollup.lastSealedDate &&
      existingRollup.lastSealedDate < todayKey,
    );
    if (!canHydrateSealed) {
      resetRsiState();
    }
    const offsetAtBoundary = Boolean(
      canHydrateSealed &&
      existingRollup &&
      mainStat &&
      existingRollup.eventsInode === mainStat.ino &&
      existingRollup.todayByteOffset > 0 &&
      existingRollup.todayByteOffset <= mainStat.size &&
      (await isByteLineBoundary(filePath, existingRollup.todayByteOffset)),
    );
    const canSeekOffset = offsetAtBoundary;

    let seedRecentFromRollup: RecentRow[] = [];
    if (canHydrateSealed && existingRollup) {
      this.hydrateSealedRollups(existingRollup, todayKey);
      this.preservedPreRotationDays = existingRollup.preservedPreRotationDays ?? 0;
      this.rollupCacheHit = true;
      this.todayByteOffset = canSeekOffset ? existingRollup.todayByteOffset : 0;
      if (Array.isArray(existingRollup.recentTail)) {
        seedRecentFromRollup = existingRollup.recentTail.filter(
          (r): r is RecentRow => Boolean(r && typeof r === 'object' && typeof (r as RecentRow).ts === 'number'),
        );
      }
    } else {
      // Lossless pre-rotation carry-forward: when upgrading accounting versions
      // or forcing a reaudit, preserve sealed days that rotated out of events.jsonl*
      // while rebuilding every complete on-disk day under current math & pricing.
      const priorRollup = loadDailyRollupFile(
        this.rollupFilePath,
        priceMode(),
        currentLocalTimeZone(),
        { allowOlderAccountingVersion: true },
      );
      if (priorRollup && Object.keys(priorRollup.days).length > 0) {
        let firstEventMs: number | null = null;
        let firstFromRotated = false;
        for (const cand of [`${filePath}.1`, filePath]) {
          try {
            const fd = fs.openSync(cand, 'r');
            try {
              const buf = Buffer.alloc(16 * 1024);
              const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
              const text = buf.subarray(0, bytesRead).toString('utf8');
              for (const line of text.split('\n')) {
                if (!line.trim()) continue;
                try {
                  const obj = JSON.parse(line) as { ts?: unknown };
                  if (typeof obj.ts === 'string') {
                    const ms = Date.parse(obj.ts);
                    if (Number.isFinite(ms)) {
                      firstEventMs = ms;
                      firstFromRotated = cand === `${filePath}.1`;
                      break;
                    }
                  }
                } catch {
                  // skip truncated/bad first line
                }
              }
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            continue;
          }
          if (firstEventMs !== null) break;
        }
        if (firstEventMs !== null) {
          const firstDiskDate = localDateKey(firstEventMs);
          const midDayRotated =
            firstFromRotated &&
            Boolean(priorRollup.days[firstDiskDate]) &&
            localDateKey(firstEventMs - 30 * 60_000) === firstDiskDate;
          const cutoffBefore = midDayRotated ? `${firstDiskDate}\uffff` : firstDiskDate;
          this.hydrateSealedRollups(priorRollup, cutoffBefore, { daysOnly: true });
          this.preservedPreRotationDays = this.sealedDays.size;
        }
      }
    }

    const candidates = canSeekOffset ? [filePath] : [`${filePath}.1`, filePath];
    let anyReadable = canHydrateSealed || this.preservedPreRotationDays > 0;
    const finiteNum = (v: unknown, fallback = 0): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;
    const finiteOptNum = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;

    interface ReplayTailEntry {
      t: TrackEvent;
      eventMs: number;
      compressed: boolean;
      haveUsage: boolean;
      haveBaseline: boolean;
      creditSaving: boolean;
      actualInputEff: number;
      baselineInputEff: number;
      rawActual: number;
      rawBaseline: number;
      baselineForRow: number;
      cacheReadForRow: number;
      warmForRow: boolean;
      out: number;
      imageCount: number;
      opticalCompressed: boolean;
      compressionMode: 'optical' | 'text' | 'none';
      hygieneStages: string[] | undefined;
      gpt: boolean;
      google: boolean;
    }
    const tailBuffer: ReplayTailEntry[] = [];
    const replayDayCollector = new Map<
      string,
      {
        modelTotals: Map<string, Totals>;
        otherSupported: boolean;
        baselineSources: Map<string, number>;
        budgetExceededEvents: number;
      }
    >();
    let firstTodayByteOffset: number | null = null;
    let mainFileReadBytes = canSeekOffset && existingRollup ? existingRollup.todayByteOffset : 0;
    let sealBoundaryCaptured = canHydrateSealed;
    let sawLiveDayEvents = false;
    const pastRecentTail: RecentRow[] = [];

    for (const candidate of candidates) {
      try {
        await fs.promises.access(candidate, fs.constants.R_OK);
        anyReadable = true;
      } catch {
        continue;
      }
      try {
        const isMainFile = candidate === filePath;
        const startOffset = isMainFile && canSeekOffset && existingRollup ? existingRollup.todayByteOffset : 0;
        for await (const { line, offset: curLineOffset, nextOffset: lineByteOffset } of readJsonlLinesWithByteOffsets(
          candidate,
          startOffset,
        )) {
          if (isMainFile) mainFileReadBytes = lineByteOffset;
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue; // skip malformed line
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const t = parsed as TrackEvent;
          if (typeof t.path !== 'string' || typeof t.ts !== 'string') continue;
          const parsedMs = Date.parse(t.ts);
          if (!Number.isFinite(parsedMs)) continue;
          const eventMs = parsedMs;
          const eventDateKey = localDateKey(eventMs);
          if (canHydrateSealed && existingRollup?.lastSealedDate && eventDateKey <= existingRollup.lastSealedDate) {
            continue;
          }
          if (this.sealedDays.has(eventDateKey)) {
            continue;
          }
          if (eventDateKey > replayLiveDateKey) {
            if (
              this.liveDayTotalsByModel.size > 0 ||
              this.liveDayBaselineSources.size > 0 ||
              this.liveDayBudgetExceeded > 0
            ) {
              let prevEntry = replayDayCollector.get(replayLiveDateKey);
              if (!prevEntry) {
                prevEntry = {
                  modelTotals: new Map<string, Totals>(),
                  otherSupported: this.liveDayOtherSupported,
                  baselineSources: new Map<string, number>(),
                  budgetExceededEvents: 0,
                };
                replayDayCollector.set(replayLiveDateKey, prevEntry);
              } else {
                prevEntry.otherSupported = prevEntry.otherSupported || this.liveDayOtherSupported;
              }
              for (const [m, tot] of this.liveDayTotalsByModel) {
                const res = this.totalsForModelInMap(prevEntry.modelTotals, m, prevEntry.otherSupported);
                prevEntry.otherSupported = res.otherSupported;
                addTotalsInPlace(res.totals, tot);
              }
              for (const [bsKey, bsCnt] of this.liveDayBaselineSources) {
                prevEntry.baselineSources.set(bsKey, (prevEntry.baselineSources.get(bsKey) ?? 0) + bsCnt);
              }
              prevEntry.budgetExceededEvents += this.liveDayBudgetExceeded;
            }
            this.captureSealBoundarySnapshots();
            sealBoundaryCaptured = true;
            sawLiveDayEvents = true;
            replayLiveDateKey = eventDateKey;
            this.activeDateKey = eventDateKey;
            this.liveDayTotalsByModel = new Map<string, Totals>();
            this.liveDayOtherSupported = false;
            this.liveDayBaselineSources = new Map<string, number>();
            this.liveDayBudgetExceeded = 0;
            this.hourlyTodayByModel = Array.from({ length: 24 }, () => new Map<string, DailyBucket>());
            this.hourlyTodayOtherSupported = Array.from({ length: 24 }, () => false);
            firstTodayByteOffset = isMainFile ? curLineOffset : null;
          } else {
            if (eventDateKey >= replayLiveDateKey) {
              if (!sealBoundaryCaptured && !sawLiveDayEvents) {
                this.captureSealBoundarySnapshots();
                sealBoundaryCaptured = true;
              }
              sawLiveDayEvents = true;
            } else {
              sealBoundaryCaptured = false;
            }
            if (isMainFile) {
              if (eventDateKey < replayLiveDateKey) {
                // Out-of-order historical line after today started: keep boundary past it.
                firstTodayByteOffset = null;
              } else if (firstTodayByteOffset === null) {
                firstTodayByteOffset = curLineOffset;
              }
            }
          }
          const inp = finiteNum(t.input_tokens);
          const out = finiteNum(t.output_tokens);
          const cc = finiteNum(t.cache_create_tokens);
          const cc5m = finiteOptNum(t.cache_create_5m_tokens);
          const cc1h = finiteNum(t.cache_create_1h_tokens);
          const cr = finiteNum(t.cache_read_tokens);
          const gpt = isOpenAIEvent(t.path, t.accounting_provider);
          const google = isGoogleEvent(t.path, t.accounting_provider);

          // Same unified accounting as update(); see the branch comments there.
          let haveUsage: boolean;
          let haveBaseline: boolean;
          let creditSaving: boolean;
          let creditRawSaving: boolean;
          let priced: boolean;
          let actualInputEff: number;
          let baselineInputEff: number;
          let outputEquiv: number;
          let rawActual: number;
          let rawBaseline: number;
          let baselineForRow: number;
          let cacheReadForRow: number;
          let warmForRow: boolean; // text-baseline warmth for the Context Map narration

          const cachedTok = finiteNum((t as { cached_tokens?: unknown }).cached_tokens);
          const baselineTok = finiteNum((t as { baseline_tokens?: unknown }).baseline_tokens);
          const imageTok = finiteNum((t as { image_tokens?: unknown }).image_tokens);
          const baselineImagedTok = finiteNum((t as { baseline_imaged_tokens?: unknown }).baseline_imaged_tokens);
          const nativeInjectedTok = finiteNum((t as { native_injected_tokens?: unknown }).native_injected_tokens);
          const useText = !gpt || countsOpenAITextDelta(t.compressed, t.reason, t.hygiene_outcome, t.cohort);
          const hygieneTok = useText ? finiteNum(t.text_hygiene_saved_tokens) : 0;
          const compressed = t.compressed === true || (gpt && hygieneTok > 0);
          const hygieneChars = useText ? finiteNum(t.text_hygiene_saved_chars) : 0;
          const hydrationTok = useText ? Math.max(0, finiteNum(t.hydration_tokens)) : 0;
          const writeTok = finiteNum(t.cache_write_tokens);
          const imageCount = finiteNum((t as { image_count?: unknown }).image_count);
          const durationMs = Math.max(0, finiteNum(t.duration_ms));

          if (google) {
            const sidGoogleR = (t as { first_user_sha8?: string }).first_user_sha8;
            const completionSecGoogleR = eventMs / 1000;
            const requestStartSecGoogleR = completionSecGoogleR - durationMs / 1000;
            const googlePrevR = typeof sidGoogleR === 'string' && sidGoogleR.length > 0
              ? this.lruGet(this.googleWarmth, sidGoogleR)
              : undefined;
            const pxShaGoogleR = t.cache_prefix_sha8 ?? (t as { history_image_sha8?: string }).history_image_sha8;
            const warmthGoogleR = deriveOpenAIBaselineWarmth(
              googlePrevR,
              requestStartSecGoogleR,
              cachedTok,
              (t as { system_sha8?: string }).system_sha8,
              t.model,
              DashboardState.CACHE_TTL_SEC,
              pxShaGoogleR,
              t.prefix_attribution,
            );
            const e = googleEff({
              model: t.model,
              inputTokens: inp,
              outputTokens: out,
              cachedTokens: cachedTok,
              compressed,
              baselineTokens: baselineTok,
              baselineProbeStatus:
                (t as { baseline_probe_status?: string }).baseline_probe_status,
              imageTokens: imageTok,
              baselineImagedTokens: baselineImagedTok,
              nativeInjectedTokens: nativeInjectedTok,
              textHygieneSavedTokens: hygieneTok,
              hydrationTokens: hydrationTok,
              warmth: warmthGoogleR,
            });
            if (typeof sidGoogleR === 'string' && sidGoogleR.length > 0 && e.haveUsage) {
              this.lruSet(
                this.googleWarmth,
                sidGoogleR,
                {
                  ts: completionSecGoogleR,
                  cachedOrPrefixTokens: cachedTok > 0 ? cachedTok : 0,
                  prefixSha: (t as { system_sha8?: string }).system_sha8 ?? googlePrevR?.prefixSha,
                  pxPrefixSha: pxShaGoogleR ?? googlePrevR?.pxPrefixSha,
                  model: t.model ?? googlePrevR?.model,
                },
                DashboardState.SESSION_CAP,
              );
            }
            haveUsage = e.haveUsage;
            haveBaseline = e.haveBaseline;
            creditSaving = e.creditSaving;
            creditRawSaving = e.creditRawSaving;
            priced = e.priced;
            actualInputEff = e.actualInputEff;
            baselineInputEff = e.baselineInputEff;
            outputEquiv = e.outputEquiv;
            rawActual = inp;
            rawBaseline = e.rawBaseline;
            baselineForRow = e.creditRawSaving ? e.rawBaseline : 0;
            cacheReadForRow = cachedTok;
            warmForRow = e.warmForRow;
          } else if (gpt) {
            const sidGptR = (t as { first_user_sha8?: string }).first_user_sha8;
            const completionSecGptR = eventMs / 1000;
            const requestStartSecGptR = completionSecGptR - durationMs / 1000;
            const gptPrevR = typeof sidGptR === 'string' && sidGptR.length > 0
              ? this.lruGet(this.openaiWarmth, sidGptR)
              : undefined;
            const pxShaGptR = t.cache_prefix_sha8 ?? (t as { history_image_sha8?: string }).history_image_sha8;
            const warmthGptR = deriveOpenAIBaselineWarmth(
              gptPrevR,
              requestStartSecGptR,
              cachedTok,
              (t as { system_sha8?: string }).system_sha8,
              t.model,
              OPENAI_CACHE_TTL_SEC,
              pxShaGptR,
              t.prefix_attribution,
            );
            const e = gptEff({
              model: t.model,
              inputTokens: inp,
              outputTokens: out,
              cachedTokens: cachedTok,
              cacheWriteTokens: writeTok,
              imageTokens: imageTok,
              baselineImagedTokens: baselineImagedTok,
              nativeInjectedTokens: nativeInjectedTok,
              textHygieneSavedTokens: hygieneTok,
              hydrationTokens: hydrationTok,
              warmth: warmthGptR,
              compressed: t.compressed === true,
            });
            if (typeof sidGptR === 'string' && sidGptR.length > 0 && e.haveUsage) {
              this.lruSet(
                this.openaiWarmth,
                sidGptR,
                {
                  ts: completionSecGptR,
                  cachedOrPrefixTokens: cachedTok > 0 ? cachedTok : 0,
                  prefixSha: (t as { system_sha8?: string }).system_sha8 ?? gptPrevR?.prefixSha,
                  pxPrefixSha: pxShaGptR ?? gptPrevR?.pxPrefixSha,
                  model: t.model ?? gptPrevR?.model,
                },
                DashboardState.SESSION_CAP,
              );
            }
            haveUsage = e.haveUsage;
            haveBaseline = e.haveBaseline;
            creditSaving = e.creditSaving;
            creditRawSaving = e.creditRawSaving;
            priced = e.priced;
            actualInputEff = e.actualInputEff;
            baselineInputEff = e.baselineInputEff;
            outputEquiv = e.outputEquiv;
            rawActual = e.rawActual;
            rawBaseline = e.rawBaseline;
            baselineForRow = e.rawBaseline;
            cacheReadForRow = cachedTok;
            warmForRow = warmthGptR.warm;
          } else {
            haveUsage = inp > 0 || out > 0 || cc > 0 || cr > 0;
            const baselineOpt = finiteOptNum((t as { baseline_tokens?: unknown }).baseline_tokens);
            const cacheable = finiteNum((t as { baseline_cacheable_tokens?: unknown }).baseline_cacheable_tokens);
            const probeStatus = (t as { baseline_probe_status?: string }).baseline_probe_status;
            const aPricingR = resolvePricing(t.model, { promptTokens: inp + cc + cr, at: eventMs });
            priced = aPricingR.priced || (!t.model && priceMode() === 'legacy');
            const probeOk = isUsableAnthropicBaselineProbe({
              baselineTokens: baselineOpt,
              probeStatus,
              threadContinue: (t as { thread_continue?: boolean }).thread_continue,
              cacheReadTokens: cr,
            });
            haveBaseline = baselineOpt !== undefined && baselineOpt > 0 && probeOk;
            const readRateR = anthropicReadRate(t.model, { at: eventMs });
            const writeRateR = anthropicWriteRate5m(t.model, { at: eventMs });
            actualInputEff = haveUsage && priced
              ? computeActualInputEffWithCacheTier(inp, cc, cr, cc1h, cc5m, readRateR, writeRateR)
              : 0;
            creditRawSaving = haveBaseline && haveUsage && compressed;
            creditSaving = creditRawSaving && priced;
            const sidR = (t as { first_user_sha8?: string }).first_user_sha8;
            const prefixShaR = (t as { system_sha8?: string }).system_sha8;
            const completionSecR = eventMs / 1000;
            const requestStartSecR = completionSecR - durationMs / 1000;
            const warmthPrevR =
              typeof sidR === 'string' && sidR.length > 0 ? this.lruGet(this.baselineWarmth, sidR) : undefined;
            const toolsShaR = (t as { cache_prefix_tools_sha8?: string }).cache_prefix_tools_sha8;
            const { warm: warmR, prevCacheable: prevCacheableR } = deriveBaselineWarmth(
              warmthPrevR,
              requestStartSecR,
              cacheable,
              cr,
              DashboardState.CACHE_TTL_SEC,
              prefixShaR,
              toolsShaR,
              { pxPrefixSha: t.cache_prefix_sha8, model: t.model, cacheCreateTokens: cc },
            );
            baselineInputEff = creditSaving
              ? computeBaselineInputEffWithCacheTier(
                  baselineOpt as number,
                  cacheable,
                  inp,
                  cc,
                  cr,
                  warmR,
                  prevCacheableR,
                  cc1h,
                  cc5m,
                  readRateR,
                  writeRateR,
                )
              : actualInputEff;
            let syntheticRawBaselineR = 0;
            if (!haveBaseline && compressed && haveUsage && (hygieneTok > 0 || hydrationTok > 0) && imageCount === 0) {
              haveBaseline = true;
              creditRawSaving = true;
              syntheticRawBaselineR = Math.max(0, inp + cc + cr + hygieneTok - hydrationTok);
              if (priced) {
                creditSaving = true;
                if (warmR && cr === 0) {
                  const unproxiedRawR = Math.max(0, inp + cc + hygieneTok - hydrationTok);
                  const reusedTargetR = prevCacheableR > 0 ? prevCacheableR : (warmthPrevR?.observedCachedTokens ?? 0);
                  if (reusedTargetR > 0) {
                    const reusedR = Math.min(unproxiedRawR, reusedTargetR);
                    const createRateR = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateR) : 1.0;
                    baselineInputEff = reusedR * readRateR + (unproxiedRawR - reusedR) * createRateR;
                  } else {
                    const createRateR = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateR) : 1.0;
                    baselineInputEff = actualInputEff + hygieneTok * readRateR - hydrationTok * createRateR;
                  }
                } else {
                  const deltaWeightR = cr > 0
                    ? readRateR
                    : cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateR) : 1.0;
                  const newRateR = cc > 0 ? (cc1h > 0 && cc1h >= cc ? 2.0 : writeRateR) : 1.0;
                  baselineInputEff = actualInputEff + hygieneTok * deltaWeightR - hydrationTok * newRateR;
                }
              }
            }
            if (typeof sidR === 'string' && sidR.length > 0 && haveUsage) {
              this.lruSet(
                this.baselineWarmth,
                sidR,
                {
                  ts: completionSecR,
                  cacheable: probeOk && cacheable > 0 ? cacheable : (warmthPrevR?.cacheable ?? 0),
                  prefixSha: prefixShaR ?? warmthPrevR?.prefixSha,
                  toolsSha: toolsShaR ?? warmthPrevR?.toolsSha,
                  pxPrefixSha: t.cache_prefix_sha8 ?? warmthPrevR?.pxPrefixSha,
                  model: t.model ?? warmthPrevR?.model,
                  ttlSec: observedCacheTtlSec(cc1h, warmthPrevR?.ttlSec),
                  observedCachedTokens: cr > 0 || cc > 0 ? cr + cc : warmthPrevR?.observedCachedTokens,
                },
                DashboardState.SESSION_CAP,
              );
            }
            outputEquiv = haveUsage && aPricingR.priced ? out * aPricingR.rates.output : 0;
            rawActual = inp + cc + cr;
            rawBaseline = probeOk && baselineOpt !== undefined
              ? baselineOpt
              : (creditRawSaving && (hygieneTok > 0 || hydrationTok > 0) ? syntheticRawBaselineR : 0);
            baselineForRow = rawBaseline;
            cacheReadForRow = cr;
            warmForRow = warmR;
          }

          const hygieneStages = Array.isArray(t.text_hygiene_stages)
            ? t.text_hygiene_stages.filter((s): s is string => typeof s === 'string')
            : undefined;
          const { opticalCompressed, textOnlyCompressed, compressionMode } = this.classifyCompressionMode(
            compressed,
            imageCount,
            hygieneTok,
            hygieneStages,
            t.reason,
          );
          const dollarEligible = !google || priceMode() === 'kosha';
          const textMeas = finiteOptNum(t.text_chars_measured);
          const thinkMeas = finiteOptNum(t.thinking_chars_measured);
          const toolMeas = finiteOptNum(t.tool_use_chars_measured);
          const redactMeas = finiteOptNum(t.redacted_block_count_measured);
          const hasMeas =
            textMeas !== undefined ||
            thinkMeas !== undefined ||
            toolMeas !== undefined ||
            redactMeas !== undefined;
          const measurement = hasMeas
            ? {
                textChars: textMeas ?? 0,
                thinkingChars: thinkMeas ?? 0,
                toolUseChars: toolMeas ?? 0,
                redactedBlockCount: redactMeas ?? 0,
              }
            : undefined;
          const cliffUsd = finiteNum(t.cliff_saved_usd);
          const cliffAvoided = cliffUsd > 0 || t.cliff_avoided_at !== undefined;

          this.recordAccumulators({
            model: t.model,
            eventMs,
            compressed,
            opticalCompressed,
            textOnlyCompressed,
            haveUsage,
            creditSaving,
            creditRawSaving,
            priced,
            dollarEligible,
            actualInputEff,
            baselineInputEff,
            outputEquiv,
            rawActual,
            rawBaseline,
            inp,
            out,
            cc,
            cr,
            cc1h,
            cachedTok,
            writeTok,
            googleOrGpt: google || gpt,
            sid: (t as { first_user_sha8?: string }).first_user_sha8,
            hygieneTok,
            hygieneChars,
            hydrationTok,
            baselineSource: t.baseline_source,
            cliffAvoided,
            cliffUsd,
            cohort: t.cohort,
            sessionKey: (t as { session_key?: string }).session_key,
            statusOk: t.status >= 200 && t.status < 300,
            rawInputTokens: rawActual,
            rawCacheReadTokens: google || gpt ? cachedTok : cr,
            prefixAttribution: t.prefix_attribution,
            stageMs: t.stage_ms,
            budgetExceeded: t.transform_budget_exceeded,
            transformMs: t.transform_ms,
            measurement,
            replayDayCollector,
            liveDateKey: replayLiveDateKey,
          });

          if (tailBuffer.length >= RECENT_CAP) tailBuffer.shift();
          tailBuffer.push({
            t,
            eventMs,
            compressed,
            haveUsage,
            haveBaseline,
            creditSaving,
            actualInputEff,
            baselineInputEff,
            rawActual,
            rawBaseline,
            baselineForRow,
            cacheReadForRow,
            warmForRow,
            out,
            imageCount,
            opticalCompressed,
            compressionMode,
            hygieneStages,
            gpt,
            google,
          });
        }
      } catch {
        // One unreadable/corrupt rotated file must never prevent replaying newer candidates.
        continue;
      }
    }
    if (!anyReadable) return;

    if (seedRecentFromRollup.length > 0 && tailBuffer.length < RECENT_CAP) {
      const firstNewTs = tailBuffer.length > 0 ? tailBuffer[0]!.eventMs / 1000 : Infinity;
      const keepFromRollup = seedRecentFromRollup
        .filter((r) => r.ts < firstNewTs)
        .slice(-(RECENT_CAP - tailBuffer.length));
      for (const r of keepFromRollup) {
        this.recent.push(r);
      }
    }

    // Construct RecentRow / ContextMapData only for the trailing RECENT_CAP entries.
    for (const item of tailBuffer) {
      const {
        t, eventMs, compressed, haveUsage, haveBaseline, creditSaving,
        actualInputEff, baselineInputEff, rawActual, rawBaseline, baselineForRow,
        cacheReadForRow, warmForRow, out, imageCount, opticalCompressed,
        compressionMode, hygieneStages, gpt, google,
      } = item;
      let imgId: number | undefined;
      if (compressed && haveUsage && imageCount > 0) {
        imgId = this.nextImageId++;
        const rawBuckets = (t as { bucket_chars?: unknown }).bucket_chars;
        const safeBuckets: Record<string, number> = {};
        if (rawBuckets && typeof rawBuckets === 'object' && !Array.isArray(rawBuckets)) {
          for (const [k, v] of Object.entries(rawBuckets as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v)) safeBuckets[k] = v;
          }
        }
        const rawRc = (t as { responses_composition?: unknown }).responses_composition as
          | ContextMapData['responsesComposition']
          | undefined;
        const rc = rawRc && typeof rawRc === 'object' && !Array.isArray(rawRc) ? rawRc : undefined;
        this.contextHistory.push({
          id: imgId,
          baselineTokens: baselineForRow,
          realInput: rawActual,
          baselineInputEff,
          actualInputEff,
          haveBaseline,
          cacheRead: cacheReadForRow,
          warm: warmForRow,
          output: out,
          imageCount,
          nativeImages: finiteOptNum((t as { native_images?: unknown }).native_images),
          wireImages: finiteOptNum((t as { wire_images?: unknown }).wire_images),
          imageBudgetSkips: finiteOptNum((t as { image_budget_skips?: unknown }).image_budget_skips),
          baselineImagedTokens: finiteOptNum((t as { baseline_imaged_tokens?: unknown }).baseline_imaged_tokens),
          buckets: safeBuckets,
          imageIds: [],
          compressed,
          model: t.model,
          responsesComposition: rc,
          responsesUnexplainedTokens: rc
            ? Math.max(0, rawBaseline - finiteNum(rc.totalLocal))
            : undefined,
          restored: true,
        });
        if (this.contextHistory.length > RECENT_CAP) {
          this.contextHistory.splice(0, this.contextHistory.length - RECENT_CAP);
        }
      }
      const statusNum = finiteOptNum(t.status);
      const row: RecentRow = {
        ts: eventMs / 1000,
        method: typeof t.method === 'string' ? t.method : 'POST',
        path: t.path,
        model: typeof t.model === 'string' ? t.model : undefined,
        status: statusNum !== undefined ? Math.trunc(statusNum) : 0,
        compressed,
        cc_added: opticalCompressed ? 1 : undefined,
        image_count: imageCount,
        compression_mode: compressionMode,
        ...(hygieneStages && hygieneStages.length > 0 ? { text_hygiene_stages: [...hygieneStages] } : {}),
        input_tokens: finiteOptNum(t.input_tokens),
        output_tokens: finiteOptNum(t.output_tokens),
        cache_create: finiteOptNum(t.cache_create_tokens),
        cache_read: gpt || google ? cacheReadForRow : finiteOptNum(t.cache_read_tokens),
        actual_input: haveUsage ? round1(actualInputEff) : undefined,
        baseline_input: creditSaving ? round1(baselineInputEff) : undefined,
        session_saved_so_far_delta: creditSaving ? round1(baselineInputEff - actualInputEff) : undefined,
        img_id: imgId,
        img_ids: imgId !== undefined ? [imgId] : undefined,
      };
      this.recent.push(row);
      if (this.recent.length > RECENT_CAP) this.recent.shift();
      if (localDateKey(eventMs) < replayLiveDateKey) {
        pastRecentTail.push({ ...row });
        if (pastRecentTail.length > RECENT_CAP) pastRecentTail.shift();
      }
    }

    if (!sealBoundaryCaptured && !sawLiveDayEvents) {
      this.captureSealBoundarySnapshots();
      sealBoundaryCaptured = true;
    }
    if (pastRecentTail.length > 0) {
      const merged = [
        ...(this.sealedRecentTail ?? []),
        ...pastRecentTail,
      ];
      this.sealedRecentTail = merged.slice(-RECENT_CAP);
    }

    let sealedNewPastDays = false;
    for (const [dateKey, entry] of [...replayDayCollector.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (dateKey >= replayLiveDateKey) continue;
      if (this.sealedDays.has(dateKey)) continue;
      const sealed = this.buildSealedDayRecord(
        dateKey,
        this.dailyByDateModel.get(dateKey),
        this.dailyOtherSupported.get(dateKey) === true,
        entry.modelTotals,
        entry.otherSupported,
        entry.baselineSources,
        entry.budgetExceededEvents,
      );
      this.sealedDays.set(dateKey, sealed);
      sealedNewPastDays = true;
    }

    const nextTodayOffset =
      firstTodayByteOffset !== null
        ? firstTodayByteOffset
        : Math.min(mainStat?.size ?? 0, mainFileReadBytes > 0 ? mainFileReadBytes : (mainStat?.size ?? 0));
    const offsetChanged = nextTodayOffset !== this.todayByteOffset;
    this.todayByteOffset = nextTodayOffset;
    if (mainStat) {
      this.eventsFileInode = mainStat.ino;
      this.eventsSizeAtSeal = mainStat.size;
    }
    if (this.rollupFilePath && this.sealedDays.size > 0 && (!canSeekOffset || sealedNewPastDays || offsetChanged)) {
      this.rollupWriteChain = this.rollupWriteChain
        .then(() => saveDailyRollupFileAtomic(this.rollupFilePath!, this.buildRollupSnapshot()))
        .catch(() => undefined);
      await this.rollupWriteChain;
    }
  }

  // ---- HTTP handlers ------------------------------------------------------

  /**
   * Per-session "what's happening right now" payload backing the
   * `SessionSummary` panel. Scopes the dollar-weighted savings ratio + the
   * per-bucket char attribution + the passthrough-reason histogram to the
   * most-recently-active session (tracked via `info.firstUserSha8`) so the
   * top-of-dashboard headline reflects the live session rather than stale
   * lifetime aggregates from a previous run.
   *
   * Returns `{ sessionId: null, message: 'no active session yet' }` when no
   * events have been received yet (or the first events were all untagged —
   * cold start, probe failures) — `update()` only sets `currentSessionId`
   * when a `firstUserSha8`-tagged event lands. The client renders a stale
   * panel rather than zeroes when a session goes idle (NO `lastSeen >
   * threshold` check here; see comment in `update()` for the rationale).
   */
  serveCurrentSessionJson(): Response {
    if (!this.currentSessionId) {
      return jsonResponse({
        sessionId: null,
        message: 'no active session yet',
      });
    }
    const s = this.lruGet(this.sessions, this.currentSessionId);
    if (!s) {
      return jsonResponse({ sessionId: null, message: 'no active session yet' });
    }
    // Headline payload: the same dollar-weighted baseline/actual input
    // accumulators the global Totals block exposes, plus the honest
    // denominator (`baselineMeasuredCount` — only requests that carried a
    // baseline measurement). We ALSO ship the ALL-rows session bill
    // (`allActualInputWeighted` + `allOutputWeighted`) so the Svelte panel
    // can compute saved-% against the full session bill instead of just
    // the measured slice — matching the global `saved_pct_of_all_spend`
    // math but scoped to one session. The Svelte panel does the dollar
    // conversion itself so we don't round-trip pricing through the wire.
    return jsonResponse({
      sessionId: s.sessionId,
      baselineInputWeighted: s.baselineInputWeighted,
      actualInputWeighted: s.actualInputWeighted,
      baselineMeasuredCount: s.baselineMeasuredCount,
      allActualInputWeighted: s.allActualInputWeighted,
      allOutputWeighted: s.allOutputWeighted,
      rawActualTokens: s.rawActualTokens,
      rawBaselineTokens: s.rawBaselineTokens,
      rawOutputTokens: s.rawOutputTokens,
    });
  }

  serveStats(): Response {
    // Two headline numbers, derived from the same per-event accumulators:
    //
    //   saved_pct_input_only = Σ saved / Σ baseline_input_eff × 100
    //     What the proxy actually saved on the slice it can move (input).
    //     Numerator = input tokens we didn't pay for (cache-aware).
    //     Denominator = input tokens we WOULD have paid (cache-aware).
    //     Output is excluded because the proxy doesn't touch it.
    //
    //   saved_pct_of_total_bill = Σ saved / Σ (baseline_input + output × 5) × 100
    //     What share of the TOTAL bill the proxy saved. Honest counter to the
    //     input-only number: on output-heavy sessions (long thinking blocks,
    //     big edits) the percentage shrinks because output dominates.
    //
    //   token_equivalent_total = Σ (actual_input + output × 5)
    //     What Anthropic's weekly limit actually meters — input × 1.0 +
    //     output × 5.0 (the same ratio as the per-MTok price card). This is
    //     the number that moves your "%% used this week" indicator.
    const totals = this.enabledTotals();
    const baseline = totals.baselineInputWeighted;
    const actual = totals.actualInputWeighted;
    const output = totals.outputWeighted; // already × OUTPUT_TOKEN_RATE
    const saved = baseline - actual;
    const pricedBaseline = totals.pricedBaselineInputWeighted;
    const pricedActual = totals.pricedActualInputWeighted;
    const pricedOutput = totals.pricedOutputWeighted;
    const pricedSaved = pricedBaseline - pricedActual;
    const pctInput = baseline > 0 ? (saved / baseline) * 100 : 0;
    const baselineTotal = baseline + output;
    const actualTotal = actual + output;
    const pricedBaselineTotal = pricedBaseline + pricedOutput;
    const pctTotal = pricedBaselineTotal > 0 ? (pricedSaved / pricedBaselineTotal) * 100 : 0;

    // Share-of-all-spend: honest denominator. The numerator can only credit
    // savings against rows where we have a probe baseline (otherwise it's
    // estimation), but the denominator MUST include every request the user
    // actually paid for — including passthrough rows, probe-failed rows,
    // and untransformed turns the gate said no to. Otherwise the headline
    // answers "did inkling help on the rows where it ran" instead of
    // "did inkling move my real bill". The first is a cherry-pick.
    const allBaselineEquiv = totals.allBaselineEquivalentWeighted;
    const allActual = totals.allActualInputWeighted;
    const allOutput = totals.allOutputWeighted;
    // Denominator = counterfactual all-rows bill: what the user would have
    // paid with no inkling. Bounded ratio at 100%; a single cold-miss
    // compressed request on an otherwise empty session shows ~99% saved,
    // not 280%.
    const allCounterfactualBill = allBaselineEquiv + allOutput;
    const pctAllSpend =
      allCounterfactualBill > 0 ? (pricedSaved / allCounterfactualBill) * 100 : 0;

    // Direct observed split — actual $ per request, partitioned by which
    // path ran. Token-equivalent (input × 1.0 + cache_create × 1.25 +
    // cache_read × 0.10 + output × 5) → $ at the assumed Opus 4.7 input
    // rate. Same $/Mtok rate is applied to both buckets, so the bias from
    // the rate assumption cancels in the delta. Selection bias from the
    // gate is NOT cancelled — the operator interprets that via the
    // sample-count caveat below.
    const compressedTokenEquiv =
      totals.compressedActualInputWeighted +
      totals.compressedOutputWeighted;
    const passthroughTokenEquiv =
      totals.passthroughActualInputWeighted +
      totals.passthroughOutputWeighted;
    const compressedActualUsd = priceMode() === 'kosha'
      ? totals.compressedActualUsdKosha
      : (compressedTokenEquiv * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
    const passthroughActualUsd = priceMode() === 'kosha'
      ? totals.passthroughActualUsdKosha
      : (passthroughTokenEquiv * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
    const compressedAvgUsd =
      totals.compressedPaidRequests > 0
        ? compressedActualUsd / totals.compressedPaidRequests
        : 0;
    const passthroughAvgUsd =
      totals.passthroughPaidRequests > 0
        ? passthroughActualUsd / totals.passthroughPaidRequests
        : 0;
    // Sufficient-sample threshold is a soft heuristic. 20 paid requests per
    // bucket is enough to see a real effect on Opus 4.7 traffic (a single
    // big cold-miss can dominate at lower n). Below this, the UI shows the
    // bucket numbers but hides the delta and surfaces "small sample".
    const SUFFICIENT = 20;
    const splitSufficient =
      totals.compressedPaidRequests >= SUFFICIENT &&
      totals.passthroughPaidRequests >= SUFFICIENT;
    const splitDeltaUsd = compressedAvgUsd - passthroughAvgUsd;

    const nowMs = Date.now();
    const todayDate = new Date(nowMs);
    const todayKey = localDateKey(nowMs);
    this.maybeRolloverDay(todayKey);

    const summarizeBucketMap = (
      byModelMap: Map<string, DailyBucket> | undefined,
      otherSupported: boolean,
    ) => {
      const sum = emptyDailyBucket();
      const slices: Array<{ model: string; requests: number; saved_tokens: number; saved_usd: number }> = [];
      if (byModelMap) {
        for (const [model, b] of byModelMap) {
          if (!this.isModelIncludedInStats(model, b.textHygieneSavedTokens, otherSupported)) {
            continue;
          }
          addDailyBucketInPlace(sum, b);
          if (b.requests > 0) {
            const mSavedTok = b.baselineInputWeighted - b.actualInputWeighted;
            const mPricedSavedTok = b.pricedBaselineInputWeighted - b.pricedActualInputWeighted;
            const mUsd = priceMode() === 'kosha'
              ? b.pricedSavedUsd
              : (mPricedSavedTok * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
            slices.push({
              model: model || 'unknown',
              requests: b.requests,
              saved_tokens: round4(mSavedTok),
              saved_usd: round6(mUsd),
            });
          }
        }
      }
      slices.sort((a, b) =>
        Math.abs(b.saved_usd) !== Math.abs(a.saved_usd)
          ? Math.abs(b.saved_usd) - Math.abs(a.saved_usd)
          : Math.abs(b.saved_tokens) - Math.abs(a.saved_tokens),
      );
      const savedTok = sum.baselineInputWeighted - sum.actualInputWeighted;
      const pricedSavedTok = sum.pricedBaselineInputWeighted - sum.pricedActualInputWeighted;
      const usd = priceMode() === 'kosha'
        ? sum.pricedSavedUsd
        : (pricedSavedTok * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
      return {
        requests: sum.requests,
        compressed: sum.compressed,
        imaged: sum.imaged,
        text_compressed: sum.textCompressed,
        baseline_input_weighted: round4(sum.baselineInputWeighted),
        actual_input_weighted: round4(sum.actualInputWeighted),
        saved_tokens: round4(savedTok),
        raw_saved_tokens: Math.round(sum.rawSavedTokens),
        saved_pct: sum.baselineInputWeighted > 0 ? round6((savedTok / sum.baselineInputWeighted) * 100) : 0,
        saved_usd: round6(usd),
        cliff_saved_usd: round4(sum.cliffSavedUsd),
        ...(slices.length > 0 ? { top_models: slices.slice(0, 4) } : {}),
      };
    };

    const buildDailyPoint = (dateKey: string): DailySavingsPoint => ({
      date: dateKey,
      ...summarizeBucketMap(
        this.dailyByDateModel.get(dateKey),
        this.dailyOtherSupported.get(dateKey) === true,
      ),
      is_today: dateKey === todayKey,
    });

    const daily: DailySavingsPoint[] = [];
    for (let offset = DAILY_CHART_DAYS - 1; offset >= 0; offset--) {
      const d = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() - offset);
      daily.push(buildDailyPoint(localDateKey(d.getTime())));
    }

    const historyDates = new Set<string>(this.dailyByDateModel.keys());
    historyDates.add(todayKey);
    const daily_history: DailySavingsPoint[] = [...historyDates]
      .filter((k) => k <= todayKey)
      .sort((a, b) => a.localeCompare(b))
      .map(buildDailyPoint);

    const currentHour = todayDate.getHours();
    const hourly_today: HourlySavingsPoint[] = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      ...summarizeBucketMap(
        this.hourlyTodayByModel[h],
        this.hourlyTodayOtherSupported[h] === true,
      ),
      is_current_hour: h === currentHour,
    }));

    const rollup_relay: RollupRelayInfo = {
      sealed_days: this.sealedDays.size,
      last_sealed_date: this.rollupLastSealedDate,
      live_date: this.activeDateKey,
      cache_hit: this.rollupCacheHit,
      ...(this.preservedPreRotationDays > 0
        ? { preserved_pre_rotation_days: this.preservedPreRotationDays }
        : {}),
    };

    type ModelStatsWithPricing = ModelStatsPayload & {
      priced: boolean;
      price_source: PriceSource;
      usd_priced_requests: number;
      usd_unpriced_requests: number;
      hydration_tokens: number;
    };
    // Accumulate at full precision. Rounding small cached savings once per day
    // would make the seven-day total disagree with the same requests in a session.
    const buildModelRows = (days?: number): Record<string, ModelStatsWithPricing> => {
      const sums = new Map<string, DailyBucket>();
      const addModels = (source: ReadonlyMap<string, DailyBucket | Totals>, otherSupported: boolean) => {
        for (const [model, src] of source) {
          if (!this.isModelIncludedInStats(model, src.textHygieneSavedTokens, otherSupported)) continue;
          const key = model || 'unknown';
          const sum = sums.get(key) ?? emptyDailyBucket();
          addDailyBucketInPlace(sum, 'compressed' in src ? src : {
            ...src,
            compressed: src.compressedRequests,
            imaged: src.imagedRequests,
            textCompressed: src.textCompressedRequests,
          });
          sums.set(key, sum);
        }
      };
      if (days === undefined) {
        addModels(this.totalsByModel, this.otherHasSupportedModel);
      } else {
        for (let offset = days - 1; offset >= 0; offset--) {
          const date = new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate() - offset);
          const key = localDateKey(date.getTime());
          const daily = this.dailyByDateModel.get(key);
          if (daily) addModels(daily, this.dailyOtherSupported.get(key) === true);
        }
      }

      const rows: Record<string, ModelStatsWithPricing> = Object.create(null);
      for (const [key, src] of sums) {
        const saved = src.baselineInputWeighted - src.actualInputWeighted;
        const usd = priceMode() === 'kosha'
          ? src.pricedSavedUsd
          : ((src.pricedBaselineInputWeighted - src.pricedActualInputWeighted) * ASSUMED_INPUT_USD_PER_MTOK) / 1e6;
        rows[key] = {
          requests: src.requests,
          compressed: src.compressed,
          imaged: src.imaged,
          text_compressed: src.textCompressed,
          baseline_input_weighted: round4(src.baselineInputWeighted),
          actual_input_weighted: round4(src.actualInputWeighted),
          saved_tokens: round4(saved),
          raw_saved_tokens: Math.round(src.rawSavedTokens),
          saved_pct: src.baselineInputWeighted > 0 ? round6((saved / src.baselineInputWeighted) * 100) : 0,
          saved_usd: round6(usd),
          cliff_avoided_events: src.cliffAvoidedEvents,
          cliff_saved_usd: round4(src.cliffSavedUsd),
          priced: isPricedModel(key) && (src.usdUnpricedRequests === 0 || src.usdPricedRequests > 0),
          price_source: priceSourceFor(key),
          usd_priced_requests: src.usdPricedRequests,
          usd_unpriced_requests: src.usdUnpricedRequests,
          hydration_tokens: src.hydrationTokens,
        };
      }
      return rows;
    };

    const uptimeSec = nowMs / 1000 - totals.startedAt;
    const payload = {
      requests: totals.requests,
      compressed_requests: totals.compressedRequests,
      imaged_requests: totals.imagedRequests,
      text_compressed_requests: totals.textCompressedRequests,
      baseline_input_weighted: round4(baseline),
      actual_input_weighted: round4(actual),
      saved_input_tokens: round4(saved),
      raw_saved_tokens: Math.round(totals.rawSavedTokens),
      // saved_pct kept for back-compat with existing dashboard HTML; it is
      // the input-only number. New code should read saved_pct_input_only.
      saved_pct: round6(pctInput),
      saved_pct_input_only: round6(pctInput),
      saved_pct_of_total_bill: round6(pctTotal),
      // Honest "share of total bill saved" — measured-rows numerator over
      // ALL paid requests in the denominator (compressed + passthrough +
      // probe-failed). This is the number users actually want when they
      // ask "is inkling helping". Negative when flap-pollution from
      // passthrough turns exceeds the collapse win on measured turns.
      saved_pct_of_all_spend: round6(pctAllSpend),
      all_baseline_equivalent_weighted: round4(allBaselineEquiv),
      all_actual_input_weighted: round4(allActual),
      all_output_weighted: round4(allOutput),
      all_usage_requests: totals.allUsageRequests,
      // Direct observed split — replaces "share of spend saved" as the
      // headline. Total actual $ and average $/req per path, plus a delta
      // gated on `split_sufficient_sample`. No counterfactual: each
      // bucket is what each path actually billed.
      compressed_paid_requests: totals.compressedPaidRequests,
      passthrough_paid_requests: totals.passthroughPaidRequests,
      compressed_actual_usd: round6(compressedActualUsd),
      passthrough_actual_usd: round6(passthroughActualUsd),
      compressed_avg_usd_per_request: round6(compressedAvgUsd),
      passthrough_avg_usd_per_request: round6(passthroughAvgUsd),
      compressed_minus_passthrough_avg_usd: round6(splitDeltaUsd),
      split_sufficient_sample: splitSufficient,
      split_min_sample_per_bucket: SUFFICIENT,
      // Legacy: every saved token at the assumed $10/MTok. Kosha: each row at
      // its own model's input price; unpriced rows are left out and counted.
      saved_usd: round6(priceMode() === 'kosha'
        ? totals.pricedSavedUsd
        : (pricedSaved * ASSUMED_INPUT_USD_PER_MTOK) / 1e6),
      output_weighted: round4(output),
      baseline_token_equivalent: round4(baselineTotal),
      actual_token_equivalent: round4(actualTotal),
      pricing_assumptions: {
        input_per_mtok: ASSUMED_INPUT_USD_PER_MTOK,
        output_multiplier: OUTPUT_TOKEN_RATE,
        cache_write_5m_multiplier: 1.25,
        cache_write_1h_multiplier: 2.0,
        cache_read_multiplier: 0.1,
        source: 'docs.anthropic.com/en/docs/about-claude/pricing (verified 2026-05-19)',
        price_mode: priceMode(),
        price_snapshot: PRICE_SNAPSHOT,
        runtime_overlay_snapshot: getRuntimePriceOverlay()?.snapshot ?? null,
        runtime_overlay_added_models: getRuntimePriceOverlay()?.addedModels ?? 0,
        runtime_overlay_updated_models: getRuntimePriceOverlay()?.updatedModels ?? 0,
        usd_priced_requests: totals.usdPricedRequests,
        usd_unpriced_requests: totals.usdUnpricedRequests,
      },
      // Honest output measurement — char counts from the SSE/JSON scanner,
      // independent of Anthropic's `usage.output_tokens`. Surfaces the gap
      // the May-2026 weekly-meter audit hypothesized (redacted_thinking adds
      // billed tokens that we can't see). `events_with_measurement` lets the
      // operator weigh how representative the numbers are; when it's near
      // `requests`, the gap is real. When it's 0, the scanner never landed
      // (5xx-heavy session, no /v1/messages traffic).
      measured_text_chars: totals.textCharsMeasured,
      measured_thinking_chars: totals.thinkingCharsMeasured,
      measured_tool_use_chars: totals.toolUseCharsMeasured,
      measured_redacted_block_count: totals.redactedBlockCountMeasured,
      events_with_measurement: totals.eventsWithMeasurement,
      text_hygiene_saved_tokens: totals.textHygieneSavedTokens,
      text_hygiene_saved_chars: totals.textHygieneSavedChars,
      hydration_tokens: totals.hydrationTokens,
      baseline_sources: Object.fromEntries(this.baselineSources),
      cohort_comparison: this.cohortComparison.summarize(),
      stage_latency_ms: summarizeStageLatencies(this.stageLatencies),
      budget_exceeded_events: this.budgetExceededEvents,
      imaging_health: imagingHealthIssues(),
      rsi_governor: rsiGovernorSummary(),
      cliff_avoided_events: totals.cliffAvoidedEvents,
      cliff_saved_usd: round4(totals.cliffSavedUsd),
      uptime_sec: uptimeSec,
      compression_enabled: this.compressionEnabled,
      allowed_models: getAllowedModelBases(),
      enabled_providers: getEnabledProviders(),
      by_model: buildModelRows(),
      by_model_today: buildModelRows(1),
      by_model_7d: buildModelRows(7),
      today: daily[daily.length - 1],
      daily,
      hourly_today,
      daily_history,
      rollup_relay,
      // Rendered-page cache — a live process gauge, not a fold over the event
      // ring, so it is the one number here that survives no traffic at all.
      // `max_bytes` ships alongside `bytes` because utilisation is the actionable
      // reading: a hit rate near zero means something different when the budget is
      // full (working set too big) than when `oversized` is climbing (a single
      // render exceeds the whole budget and is never stored).
      render_cache: {
        ...renderCacheStats(),
        max_bytes: renderCacheMaxBytes(),
      },
    };
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
      },
    });
  }

  serveRecent(): Response {
    const latest = this.images[this.images.length - 1];
    const payload = {
      recent: this.recent,
      has_preview: latest !== undefined,
      preview_meta: latest?.meta ?? '',
      // Image ids currently resident in the ring. The dashboard uses this to
      // tell which RecentRow.img_id values still resolve — older ones have
      // been evicted and their "view" button should be disabled.
      image_ids: this.images.map((im) => im.id),
    };
    return jsonResponse(payload);
  }

  /** GET /proxy-latest-png[?id=N] — raw PNG from the image ring. With no id
   *  (or an unknown id) the latest render is returned; ?id=N pulls that
   *  specific image while it's still in the ring. 404 once evicted. */
  servePng(id?: number): Response {
    // Cropping is done client-side via CSS (object-position + overflow:hidden).
    // Python decoded the PNG to crop server-side; we skip that to avoid
    // pulling a PNG decoder back in — the CSS approach renders identically.
    const entry =
      id !== undefined
        ? this.images.find((im) => im.id === id)
        : this.images[this.images.length - 1];
    if (!entry) {
      return new Response('no image yet', {
        status: 404,
        headers: {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'cross-origin-resource-policy': 'same-origin',
        },
      });
    }
    return new Response(entry.png as unknown as BodyInit, {
      headers: {
        'content-type': 'image/png',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
      },
    });
  }

  /** GET /api/image-source[?id=N] — the source text the PNG was rendered
   *  from, so the operator can see the text → image conversion side by side.
   *  Falls back to the latest image; 404 if evicted or text wasn't captured. */
  serveImageSource(id?: number): Response {
    const entry =
      id !== undefined
        ? this.images.find((im) => im.id === id)
        : this.images[this.images.length - 1];
    if (!entry || entry.sourceText === undefined) {
      return jsonResponse({ error: 'no source text' }, 404);
    }
    return jsonResponse({ id: entry.id, meta: entry.meta, source_text: entry.sourceText });
  }

  serveHtml(port: number): Response {
    return htmlResponse(renderPage(port, dashboardHostLabel()));
  }

  /** GET /fragments/<name> — server-rendered htmx fragments. Each one reuses
   *  the corresponding JSON endpoint's payload (via Response.json()) so the
   *  HTML and JSON surfaces can't drift apart. */
  async serveFragment(name: string, url: URL, port: number): Promise<Response> {
    switch (name) {
      case 'toggle':
        return htmlResponse(renderToggleFragment(this.compressionEnabled));
      case 'models':
        return htmlResponse(
          renderModelsFragment(
            getAllowedModelBases(),
            getConfiguredModelBases(),
            this.compressionEnabled,
            listProviderStatuses(),
          ),
        );
      case 'plugins': {
        const plugins = this.hooks.listPlugins
          ? this.hooks.listPlugins()
          : mergeStagePlugins([], this.pluginOverrides);
        return htmlResponse(renderPluginsFragment(plugins));
      }
      case 'context-map': {
        const reqParam = url.searchParams.get('req');
        if (reqParam) {
          // Explicit request: show ONLY that one. If its breakdown was evicted
          // or never recorded (no usage on that completion), say so — don't
          // silently fall back to the latest request's data under its label.
          const found = this.contextHistory.find((h) => h.id === Number(reqParam));
          return htmlResponse(renderContextMapFragment(found, this.contextHistory, !found));
        }
        // No specific request → default to the latest.
        return htmlResponse(
          renderContextMapFragment(this.contextHistory[this.contextHistory.length - 1], this.contextHistory),
        );
      }
      case 'session-summary': {
        // Lifetime hero — same cumulative payload as the header strip so the
        // headline and the "$ saved" tiles never disagree and it stops jumping.
        const s = (await this.serveStats().json()) as StatsPayload;
        return htmlResponse(renderSessionSummaryFragment(s));
      }
      case 'header': {
        const s = (await this.serveStats().json()) as StatsPayload;
        return htmlResponse(renderHeaderFragment(s, port));
      }
      case 'analytics': {
        const s = (await this.serveStats().json()) as StatsPayload;
        return htmlResponse(renderAnalyticsFragment(s));
      }
      case 'recent': {
        const r = (await this.serveRecent().json()) as RecentPayload;
        return htmlResponse(renderRecentFragment(r));
      }
      case 'latest': {
        const r = (await this.serveRecent().json()) as RecentPayload;
        const pinRaw = url.searchParams.get('pin');
        const pinNum = pinRaw != null && pinRaw !== '' ? Number(pinRaw) : NaN;
        const pin = Number.isFinite(pinNum) ? pinNum : null;
        const showSource = url.searchParams.get('source') === '1';
        let sourceText: string | null = null;
        if (showSource) {
          const entry =
            pin != null
              ? this.images.find((im) => im.id === pin)
              : this.images[this.images.length - 1];
          sourceText = entry?.sourceText ?? null;
        }
        return htmlResponse(renderLatestFragment({ payload: r, pin, showSource, sourceText }));
      }
      case 'sessions': {
        const res = await this.serveSessionsJson();
        if (!res.ok) return htmlResponse(`<div class="status">sessions unavailable</div>`);
        const p = (await res.json()) as SessionsPayload;
        return htmlResponse(renderSessionsFragment(p));
      }
      case 'stats': {
        const res = await this.serveApiStats();
        const p = (await res.json()) as FullStatsPayload;
        return htmlResponse(renderStatsTableFragment(p));
      }
      default:
        return new Response('unknown fragment', { status: 404 });
    }
  }

  // ---- session / cleanup endpoints --------------------------------------
  //
  // Every endpoint below recomputes from disk on demand. The dashboard polls
  // these on a 5s cadence, which is fine for a single-user dev tool — even at
  // ~3k events / 1.5 MB the round-trip is <100ms on a warm SSD.

  private statSig(filePath: string): string | null {
    try {
      const st = fs.statSync(filePath);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return null;
    }
  }

  private eventLogStatSig(eventsFile: string): string | null {
    const rotated = this.statSig(`${eventsFile}.1`);
    const active = this.statSig(eventsFile);
    if (!rotated && !active) return null;
    return `${rotated ?? 'missing'}|${active ?? 'missing'}`;
  }

  private async loadSessionsAggregate(): Promise<AggregateResult> {
    if (!this.paths) {
      return { sessions: new Map(), sidecarsBySession: new Map() };
    }
    const evSig = this.eventLogStatSig(this.paths.eventsFile) ?? 'missing';
    const scSig = this.statSig(this.paths.sidecarDir) ?? 'missing';
    const sig = `${evSig}|${scSig}`;
    if (this.apiSessionsCache && this.apiSessionsCache.sig === sig) {
      return this.apiSessionsCache.result;
    }
    if (this.apiSessionsInFlight && this.apiSessionsInFlight.sig === sig) {
      return this.apiSessionsInFlight.promise;
    }
    const p = aggregateSessions(this.paths);
    this.apiSessionsInFlight = { sig, promise: p };
    try {
      const result = await p;
      const afterEvSig = this.eventLogStatSig(this.paths.eventsFile) ?? 'missing';
      const afterScSig = this.statSig(this.paths.sidecarDir) ?? 'missing';
      if (`${afterEvSig}|${afterScSig}` === sig && evSig !== 'missing') {
        this.apiSessionsCache = { sig, result };
      }
      return result;
    } finally {
      if (this.apiSessionsInFlight?.promise === p) {
        this.apiSessionsInFlight = null;
      }
    }
  }

  /** GET /api/sessions.json — grouped sessions enriched with the Claude Code
   *  cross-reference. The body is the top-level `sessions` array; the client
   *  renders a bar chart of the top savers. */
  async serveSessionsJson(opts: ListOptions = {}): Promise<Response> {
    if (!this.paths) return notConfigured('sessions');
    const [{ sessions }, ccMap] = await Promise.all([
      this.loadSessionsAggregate(),
      this.ccMapFn(),
    ]);
    const rows = filterSessions(sessions, opts);
    const enriched = rows.map((s) => ({
      ...s,
      claudeCode: ccMap.get(s.id) ?? null,
    }));
    return jsonResponse({ sessions: enriched, count: enriched.length });
  }

  /** GET /api/stats.json — full-history aggregate. Migrated from the
   *  former `inkling stats` CLI. */
  async serveApiStats(): Promise<Response> {
    if (!this.paths) return notConfigured('stats');
    const sig = this.eventLogStatSig(this.paths.eventsFile);
    if (!sig) {
      this.apiStatsCache = null;
      return jsonResponse({
        error: 'no events file yet',
        path: this.paths.eventsFile,
      }, 404);
    }
    if (this.apiStatsCache && this.apiStatsCache.sig === sig) {
      return jsonResponse(this.apiStatsCache.body);
    }
    if (this.apiStatsInFlight && this.apiStatsInFlight.sig === sig) {
      const shared = await this.apiStatsInFlight.promise;
      if (!shared) {
        return jsonResponse({
          error: 'no events file yet',
          path: this.paths.eventsFile,
        }, 404);
      }
      return jsonResponse(shared);
    }
    const p = aggregateEventsFile(this.paths.eventsFile).then((result) => {
      if (!result) return null;
      return {
        parsed: result.parsed,
        dropped: result.dropped,
        summary: summaryToJson(result.summary),
      };
    });
    this.apiStatsInFlight = { sig, promise: p };
    try {
      const body = await p;
      if (!body) {
        this.apiStatsCache = null;
        return jsonResponse({
          error: 'no events file yet',
          path: this.paths.eventsFile,
        }, 404);
      }
      if (this.eventLogStatSig(this.paths.eventsFile) === sig) {
        this.apiStatsCache = { sig, body };
      }
      return jsonResponse(body);
    } finally {
      if (this.apiStatsInFlight?.promise === p) {
        this.apiStatsInFlight = null;
      }
    }
  }

  /** GET /api/last-turn.json — latest turn & active session savings summary. */
  serveApiLastTurn(): Response {
    if (!this.paths) return notConfigured('last-turn');
    return jsonResponse(readTurnReport(this.paths.eventsFile));
  }

  /** GET /api/health — live daemon status & runtime metadata. */
  serveHealth(port = 47821): Response {
    return jsonResponse({
      ok: true,
      name: 'fiche',
      version: this.hooks.version ?? defaultDashboardVersion(),
      pid: process.pid,
      host: this.hooks.host ?? '127.0.0.1',
      port,
      uptime_sec: round1(Math.max(0, Date.now() / 1000 - this.startedAt)),
      active_requests: Math.max(0, this.hooks.getActiveRequests?.() ?? 0),
      compression_enabled: this.compressionEnabled,
      price_mode: priceMode(),
      runtime_overlay: getRuntimePriceOverlay()
        ? {
            snapshot: getRuntimePriceOverlay()!.snapshot,
            added_models: getRuntimePriceOverlay()!.addedModels,
            updated_models: getRuntimePriceOverlay()!.updatedModels,
          }
        : null,
      allowed_models: getAllowedModelBases(),
      enabled_providers: getEnabledProviders(),
      events_file: this.paths?.eventsFile ?? null,
    });
  }

  /** GET /api/compression — inspect runtime kill switch. */
  serveCompression(): Response {
    return jsonResponse({ compression_enabled: this.compressionEnabled });
  }

  /** POST /api/compression — flip the runtime kill switch.
   *  Body: { enabled: boolean }. Returns the new state. In-memory only;
   *  restart resets to the default (on). */
  handleCompressionToggle(body: { enabled?: unknown }): Response {
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.enabled !== 'boolean') {
      return jsonResponse({ error: 'enabled must be a boolean' }, 400);
    }
    this.compressionEnabled = body.enabled;
    return jsonResponse({ compression_enabled: body.enabled });
  }

  /** GET /api/models — current allowed model bases + canonical engine catalog. */
  serveModels(): Response {
    const allowed = getAllowedModelBases();
    const configured = getConfiguredModelBases();
    const hygieneActive = isTextHygieneActive();
    const curatedMap = new Map(CURATED_MODEL_CATALOG.map((m) => [m.id, m]));
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const id of [
      ...CURATED_MODEL_CATALOG.map((m) => m.id),
      ...configured,
      ...allowed,
      ...listCalibratedProfiles().map((p) => p.model),
    ]) {
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    const catalog = ids.map((id) => {
      const curated = curatedMap.get(id);
      const cal = getCalibratedProfile(id);
      const tier = readerTier(id);
      let engineMode: 'optical' | 'hybrid' | 'text';
      if (tier === 'text' || cal?.band === 'text-only') {
        engineMode = 'text';
      } else {
        const policy = resolveOpticalHistoryPolicy({
          model: id,
          textHygieneActive: hygieneActive,
        });
        engineMode = policy === 'hybrid' ? 'hybrid' : 'optical';
      }
      const hint =
        engineMode === 'hybrid'
          ? 'Hybrid optical + Text-MMU'
          : engineMode === 'optical'
            ? 'Optical + 4-layer'
            : '4-layer text';
      return {
        id,
        label: curated?.label ?? id,
        family: curated?.family ?? inferModelFamily(id),
        hint,
        engine_mode: engineMode,
      };
    });
    return jsonResponse({
      models: allowed,
      allowed_models: allowed,
      configured_models: configured,
      compression_enabled: this.compressionEnabled,
      catalog,
    });
  }

  /** POST /api/models — update runtime model scope (`{ model, on }` or `{ models: string[] }`). */
  handleModelsApiPost(body: unknown): Response {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'request body must be a JSON object' }, 400);
    }
    const obj = body as Record<string, unknown>;
    if ('models' in obj) {
      if (!Array.isArray(obj.models) || !obj.models.every((m) => typeof m === 'string')) {
        return jsonResponse({ error: 'models must be an array of strings' }, 400);
      }
      const cleaned = (obj.models as string[]).map((s) => s.trim()).filter(Boolean);
      this.applyModelBases(cleaned);
      return this.serveModels();
    }
    if (typeof obj.model === 'string' && obj.model.trim().length > 0 && typeof obj.on === 'boolean') {
      this.handleModelsToggle(obj.model.trim(), obj.on);
      return this.serveModels();
    }
    return jsonResponse(
      { error: 'body must specify { model: string, on: boolean } or { models: string[] }' },
      400,
    );
  }

  /** GET /api/providers — catalog with enabled flags and active provider IDs. */
  serveProviders(): Response {
    return jsonResponse({
      providers: listProviderStatuses(),
      enabled: getEnabledProviders(),
    });
  }

  /** POST /api/providers — toggle one provider (`{ provider, on }`) or set the list (`{ providers: string[] }`). */
  handleProvidersApiPost(body: unknown): Response {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'request body must be a JSON object' }, 400);
    }
    const obj = body as Record<string, unknown>;
    if ('providers' in obj) {
      if (!Array.isArray(obj.providers) || !obj.providers.every((p) => typeof p === 'string')) {
        return jsonResponse({ error: 'providers must be an array of strings' }, 400);
      }
      const parsed = parseProvidersSpec(obj.providers as string[]);
      if (parsed.unknown.length > 0 || parsed.providers === null) {
        return jsonResponse({ error: `unknown provider(s): ${parsed.unknown.join(', ')}` }, 400);
      }
      this.applyEnabledProviders(parsed.providers);
      return this.serveProviders();
    }
    if (typeof obj.provider === 'string' && obj.provider.trim().length > 0 && typeof obj.on === 'boolean') {
      const id = normalizeProviderId(obj.provider);
      if (!id) {
        return jsonResponse({ error: `unknown provider: ${obj.provider.trim()}` }, 400);
      }
      this.handleProvidersToggle(id, obj.on);
      return this.serveProviders();
    }
    return jsonResponse(
      { error: 'body must specify { provider: string, on: boolean } or { providers: string[] }' },
      400,
    );
  }

  /** GET /api/plugins — list built-in pipeline stages, custom plugins, and discovered skills. */
  servePlugins(): Response {
    const plugins = this.hooks.listPlugins
      ? this.hooks.listPlugins()
      : mergeStagePlugins([], this.pluginOverrides);
    return jsonResponse({ plugins });
  }

  /** POST /api/plugins — toggle one plugin/skill (`{ id, enabled }`) or all 3rd-party extensions (`{ scope: 'third-party', enabled }`). */
  handlePluginsApiPost(body: unknown): Response {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ error: 'request body must be a JSON object' }, 400);
    }
    const obj = body as Record<string, unknown>;
    if (obj.scope === 'third-party') {
      if (typeof obj.enabled !== 'boolean') {
        return jsonResponse({ error: 'enabled must be a boolean' }, 400);
      }
      if (this.hooks.setThirdPartyPluginsEnabled) {
        return jsonResponse(this.hooks.setThirdPartyPluginsEnabled(obj.enabled));
      }
      const known = mergeStagePlugins([], this.pluginOverrides);
      let updatedCount = 0;
      for (const p of known) {
        if (!isThirdPartyPlugin(p)) continue;
        this.pluginOverrides[p.id] = obj.enabled;
        updatedCount += 1;
      }
      const plugins = mergeStagePlugins([], this.pluginOverrides);
      return jsonResponse({ updatedCount, enabled: obj.enabled, plugins });
    }
    if (typeof obj.id !== 'string' || !obj.id.trim() || typeof obj.enabled !== 'boolean') {
      return jsonResponse({ error: 'id must be a non-empty string and enabled must be a boolean' }, 400);
    }
    const id = obj.id.trim();
    const enabled = obj.enabled;
    if (this.hooks.setPluginEnabled) {
      const updated = this.hooks.setPluginEnabled(id, enabled);
      if (!updated) return jsonResponse({ error: `unknown plugin: ${id}` }, 404);
      return jsonResponse(updated);
    }
    const known = mergeStagePlugins([], this.pluginOverrides);
    if (!known.some((p) => p.id === id)) {
      return jsonResponse({ error: `unknown plugin: ${id}` }, 404);
    }
    this.pluginOverrides[id] = enabled;
    const plugins = mergeStagePlugins([], this.pluginOverrides);
    const plugin = plugins.find((p) => p.id === id)!;
    return jsonResponse({ plugin, plugins });
  }

  /** POST /api/ledger/reaudit — rebuild daily rollups from events.jsonl* under current pricing/accounting. */
  async handleLedgerReaudit(): Promise<Response> {
    if (!this.paths?.eventsFile) {
      return jsonResponse({ error: 'events_file not configured' }, 400);
    }
    const before = (await this.serveStats().json()) as {
      requests: number;
      saved_input_tokens: number;
      saved_usd: number;
      pricing_assumptions?: { usd_unpriced_requests?: number };
    };
    await this.replay(this.paths.eventsFile, { forceRebuild: true });
    const after = (await this.serveStats().json()) as {
      requests: number;
      saved_input_tokens: number;
      saved_usd: number;
      pricing_assumptions?: { usd_unpriced_requests?: number };
    };
    return jsonResponse({
      ok: true,
      accounting_version: DAILY_ROLLUP_ACCOUNTING_VERSION,
      sealed_days: this.sealedDays.size,
      requests: after.requests,
      saved_input_tokens: after.saved_input_tokens,
      saved_usd: after.saved_usd,
      usd_unpriced_requests: after.pricing_assumptions?.usd_unpriced_requests ?? 0,
      before: {
        requests: before.requests,
        saved_input_tokens: before.saved_input_tokens,
        saved_usd: before.saved_usd,
        usd_unpriced_requests: before.pricing_assumptions?.usd_unpriced_requests ?? 0,
      },
    });
  }

  /** POST /api/shutdown — initiate graceful daemon shutdown. */
  handleShutdown(): Response {
    if (this.hooks.onShutdown) {
      setImmediate(() => this.hooks.onShutdown?.());
    }
    return jsonResponse({ shutting_down: true });
  }

  /** GET /api/mmu/stats — Context-MMU counters & bounded page summaries. */
  serveMmuStats(
    sessionKey?: string,
    opts?: { controlTokenAuthorized?: boolean; hasControlTokenHeader?: boolean },
  ): Response {
    if (sessionKey !== undefined && !sessionKey.trim()) {
      return mmuJsonResponse({ error: 'sessionKey must be a non-empty string' }, 400);
    }
    if (opts?.hasControlTokenHeader && opts?.controlTokenAuthorized !== true) {
      return mmuJsonResponse({ error: 'invalid x-fiche-control-token' }, 403);
    }
    const store = getGlobalMmuStore();
    const sk = sessionKey?.trim();
    const authorized = opts?.controlTokenAuthorized === true;
    const allPages = store.listPages(sk);
    if (!authorized && !sk) {
      return mmuJsonResponse({
        stats: store.getStats(),
        pageCount: allPages.length,
        pages: [],
        scoped: false,
        limits: store.getLimits(),
        prefixTape: getGlobalPrefixTape().getStats(),
      });
    }
    const safePages = allPages.slice(0, 50);
    return mmuJsonResponse({
      stats: store.getStats(),
      pageCount: allPages.length,
      pages: safePages,
      scoped: true,
      limits: store.getLimits(),
      prefixTape: getGlobalPrefixTape().getStats(),
    });
  }

  verifyControlToken(presented: string | undefined): boolean {
    if (typeof presented !== 'string') return false;
    const trimmed = presented.trim();
    if (!trimmed) return false;
    if (this.hooks.verifyControlToken) {
      return this.hooks.verifyControlToken(trimmed);
    }
    if (this.hooks.controlToken) {
      const expected = this.hooks.controlToken.trim();
      if (!expected) return false;
      const a = crypto.createHash('sha256').update(trimmed, 'utf8').digest();
      const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
      return crypto.timingSafeEqual(a, b);
    }
    return false;
  }

  /** GET /api/mmu/page — retrieve exact slice by `id`/`pageId` or search by `query`. */
  serveMmuPage(
    params: URLSearchParams,
    auth?: { controlTokenAuthorized?: boolean; hasControlTokenHeader?: boolean },
  ): Response {
    const pageId = (params.get('id') ?? params.get('pageId'))?.trim() || undefined;
    const query = params.get('query')?.trim() || undefined;
    if (params.has('sessionKey') && !params.get('sessionKey')!.trim()) {
      return mmuJsonResponse({ error: 'sessionKey must be a non-empty string' }, 400);
    }
    const sessionKey = params.get('sessionKey')?.trim() || undefined;
    if (!sessionKey && auth?.controlTokenAuthorized !== true) {
      if (auth?.hasControlTokenHeader) {
        return mmuJsonResponse({ error: 'invalid x-fiche-control-token' }, 403);
      }
      return mmuJsonResponse({ error: 'sessionKey or valid x-fiche-control-token is required' }, 400);
    }
    if (!pageId && !query) {
      return mmuJsonResponse({ error: 'id/pageId or query parameter is required' }, 400);
    }
    if (query && query.length > 512) {
      return mmuJsonResponse({ error: 'query must be <= 512 chars' }, 400);
    }
    const parseOptPosInt = (name: string): number | undefined => {
      const raw = params.get(name);
      if (raw === null || raw.trim() === '') return undefined;
      const n = Number(raw);
      return Number.isSafeInteger(n) && n >= 1 ? n : NaN;
    };
    const startLine = parseOptPosInt('startLine');
    const endLine = parseOptPosInt('endLine');
    const maxLinesRaw = parseOptPosInt('maxLines');
    if (Number.isNaN(startLine) || Number.isNaN(endLine) || Number.isNaN(maxLinesRaw)) {
      return mmuJsonResponse({ error: 'startLine, endLine, and maxLines must be positive integers' }, 400);
    }
    const maxLines = maxLinesRaw !== undefined ? Math.min(500, maxLinesRaw) : 120;
    const store = getGlobalMmuStore();

    if (pageId) {
      const hit = store.derefPage(pageId, { sessionKey, startLine, endLine, query, maxLines });
      if (!hit) return mmuJsonResponse({ error: `MMU page not found: ${pageId}` }, 404);
      return mmuJsonResponse({
        pageId: hit.page.id,
        refId: hit.page.refId,
        sessionKey: hit.page.sessionKey,
        filePath: hit.page.filePath,
        lineCount: hit.page.lineCount,
        startLine: hit.startLine,
        endLine: hit.endLine,
        text: hit.text,
        symbols: hit.page.symbols,
      });
    }

    const matches = store.searchPages(query!, sessionKey);
    if (matches.length === 0) {
      return mmuJsonResponse({ error: `no MMU pages matching query: ${query}`, matches: [] }, 404);
    }
    const top = matches[0]!;
    const hit = store.derefPage(top.page.id, {
      sessionKey: top.page.sessionKey,
      startLine,
      endLine,
      query,
      maxLines,
    });
    return mmuJsonResponse({
      pageId: top.page.id,
      refId: top.page.refId,
      sessionKey: top.page.sessionKey,
      filePath: top.page.filePath,
      lineCount: top.page.lineCount,
      startLine: hit?.startLine ?? 1,
      endLine: hit?.endLine ?? 0,
      text: hit?.text ?? '',
      symbols: top.page.symbols,
      matches: matches.slice(0, 5).map((m) => ({
        pageId: m.page.id,
        refId: m.page.refId,
        filePath: m.page.filePath,
        score: m.score,
        matchedLine: m.matchedLine,
      })),
    });
  }

  /** GET /api/calibration — Auto-Canary calibrated visual model profiles. */
  serveCalibration(): Response {
    return mmuJsonResponse({ profiles: listCalibratedProfiles() });
  }

  /** POST /fragments/models — add/remove ONE model (Claude or GPT) from the
   *  runtime compress scope. The model checks read this live. Persisted via
   *  the host's `persistModelBases` hook when provided (Node writes the
   *  config file); otherwise in-memory only and restart resets to the
   *  INKLING_MODELS env / built-in default. */
  handleModelsToggle(model: string, on: boolean): void {
    const next = new Set(getAllowedModelBases());
    if (on) next.add(model);
    else next.delete(model);
    this.applyModelBases([...next]);
  }

  /** POST /fragments/models with {list} — replace the WHOLE runtime compress
   *  scope from the INKLING_MODELS textbox. Same CSV shape as the env var;
   *  empty or off/false/0/no/none = compress nothing. Persistence as above. */
  handleModelsSet(csv: string): void {
    const trimmed = csv.trim();
    const bases =
      !trimmed || /^(0|false|no|off|none)$/i.test(trimmed)
        ? []
        : trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    this.applyModelBases(bases);
  }

  private applyModelBases(bases: string[]): void {
    setAllowedModelBases(bases);
    try {
      this.persistModelBases?.(bases);
    } catch {
      // Persistence is best-effort; the live flip already took effect.
    }
  }

  /** Toggle one provider in runtime scope and persist when configured. */
  handleProvidersToggle(provider: ProviderId, on: boolean): void {
    const next = new Set(getEnabledProviders());
    if (on) next.add(provider);
    else next.delete(provider);
    this.applyEnabledProviders([...next]);
  }

  private applyEnabledProviders(providers: ProviderId[]): void {
    setEnabledProviders(providers);
    try {
      this.hooks.onProvidersPersist?.(providers);
    } catch {
      // Persistence is best-effort; the live flip already took effect.
    }
  }

  /** GET /favicon.svg, /favicon.ico, /apple-touch-icon*.png */
  serveFavicon(sub: 'svg' | 'empty', headOnly = false): Response {
    return serveFavicon(sub, headOnly);
  }
}

export function serveFavicon(sub: 'svg' | 'empty', headOnly = false): Response {
  if (sub === 'empty') {
    return new Response(null, { status: 204 });
  }
  return new Response(headOnly ? null : FICHE_ICON_SVG, {
    status: 200,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  });
}

const CURATED_MODEL_CATALOG: ReadonlyArray<{
  id: string;
  label: string;
  family: string;
}> = [
  { id: 'claude-fable-5', label: 'Claude Fable 5', family: 'Anthropic' },
  { id: 'claude-opus-5', label: 'Opus 5', family: 'Anthropic' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', family: 'Anthropic' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', family: 'Anthropic' },
  { id: 'gemini', label: 'Gemini (all versions)', family: 'Google' },
  { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', family: 'Google' },
  { id: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash', family: 'Google' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', family: 'Google' },
  { id: 'gemini-4', label: 'Gemini 4', family: 'Google' },
  { id: 'gpt-5.6-sol', label: 'GPT 5.6 Sol', family: 'OpenAI' },
  { id: 'gpt-6-sol', label: 'GPT-6 Sol', family: 'OpenAI' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', family: 'OpenAI' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', family: 'OpenAI' },
  { id: 'gpt-5.5', label: 'GPT 5.5', family: 'OpenAI' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra', family: 'OpenAI' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', family: 'OpenAI' },
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', family: 'OpenAI' },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', family: 'OpenAI' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', family: 'OpenAI' },
  { id: 'grok-4.6', label: 'Grok 4.6', family: 'xAI' },
  { id: 'grok-4.5', label: 'Grok 4.5', family: 'xAI' },
  { id: 'deepseek', label: 'DeepSeek', family: 'DeepSeek' },
  { id: 'kimi', label: 'Kimi', family: 'Moonshot' },
  { id: 'glm', label: 'GLM', family: 'Zhipu' },
];

function inferModelFamily(id: string): string {
  const lower = id.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (base.startsWith('claude')) return 'Anthropic';
  if (base.includes('gemini') || base.startsWith('gemma')) return 'Google';
  if (base.startsWith('gpt') || base.startsWith('o1') || base.startsWith('o3') || base.startsWith('o4')) {
    return 'OpenAI';
  }
  if (base.startsWith('grok')) return 'xAI';
  if (base.startsWith('deepseek')) return 'DeepSeek';
  if (base.startsWith('kimi') || base.includes('moonshot')) return 'Moonshot';
  if (base.startsWith('glm') || base.startsWith('zai-glm')) return 'Zhipu';
  if (base.startsWith('qwen')) return 'Alibaba';
  if (/^(?:mistral|mixtral|codestral|devstral|ministral|magistral|pixtral)/.test(base)) {
    return 'Mistral';
  }
  if (base.includes('llama') || base.startsWith('codellama')) return 'Meta';
  if (base.startsWith('minimax')) return 'MiniMax';
  if (base.startsWith('command-') || base.startsWith('c4ai-aya')) return 'Cohere';
  return 'Custom';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    },
  });
}

function mmuJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
    },
  });
}

function notConfigured(what: string): Response {
  // The dashboard was constructed without SessionsPaths (e.g. a legacy host
  // that doesn't track to disk). Return 503 so the client can surface a
  // helpful error rather than failing silently.
  return jsonResponse(
    { error: `${what} unavailable: dashboard not configured with event paths` },
    503,
  );
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/** Result of route-matching a dashboard URL. The legacy `kind` values
 *  (html/stats/recent/png) stay alongside the `/api/*` JSON endpoints. */
export type DashboardRoute =
  | { kind: 'html' }
  | { kind: 'favicon'; sub: 'svg' | 'empty' } // /favicon.svg, /favicon.ico, /apple-touch-icon*.png
  | { kind: 'stats' } // /proxy-stats — legacy live counter
  | { kind: 'recent' } // /proxy-recent — legacy ring buffer
  | { kind: 'png' } // /proxy-latest-png
  | { kind: 'api-sessions' } // /api/sessions.json
  | { kind: 'api-stats' } // /api/stats.json
  | { kind: 'api-last-turn' } // /api/last-turn.json
  | { kind: 'current-session' } // /api/current-session.json
  | { kind: 'api-health' } // /api/health
  | { kind: 'api-compression' } // /api/compression (GET/POST {enabled}) — runtime kill switch
  | { kind: 'api-models' } // /api/models (GET/POST) — runtime model scope control
  | { kind: 'api-providers' } // /api/providers (GET/POST) — opt-in provider scope control
  | { kind: 'api-plugins' } // /api/plugins (GET/POST) — pipeline stages & skills registry
  | { kind: 'api-shutdown' } // /api/shutdown (POST) — graceful daemon shutdown
  | { kind: 'api-ledger-reaudit' } // /api/ledger/reaudit (POST) — rebuild daily rollups
  | { kind: 'api-image-source' } // /api/image-source[?id=N] — source text behind a rendered PNG
  | { kind: 'api-mmu-stats' } // /api/mmu/stats — Context-MMU counters & page index
  | { kind: 'api-mmu-page' } // /api/mmu/page — Context-MMU page deref/search
  | { kind: 'api-calibration' } // /api/calibration — calibrated visual model profiles
  | { kind: 'fragment'; name: string }; // /fragments/<name> — server-rendered htmx panels

/** Match dashboard paths (handle query strings on /proxy-latest-png). */
export function dashboardPath(pathname: string): DashboardRoute | null {
  if (pathname === '/' || pathname === '/dashboard') return { kind: 'html' };
  if (pathname === '/favicon.svg' || pathname === '/favicon.ico') return { kind: 'favicon', sub: 'svg' };
  if (pathname === '/apple-touch-icon.png' || pathname === '/apple-touch-icon-precomposed.png') {
    return { kind: 'favicon', sub: 'empty' };
  }
  if (pathname === '/proxy-stats') return { kind: 'stats' };
  if (pathname === '/proxy-recent') return { kind: 'recent' };
  if (pathname === '/proxy-latest-png') return { kind: 'png' };
  if (pathname === '/api/sessions.json') return { kind: 'api-sessions' };
  if (pathname === '/api/stats.json') return { kind: 'api-stats' };
  if (pathname === '/api/last-turn.json') return { kind: 'api-last-turn' };
  if (pathname === '/api/current-session.json') return { kind: 'current-session' };
  if (pathname === '/api/health' || pathname === '/health') return { kind: 'api-health' };
  if (pathname === '/api/compression') return { kind: 'api-compression' };
  if (pathname === '/api/models') return { kind: 'api-models' };
  if (pathname === '/api/providers') return { kind: 'api-providers' };
  if (pathname === '/api/plugins') return { kind: 'api-plugins' };
  if (pathname === '/api/shutdown') return { kind: 'api-shutdown' };
  if (pathname === '/api/ledger/reaudit') return { kind: 'api-ledger-reaudit' };
  if (pathname === '/api/image-source') return { kind: 'api-image-source' };
  if (pathname === '/api/mmu/stats') return { kind: 'api-mmu-stats' };
  if (pathname === '/api/mmu/page') return { kind: 'api-mmu-page' };
  if (pathname === '/api/calibration') return { kind: 'api-calibration' };
  if (pathname.startsWith('/fragments/')) {
    return { kind: 'fragment', name: pathname.slice('/fragments/'.length) };
  }
  return null;
}

export function isDashboardMutation(route: DashboardRoute, method: string): boolean {
  return method === 'POST' && (
    route.kind === 'api-compression'
    || route.kind === 'api-models'
    || route.kind === 'api-providers'
    || route.kind === 'api-plugins'
    || route.kind === 'api-shutdown'
    || route.kind === 'api-ledger-reaudit'
    || (route.kind === 'fragment' && (route.name === 'toggle' || route.name === 'models' || route.name === 'plugins'))
  );
}

function methodNotAllowed(allow: string): Response {
  return new Response(JSON.stringify({ error: `method not allowed; use ${allow}` }), {
    status: 405,
    headers: { allow, 'content-type': 'application/json' },
  });
}

async function parseJsonRequestBody(
  readBody: () => Promise<string>,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let raw: string;
  try {
    raw = await readBody();
  } catch {
    return { ok: false, response: jsonResponse({ error: 'bad request body' }, 400) };
  }
  if (!raw.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch (e) {
    return {
      ok: false,
      response: jsonResponse({ error: 'bad request body', detail: (e as Error).message }, 400),
    };
  }
}

export interface DashboardDispatchOptions {
  readonly headers?: Record<string, string | string[] | undefined> | Headers;
  readonly controlTokenAuthorized?: boolean;
}

function readControlTokenHeader(
  headers: DashboardDispatchOptions['headers'],
): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) {
    return headers.get('x-fiche-control-token') ?? undefined;
  }
  const raw = headers['x-fiche-control-token'];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

function resolveMmuAuth(
  dashboard: DashboardState,
  options?: DashboardDispatchOptions,
): { controlTokenAuthorized: boolean; hasControlTokenHeader: boolean } {
  const presentedToken = readControlTokenHeader(options?.headers);
  const hasControlTokenHeader = typeof presentedToken === 'string' && presentedToken.trim().length > 0;
  const controlTokenAuthorized =
    options?.controlTokenAuthorized === true || dashboard.verifyControlToken(presentedToken);
  return { controlTokenAuthorized, hasControlTokenHeader };
}

/** Dispatch a matched DashboardRoute to its handler. Returns `405` on `/api/*`
 *  and `/proxy-*` method mismatches so non-GET calls never leak to upstream. */
export async function dispatchDashboard(
  dashboard: DashboardState,
  route: DashboardRoute,
  method: string,
  url: URL,
  port: number,
  readBody: () => Promise<string>,
  options?: DashboardDispatchOptions,
): Promise<Response | undefined> {
  switch (route.kind) {
    case 'html':
      if (method !== 'GET') return undefined;
      return dashboard.serveHtml(port);
    case 'favicon':
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
      return dashboard.serveFavicon(route.sub, method === 'HEAD');
    case 'stats':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveStats();
    case 'recent':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveRecent();
    case 'png': {
      if (method !== 'GET') return methodNotAllowed('GET');
      const idRaw = url.searchParams.get('id');
      const idNum = idRaw != null ? Number(idRaw) : NaN;
      return dashboard.servePng(Number.isFinite(idNum) ? idNum : undefined);
    }
    case 'api-image-source': {
      if (method !== 'GET') return methodNotAllowed('GET');
      const idRaw = url.searchParams.get('id');
      const idNum = idRaw != null ? Number(idRaw) : NaN;
      return dashboard.serveImageSource(Number.isFinite(idNum) ? idNum : undefined);
    }
    case 'api-sessions':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveSessionsJson({
        project: url.searchParams.get('project') ?? undefined,
        since: url.searchParams.get('since') ?? undefined,
      });
    case 'api-stats':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveApiStats();
    case 'api-last-turn':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveApiLastTurn();
    case 'current-session':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveCurrentSessionJson();
    case 'api-health':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveHealth(port);
    case 'api-compression': {
      if (method === 'GET') return dashboard.serveCompression();
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const parsed = await parseJsonRequestBody(readBody);
      if (!parsed.ok) return parsed.response;
      if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        return jsonResponse({ error: 'enabled must be a boolean' }, 400);
      }
      return dashboard.handleCompressionToggle(parsed.value as { enabled?: unknown });
    }
    case 'api-models': {
      if (method === 'GET') return dashboard.serveModels();
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const parsed = await parseJsonRequestBody(readBody);
      if (!parsed.ok) return parsed.response;
      return dashboard.handleModelsApiPost(parsed.value);
    }
    case 'api-providers': {
      if (method === 'GET') return dashboard.serveProviders();
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const parsed = await parseJsonRequestBody(readBody);
      if (!parsed.ok) return parsed.response;
      return dashboard.handleProvidersApiPost(parsed.value);
    }
    case 'api-plugins': {
      if (method === 'GET') return dashboard.servePlugins();
      if (method !== 'POST') return methodNotAllowed('GET, POST');
      const parsed = await parseJsonRequestBody(readBody);
      if (!parsed.ok) return parsed.response;
      return dashboard.handlePluginsApiPost(parsed.value);
    }
    case 'api-shutdown':
      if (method !== 'POST') return methodNotAllowed('POST');
      return dashboard.handleShutdown();
    case 'api-ledger-reaudit':
      if (method !== 'POST') return methodNotAllowed('POST');
      return dashboard.handleLedgerReaudit();
    case 'api-mmu-stats':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveMmuStats(
        url.searchParams.has('sessionKey') ? url.searchParams.get('sessionKey')! : undefined,
        resolveMmuAuth(dashboard, options),
      );
    case 'api-mmu-page':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveMmuPage(url.searchParams, resolveMmuAuth(dashboard, options));
    case 'api-calibration':
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveCalibration();
    case 'fragment': {
      if (route.name === 'toggle' && method === 'POST') {
        let enabled = false;
        try {
          const raw = await readBody();
          try {
            enabled = (JSON.parse(raw) as { enabled?: unknown }).enabled === true;
          } catch {
            enabled = new URLSearchParams(raw).get('enabled') === 'true';
          }
        } catch {
          return new Response('bad request body', { status: 400 });
        }
        dashboard.handleCompressionToggle({ enabled });
        return dashboard.serveFragment('toggle', url, port);
      }
      if (route.name === 'models' && method === 'POST') {
        let model = '';
        let provider = '';
        let on = false;
        let list: string | null = null;
        try {
          const raw = await readBody();
          try {
            const j = JSON.parse(raw) as { model?: unknown; provider?: unknown; on?: unknown; list?: unknown };
            model = typeof j.model === 'string' ? j.model : '';
            provider = typeof j.provider === 'string' ? j.provider : '';
            on = j.on === true;
            if (typeof j.list === 'string') list = j.list;
          } catch {
            const p = new URLSearchParams(raw);
            model = p.get('model') ?? '';
            provider = p.get('provider') ?? '';
            on = p.get('on') === 'true';
            list = p.get('list');
          }
        } catch {
          return new Response('bad request body', { status: 400 });
        }
        if (provider) {
          const id = normalizeProviderId(provider);
          if (!id) return new Response('unknown provider', { status: 400 });
          dashboard.handleProvidersToggle(id, on);
        } else if (list !== null) dashboard.handleModelsSet(list);
        else if (model) dashboard.handleModelsToggle(model, on);
        return dashboard.serveFragment('models', url, port);
      }
      if (route.name === 'plugins' && method === 'POST') {
        let payload: unknown;
        try {
          const raw = await readBody();
          try {
            payload = JSON.parse(raw);
          } catch {
            const p = new URLSearchParams(raw);
            const scope = p.get('scope');
            const id = p.get('id');
            const enabledRaw = p.get('enabled');
            const enabled = enabledRaw === 'true' ? true : enabledRaw === 'false' ? false : undefined;
            payload = scope ? { scope, enabled } : { id, enabled };
          }
        } catch {
          return new Response('bad request body', { status: 400 });
        }
        const mutationRes = dashboard.handlePluginsApiPost(payload);
        if (!mutationRes.ok) return mutationRes;
        return dashboard.serveFragment('plugins', url, port);
      }
      if (method !== 'GET') return methodNotAllowed('GET');
      return dashboard.serveFragment(route.name, url, port);
    }
  }
}

/** Name of the machine serving this dashboard, shown in the title and topbar.
 *  INKLING_DASH_LABEL overrides it for hosts whose system hostname says nothing
 *  useful (containers, "localhost"); an explicitly empty label opts out and
 *  renders the unlabelled page. */
export function dashboardHostLabel(): string {
  const override = readBrandEnv('DASH_LABEL');
  if (override !== undefined) return override.trim();
  try {
    const h = os.hostname().trim();
    // Keep it short: FQDNs push the chip past the wordmark for no added meaning.
    return h.split('.')[0] || '';
  } catch {
    return '';
  }
}

function htmlResponse(body: string): Response {
  return new Response(body, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    },
  });
}
