/**
 * Closed-loop Recursive Self-Improvement (RSI) & Cache-Physics Governor.
 *
 * Watches realized per-model outcomes (EWMA weighted token savings, Page's
 * one-sided CUSUM on negative normalized delta, Fiche-attributed cache busts,
 * transform budget overruns, and cliff rescues) and feeds policy back into:
 *   1. `reader-tier.ts` — auto-demotes negatively-performing optical models to
 *      safe `text` hygiene for 6h (doubling up to 24h on repeat trips), then
 *      re-enters via a half-open canary probe.
 *   2. `context-mmu.ts` / `text-history.ts` — tightens `maxPaybackReads` and
 *      freezes non-cliff warm-prefix rewrites on high write/read asymmetry
 *      models (e.g. `0.05x` read / `2.0x` 1h write = `40x` asymmetry on Opus 5.6,
 *      `50x` on DeepSeek Flash, `80x` on Fable 5.2 1h).
 *   3. Cliff-proximity detection — flags prompts within 90% of an attested
 *      long-context pricing cliff (`272K` Astra 6.3, `200K` Claude/Gemini/Grok,
 *      `100K` Haiku 5.5).
 *
 * Workers-safe: zero `node:` imports, zero `fs`, zero `Buffer`.
 */

import { normalizeModelId } from './price-id.js';
import { effectiveRow, inputUsdPerMtok, priceRowFor, resolvePriceRates } from './pricing.js';

export const RSI_STATE_FORMAT = 1;
export const RSI_MAX_MODELS = 256;
export const RSI_EWMA_ALPHA = 0.08;
export const RSI_CUSUM_DRIFT_K = 0.015;
export const RSI_CUSUM_TRIP_H = 0.35;
export const RSI_MIN_IMAGED_TURNS_FOR_DEMOTE = 12;
export const RSI_BASE_DEMOTE_MS = 6 * 60 * 60_000; // 6h
export const RSI_MAX_DEMOTE_MS = 24 * 60 * 60_000; // 24h

export interface RsiModelRecord {
  model: string;
  turns: number;
  compressedTurns: number;
  imagedTurns: number;
  ficheBustTurns: number;
  budgetExceededTurns: number;
  cliffRescueTurns: number;
  ewmaWeightedSaved: number;
  ewmaTransformMs: number;
  cusumNegativeWtd: number;
  demoteCount: number;
  demotedAtMs: number | null;
  demotedUntilMs: number | null;
  demoteReason: string | null;
  lastUpdatedAtMs: number;
}

export interface RsiOutcomeInput {
  readonly model: string | null | undefined;
  readonly compressed: boolean;
  readonly imaged: boolean;
  readonly weightedSaved: number;
  readonly rawBaseline: number;
  readonly cliffSavedUsd?: number;
  readonly ficheBust?: boolean;
  readonly budgetExceeded?: boolean;
  readonly transformMs?: number;
  readonly nowMs?: number;
}

export interface RsiPolicyDecision {
  readonly model: string;
  readonly opticalDemoted: boolean;
  readonly demotedUntilMs: number | null;
  readonly demoteReason: string | null;
  readonly writeReadAsymmetry: number | null;
  readonly ficheBustRate: number;
  readonly freezeWarmPrefix: boolean;
  readonly maxPaybackReads: number;
  readonly cliffProximity: {
    readonly nearCliff: boolean;
    readonly cliffAt: number | null;
  };
}

export interface RsiSnapshotModel {
  readonly model: string;
  readonly turns: number;
  readonly compressed_turns: number;
  readonly imaged_turns: number;
  readonly fiche_bust_turns: number;
  readonly fiche_bust_rate: number;
  readonly budget_exceeded_turns: number;
  readonly cliff_rescue_turns: number;
  readonly ewma_weighted_saved: number;
  readonly ewma_transform_ms: number;
  readonly cusum_negative_wtd: number;
  readonly optical_demoted: boolean;
  readonly demoted_until_ms: number | null;
  readonly demote_reason: string | null;
  readonly write_read_asymmetry: number | null;
  readonly max_payback_reads: number;
  readonly freeze_warm_prefix: boolean;
}

export interface RsiGovernorSummary {
  readonly format: number;
  readonly tracked_models: number;
  readonly demoted_models: number;
  readonly models: RsiSnapshotModel[];
}

export interface SerializedRsiState {
  readonly format: number;
  readonly savedAtMs: number;
  readonly models: RsiModelRecord[];
}

const records = new Map<string, RsiModelRecord>();
let dirty = false;

function keyFor(model: string | null | undefined): string | null {
  const norm = normalizeModelId(model);
  return norm || null;
}

function emptyRecord(model: string, nowMs: number): RsiModelRecord {
  return {
    model,
    turns: 0,
    compressedTurns: 0,
    imagedTurns: 0,
    ficheBustTurns: 0,
    budgetExceededTurns: 0,
    cliffRescueTurns: 0,
    ewmaWeightedSaved: 0,
    ewmaTransformMs: 0,
    cusumNegativeWtd: 0,
    demoteCount: 0,
    demotedAtMs: null,
    demotedUntilMs: null,
    demoteReason: null,
    lastUpdatedAtMs: nowMs,
  };
}

function touchRecord(key: string, nowMs: number): RsiModelRecord {
  let rec = records.get(key);
  if (!rec) {
    if (records.size >= RSI_MAX_MODELS) {
      // Prefer evicting the oldest non-demoted model.
      let evictKey: string | null = null;
      let evictTs = Number.POSITIVE_INFINITY;
      for (const [k, v] of records) {
        if (v.demotedUntilMs === null && v.lastUpdatedAtMs < evictTs) {
          evictTs = v.lastUpdatedAtMs;
          evictKey = k;
        }
      }
      if (!evictKey) {
        evictKey = records.keys().next().value ?? null;
      }
      if (evictKey) records.delete(evictKey);
    }
    rec = emptyRecord(key, nowMs);
    records.set(key, rec);
  }
  return rec;
}

function settleDemotion(rec: RsiModelRecord, nowMs: number): void {
  if (rec.demotedUntilMs !== null && nowMs >= rec.demotedUntilMs) {
    rec.demotedAtMs = null;
    rec.demotedUntilMs = null;
    rec.demoteReason = null;
    // Half-open canary reset: start just below trip threshold so one bad wave
    // re-trips cleanly while healthy turns decay it back to zero.
    rec.cusumNegativeWtd = Math.min(rec.cusumNegativeWtd, RSI_CUSUM_TRIP_H * 0.4);
    dirty = true;
  }
}

export function isRsiStateDirty(): boolean {
  return dirty;
}

export function markRsiStateClean(): void {
  dirty = false;
}

export function resetRsiState(): void {
  records.clear();
  dirty = false;
}

export function observeRsiOutcome(input: RsiOutcomeInput): void {
  const key = keyFor(input.model);
  if (!key) return;
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const rec = touchRecord(key, nowMs);
  settleDemotion(rec, nowMs);

  rec.turns += 1;
  rec.lastUpdatedAtMs = Math.max(rec.lastUpdatedAtMs, nowMs);
  if (input.ficheBust) rec.ficheBustTurns += 1;
  if (input.budgetExceeded) rec.budgetExceededTurns += 1;
  if (typeof input.transformMs === 'number' && Number.isFinite(input.transformMs) && input.transformMs >= 0) {
    rec.ewmaTransformMs =
      rec.turns === 1
        ? input.transformMs
        : rec.ewmaTransformMs * (1 - RSI_EWMA_ALPHA) + input.transformMs * RSI_EWMA_ALPHA;
  }

  let effectiveWeightedSaved =
    typeof input.weightedSaved === 'number' && Number.isFinite(input.weightedSaved) ? input.weightedSaved : 0;
  if (typeof input.cliffSavedUsd === 'number' && input.cliffSavedUsd > 0) {
    rec.cliffRescueTurns += 1;
    const inUsd = inputUsdPerMtok(input.model ?? undefined, { at: nowMs });
    if (inUsd && inUsd > 0) {
      effectiveWeightedSaved += (input.cliffSavedUsd * 1_000_000) / inUsd;
    }
  }

  if (input.compressed) {
    rec.compressedTurns += 1;
    rec.ewmaWeightedSaved =
      rec.compressedTurns === 1
        ? effectiveWeightedSaved
        : rec.ewmaWeightedSaved * (1 - RSI_EWMA_ALPHA) + effectiveWeightedSaved * RSI_EWMA_ALPHA;

    if (input.imaged) {
      rec.imagedTurns += 1;
      const denom = Math.max(1000, typeof input.rawBaseline === 'number' && input.rawBaseline > 0 ? input.rawBaseline : 0);
      const normDelta = effectiveWeightedSaved / denom;
      rec.cusumNegativeWtd = Math.max(
        0,
        rec.cusumNegativeWtd + (-normDelta - RSI_CUSUM_DRIFT_K),
      );
      if (
        rec.demotedUntilMs === null &&
        rec.imagedTurns >= RSI_MIN_IMAGED_TURNS_FOR_DEMOTE &&
        rec.cusumNegativeWtd >= RSI_CUSUM_TRIP_H &&
        rec.ewmaWeightedSaved < 0
      ) {
        const holdMs = Math.min(RSI_MAX_DEMOTE_MS, RSI_BASE_DEMOTE_MS * Math.pow(2, Math.min(rec.demoteCount, 2)));
        rec.demoteCount += 1;
        rec.demotedAtMs = nowMs;
        rec.demotedUntilMs = nowMs + holdMs;
        rec.demoteReason =
          `rsi_optical_negative_roi: cusum=${rec.cusumNegativeWtd.toFixed(3)} >= ${RSI_CUSUM_TRIP_H}, ` +
          `ewma_wtd=${Math.round(rec.ewmaWeightedSaved)} after ${rec.imagedTurns} imaged turns; ` +
          `demoting to text for ${Math.round(holdMs / 3_600_000)}h`;
      }
    }
  }
  dirty = true;
}

/** Active RSI optical demotion for `reader-tier.ts`, or null if healthy. */
export function rsiOpticalDemotion(
  model: string | null | undefined,
  nowMs: number = Date.now(),
): { model: string; reason: string; demotedUntilMs: number } | null {
  const key = keyFor(model);
  if (!key) return null;
  const rec = records.get(key);
  if (!rec) return null;
  settleDemotion(rec, nowMs);
  if (rec.demotedUntilMs === null || !rec.demoteReason) return null;
  return {
    model: key,
    reason: rec.demoteReason,
    demotedUntilMs: rec.demotedUntilMs,
  };
}

/** Compute cliff proximity for a model and estimated prompt size. */
export function computeCliffProximity(
  model: string | null | undefined,
  promptTokensEst: number | undefined,
  at?: number,
): { nearCliff: boolean; cliffAt: number | null } {
  if (!model || typeof promptTokensEst !== 'number' || !(promptTokensEst > 0)) {
    return { nearCliff: false, cliffAt: null };
  }
  const base = effectiveRow(priceRowFor(model, at), { at });
  const bands = base?.bands;
  if (!bands || bands.length === 0) return { nearCliff: false, cliffAt: null };
  let nearest: number | null = null;
  for (const b of bands) {
    if (promptTokensEst >= b.at * 0.9 && promptTokensEst <= b.at * 1.6) {
      if (nearest === null || b.at < nearest) nearest = b.at;
    }
  }
  return { nearCliff: nearest !== null, cliffAt: nearest };
}

/**
 * Evaluate closed-loop RSI + cache-physics policy for a model.
 * Used by `context-mmu.ts` and `text-history.ts` to tighten payback limits
 * on high write/read asymmetry models and by `/proxy-stats` for observability.
 */
export function evaluateRsiPolicy(
  model: string | null | undefined,
  ctx?: { ttlSec?: number; promptTokensEst?: number; nowMs?: number },
): RsiPolicyDecision {
  const nowMs = ctx?.nowMs ?? Date.now();
  const key = keyFor(model) ?? '';
  const rec = key ? records.get(key) : undefined;
  if (rec) settleDemotion(rec, nowMs);

  const rates = model ? resolvePriceRates(model, { ttlSec: ctx?.ttlSec, at: nowMs }) : null;
  const writeReadAsymmetry =
    rates && rates.read > 0 ? Math.round((rates.write / rates.read) * 100) / 100 : null;
  const ficheBustRate =
    rec && rec.turns > 0 ? Math.round((rec.ficheBustTurns / rec.turns) * 10000) / 10000 : 0;

  let maxPaybackReads = 12;
  if (writeReadAsymmetry !== null) {
    if (writeReadAsymmetry >= 35) maxPaybackReads = Math.min(maxPaybackReads, 4);
    else if (writeReadAsymmetry >= 18) maxPaybackReads = Math.min(maxPaybackReads, 6);
  }
  if (ficheBustRate > 0.05 && rec && rec.turns >= 20) {
    maxPaybackReads = Math.min(maxPaybackReads, 4);
  }

  const freezeWarmPrefix =
    (writeReadAsymmetry !== null && writeReadAsymmetry >= 18) ||
    (ficheBustRate > 0.05 && Boolean(rec && rec.turns >= 20));

  return {
    model: key,
    opticalDemoted: Boolean(rec && rec.demotedUntilMs !== null),
    demotedUntilMs: rec?.demotedUntilMs ?? null,
    demoteReason: rec?.demoteReason ?? null,
    writeReadAsymmetry,
    ficheBustRate,
    freezeWarmPrefix,
    maxPaybackReads,
    cliffProximity: computeCliffProximity(model, ctx?.promptTokensEst, nowMs),
  };
}

export function serializeRsiState(nowMs: number = Date.now()): SerializedRsiState {
  return {
    format: RSI_STATE_FORMAT,
    savedAtMs: nowMs,
    models: [...records.values()].map((r) => ({ ...r })),
  };
}

export function hydrateRsiState(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const obj = raw as Partial<SerializedRsiState>;
  if (obj.format !== RSI_STATE_FORMAT || !Array.isArray(obj.models)) return 0;
  records.clear();
  let loaded = 0;
  for (const m of obj.models) {
    if (!m || typeof m !== 'object' || typeof m.model !== 'string' || !m.model) continue;
    const key = keyFor(m.model);
    if (!key) continue;
    records.set(key, {
      model: key,
      turns: Number.isFinite(m.turns) ? Math.max(0, Math.floor(m.turns)) : 0,
      compressedTurns: Number.isFinite(m.compressedTurns) ? Math.max(0, Math.floor(m.compressedTurns)) : 0,
      imagedTurns: Number.isFinite(m.imagedTurns) ? Math.max(0, Math.floor(m.imagedTurns)) : 0,
      ficheBustTurns: Number.isFinite(m.ficheBustTurns) ? Math.max(0, Math.floor(m.ficheBustTurns)) : 0,
      budgetExceededTurns: Number.isFinite(m.budgetExceededTurns) ? Math.max(0, Math.floor(m.budgetExceededTurns)) : 0,
      cliffRescueTurns: Number.isFinite(m.cliffRescueTurns) ? Math.max(0, Math.floor(m.cliffRescueTurns)) : 0,
      ewmaWeightedSaved: Number.isFinite(m.ewmaWeightedSaved) ? m.ewmaWeightedSaved : 0,
      ewmaTransformMs: Number.isFinite(m.ewmaTransformMs) ? Math.max(0, m.ewmaTransformMs) : 0,
      cusumNegativeWtd: Number.isFinite(m.cusumNegativeWtd) ? Math.max(0, m.cusumNegativeWtd) : 0,
      demoteCount: Number.isFinite(m.demoteCount) ? Math.max(0, Math.floor(m.demoteCount)) : 0,
      demotedAtMs: typeof m.demotedAtMs === 'number' && Number.isFinite(m.demotedAtMs) ? m.demotedAtMs : null,
      demotedUntilMs: typeof m.demotedUntilMs === 'number' && Number.isFinite(m.demotedUntilMs) ? m.demotedUntilMs : null,
      demoteReason: typeof m.demoteReason === 'string' ? m.demoteReason : null,
      lastUpdatedAtMs: typeof m.lastUpdatedAtMs === 'number' && Number.isFinite(m.lastUpdatedAtMs) ? m.lastUpdatedAtMs : 0,
    });
    loaded += 1;
    if (loaded >= RSI_MAX_MODELS) break;
  }
  dirty = false;
  return loaded;
}

export function rsiGovernorSummary(nowMs: number = Date.now(), limit = 24): RsiGovernorSummary {
  const list: RsiSnapshotModel[] = [];
  let demotedCount = 0;
  for (const rec of records.values()) {
    settleDemotion(rec, nowMs);
    const pol = evaluateRsiPolicy(rec.model, { nowMs });
    if (pol.opticalDemoted) demotedCount += 1;
    list.push({
      model: rec.model,
      turns: rec.turns,
      compressed_turns: rec.compressedTurns,
      imaged_turns: rec.imagedTurns,
      fiche_bust_turns: rec.ficheBustTurns,
      fiche_bust_rate: pol.ficheBustRate,
      budget_exceeded_turns: rec.budgetExceededTurns,
      cliff_rescue_turns: rec.cliffRescueTurns,
      ewma_weighted_saved: Math.round(rec.ewmaWeightedSaved * 100) / 100,
      ewma_transform_ms: Math.round(rec.ewmaTransformMs * 10) / 10,
      cusum_negative_wtd: Math.round(rec.cusumNegativeWtd * 1000) / 1000,
      optical_demoted: pol.opticalDemoted,
      demoted_until_ms: pol.demotedUntilMs,
      demote_reason: pol.demoteReason,
      write_read_asymmetry: pol.writeReadAsymmetry,
      max_payback_reads: pol.maxPaybackReads,
      freeze_warm_prefix: pol.freezeWarmPrefix,
    });
  }
  list.sort((a, b) => {
    if (a.optical_demoted !== b.optical_demoted) return a.optical_demoted ? -1 : 1;
    return b.turns - a.turns;
  });
  return {
    format: RSI_STATE_FORMAT,
    tracked_models: records.size,
    demoted_models: demotedCount,
    models: list.slice(0, limit),
  };
}
