import fs from 'node:fs';
import path from 'node:path';
import type { BaselineWarmthPrev } from './core/baseline.js';
import type { CohortAccumulatorState, SerializedCohortBucket } from './core/holdout.js';
import type { OpenAIWarmthPrev } from './core/openai-savings.js';

export const DAILY_ROLLUP_FORMAT = 2;
/** Bump whenever counterfactual / USD math changes so stale rollups rebuild cleanly once. */
export const DAILY_ROLLUP_ACCOUNTING_VERSION = 3;

export function currentLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export type RollupBaselineWarmth = BaselineWarmthPrev & { observedCachedTokens?: number };

export interface SessionTotals {
  sessionId: string;
  baselineInputWeighted: number;
  actualInputWeighted: number;
  baselineMeasuredCount: number;
  allActualInputWeighted: number;
  allOutputWeighted: number;
  rawActualTokens: number;
  rawBaselineTokens: number;
  rawOutputTokens: number;
}

export interface DailyBucket {
  requests: number;
  compressed: number;
  imaged: number;
  textCompressed: number;
  textHygieneSavedTokens: number;
  hydrationTokens: number;
  baselineInputWeighted: number;
  actualInputWeighted: number;
  rawSavedTokens: number;
  pricedBaselineInputWeighted: number;
  pricedActualInputWeighted: number;
  pricedSavedUsd: number;
  usdPricedRequests: number;
  usdUnpricedRequests: number;
  cliffAvoidedEvents: number;
  cliffSavedUsd: number;
}

export function emptyDailyBucket(): DailyBucket {
  return {
    requests: 0,
    compressed: 0,
    imaged: 0,
    textCompressed: 0,
    textHygieneSavedTokens: 0,
    hydrationTokens: 0,
    baselineInputWeighted: 0,
    actualInputWeighted: 0,
    rawSavedTokens: 0,
    pricedBaselineInputWeighted: 0,
    pricedActualInputWeighted: 0,
    pricedSavedUsd: 0,
    usdPricedRequests: 0,
    usdUnpricedRequests: 0,
    cliffAvoidedEvents: 0,
    cliffSavedUsd: 0,
  };
}

export function addDailyBucketInPlace(target: DailyBucket, src: DailyBucket): void {
  target.requests += src.requests;
  target.compressed += src.compressed;
  target.imaged += src.imaged;
  target.textCompressed += src.textCompressed;
  target.textHygieneSavedTokens += src.textHygieneSavedTokens;
  target.hydrationTokens += src.hydrationTokens;
  target.baselineInputWeighted += src.baselineInputWeighted;
  target.actualInputWeighted += src.actualInputWeighted;
  target.rawSavedTokens += src.rawSavedTokens;
  target.pricedBaselineInputWeighted += src.pricedBaselineInputWeighted;
  target.pricedActualInputWeighted += src.pricedActualInputWeighted;
  target.pricedSavedUsd += src.pricedSavedUsd;
  target.usdPricedRequests += src.usdPricedRequests;
  target.usdUnpricedRequests += src.usdUnpricedRequests;
  target.cliffAvoidedEvents += src.cliffAvoidedEvents;
  target.cliffSavedUsd += src.cliffSavedUsd;
}

export interface Totals {
  requests: number;
  compressedRequests: number;
  imagedRequests: number;
  textCompressedRequests: number;
  rawSavedTokens: number;
  actualInputWeighted: number;
  baselineInputWeighted: number;
  outputWeighted: number;
  pricedActualInputWeighted: number;
  pricedBaselineInputWeighted: number;
  pricedOutputWeighted: number;
  pricedSavedUsd: number;
  usdPricedRequests: number;
  usdUnpricedRequests: number;
  allBaselineEquivalentWeighted: number;
  allActualInputWeighted: number;
  allOutputWeighted: number;
  allUsageRequests: number;
  compressedPaidRequests: number;
  compressedActualInputWeighted: number;
  compressedOutputWeighted: number;
  passthroughPaidRequests: number;
  passthroughActualInputWeighted: number;
  passthroughOutputWeighted: number;
  textCharsMeasured: number;
  thinkingCharsMeasured: number;
  toolUseCharsMeasured: number;
  redactedBlockCountMeasured: number;
  eventsWithMeasurement: number;
  compressedActualUsdKosha: number;
  passthroughActualUsdKosha: number;
  textHygieneSavedTokens: number;
  textHygieneSavedChars: number;
  hydrationTokens: number;
  cliffAvoidedEvents: number;
  cliffSavedUsd: number;
  startedAt: number;
}

export function emptyTotals(startedAt = Date.now() / 1000): Totals {
  return {
    requests: 0,
    compressedRequests: 0,
    imagedRequests: 0,
    textCompressedRequests: 0,
    rawSavedTokens: 0,
    actualInputWeighted: 0,
    baselineInputWeighted: 0,
    outputWeighted: 0,
    pricedActualInputWeighted: 0,
    pricedBaselineInputWeighted: 0,
    pricedOutputWeighted: 0,
    pricedSavedUsd: 0,
    usdPricedRequests: 0,
    usdUnpricedRequests: 0,
    allBaselineEquivalentWeighted: 0,
    allActualInputWeighted: 0,
    allOutputWeighted: 0,
    allUsageRequests: 0,
    compressedPaidRequests: 0,
    compressedActualInputWeighted: 0,
    compressedOutputWeighted: 0,
    passthroughPaidRequests: 0,
    passthroughActualInputWeighted: 0,
    passthroughOutputWeighted: 0,
    textCharsMeasured: 0,
    thinkingCharsMeasured: 0,
    toolUseCharsMeasured: 0,
    redactedBlockCountMeasured: 0,
    eventsWithMeasurement: 0,
    compressedActualUsdKosha: 0,
    passthroughActualUsdKosha: 0,
    textHygieneSavedTokens: 0,
    textHygieneSavedChars: 0,
    hydrationTokens: 0,
    cliffAvoidedEvents: 0,
    cliffSavedUsd: 0,
    startedAt,
  };
}

export function addTotalsInPlace(target: Totals, src: Totals): void {
  target.requests += src.requests;
  target.compressedRequests += src.compressedRequests;
  target.imagedRequests += src.imagedRequests;
  target.textCompressedRequests += src.textCompressedRequests;
  target.rawSavedTokens += src.rawSavedTokens;
  target.actualInputWeighted += src.actualInputWeighted;
  target.baselineInputWeighted += src.baselineInputWeighted;
  target.outputWeighted += src.outputWeighted;
  target.pricedActualInputWeighted += src.pricedActualInputWeighted;
  target.pricedBaselineInputWeighted += src.pricedBaselineInputWeighted;
  target.pricedOutputWeighted += src.pricedOutputWeighted;
  target.pricedSavedUsd += src.pricedSavedUsd;
  target.usdPricedRequests += src.usdPricedRequests;
  target.usdUnpricedRequests += src.usdUnpricedRequests;
  target.allBaselineEquivalentWeighted += src.allBaselineEquivalentWeighted;
  target.allActualInputWeighted += src.allActualInputWeighted;
  target.allOutputWeighted += src.allOutputWeighted;
  target.allUsageRequests += src.allUsageRequests;
  target.compressedPaidRequests += src.compressedPaidRequests;
  target.compressedActualInputWeighted += src.compressedActualInputWeighted;
  target.compressedOutputWeighted += src.compressedOutputWeighted;
  target.passthroughPaidRequests += src.passthroughPaidRequests;
  target.passthroughActualInputWeighted += src.passthroughActualInputWeighted;
  target.passthroughOutputWeighted += src.passthroughOutputWeighted;
  target.textCharsMeasured += src.textCharsMeasured;
  target.thinkingCharsMeasured += src.thinkingCharsMeasured;
  target.toolUseCharsMeasured += src.toolUseCharsMeasured;
  target.redactedBlockCountMeasured += src.redactedBlockCountMeasured;
  target.eventsWithMeasurement += src.eventsWithMeasurement;
  target.compressedActualUsdKosha += src.compressedActualUsdKosha;
  target.passthroughActualUsdKosha += src.passthroughActualUsdKosha;
  target.textHygieneSavedTokens += src.textHygieneSavedTokens;
  target.textHygieneSavedChars += src.textHygieneSavedChars;
  target.hydrationTokens += src.hydrationTokens;
  target.cliffAvoidedEvents += src.cliffAvoidedEvents;
  target.cliffSavedUsd += src.cliffSavedUsd;
}

export interface SealedDayRecord {
  date: string;
  sealedAtMs: number;
  otherSupported: boolean;
  totalsOtherSupported: boolean;
  byModel: Record<string, DailyBucket>;
  modelTotals: Record<string, Totals>;
  baselineSources: Record<string, number>;
  budgetExceededEvents: number;
}

export interface RollupWarmthSnapshot {
  baseline: Array<[string, RollupBaselineWarmth]>;
  openai: Array<[string, OpenAIWarmthPrev]>;
  google: Array<[string, OpenAIWarmthPrev]>;
}

export interface DailyRollupFile {
  format: number;
  accountingVersion: number;
  priceMode: string;
  timeZone: string;
  lastSealedDate: string | null;
  eventsInode: number | null;
  eventsSizeAtSeal: number;
  todayByteOffset: number;
  preservedPreRotationDays?: number;
  days: Record<string, SealedDayRecord>;
  recentTail?: unknown[];
  warmth?: RollupWarmthSnapshot;
  cohort?: CohortAccumulatorState;
  currentSessionId?: string | null;
  sessions?: Array<[string, SessionTotals]>;
  stageLatencies?: Record<string, { values: number[]; seen: number }>;
}

/**
 * Derive the immutable daily-rollup sidecar path for an `events.jsonl` path.
 * Uses `daily-rollups.json` next to `events.jsonl` in production, and preserves
 * a unique filename when tests pass custom log names in a shared folder.
 */
export function rollupPathForEventsFile(eventsFilePath: string): string {
  const dir = path.dirname(eventsFilePath);
  const base = path.basename(eventsFilePath);
  return base === 'events.jsonl'
    ? path.join(dir, 'daily-rollups.json')
    : `${eventsFilePath}.daily-rollups.json`;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function sanitizeDailyBucket(raw: unknown): DailyBucket | null {
  if (!isPlainRecord(raw)) return null;
  const out = emptyDailyBucket();
  for (const k of Object.keys(out) as Array<keyof DailyBucket>) {
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    out[k] = v;
  }
  return out;
}

function sanitizeTotals(raw: unknown): Totals | null {
  if (!isPlainRecord(raw)) return null;
  const out = emptyTotals(0);
  for (const k of Object.keys(out) as Array<keyof Totals>) {
    if (k === 'startedAt') {
      const sv = raw[k];
      out.startedAt = typeof sv === 'number' && Number.isFinite(sv) ? sv : 0;
      continue;
    }
    const v = raw[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    out[k] = v;
  }
  return out;
}

const MAX_SERIALIZED_WARMTH = 50;
const MAX_STAGE_RESERVOIR = 512;
const MAX_STAGE_KEYS = 32;

function sanitizeBaselineWarmth(raw: unknown): RollupBaselineWarmth | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) return null;
  if (typeof raw.cacheable !== 'number' || !Number.isFinite(raw.cacheable)) return null;
  const out: RollupBaselineWarmth = { ts: raw.ts, cacheable: raw.cacheable };
  if (typeof raw.prefixSha === 'string') out.prefixSha = raw.prefixSha;
  if (typeof raw.toolsSha === 'string') out.toolsSha = raw.toolsSha;
  if (typeof raw.pxPrefixSha === 'string') out.pxPrefixSha = raw.pxPrefixSha;
  if (typeof raw.model === 'string') out.model = raw.model;
  if (typeof raw.ttlSec === 'number' && Number.isFinite(raw.ttlSec)) out.ttlSec = raw.ttlSec;
  if (typeof raw.observedCachedTokens === 'number' && Number.isFinite(raw.observedCachedTokens)) {
    out.observedCachedTokens = raw.observedCachedTokens;
  }
  return out;
}

function sanitizeOpenAIWarmth(raw: unknown): OpenAIWarmthPrev | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.ts !== 'number' || !Number.isFinite(raw.ts)) return null;
  if (typeof raw.cachedOrPrefixTokens !== 'number' || !Number.isFinite(raw.cachedOrPrefixTokens)) return null;
  const out: OpenAIWarmthPrev = { ts: raw.ts, cachedOrPrefixTokens: raw.cachedOrPrefixTokens };
  if (typeof raw.prefixSha === 'string') out.prefixSha = raw.prefixSha;
  if (typeof raw.pxPrefixSha === 'string') out.pxPrefixSha = raw.pxPrefixSha;
  if (typeof raw.model === 'string') out.model = raw.model;
  return out;
}

function sanitizeSessionTotals(raw: unknown): SessionTotals | null {
  if (!isPlainRecord(raw) || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  const nums = [
    'baselineInputWeighted',
    'actualInputWeighted',
    'baselineMeasuredCount',
    'allActualInputWeighted',
    'allOutputWeighted',
    'rawActualTokens',
    'rawBaselineTokens',
    'rawOutputTokens',
  ] as const;
  for (const k of nums) {
    if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k])) return null;
  }
  return {
    sessionId: raw.sessionId,
    baselineInputWeighted: raw.baselineInputWeighted as number,
    actualInputWeighted: raw.actualInputWeighted as number,
    baselineMeasuredCount: raw.baselineMeasuredCount as number,
    allActualInputWeighted: raw.allActualInputWeighted as number,
    allOutputWeighted: raw.allOutputWeighted as number,
    rawActualTokens: raw.rawActualTokens as number,
    rawBaselineTokens: raw.rawBaselineTokens as number,
    rawOutputTokens: raw.rawOutputTokens as number,
  };
}

function sanitizeCohortBucket(raw: unknown): SerializedCohortBucket | null {
  if (!isPlainRecord(raw)) return null;
  const numKeys = [
    'turns',
    'usageTurns',
    'inputTokensTotal',
    'meanInput',
    'm2Input',
    'cacheReadTokensTotal',
    'cacheHitTurns',
    'ficheCausedBreaks',
    'pricedTurns',
    'totalUsd',
  ] as const;
  for (const k of numKeys) {
    if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k])) return null;
  }
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.filter((s): s is string => typeof s === 'string').slice(-4096)
    : [];
  return {
    turns: raw.turns as number,
    sessions,
    usageTurns: raw.usageTurns as number,
    inputTokensTotal: raw.inputTokensTotal as number,
    meanInput: raw.meanInput as number,
    m2Input: raw.m2Input as number,
    cacheReadTokensTotal: raw.cacheReadTokensTotal as number,
    cacheHitTurns: raw.cacheHitTurns as number,
    ficheCausedBreaks: raw.ficheCausedBreaks as number,
    pricedTurns: raw.pricedTurns as number,
    totalUsd: raw.totalUsd as number,
  };
}

function sanitizeCohortState(raw: unknown): CohortAccumulatorState | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const treatment = sanitizeCohortBucket(raw.treatment);
  const holdout = sanitizeCohortBucket(raw.holdout);
  if (!treatment || !holdout) return undefined;
  return { treatment, holdout };
}

function sanitizeWarmthSnapshot(raw: unknown): RollupWarmthSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const parseEntries = <T>(
    arr: unknown,
    sanitizer: (v: unknown) => T | null,
  ): Array<[string, T]> => {
    if (!Array.isArray(arr)) return [];
    const out: Array<[string, T]> = [];
    for (const item of arr.slice(-MAX_SERIALIZED_WARMTH)) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !item[0]) continue;
      const clean = sanitizer(item[1]);
      if (clean) out.push([item[0], clean]);
    }
    return out;
  };
  return {
    baseline: parseEntries(raw.baseline, sanitizeBaselineWarmth),
    openai: parseEntries(raw.openai, sanitizeOpenAIWarmth),
    google: parseEntries(raw.google, sanitizeOpenAIWarmth),
  };
}

function sanitizeStageLatencies(
  raw: unknown,
): Record<string, { values: number[]; seen: number }> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, { values: number[]; seen: number }> = {};
  let keys = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (keys >= MAX_STAGE_KEYS) break;
    if (!isPlainRecord(v) || !Array.isArray(v.values)) continue;
    if (typeof v.seen !== 'number' || !Number.isFinite(v.seen) || v.seen < 0) continue;
    const vals = v.values
      .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0)
      .slice(-MAX_STAGE_RESERVOIR);
    if (vals.length === 0 && v.seen === 0) continue;
    out[k] = { values: vals, seen: Math.trunc(v.seen) };
    keys += 1;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Load and validate a persisted daily-rollup relay file.
 * Returns `null` on missing, corrupt, version-mismatched, timezone-mismatched, or priceMode-mismatched files
 * (including any individually corrupted sealed day entry) so callers fail safe by rebuilding cleanly from JSONL.
 */
export function loadDailyRollupFile(
  rollupPath: string,
  expectedPriceMode: string,
  expectedTimeZone: string = currentLocalTimeZone(),
  options?: { allowOlderAccountingVersion?: boolean },
): DailyRollupFile | null {
  try {
    const raw = fs.readFileSync(rollupPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    if (parsed.format !== DAILY_ROLLUP_FORMAT) return null;
    const versionOk = options?.allowOlderAccountingVersion
      ? typeof parsed.accountingVersion === 'number' &&
        Number.isFinite(parsed.accountingVersion) &&
        parsed.accountingVersion >= 1 &&
        parsed.accountingVersion <= DAILY_ROLLUP_ACCOUNTING_VERSION
      : parsed.accountingVersion === DAILY_ROLLUP_ACCOUNTING_VERSION;
    if (!versionOk) return null;
    if (parsed.priceMode !== expectedPriceMode) return null;
    if (typeof parsed.timeZone !== 'string' || parsed.timeZone !== expectedTimeZone) return null;

    const lastSealedDate =
      typeof parsed.lastSealedDate === 'string' || parsed.lastSealedDate === null
        ? parsed.lastSealedDate
        : null;
    const eventsInode =
      typeof parsed.eventsInode === 'number' && Number.isFinite(parsed.eventsInode)
        ? parsed.eventsInode
        : null;
    const eventsSizeAtSeal =
      typeof parsed.eventsSizeAtSeal === 'number' && Number.isFinite(parsed.eventsSizeAtSeal)
        ? parsed.eventsSizeAtSeal
        : 0;
    const todayByteOffset =
      typeof parsed.todayByteOffset === 'number' && Number.isFinite(parsed.todayByteOffset) && parsed.todayByteOffset >= 0
        ? parsed.todayByteOffset
        : 0;

    if (!isPlainRecord(parsed.days)) return null;
    const days: Record<string, SealedDayRecord> = {};
    for (const [dateKey, rawDay] of Object.entries(parsed.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !isPlainRecord(rawDay)) return null;
      if (!isPlainRecord(rawDay.byModel) || !isPlainRecord(rawDay.modelTotals)) return null;

      const byModel: Record<string, DailyBucket> = {};
      for (const [m, rb] of Object.entries(rawDay.byModel)) {
        const b = sanitizeDailyBucket(rb);
        if (!b) return null;
        byModel[m] = b;
      }

      const modelTotals: Record<string, Totals> = {};
      for (const [m, rt] of Object.entries(rawDay.modelTotals)) {
        const t = sanitizeTotals(rt);
        if (!t) return null;
        modelTotals[m] = t;
      }

      const baselineSources: Record<string, number> = {};
      if (isPlainRecord(rawDay.baselineSources)) {
        for (const [bsKey, bsVal] of Object.entries(rawDay.baselineSources)) {
          if (typeof bsVal === 'number' && Number.isFinite(bsVal) && bsVal > 0) {
            baselineSources[bsKey] = bsVal;
          }
        }
      }

      days[dateKey] = {
        date: dateKey,
        sealedAtMs:
          typeof rawDay.sealedAtMs === 'number' && Number.isFinite(rawDay.sealedAtMs)
            ? rawDay.sealedAtMs
            : 0,
        otherSupported: rawDay.otherSupported === true,
        totalsOtherSupported: rawDay.totalsOtherSupported === true,
        byModel,
        modelTotals,
        baselineSources,
        budgetExceededEvents:
          typeof rawDay.budgetExceededEvents === 'number' && Number.isFinite(rawDay.budgetExceededEvents)
            ? rawDay.budgetExceededEvents
            : 0,
      };
    }

    const recentTail = Array.isArray(parsed.recentTail)
      ? parsed.recentTail.slice(-50)
      : undefined;
    const warmth = sanitizeWarmthSnapshot(parsed.warmth);
    const cohort = sanitizeCohortState(parsed.cohort);
    const currentSessionId = typeof parsed.currentSessionId === 'string' && parsed.currentSessionId
      ? parsed.currentSessionId
      : null;
    const sessions = Array.isArray(parsed.sessions)
      ? parsed.sessions
          .slice(-MAX_SERIALIZED_WARMTH)
          .map((item) => {
            if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !item[0]) return null;
            const st = sanitizeSessionTotals(item[1]);
            return st ? ([item[0], st] as [string, SessionTotals]) : null;
          })
          .filter((x): x is [string, SessionTotals] => x !== null)
      : undefined;
    const stageLatencies = sanitizeStageLatencies(parsed.stageLatencies);
    const preservedPreRotationDays =
      typeof parsed.preservedPreRotationDays === 'number' &&
      Number.isFinite(parsed.preservedPreRotationDays) &&
      parsed.preservedPreRotationDays >= 0
        ? Math.floor(parsed.preservedPreRotationDays)
        : undefined;

    return {
      format: DAILY_ROLLUP_FORMAT,
      accountingVersion: parsed.accountingVersion as number,
      priceMode: expectedPriceMode,
      timeZone: expectedTimeZone,
      lastSealedDate,
      eventsInode,
      eventsSizeAtSeal,
      todayByteOffset,
      ...(preservedPreRotationDays !== undefined ? { preservedPreRotationDays } : {}),
      days,
      ...(recentTail ? { recentTail } : {}),
      ...(warmth ? { warmth } : {}),
      ...(cohort ? { cohort } : {}),
      ...(currentSessionId !== null ? { currentSessionId } : {}),
      ...(sessions ? { sessions } : {}),
      ...(stageLatencies ? { stageLatencies } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Atomically persist the immutable daily-rollup relay file via temp-file + rename.
 * Fails silently on read-only or ephemeral test directories.
 */
export async function saveDailyRollupFileAtomic(rollupPath: string, data: DailyRollupFile): Promise<void> {
  const dir = path.dirname(rollupPath);
  const tmpPath = `${rollupPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(tmpPath, JSON.stringify(data), { mode: 0o600, encoding: 'utf8' });
    await fs.promises.rename(tmpPath, rollupPath);
  } catch {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {
      // ignore cleanup failure
    }
  }
}
