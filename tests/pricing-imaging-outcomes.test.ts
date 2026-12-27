import { afterEach, describe, expect, it } from 'vitest';
import { setAllowedModelBases } from '../src/core/applicability.js';
import {
  IMAGING_REJECTION_THRESHOLD,
  imagingHealthFor,
  imagingHealthIssues,
  imagingRejection,
  noteImagingOutcome,
  resetImagingHealth,
} from '../src/core/imaging-health.js';
import { classifyBaselineSource, classifyOutcomes, resolveScope } from '../src/core/outcome.js';
import {
  UnpricedModelError,
  gateRatesFor,
  isPricedModel,
  priceSourceFor,
  requirePriceRates,
  resolvePriceRates,
  resolvePricing,
} from '../src/core/pricing.js';
import { createProxy } from '../src/core/proxy.js';
import {
  imagingDecision,
  prefersText,
  readerDecision,
  readerTier,
  shouldImageModel,
} from '../src/core/reader-tier.js';
import { planAndApplyTextEpochs, resetTextEpochStickyState } from '../src/core/text-history.js';
import { toTrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key];
  else process.env[key] = prev;
}

describe('E2 pricing honesty, E3 single imaging gate & health, E8 explicit outcomes', () => {
  const prevPrices = process.env.INKLING_PRICES;
  const prevForce = process.env.FICHE_FORCE_IMAGES;
  const prevModels = process.env.FICHE_MODELS;

  afterEach(() => {
    restoreEnv('INKLING_PRICES', prevPrices);
    restoreEnv('FICHE_FORCE_IMAGES', prevForce);
    restoreEnv('FICHE_MODELS', prevModels);
    resetImagingHealth();
    resetTextEpochStickyState();
    setAllowedModelBases(null);
  });

  it('treats unpriced non-OpenAI models as unpriced in both kosha and legacy modes and blocks weighted/USD credit', async () => {
    for (const mode of ['kosha', 'legacy'] as const) {
      process.env.INKLING_PRICES = mode;
      const unpricedIds = [
        'gemini-flash-worker-agy',
        'gemini-pro-orchestrator-neon',
        'mystery-vendor-x1',
      ];
      for (const m of unpricedIds) {
        const res = resolvePricing(m);
        expect(res.priced, `${mode}:${m}`).toBe(false);
        expect(res.source, `${mode}:${m}`).toBe('unpriced');
        expect(res.rates, `${mode}:${m}`).toBeNull();
        expect(resolvePriceRates(m), `${mode}:${m}`).toBeNull();
        expect(isPricedModel(m), `${mode}:${m}`).toBe(false);
        expect(priceSourceFor(m), `${mode}:${m}`).toBe('unpriced');
        expect(() => requirePriceRates(m)).toThrow(UnpricedModelError);
      }
      // OpenAI models remain priced via OpenAI profile/kosha without cross-provider substitution.
      expect(isPricedModel('gpt-5.4')).toBe(true);
    }

    process.env.INKLING_PRICES = 'kosha';
    setAllowedModelBases(['gemini', 'gemini-flash-worker-agy']);
    expect(gateRatesFor('gemini-flash-worker-agy')).toBeNull();

    const dash = new DashboardState();
    dash.update({
      method: 'POST',
      path: '/google-ai-studio/v1beta/models/gemini-flash-worker-agy:streamGenerateContent',
      model: 'gemini-flash-worker-agy',
      accountingProvider: 'google',
      status: 200,
      durationMs: 40,
      usage: { input_tokens: 100_000, output_tokens: 1_000, cached_tokens: 80_000 },
      info: {
        compressed: true,
        reason: 'text_hygiene',
        origChars: 20_000,
        compressedChars: 0,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        textHygieneSavedTokens: 12_000,
        textHygieneSavedChars: 42_000,
        firstUserSha8: 'u_unpriced',
      },
    });
    const stats = (await dash.serveStats().json()) as {
      saved_input_tokens: number;
      raw_saved_tokens: number;
      saved_usd: number;
      pricing_assumptions: { usd_unpriced_requests: number };
      by_model: Record<string, {
        saved_tokens: number;
        raw_saved_tokens: number;
        saved_usd: number;
        priced: boolean;
        price_source: string;
        usd_unpriced_requests: number;
      }>;
    };
    expect(stats.saved_input_tokens).toBe(0);
    expect(stats.saved_usd).toBe(0);
    expect(stats.raw_saved_tokens).toBe(12_000);
    expect(stats.pricing_assumptions.usd_unpriced_requests).toBe(1);
    const bm = stats.by_model['gemini-flash-worker-agy']!;
    expect(bm.priced).toBe(false);
    expect(bm.price_source).toBe('unpriced');
    expect(bm.saved_tokens).toBe(0);
    expect(bm.saved_usd).toBe(0);
    expect(bm.raw_saved_tokens).toBe(12_000);
    expect(bm.usd_unpriced_requests).toBe(1);
  });

  it('refuses new cache-invalidating text-history epochs for unpriced models', () => {
    process.env.INKLING_PRICES = 'kosha';
    const big = 'log line repeating steady output entry\n'.repeat(160);
    const textVal = big;
    let mutated = false;
    const res = planAndApplyTextEpochs({
      model: 'gemini-flash-worker-agy',
      totalMessages: 10,
      totalPromptTokens: 20_000,
      msgTotalTokens: new Array(10).fill(2_000),
      blocks: [
        {
          msgIndex: 2,
          blockIndex: 0,
          refId: 'tool_u1',
          getText: () => textVal,
          setText: () => {
            mutated = true;
          },
        },
      ],
    });
    expect(res.changed).toBe(false);
    expect(mutated).toBe(false);
  });

  it('keeps readerTier, prefersText, readerDecision, and shouldImageModel in strict agreement', () => {
    delete process.env.FICHE_FORCE_IMAGES;
    const unmeasuredOrWeak = ['gpt-6.1-terra', 'gpt-6-luna', 'mystery-vendor-x1'];
    for (const m of unmeasuredOrWeak) {
      expect(readerTier(m), m).toBe('text');
      expect(prefersText(m), m).toBe(true);
      expect(shouldImageModel(m, true), m).toBe(false);
      const dec = imagingDecision(m, true);
      expect(dec.tier, m).toBe('text');
      expect(dec.image, m).toBe(false);
      expect(dec.reason, m).toBe('unmeasured_reader');
    }
    // Fail-closed Claude 5.x+ stays text unless explicitly calibrated.
    expect(imagingDecision('claude-sonnet-5', true).reason).toBe('text_only_reader');
    expect(imagingDecision('claude-opus-5', true).reason).toBe('text_only_reader');
    // Measured strong readers image when allowed; opted-out models do not.
    expect(readerTier('claude-fable-5')).toBe('image');
    expect(shouldImageModel('claude-fable-5', true)).toBe(true);
    expect(shouldImageModel('claude-fable-5', false)).toBe(false);
    expect(shouldImageModel('claude-opus-5', false)).toBe(false);
    expect(shouldImageModel('claude-opus-5', true)).toBe(false);
    expect(imagingDecision('claude-fable-5', false).reason).toBe('not_in_scope');
  });

  it('tracks upstream imaging rejections when imaged 4xx coincides with text 200 and exposes them on /proxy-stats', async () => {
    const t0 = Date.now() - 10_000;
    noteImagingOutcome('claude-fable-5', { imaged: false, status: 200, nowMs: t0 });
    for (let i = 0; i < IMAGING_REJECTION_THRESHOLD; i++) {
      noteImagingOutcome('claude-fable-5', { imaged: true, status: 429, nowMs: t0 + (i + 1) * 1000 });
    }
    const snap = imagingHealthFor('claude-fable-5', t0 + 5_000);
    expect(snap?.state).toBe('rejected');
    expect(snap?.consecutive_imaged_4xx).toBe(IMAGING_REJECTION_THRESHOLD);
    expect(snap?.last_imaged_status).toBe(429);
    expect(imagingRejection('claude-fable-5', t0 + 5_000)).not.toBeNull();

    const dec = readerDecision('claude-fable-5');
    expect(dec.tier).toBe('text');
    expect(dec.reason).toBe('upstream_rejected');
    expect(shouldImageModel('claude-fable-5', true)).toBe(false);

    const dash = new DashboardState();
    const stats = (await dash.serveStats().json()) as { imaging_health?: Array<{ model: string; state: string }> };
    expect(stats.imaging_health?.some((x) => x.model === 'claude-fable-5' && x.state === 'rejected')).toBe(true);

    // Without recent text success, 4xx puts the model into `suspect` without silently switching it.
    noteImagingOutcome('gpt-5.6-sol', { imaged: true, status: 429, nowMs: t0 });
    noteImagingOutcome('gpt-5.6-sol', { imaged: true, status: 429, nowMs: t0 + 1000 });
    noteImagingOutcome('gpt-5.6-sol', { imaged: true, status: 429, nowMs: t0 + 2000 });
    expect(imagingHealthFor('gpt-5.6-sol', t0 + 3000)?.state).toBe('suspect');
    expect(shouldImageModel('gpt-5.6-sol', true)).toBe(true);
    expect(imagingHealthIssues(t0 + 3000).length).toBe(2);
  });

  it('emits separated scope, optical_outcome, hygiene_outcome, and priced fields without mislabeling hygiene-eligible Gemini turns', async () => {
    process.env.INKLING_PRICES = 'kosha';
    setAllowedModelBases(['gemini', 'gemini-4-neon-high']);
    const events: Array<{ info?: NonNullable<Parameters<typeof toTrackEvent>[0]['info']> }> = [];
    const restoreFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    try {
      const proxy = createProxy({
        googleUpstream: 'https://generativelanguage.googleapis.com',
        transform: { compress: true, textHygiene: 'auto' },
        onRequest: (ev) => {
          events.push({ info: ev.info });
        },
      });
      await proxy(
        new Request('http://localhost/google-ai-studio/v1beta/models/gemini-4-neon-high:generateContent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      globalThis.fetch = restoreFetch;
    }

    expect(events.length).toBe(1);
    const info = events[0]!.info!;
    expect(info.scope).toBe('hygiene_only');
    expect(info.opticalOutcome).toBe('not_eligible');
    expect(info.hygieneOutcome).toBe('no_change');
    expect(info.reason).toBe('hygiene_no_change');
    expect(info.priced).toBe(true);
    expect(info.priceSource).toBe('kosha');

    const tracked = toTrackEvent({
      method: 'POST',
      path: '/google-ai-studio/v1beta/models/gemini-4-neon-high:generateContent',
      model: 'gemini-4-neon-high',
      accountingProvider: 'google',
      status: 200,
      durationMs: 10,
      info,
    });
    expect(tracked.scope).toBe('hygiene_only');
    expect(tracked.optical_outcome).toBe('not_eligible');
    expect(tracked.hygiene_outcome).toBe('no_change');
    expect(tracked.priced).toBe(true);
    expect(tracked.price_source).toBe('kosha');

    expect(resolveScope({ compressEnabled: true, imageThisRequest: false, hygieneEligible: false })).toBe('out_of_scope');
    expect(
      classifyOutcomes(
        { compressed: false, reason: 'below_min_chars (0 < 2000)' },
        { scope: 'imaging', hygieneMode: 'auto', unpricedGate: false },
      ).opticalOutcome,
    ).toBe('no_static_slab');
    expect(
      classifyBaselineSource({
        compressed: true,
        textHygieneSavedTokens: 120,
        textHygieneCharEstimatedTokens: 120,
      }),
    ).toBe('local_char_estimate');
  });
});
