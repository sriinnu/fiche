/**
 * Bold B: Deterministic session-level holdout & treatment-vs-holdout comparison.
 *
 * Assigns a fixed fraction (`0..50%`, default `0%` off) of sessions deterministically
 * to a clean `'holdout'` control arm so every turn in that session passes through
 * untouched (no optical rendering, no text hygiene). Compares real billed input
 * tokens, cache-hit rate, Fiche-caused cache breaks, and net USD per turn across
 * both arms with Welch's two-sample t-statistic.
 *
 * Workers/Edge-safe: pure TS, zero `node:*` or `Buffer` usage.
 */

export type Cohort = 'treatment' | 'holdout';

export interface HoldoutConfig {
  readonly pct: number;
  readonly seed?: string;
}

const DEFAULT_HOLDOUT_SEED = 'fiche-holdout-v1';
const MAX_HOLDOUT_PCT = 50;
const MAX_SESSIONS_PER_COHORT = 4096;
const MIN_READY_TURNS = 20;

export function normalizeHoldoutPct(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_HOLDOUT_PCT, Math.round(n * 100) / 100);
}

/** Deterministic 32-bit FNV-1a hash over UTF-16 code units. */
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Assign `'holdout'` or `'treatment'` deterministically per session key. */
export function assignSessionCohort(
  sessionKey: string | undefined,
  config: HoldoutConfig,
): Cohort {
  const pct = normalizeHoldoutPct(config.pct);
  if (!(pct > 0) || !sessionKey || sessionKey.trim().length === 0) {
    return 'treatment';
  }
  const seed = (config.seed ?? DEFAULT_HOLDOUT_SEED).trim() || DEFAULT_HOLDOUT_SEED;
  const bucket = fnv1a32(`${seed}\0${sessionKey.trim()}`) % 10_000;
  const threshold = Math.round(pct * 100);
  return bucket < threshold ? 'holdout' : 'treatment';
}

export interface CohortTurnSample {
  readonly cohort: Cohort;
  readonly sessionKey?: string;
  readonly statusOk?: boolean;
  readonly hasUsage: boolean;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly prefixAttribution?: string;
  readonly priced?: boolean;
  readonly billedUsd?: number;
}

export interface CohortBucketSummary {
  readonly turns: number;
  readonly sessions: number;
  readonly usage_turns: number;
  readonly input_tokens_total: number;
  readonly mean_input_tokens: number;
  readonly cache_read_tokens_total: number;
  readonly cache_hit_turns: number;
  readonly cache_hit_rate: number;
  readonly fiche_caused_breaks: number;
  readonly priced_turns: number;
  readonly total_usd: number;
  readonly mean_usd_per_turn: number | null;
}

export interface CohortComparisonSummary {
  readonly enabled: boolean;
  readonly min_turns_per_arm: number;
  readonly ready: boolean;
  readonly treatment: CohortBucketSummary;
  readonly holdout: CohortBucketSummary;
  /** Treatment mean input tokens minus holdout mean input tokens (negative = Fiche saves tokens). */
  readonly delta_mean_input_tokens: number | null;
  /** Treatment mean USD minus holdout mean USD on priced turns (negative = Fiche saves money). */
  readonly delta_mean_usd_per_turn: number | null;
  /** Welch's two-sample t-statistic on per-turn input tokens (negative = treatment lower). */
  readonly welch_t_stat: number | null;
}

interface MutableBucket {
  turns: number;
  sessions: Set<string>;
  usageTurns: number;
  inputTokensTotal: number;
  meanInput: number;
  m2Input: number;
  cacheReadTokensTotal: number;
  cacheHitTurns: number;
  ficheCausedBreaks: number;
  pricedTurns: number;
  totalUsd: number;
}

function emptyBucket(): MutableBucket {
  return {
    turns: 0,
    sessions: new Set<string>(),
    usageTurns: 0,
    inputTokensTotal: 0,
    meanInput: 0,
    m2Input: 0,
    cacheReadTokensTotal: 0,
    cacheHitTurns: 0,
    ficheCausedBreaks: 0,
    pricedTurns: 0,
    totalUsd: 0,
  };
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

function summarizeBucket(b: MutableBucket): CohortBucketSummary {
  return {
    turns: b.turns,
    sessions: b.sessions.size,
    usage_turns: b.usageTurns,
    input_tokens_total: b.inputTokensTotal,
    mean_input_tokens: b.usageTurns > 0 ? round4(b.meanInput) : 0,
    cache_read_tokens_total: b.cacheReadTokensTotal,
    cache_hit_turns: b.cacheHitTurns,
    cache_hit_rate: b.usageTurns > 0 ? round4(b.cacheHitTurns / b.usageTurns) : 0,
    fiche_caused_breaks: b.ficheCausedBreaks,
    priced_turns: b.pricedTurns,
    total_usd: round4(b.totalUsd),
    mean_usd_per_turn: b.pricedTurns > 0 ? round4(b.totalUsd / b.pricedTurns) : null,
  };
}

export interface SerializedCohortBucket {
  readonly turns: number;
  readonly sessions: readonly string[];
  readonly usageTurns: number;
  readonly inputTokensTotal: number;
  readonly meanInput: number;
  readonly m2Input: number;
  readonly cacheReadTokensTotal: number;
  readonly cacheHitTurns: number;
  readonly ficheCausedBreaks: number;
  readonly pricedTurns: number;
  readonly totalUsd: number;
}

export interface CohortAccumulatorState {
  readonly treatment: SerializedCohortBucket;
  readonly holdout: SerializedCohortBucket;
}

function serializeBucket(b: MutableBucket): SerializedCohortBucket {
  return {
    turns: b.turns,
    sessions: [...b.sessions],
    usageTurns: b.usageTurns,
    inputTokensTotal: b.inputTokensTotal,
    meanInput: b.meanInput,
    m2Input: b.m2Input,
    cacheReadTokensTotal: b.cacheReadTokensTotal,
    cacheHitTurns: b.cacheHitTurns,
    ficheCausedBreaks: b.ficheCausedBreaks,
    pricedTurns: b.pricedTurns,
    totalUsd: b.totalUsd,
  };
}

function copySerializedInto(target: MutableBucket, src: SerializedCohortBucket): void {
  target.turns = src.turns;
  target.sessions = new Set(src.sessions.slice(-MAX_SESSIONS_PER_COHORT));
  target.usageTurns = src.usageTurns;
  target.inputTokensTotal = src.inputTokensTotal;
  target.meanInput = src.meanInput;
  target.m2Input = src.m2Input;
  target.cacheReadTokensTotal = src.cacheReadTokensTotal;
  target.cacheHitTurns = src.cacheHitTurns;
  target.ficheCausedBreaks = src.ficheCausedBreaks;
  target.pricedTurns = src.pricedTurns;
  target.totalUsd = src.totalUsd;
}

export class CohortAccumulator {
  private readonly treatment = emptyBucket();
  private readonly holdout = emptyBucket();

  reset(): void {
    Object.assign(this.treatment, emptyBucket());
    Object.assign(this.holdout, emptyBucket());
  }

  exportState(): CohortAccumulatorState {
    return {
      treatment: serializeBucket(this.treatment),
      holdout: serializeBucket(this.holdout),
    };
  }

  hydrateState(state: CohortAccumulatorState): void {
    copySerializedInto(this.treatment, state.treatment);
    copySerializedInto(this.holdout, state.holdout);
  }

  record(sample: CohortTurnSample): void {
    const b = sample.cohort === 'holdout' ? this.holdout : this.treatment;
    b.turns += 1;
    if (sample.sessionKey && !b.sessions.has(sample.sessionKey)) {
      if (b.sessions.size >= MAX_SESSIONS_PER_COHORT) {
        const oldest = b.sessions.values().next().value;
        if (oldest !== undefined) b.sessions.delete(oldest);
      }
      b.sessions.add(sample.sessionKey);
    }
    if (sample.prefixAttribution === 'fiche_caused') {
      b.ficheCausedBreaks += 1;
    }
    if (sample.statusOk === false || !sample.hasUsage) {
      return;
    }
    b.usageTurns += 1;
    b.inputTokensTotal += sample.inputTokens;
    // Welford online mean & M2 for Welch's t-statistic on per-turn input tokens
    const delta = sample.inputTokens - b.meanInput;
    b.meanInput += delta / b.usageTurns;
    const delta2 = sample.inputTokens - b.meanInput;
    b.m2Input += delta * delta2;

    b.cacheReadTokensTotal += sample.cacheReadTokens;
    if (sample.cacheReadTokens > 0) {
      b.cacheHitTurns += 1;
    }
    if (sample.priced && typeof sample.billedUsd === 'number' && Number.isFinite(sample.billedUsd)) {
      b.pricedTurns += 1;
      b.totalUsd += sample.billedUsd;
    }
  }

  summarize(): CohortComparisonSummary {
    const t = summarizeBucket(this.treatment);
    const h = summarizeBucket(this.holdout);
    const enabled = this.treatment.turns + this.holdout.turns > 0;
    const ready =
      this.treatment.usageTurns >= MIN_READY_TURNS &&
      this.holdout.usageTurns >= MIN_READY_TURNS;

    let welchTStat: number | null = null;
    if (this.treatment.usageTurns >= 2 && this.holdout.usageTurns >= 2) {
      const varT = this.treatment.m2Input / (this.treatment.usageTurns - 1);
      const varH = this.holdout.m2Input / (this.holdout.usageTurns - 1);
      const se = Math.sqrt(varT / this.treatment.usageTurns + varH / this.holdout.usageTurns);
      if (se > 0 && Number.isFinite(se)) {
        welchTStat = round4((this.treatment.meanInput - this.holdout.meanInput) / se);
      }
    }

    const deltaMeanInput =
      this.treatment.usageTurns > 0 && this.holdout.usageTurns > 0
        ? round4(this.treatment.meanInput - this.holdout.meanInput)
        : null;
    const deltaMeanUsd =
      t.mean_usd_per_turn !== null && h.mean_usd_per_turn !== null
        ? round4(t.mean_usd_per_turn - h.mean_usd_per_turn)
        : null;

    return {
      enabled,
      min_turns_per_arm: MIN_READY_TURNS,
      ready,
      treatment: t,
      holdout: h,
      delta_mean_input_tokens: deltaMeanInput,
      delta_mean_usd_per_turn: deltaMeanUsd,
      welch_t_stat: welchTStat,
    };
  }
}
