import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DashboardState } from '../src/dashboard.js';
import { currentLocalTimeZone, DAILY_ROLLUP_ACCOUNTING_VERSION, DAILY_ROLLUP_FORMAT, emptyDailyBucket, emptyTotals, rollupPathForEventsFile } from '../src/daily-rollup.js';
import { deriveBaselineWarmth } from '../src/core/baseline.js';
import {
  evaluateCliffAvoidance,
  priceRowFor,
  ratesFromRow,
  setRuntimePriceOverlay,
} from '../src/core/pricing.js';
import { forwardedChatCount, recordOutboundPrefixChange } from '../src/core/prefix-attribution.js';
import { readerDecision, readerTier } from '../src/core/reader-tier.js';
import {
  evaluateRsiPolicy,
  observeRsiOutcome,
  resetRsiState,
  rsiOpticalDemotion,
} from '../src/core/rsi-governor.js';
import { resetSessionState } from '../src/core/session-state.js';

describe('Kosha v1.20.0 frontier models, fail-closed reader-tier, and Day-0 live overlay', () => {
  afterEach(() => {
    setRuntimePriceOverlay(null);
    resetRsiState();
    resetSessionState();
  });

  it('fails closed to text for Claude 5.x/6.x, Gemini Helium, and GPT Astra 6.3', () => {
    expect(readerTier('claude-opus-5')).toBe('text');
    expect(readerTier('claude-opus-5-5')).toBe('text');
    expect(readerTier('claude-opus-5-6')).toBe('text');
    expect(readerTier('claude-opus-5.6')).toBe('text');
    expect(readerTier('claude-sonnet-5-6')).toBe('text');
    expect(readerTier('claude-opus-6-0')).toBe('text');
    expect(readerTier('gemini-helium')).toBe('text');
    expect(readerTier('gemini-helium-high')).toBe('text');
    expect(readerTier('gemini-helium-tiered-xhigh')).toBe('text');
    expect(readerTier('gpt-6.3-astra')).toBe('text');
    // Previously measured strong readers stay image.
    expect(readerTier('claude-fable-5-2')).toBe('image');
    expect(readerTier('gemini-4-argon')).toBe('image');
  });

  it('prices claude-opus-5-6, claude-sonnet-5-6, gemini-helium, and gpt-6.3-astra accurately', () => {
    const opus56 = priceRowFor('claude-opus-5-6');
    expect(opus56).toMatchObject({ p: 'anthropic', in: 4, out: 20, cr: 0.2, cw: 5 });
    expect(ratesFromRow(opus56, 300)).toEqual({ read: 0.05, write: 1.25, output: 5 });
    expect(ratesFromRow(opus56, 3600)).toEqual({ read: 0.05, write: 2, output: 5 });

    const sonnet56 = priceRowFor('claude-sonnet-5-6');
    expect(sonnet56).toMatchObject({ p: 'anthropic', in: 2, out: 10, cr: 0.1, cw: 2.5 });
    expect(ratesFromRow(sonnet56, 300)).toEqual({ read: 0.05, write: 1.25, output: 5 });

    const helium = priceRowFor('gemini-helium-high');
    expect(helium).toMatchObject({ p: 'google', in: 1.5, out: 7.5, cr: 0.075 });
    const heliumRates = ratesFromRow(helium);
    expect(heliumRates?.read).toBeCloseTo(0.05, 10);
    expect(heliumRates?.write).toBe(1);
    expect(heliumRates?.output).toBe(5);

    const astra = priceRowFor('gpt-6.3-astra');
    expect(astra?.bands?.[0]).toMatchObject({ at: 272000, in: 16, out: 60, cr: 0.8, cw: 20 });

    const prevMode = process.env.FICHE_PRICES;
    process.env.FICHE_PRICES = 'kosha';
    try {
      const cliff = evaluateCliffAvoidance('gpt-6.3-astra', {
        promptTokensBefore: 290_000,
        promptTokensAfter: 260_000,
        collapsedBaselineTokens: 40_000,
        collapsedActualTokens: 10_000,
        downstreamCachedTokens: 0,
      });
      expect(cliff?.crossesCliff).toBe(true);
      expect(cliff?.cliffAt).toBe(272000);
    } finally {
      if (prevMode === undefined) delete process.env.FICHE_PRICES;
      else process.env.FICHE_PRICES = prevMode;
    }
  });

  it('hot-overlays Day-0 models at runtime without rebuilding', () => {
    expect(priceRowFor('synthetic-day0-frontier')).toBeUndefined();
    setRuntimePriceOverlay({
      prices: {
        'synthetic-day0-frontier': { p: 'openai', in: 3, out: 15, cr: 0.15, cw: 3.75 },
      },
      aliases: {},
      snapshot: 'kosha runtime test',
      discoveredAtMs: Date.now(),
      source: '/tmp/kosha.json',
      addedModels: 1,
      updatedModels: 0,
    });
    expect(priceRowFor('synthetic-day0-frontier-fast')).toMatchObject({ p: 'openai', in: 3, cr: 0.15 });
  });
});

describe('Counterfactual warmth bound for subagent cross-session static cache hits', () => {
  it('bounds prevCacheable by max(cr, cacheable - cc) when !freshPrior', () => {
    const out = deriveBaselineWarmth(
      undefined,
      1000,
      84_429,
      3_894,
      300,
      'sys1',
      'tools1',
      { pxPrefixSha: 'px1', model: 'claude-opus-5-6', cacheCreateTokens: 69_709 },
    );
    expect(out.warm).toBe(true);
    expect(out.prevCacheable).toBe(14_720);
  });

  it('preserves legacy full-reuse behavior when cacheCreateTokens is omitted', () => {
    const out = deriveBaselineWarmth(undefined, 1000, 84_429, 3_894, 300, 'sys1');
    expect(out).toEqual({ warm: true, prevCacheable: 84_429 });
  });
});

describe('openai_chat forwardedChatCount', () => {
  afterEach(() => {
    resetSessionState();
  });

  it('returns prior message count on verified append', () => {
    const b1 = new TextEncoder().encode(JSON.stringify({
      model: 'deepseek-flash',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u1' },
      ],
    }));
    recordOutboundPrefixChange({
      sessionKey: 's1',
      threadKey: 't1',
      wire: 'openai_chat',
      inbound: b1,
      outbound: b1,
    });
    const req2 = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'u1' },
        { role: 'assistant', content: 'a1' },
        { role: 'user', content: 'u2' },
      ],
    };
    expect(forwardedChatCount(req2, 's1', 't1')).toBe(2);
  });
});

describe('Closed-loop RSI Governor', () => {
  afterEach(() => {
    resetRsiState();
  });

  it('auto-demotes sustained negative-ROI optical models and tightens high-asymmetry payback caps', () => {
    const prevMode = process.env.FICHE_PRICES;
    process.env.FICHE_PRICES = 'kosha';
    try {
      const polOpus = evaluateRsiPolicy('claude-opus-5-6', { ttlSec: 3600 });
      expect(polOpus.writeReadAsymmetry).toBe(40);
      expect(polOpus.maxPaybackReads).toBe(4);
      expect(polOpus.freezeWarmPrefix).toBe(true);

      const baseMs = 1_800_000_000_000;
      for (let i = 0; i < 15; i++) {
        observeRsiOutcome({
          model: 'claude-fable-5-2',
          compressed: true,
          imaged: true,
          weightedSaved: -20_000,
          rawBaseline: 100_000,
          nowMs: baseMs + i * 10_000,
        });
      }
      expect(rsiOpticalDemotion('claude-fable-5-2', baseMs + 200_000)).not.toBeNull();
      expect(readerDecision('claude-fable-5-2').reason).toBe('rsi_demoted');
      expect(readerDecision('claude-fable-5-2').tier).toBe('text');
    } finally {
      if (prevMode === undefined) delete process.env.FICHE_PRICES;
      else process.env.FICHE_PRICES = prevMode;
    }
  });
});

describe('Lossless v2 -> v3 pre-rotation rollup carry-forward', () => {
  it('preserves pre-rotation sealed days while rebuilding on-disk days under accountingVersion 3', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-v2-v3-carry-'));
    const prevMode = process.env.FICHE_PRICES;
    process.env.FICHE_PRICES = 'kosha';
    try {
      const eventsFile = path.join(tmpDir, 'events.jsonl');
      const rollupFile = rollupPathForEventsFile(eventsFile);
      const oldBucket = { ...emptyDailyBucket(), requests: 42, compressed: 10, rawSavedTokens: 12345, baselineInputWeighted: 50000, actualInputWeighted: 40000 };
      const oldTotals = { ...emptyTotals(), requests: 42, compressedRequests: 10, rawSavedTokens: 12345, baselineInputWeighted: 50000, actualInputWeighted: 40000 };
      const v2Rollup = {
        format: DAILY_ROLLUP_FORMAT,
        accountingVersion: 2,
        priceMode: 'kosha',
        timeZone: currentLocalTimeZone(),
        lastSealedDate: '2026-12-25',
        eventsInode: null,
        eventsSizeAtSeal: 0,
        todayByteOffset: 0,
        days: {
          '2026-11-25': {
            date: '2026-11-25',
            sealedAtMs: 1_795_600_000_000,
            otherSupported: false,
            totalsOtherSupported: false,
            byModel: { 'claude-fable-5-2': oldBucket },
            modelTotals: { 'claude-fable-5-2': oldTotals },
            baselineSources: {},
            budgetExceededEvents: 0,
          },
          '2026-12-25': {
            date: '2026-12-25',
            sealedAtMs: 1_798_200_000_000,
            otherSupported: false,
            totalsOtherSupported: false,
            byModel: { 'claude-opus-5-6': { ...oldBucket, requests: 999 } },
            modelTotals: { 'claude-opus-5-6': { ...oldTotals, requests: 999 } },
            baselineSources: {},
            budgetExceededEvents: 0,
          },
        },
      };
      fs.writeFileSync(rollupFile, JSON.stringify(v2Rollup), 'utf8');
      const diskEvent = {
        ts: '2026-12-25T12:00:00.000Z',
        method: 'POST',
        path: '/v1/messages',
        status: 200,
        duration_ms: 100,
        model: 'claude-fable-5-2',
        compressed: true,
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 1000,
        cache_create_tokens: 0,
      };
      fs.writeFileSync(eventsFile, `${JSON.stringify(diskEvent)}\n`, 'utf8');

      const dash = new DashboardState({ eventsFile, sidecarDir: path.join(tmpDir, 'bodies') });
      await dash.replay(eventsFile);
      const stats = (await dash.serveStats().json()) as {
        requests: number;
        rollup_relay: { sealed_days: number; preserved_pre_rotation_days?: number };
      };
      expect(stats.rollup_relay.preserved_pre_rotation_days).toBe(1);
      expect(stats.rollup_relay.sealed_days).toBe(2);
      expect(stats.requests).toBe(43); // 42 preserved from 2026-11-25 + 1 rebuilt from 2026-12-25 (NOT 999!)
      // Wait for async rollup flush
      await new Promise((r) => setTimeout(r, 50));
      const written = JSON.parse(fs.readFileSync(rollupFile, 'utf8')) as { accountingVersion: number; preservedPreRotationDays?: number };
      expect(written.accountingVersion).toBe(DAILY_ROLLUP_ACCOUNTING_VERSION);
      expect(written.preservedPreRotationDays).toBe(1);
    } finally {
      if (prevMode === undefined) delete process.env.FICHE_PRICES;
      else process.env.FICHE_PRICES = prevMode;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
