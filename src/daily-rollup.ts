import fs from 'node:fs';
import path from 'node:path';

export const DAILY_ROLLUP_FORMAT = 1;
/** Bump whenever counterfactual / USD math changes so stale rollups rebuild cleanly once. */
export const DAILY_ROLLUP_ACCOUNTING_VERSION = 2;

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

export interface DailyRollupFile {
  format: number;
  accountingVersion: number;
  priceMode: string;
  lastSealedDate: string | null;
  eventsInode: number | null;
  eventsSizeAtSeal: number;
  todayByteOffset: number;
  days: Record<string, SealedDayRecord>;
  recentTail?: unknown[];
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

/**
 * Load and validate a persisted daily-rollup relay file.
 * Returns `null` on missing, corrupt, version-mismatched, or priceMode-mismatched files
 * so callers fail safe by rebuilding cleanly once from JSONL.
 */
export function loadDailyRollupFile(rollupPath: string, expectedPriceMode: string): DailyRollupFile | null {
  try {
    const raw = fs.readFileSync(rollupPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return null;
    if (parsed.format !== DAILY_ROLLUP_FORMAT) return null;
    if (parsed.accountingVersion !== DAILY_ROLLUP_ACCOUNTING_VERSION) return null;
    if (parsed.priceMode !== expectedPriceMode) return null;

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
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !isPlainRecord(rawDay)) continue;
      if (!isPlainRecord(rawDay.byModel) || !isPlainRecord(rawDay.modelTotals)) continue;

      const byModel: Record<string, DailyBucket> = {};
      let validDay = true;
      for (const [m, rb] of Object.entries(rawDay.byModel)) {
        const b = sanitizeDailyBucket(rb);
        if (!b) {
          validDay = false;
          break;
        }
        byModel[m] = b;
      }
      if (!validDay) continue;

      const modelTotals: Record<string, Totals> = {};
      for (const [m, rt] of Object.entries(rawDay.modelTotals)) {
        const t = sanitizeTotals(rt);
        if (!t) {
          validDay = false;
          break;
        }
        modelTotals[m] = t;
      }
      if (!validDay) continue;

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

    return {
      format: DAILY_ROLLUP_FORMAT,
      accountingVersion: DAILY_ROLLUP_ACCOUNTING_VERSION,
      priceMode: expectedPriceMode,
      lastSealedDate,
      eventsInode,
      eventsSizeAtSeal,
      todayByteOffset,
      days,
      ...(recentTail ? { recentTail } : {}),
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
