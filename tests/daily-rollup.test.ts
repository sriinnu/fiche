import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrackEvent } from '../src/core/tracker.js';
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
      // Put newlines periodically to keep buffer harmless; completely non-JSON content.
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
});
