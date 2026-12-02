import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProxyEvent } from '../src/core/proxy.js';
import { toTrackEvent, type TrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';
import type { StatsPayload } from '../src/dashboard/types.js';
import { loadDailyRollupFile, rollupPathForEventsFile } from '../src/daily-rollup.js';

const tempDirs: string[] = [];

function makeTempEventsFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-rollup-'));
  tempDirs.push(dir);
  return path.join(dir, 'events.jsonl');
}

function localDayStartMs(daysAgo: number, hour = 14, minute = 15): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute, 0, 0).getTime();
}

function makeGoogleEvent(tsMs: number, tag: string, savedTok = 5000): TrackEvent {
  return {
    ts: new Date(tsMs).toISOString(),
    method: 'POST',
    path: '/v1internal:streamGenerateContent',
    status: 200,
    duration_ms: 800,
    model: 'gemini-4-hydrogen-high',
    accounting_provider: 'google',
    compressed: true,
    reason: 'text_hygiene',
    input_tokens: 40_000,
    output_tokens: 200,
    cached_tokens: 35_000,
    text_hygiene_saved_tokens: savedTok,
    first_user_sha8: tag,
    priced: true,
    price_source: 'kosha',
  };
}

function makeAnthropicEvent(tsMs: number, tag: string, baselineTok = 28_000): TrackEvent {
  return {
    ts: new Date(tsMs).toISOString(),
    method: 'POST',
    path: '/v1/messages',
    status: 200,
    duration_ms: 1200,
    model: 'claude-opus-5-5',
    accounting_provider: 'anthropic',
    compressed: true,
    reason: 'text_hygiene',
    baseline_tokens: baselineTok,
    baseline_cacheable_tokens: baselineTok,
    baseline_probe_status: 'ok',
    input_tokens: 1_500,
    output_tokens: 250,
    cache_read_tokens: 18_000,
    cache_create_tokens: 0,
    text_hygiene_saved_tokens: Math.max(0, baselineTok - 19_500),
    first_user_sha8: tag,
  };
}

describe('Immutable Daily Rollup Relay', () => {
  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('seals completed past days once and serves warm restarts from byte offset without re-reading yesterday', async () => {
    const eventsFile = makeTempEventsFile();
    const rollupFile = rollupPathForEventsFile(eventsFile);

    const pastLines = [
      JSON.stringify(makeAnthropicEvent(localDayStartMs(20, 10, 5), 's-d20', 30_000)),
      JSON.stringify(makeGoogleEvent(localDayStartMs(2, 11, 20), 's-d2', 4_500)),
      JSON.stringify(makeAnthropicEvent(localDayStartMs(1, 16, 40), 's-d1', 26_000)),
    ];
    const todayLines = [
      JSON.stringify(makeGoogleEvent(localDayStartMs(0, 9, 10), 's-d0-h9', 6_000)),
      JSON.stringify(makeAnthropicEvent(localDayStartMs(0, 13, 30), 's-d0-h13', 32_000)),
    ];
    const pastBytes = pastLines.map((l) => `${l}\n`).join('');
    const todayBytes = todayLines.map((l) => `${l}\n`).join('');
    fs.writeFileSync(eventsFile, pastBytes + todayBytes, 'utf8');

    // Cold startup: scans all events and seals completed past days into daily-rollups.json.
    const cold = new DashboardState();
    await cold.replay(eventsFile);
    const coldStats = (await cold.serveStats().json()) as StatsPayload;

    expect(coldStats.rollup_relay?.cache_hit).toBe(false);
    expect(coldStats.rollup_relay?.sealed_days).toBe(3);
    expect(coldStats.requests).toBe(5);
    expect(coldStats.hourly_today).toHaveLength(24);
    expect(coldStats.hourly_today?.[9]?.requests).toBe(1);
    expect(coldStats.hourly_today?.[13]?.requests).toBe(1);
    expect(coldStats.daily_history?.length).toBeGreaterThanOrEqual(4);

    const savedRollup = loadDailyRollupFile(rollupFile, coldStats.pricing_assumptions.price_mode ?? 'kosha');
    expect(savedRollup).not.toBeNull();
    expect(savedRollup!.todayByteOffset).toBe(Buffer.byteLength(pastBytes, 'utf8'));
    expect(Object.keys(savedRollup!.days)).toHaveLength(3);

    // Mutate yesterday's bytes in-place (preserving exact byte length and inode) so any
    // attempt to re-parse past days would lose all 3 historical requests.
    const fd = fs.openSync(eventsFile, 'r+');
    try {
      const filler = Buffer.alloc(Buffer.byteLength(pastBytes, 'utf8'), 'X');
      // Keep the terminating newline at the end of pastBytes so today's first line
      // remains on a valid JSONL line boundary.
      if (filler.length > 0) filler[filler.length - 1] = 0x0a;
      fs.writeSync(fd, filler, 0, filler.length, 0);
    } finally {
      fs.closeSync(fd);
    }

    // Warm restart: hydrates sealed past days from daily-rollups.json & seeks straight to todayByteOffset.
    const warm = new DashboardState();
    await warm.replay(eventsFile);
    const warmStats = (await warm.serveStats().json()) as StatsPayload;

    expect(warmStats.rollup_relay?.cache_hit).toBe(true);
    expect(warmStats.rollup_relay?.sealed_days).toBe(3);
    expect(warmStats.requests).toBe(coldStats.requests);
    expect(warmStats.saved_input_tokens).toBe(coldStats.saved_input_tokens);
    expect(warmStats.saved_usd).toBe(coldStats.saved_usd);
    expect(warmStats.by_model).toEqual(coldStats.by_model);
    expect(warmStats.by_model_today).toEqual(coldStats.by_model_today);
    expect(warmStats.by_model_7d).toEqual(coldStats.by_model_7d);
    expect(warmStats.daily).toEqual(coldStats.daily);
    expect(warmStats.daily_history).toEqual(coldStats.daily_history);
    expect(warmStats.hourly_today?.map((h) => ({ hour: h.hour, req: h.requests }))).toEqual(
      coldStats.hourly_today?.map((h) => ({ hour: h.hour, req: h.requests })),
    );
  });

  it('rebuilds cleanly when accountingVersion or priceMode mismatches', async () => {
    const eventsFile = makeTempEventsFile();
    const rollupFile = rollupPathForEventsFile(eventsFile);

    const evPast = makeGoogleEvent(localDayStartMs(2, 12, 0), 's-stale', 7_500);
    const evToday = makeGoogleEvent(localDayStartMs(0, 12, 0), 's-today', 2_500);
    fs.writeFileSync(eventsFile, `${JSON.stringify(evPast)}\n${JSON.stringify(evToday)}\n`, 'utf8');

    const first = new DashboardState();
    await first.replay(eventsFile);
    const firstStats = (await first.serveStats().json()) as StatsPayload;
    expect(firstStats.requests).toBe(2);

    // Corrupt accountingVersion in daily-rollups.json so warm check rejects stale cache.
    const raw = JSON.parse(fs.readFileSync(rollupFile, 'utf8')) as Record<string, unknown>;
    raw.accountingVersion = 999;
    fs.writeFileSync(rollupFile, JSON.stringify(raw), 'utf8');

    const second = new DashboardState();
    await second.replay(eventsFile);
    const secondStats = (await second.serveStats().json()) as StatsPayload;
    expect(secondStats.rollup_relay?.cache_hit).toBe(false);
    expect(secondStats.requests).toBe(2);
    expect(secondStats.saved_usd).toBe(firstStats.saved_usd);
  });

  it('seals yesterday live on midnight rollover and resets hourly_today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 30, 23, 55, 0, 0));

    const dash = new DashboardState();
    dash.update({
      ts: new Date(2026, 10, 30, 23, 55, 0, 0).getTime(),
      method: 'POST',
      path: '/v1internal:streamGenerateContent',
      model: 'gemini-4-hydrogen-high',
      accountingProvider: 'google',
      status: 200,
      compressed: true,
      durationMs: 500,
      info: {
        compressed: true,
        origChars: 0,
        compressedChars: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        imageCount: 0,
        imageBytes: 0,
        droppedCodepointsTop: {},
        textHygieneSavedTokens: 3200,
        firstUserSha8: 's-midnight-1',
      },
      usage: {
        input_tokens: 20_000,
        output_tokens: 150,
        cached_tokens: 18_000,
      },
    });

    let statsBefore = (await dash.serveStats().json()) as StatsPayload;
    expect(statsBefore.rollup_relay?.sealed_days).toBe(0);
    expect(statsBefore.hourly_today?.[23]?.requests).toBe(1);

    // Advance clock past midnight into 2026-12-01.
    vi.setSystemTime(new Date(2026, 11, 1, 0, 5, 0, 0));
    const statsAfter = (await dash.serveStats().json()) as StatsPayload;
    expect(statsAfter.rollup_relay?.sealed_days).toBe(1);
    expect(statsAfter.rollup_relay?.last_sealed_date).toBe('2026-11-30');
    expect(statsAfter.rollup_relay?.live_date).toBe('2026-12-01');
    expect(statsAfter.hourly_today?.every((h) => h.requests === 0)).toBe(true);
    expect(statsAfter.requests).toBe(1);
  });

  it('survives events.jsonl log rotation with a new inode without losing older sealed days', async () => {
    const eventsFile = makeTempEventsFile();
    const rollupFile = rollupPathForEventsFile(eventsFile);
    const oldEvents = [
      makeGoogleEvent(localDayStartMs(5, 10, 0), 'rot-d5', 4_000),
      makeGoogleEvent(localDayStartMs(4, 11, 0), 'rot-d4', 4_500),
      makeGoogleEvent(localDayStartMs(1, 15, 0), 'rot-d1', 3_000),
      makeGoogleEvent(localDayStartMs(0, 9, 0), 'rot-today', 2_000),
    ];
    fs.writeFileSync(eventsFile, oldEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const first = new DashboardState();
    await first.replay(eventsFile);
    const expectedStats = (await first.serveStats().json()) as StatsPayload;
    expect(expectedStats.rollup_relay?.sealed_days).toBe(3);

    // Simulate multiple rotations: old sealed days are gone from both events.jsonl and .1,
    // and events.jsonl is recreated with a brand new inode containing today's events.
    const rotatedTmp = `${eventsFile}.new`;
    fs.writeFileSync(rotatedTmp, `${JSON.stringify(oldEvents[3])}\n`, 'utf8');
    fs.unlinkSync(eventsFile);
    fs.renameSync(rotatedTmp, eventsFile);

    const afterRotation = new DashboardState();
    await afterRotation.replay(eventsFile);
    const afterStats = (await afterRotation.serveStats().json()) as StatsPayload;
    expect(afterStats.rollup_relay?.sealed_days).toBe(3);
    expect(afterStats.requests).toBe(expectedStats.requests);
    expect(afterStats.saved_usd).toBe(expectedStats.saved_usd);
    expect(afterStats.daily_history?.filter((d) => d.requests > 0).length).toBe(4);
    const activePriceMode = expectedStats.pricing_assumptions.price_mode ?? 'legacy';
    expect(loadDailyRollupFile(rollupFile, activePriceMode)?.lastSealedDate).toBe(expectedStats.rollup_relay?.last_sealed_date);
  });

  it('fails safe to null on corrupt day entries or timezone mismatch, and handles CRLF lines cleanly', async () => {
    const eventsFile = makeTempEventsFile();
    const rollupFile = rollupPathForEventsFile(eventsFile);
    const evPast = makeGoogleEvent(localDayStartMs(2, 12, 0), 's-crlf-1', 6_000);
    const evToday = makeGoogleEvent(localDayStartMs(0, 12, 0), 's-crlf-2', 3_000);
    fs.writeFileSync(eventsFile, `${JSON.stringify(evPast)}\r\n${JSON.stringify(evToday)}\r\n`, 'utf8');

    const cold = new DashboardState();
    await cold.replay(eventsFile);
    const coldStats = (await cold.serveStats().json()) as StatsPayload;
    const activePriceMode = coldStats.pricing_assumptions.price_mode ?? 'legacy';

    // CRLF byte offset lands cleanly at the today line boundary on warm restart.
    const warm = new DashboardState();
    await warm.replay(eventsFile);
    const warmStats = (await warm.serveStats().json()) as StatsPayload;
    expect(warmStats.rollup_relay?.cache_hit).toBe(true);
    expect(warmStats.requests).toBe(coldStats.requests);
    expect(warmStats.today?.requests).toBe(coldStats.today?.requests);

    // Corrupting a single day rejects the entire rollup (never silently dropping 1 day).
    const parsed = JSON.parse(fs.readFileSync(rollupFile, 'utf8')) as {
      days: Record<string, { byModel: Record<string, unknown> }>;
      timeZone?: string;
    };
    const firstKey = Object.keys(parsed.days)[0]!;
    parsed.days[firstKey]!.byModel = { broken: { requests: 'nan' } };
    fs.writeFileSync(rollupFile, JSON.stringify(parsed), 'utf8');
    expect(loadDailyRollupFile(rollupFile, activePriceMode)).toBeNull();

    // Timezone mismatch also fails safe to null.
    await warm.replay(eventsFile);
    expect(loadDailyRollupFile(rollupFile, activePriceMode, 'Pacific/Honolulu')).toBeNull();
  });

  it('avoids mid-day double-counting across consecutive warm restarts and preserves cohort, latency, warmth & live rollover offset', async () => {
    const eventsFile = makeTempEventsFile();
    const evYesterday: TrackEvent = {
      ...makeAnthropicEvent(localDayStartMs(1, 23, 59), 'sess-mid', 28_000),
      cohort: 'treatment',
      session_key: 'sess-mid',
      stage_ms: { parse: 1.5, stage2_clean: 0.4 },
    };
    const evToday1: TrackEvent = {
      ...makeAnthropicEvent(localDayStartMs(0, 0, 1), 'sess-mid', 29_000),
      cache_read_tokens: 0,
      cache_create_tokens: 21_000,
      cohort: 'treatment',
      session_key: 'sess-mid',
      stage_ms: { parse: 2.5, stage2_clean: 0.6 },
    };
    const evToday2: TrackEvent = {
      ...makeAnthropicEvent(localDayStartMs(0, 12, 10), 'sess-mid', 30_000),
      cohort: 'holdout',
      compressed: false,
      session_key: 'sess-hold',
      stage_ms: { parse: 3.5 },
    };
    fs.writeFileSync(
      eventsFile,
      [evYesterday, evToday1, evToday2].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );

    const cold = new DashboardState();
    await cold.replay(eventsFile);
    const coldStats = (await cold.serveStats().json()) as StatsPayload & {
      cohort_comparison?: { treatment: { turns: number }; holdout: { turns: number } };
      stage_latency_ms?: Record<string, { count: number }>;
    };

    const warm1 = new DashboardState();
    await warm1.replay(eventsFile);
    const warm2 = new DashboardState();
    await warm2.replay(eventsFile);
    const warmStats2 = (await warm2.serveStats().json()) as typeof coldStats;

    expect(warmStats2.rollup_relay?.cache_hit).toBe(true);
    expect(warmStats2.requests).toBe(coldStats.requests);
    expect(warmStats2.saved_usd).toBe(coldStats.saved_usd);
    expect(warmStats2.cohort_comparison?.treatment.turns).toBe(coldStats.cohort_comparison?.treatment.turns);
    expect(warmStats2.cohort_comparison?.holdout.turns).toBe(coldStats.cohort_comparison?.holdout.turns);
    expect(warmStats2.stage_latency_ms?.parse?.count).toBe(coldStats.stage_latency_ms?.parse?.count);
    const cur1 = await warm2.serveCurrentSessionJson().json() as { sessionId: string | null };
    expect(cur1.sessionId).toBe('sess-mid');

    // Unified ev.ts prevents midnight boundary double-counting between update() and toTrackEvent().
    const tsCross = new Date(2026, 10, 30, 23, 59, 59, 995).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(tsCross);
    const pe: ProxyEvent = {
      ts: tsCross,
      method: 'POST',
      path: '/v1internal:streamGenerateContent',
      model: 'gemini-4-hydrogen-high',
      accountingProvider: 'google',
      status: 200,
      durationMs: 100,
    };
    // Simulate clock ticking into 00:00:00.010 before JSONL serialization.
    vi.setSystemTime(tsCross + 15);
    const serialized = toTrackEvent(pe);
    expect(new Date(serialized.ts).getTime()).toBe(tsCross);
  });
});
