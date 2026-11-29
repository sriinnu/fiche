import { afterEach, describe, expect, it } from 'vitest';
import { setAllowedModelBases } from '../src/core/applicability.js';
import {
  ContextPageStore,
  configureMmuLimits,
  getGlobalMmuStore,
  resetGlobalMmuStore,
} from '../src/core/context-mmu.js';
import {
  computeOpenAIBaselineRawTokens,
  computeOpenAISessionBaselineInputEff,
  deriveOpenAIBaselineWarmth,
} from '../src/core/openai-savings.js';
import { classifyBaselineSource } from '../src/core/outcome.js';
import { recordOutboundPrefixChange } from '../src/core/prefix-attribution.js';
import { getGlobalPrefixTape, resetGlobalPrefixTape } from '../src/core/prefix-tape.js';
import { resetSessionState } from '../src/core/session-state.js';
import { planAndApplyTextEpochs, resetTextEpochStickyState } from '../src/core/text-history.js';
import { applyGoogleTextHygiene } from '../src/core/text-hygiene.js';
import { toTrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';
import { computeTurnSnapshot } from '../src/turn-report.js';

describe('E1a/E1b prefix attribution, E5 baseline_source, E6 hydration subtraction, and E1 cache-preservation fixes', () => {
  const prevPrices = process.env.INKLING_PRICES;

  afterEach(() => {
    if (prevPrices === undefined) delete process.env.INKLING_PRICES;
    else process.env.INKLING_PRICES = prevPrices;
    resetSessionState();
    resetGlobalPrefixTape();
    resetGlobalMmuStore();
    resetTextEpochStickyState();
    setAllowedModelBases(null);
  });

  it('attributes none on pure append, fiche on Fiche-only rewrite, client on client rewrite, and unknown when unattested', () => {
    const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));

    const first = recordOutboundPrefixChange({
      sessionKey: 'sess_attr',
      threadKey: 'th1',
      wire: 'google',
      inbound: enc({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      outbound: enc({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(first).toEqual({ attribution: 'unknown', reason: 'no_prior' });

    // Pure append -> none
    const second = recordOutboundPrefixChange({
      sessionKey: 'sess_attr',
      threadKey: 'th1',
      wire: 'google',
      inbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'ok' }] },
        ],
      }),
      outbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'ok' }] },
        ],
      }),
    });
    expect(second).toEqual({ attribution: 'none' });

    // Inbound prefix unchanged, Fiche compacted message 0 -> fiche at messages[0]
    const third = recordOutboundPrefixChange({
      sessionKey: 'sess_attr',
      threadKey: 'th1',
      wire: 'google',
      inbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'ok' }] },
          { role: 'user', parts: [{ text: 'next' }] },
        ],
      }),
      outbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'compact' }] },
          { role: 'model', parts: [{ text: 'ok' }] },
          { role: 'user', parts: [{ text: 'next' }] },
        ],
      }),
    });
    expect(third.attribution).toBe('fiche');
    expect(third.outboundFirstChange).toEqual({ section: 'messages', index: 0 });

    // Client changed message 1 itself while Fiche didn't touch earlier units -> client
    const fourth = recordOutboundPrefixChange({
      sessionKey: 'sess_attr',
      threadKey: 'th1',
      wire: 'google',
      inbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'model', parts: [{ text: 'edited_by_client' }] },
          { role: 'user', parts: [{ text: 'next' }] },
        ],
      }),
      outbound: enc({
        contents: [
          { role: 'user', parts: [{ text: 'compact' }] },
          { role: 'model', parts: [{ text: 'edited_by_client' }] },
          { role: 'user', parts: [{ text: 'next' }] },
        ],
      }),
    });
    expect(fourth.attribution).toBe('client');
  });

  it('charges partial cache breaks after Fiche prefix mutations and never defaults unknown attribution to selfBusted', async () => {
    process.env.INKLING_PRICES = 'kosha';
    const prev = { ts: 1000, cachedOrPrefixTokens: 100_000, prefixSha: 's1', model: 'gemini-3.6-flash' };

    // Missing attribution + missing pxPrefixSha -> NEVER blame Fiche
    const unknownWarmth = deriveOpenAIBaselineWarmth(prev, 1020, 0, 's1', 'gemini-3.6-flash', 300);
    expect(unknownWarmth.selfBusted).toBe(false);

    // Client changed prefix -> not selfBusted
    const clientWarmth = deriveOpenAIBaselineWarmth(prev, 1020, 0, 's1', 'gemini-3.6-flash', 300, undefined, 'client');
    expect(clientWarmth.selfBusted).toBe(false);

    // Partial cache break (cached_tokens dropped from 100k to 20k) after Fiche mutated prefix -> selfBusted
    const partialBust = deriveOpenAIBaselineWarmth(prev, 1020, 20_000, 's1', 'gemini-3.6-flash', 300, undefined, 'fiche');
    expect(partialBust).toEqual({ warm: true, selfBusted: true, prevPrefixTokens: 100_000 });

    const snap = computeTurnSnapshot({
      ts: '2026-11-28T10:00:00Z',
      model: 'gemini-3.6-flash',
      accounting_provider: 'google',
      path: '/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent',
      method: 'POST',
      status: 200,
      duration_ms: 50,
      compressed: true,
      input_tokens: 105_000,
      cached_tokens: 20_000,
      text_hygiene_saved_tokens: 5_000,
      prefix_attribution: 'fiche',
      first_user_sha8: 'u_partial',
    });
    // Actually paid 85,000 uncached + 20,000 * 0.1 = 87,000 weighted tokens after Fiche busted the 100k prefix;
    // even with 5k text hygiene saved, counterfactual would have reused 100k cached -> large negative weighted saving.
    const dash = new DashboardState();
    dash.update({
      method: 'POST',
      path: '/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent',
      model: 'gemini-3.6-flash',
      accountingProvider: 'google',
      status: 200,
      durationMs: 20,
      usage: { input_tokens: 100_000, output_tokens: 100, cached_tokens: 100_000 },
      info: {
        compressed: true,
        origChars: 1000,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        textHygieneSavedTokens: 1000,
        prefixAttribution: 'none',
        firstUserSha8: 'u_partial_dash',
      },
    });
    dash.update({
      method: 'POST',
      path: '/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent',
      model: 'gemini-3.6-flash',
      accountingProvider: 'google',
      status: 200,
      // Keep requestStartSecGoogle >= completionSec of Turn 1 in synchronous tests.
      durationMs: 0,
      usage: { input_tokens: 105_000, output_tokens: 100, cached_tokens: 20_000 },
      info: {
        compressed: true,
        origChars: 1000,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        textHygieneSavedTokens: 5_000,
        prefixAttribution: 'fiche',
        firstUserSha8: 'u_partial_dash',
      },
    });
    expect(snap.savedTokens).toBe(5_000);
    const stats = (await dash.serveStats().json()) as { saved_input_tokens: number; saved_usd: number };
    expect(stats.saved_input_tokens).toBeLessThan(0);
    expect(stats.saved_usd).toBeLessThan(0);
  });

  it('records baseline_source and subtracts hydration_tokens from raw and weighted savings', async () => {
    process.env.INKLING_PRICES = 'kosha';
    expect(
      classifyBaselineSource({ compressed: true, baselineProbeStatus: 'ok', baselineTokens: 5_000 }),
    ).toBe('count_tokens');
    expect(
      classifyBaselineSource({ compressed: true, textHygieneSavedTokens: 500, textHygieneCharEstimatedTokens: 0 }),
    ).toBe('local_o200k_estimate');
    expect(
      classifyBaselineSource({ compressed: true, textHygieneSavedTokens: 500, textHygieneCharEstimatedTokens: 500 }),
    ).toBe('local_char_estimate');
    expect(
      classifyBaselineSource({ compressed: true, textHygieneSavedTokens: 1500, textHygieneCharEstimatedTokens: 1000 }),
    ).toBe('mixed');

    expect(computeOpenAIBaselineRawTokens(10_000, 0, 0, 0, 1_000, 300)).toBe(10_700);
    const baseEff = computeOpenAISessionBaselineInputEff({
      inputTokens: 10_000,
      cachedTokens: 0,
      imageTokens: 0,
      baselineImagedTokens: 0,
      textHygieneSavedTokens: 1_000,
      hydrationTokens: 300,
      model: 'gpt-5.4',
    });
    expect(baseEff).toBe(10_700);

    const dash = new DashboardState();
    dash.update({
      method: 'POST',
      path: '/google-ai-studio/v1beta/models/gemini-3.6-flash:generateContent',
      model: 'gemini-3.6-flash',
      accountingProvider: 'google',
      status: 200,
      durationMs: 25,
      usage: { input_tokens: 10_000, output_tokens: 50, cached_tokens: 0 },
      info: {
        compressed: true,
        origChars: 1000,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        textHygieneSavedTokens: 1_000,
        hydrationTokens: 300,
        baselineSource: 'local_o200k_estimate',
        firstUserSha8: 'u_hyd',
      },
    });
    const st = (await dash.serveStats().json()) as {
      raw_saved_tokens: number;
      saved_input_tokens: number;
      hydration_tokens: number;
      baseline_sources: Record<string, number>;
    };
    expect(st.raw_saved_tokens).toBe(700);
    expect(st.saved_input_tokens).toBe(700);
    expect(st.hydration_tokens).toBe(300);
    expect(st.baseline_sources['local_o200k_estimate']).toBe(1);

    const ev = toTrackEvent({
      method: 'POST',
      path: '/v1/responses',
      status: 200,
      durationMs: 10,
      info: {
        compressed: true,
        origChars: 0,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        hydrationTokens: 250,
        baselineSource: 'local_o200k_estimate',
      },
    });
    expect(ev.hydration_tokens).toBe(250);
    expect(ev.baseline_source).toBe('local_o200k_estimate');
  });

  it('never drops a sealed slot when its MMU page is evicted (seal replay re-populates MMU and stays byte-identical)', () => {
    const store = new ContextPageStore({ maxPages: 2, maxBytes: 4 * 1024 * 1024 });
    expect(store.getLimits().maxPages).toBe(2);
    // Default cap raised to 4096 pages
    expect(getGlobalMmuStore().getLimits().maxPages).toBe(4096);
    configureMmuLimits({ maxPages: 64 });

    const bigSource = [
      '// File: src/mod/ledger.ts',
      'export function runLedgerBatch(seed: number): number {',
      ...Array.from(
        { length: 160 },
        (_, i) => `  const item_${i} = (seed + ${i * 17}) ^ 0x${((i + 1) * 31).toString(16)};`,
      ),
      '  return item_159;',
      '}',
    ].join('\n');
    const makeReq = (extraParts: string[]) => ({
      contents: [
        { role: 'user', parts: [{ text: 'task start' }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: bigSource } } }] },
        ...extraParts.map((t) => ({ role: 'user', parts: [{ text: t }] })),
      ],
    });
    const r1 = makeReq(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    const s1 = applyGoogleTextHygiene(r1, {
      deepTextCompact: true,
      model: 'gemini-3.6-flash',
      sessionKey: 'sess_mmu_seal',
      sessionCacheCold: true,
    });
    expect(s1.changed).toBe(true);
    const sealedFirstTurn = r1.contents[1]!.parts[0]!.functionResponse!.response!.content!;
    const pgMatch = sealedFirstTurn.match(/\[fiche vm-page (pg_[0-9a-f]+)/);
    expect(pgMatch).not.toBeNull();
    const pgId = pgMatch![1]!;
    const globalStore = getGlobalMmuStore();
    expect(globalStore.getPage(pgId, 'sess_mmu_seal')).not.toBeNull();

    // Evict every page from MMU (simulating 512+ page LRU churn from another session)
    // while keeping PrefixTape seals intact.
    getGlobalMmuStore().reset();
    expect(getGlobalMmuStore().getPage(pgId, 'sess_mmu_seal')).toBeNull();
    // PrefixTape keeps the seal!
    expect(getGlobalPrefixTape().hasAnySessionSeals('sess_mmu_seal')).toBe(true);

    const r2 = makeReq(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    applyGoogleTextHygiene(r2, {
      deepTextCompact: true,
      model: 'gemini-3.6-flash',
      sessionKey: 'sess_mmu_seal',
      sessionCacheCold: false,
    });
    // Must stay byte-identical and re-populate the page into MMU!
    expect(r2.contents[1]!.parts[0]!.functionResponse!.response!.content).toBe(sealedFirstTurn);
    expect(getGlobalMmuStore().getPage(pgId, 'sess_mmu_seal')).not.toBeNull();
  });

  it('counts same-message sibling blocks downstream in planAndApplyTextEpochs payback', () => {
    process.env.INKLING_PRICES = 'kosha';
    const bigBlock = 'alpha beta gamma delta epsilon\n'.repeat(120);
    const siblingBig = 'FAIL tests/db.test.ts\n' + 'zeta eta theta iota kappa lambda\n'.repeat(1000);
    let mutatedFirst = false;
    // Block 0 and Block 1 are inside the SAME message (msgIndex 5), behind cutoffL1 (10 - 2 = 8).
    // b1 starts with FAIL so L1 defers b1; with horizonEndMsg = 10 - 3 = 7, b1's large cached
    // downstream suffix inside msgIndex 5 makes compacting b0 alone fail payback.
    const res = planAndApplyTextEpochs({
      model: 'claude-opus-5-5',
      totalMessages: 10,
      keepTailMessages: 6,
      lsmEditTailMessages: 2,
      lsmMinLargeBlockTokens: 500,
      totalPromptTokens: 60_000,
      maxPaybackReads: 1,
      blocks: [
        {
          msgIndex: 5,
          blockIndex: 0,
          refId: 'b0',
          getText: () => bigBlock,
          setText: () => {
            mutatedFirst = true;
          },
        },
        {
          msgIndex: 5,
          blockIndex: 1,
          refId: 'b1',
          getText: () => siblingBig,
          setText: () => {},
        },
      ],
    });
    expect(mutatedFirst).toBe(false);
    expect(res.sealedEpochs).toBe(0);
  });
});
