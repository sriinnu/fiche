/**
 * Wave 2 verification suite:
 * - Bold B: Deterministic session holdout + CohortAccumulator + createProxy integration
 * - E7: Per-stage timing breakdown, static system TSCG memoization, explicit transformBudgetMs
 * - Bold A: Immutable-prefix hygiene (`immutablePrefixHygiene: true`) freezing sent prefixes
 * - E10: Google inference payload composition telemetry + turn-over-turn prefix digest stability
 * - Telemetry/Stats/Dashboard wiring: toTrackEvent, fold/summaryToJson, /proxy-stats
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assignSessionCohort,
  CohortAccumulator,
  normalizeHoldoutPct,
  type CohortComparisonSummary,
} from '../src/core/holdout.js';
import { resetGooglePrefixDigests, transformGoogleGenerateContent } from '../src/core/google.js';
import { createProxy, type ProxyEvent } from '../src/core/proxy.js';
import { getGlobalPrefixTape, resetGlobalPrefixTape } from '../src/core/prefix-tape.js';
import { resetSessionState } from '../src/core/session-state.js';
import { applyAnthropicTextHygiene } from '../src/core/text-hygiene.js';
import { sha8, transformRequest } from '../src/core/transform.js';
import { toTrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';
import type { StatsPayload } from '../src/dashboard/types.js';
import { fold, newSummary, summaryToJson } from '../src/stats.js';

const enc = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

afterEach(() => {
  vi.restoreAllMocks();
  resetGlobalPrefixTape();
  resetSessionState();
  resetGooglePrefixDigests();
});

describe('Bold B — Deterministic session holdout', () => {
  it('clamps holdout percentages cleanly and defaults invalid/unset values to 0', () => {
    expect(normalizeHoldoutPct(undefined)).toBe(0);
    expect(normalizeHoldoutPct('')).toBe(0);
    expect(normalizeHoldoutPct(-5)).toBe(0);
    expect(normalizeHoldoutPct('not-a-num')).toBe(0);
    expect(normalizeHoldoutPct('12.5')).toBe(12.5);
    expect(normalizeHoldoutPct(75)).toBe(50);
  });

  it('assigns sessions deterministically, stays sticky across turns, and honors pct=0', () => {
    expect(assignSessionCohort('sess_a', { pct: 0 })).toBe('treatment');
    expect(assignSessionCohort(undefined, { pct: 25 })).toBe('treatment');

    const a1 = assignSessionCohort('sess_alpha', { pct: 25, seed: 's1' });
    const a2 = assignSessionCohort('sess_alpha', { pct: 25, seed: 's1' });
    expect(a1).toBe(a2);

    // At 50% across 200 distinct sessions, both cohorts are substantially populated.
    let holdouts = 0;
    for (let i = 0; i < 200; i += 1) {
      if (assignSessionCohort(`sess_${i}`, { pct: 50, seed: 'wave2' }) === 'holdout') {
        holdouts += 1;
      }
    }
    expect(holdouts).toBeGreaterThan(70);
    expect(holdouts).toBeLessThan(130);
  });

  it('computes Welford means, Welch t-statistic, and ready flag in CohortAccumulator', () => {
    const acc = new CohortAccumulator();
    for (let i = 0; i < 22; i += 1) {
      acc.record({
        cohort: 'treatment',
        sessionKey: `t_${i % 4}`,
        statusOk: true,
        hasUsage: true,
        inputTokens: 1000 + (i % 3) * 10,
        cacheReadTokens: 800,
        prefixAttribution: 'none',
        priced: true,
        billedUsd: 0.01,
      });
      acc.record({
        cohort: 'holdout',
        sessionKey: `h_${i % 4}`,
        statusOk: true,
        hasUsage: true,
        inputTokens: 2000 + (i % 3) * 10,
        cacheReadTokens: 400,
        prefixAttribution: i === 0 ? 'fiche_caused' : 'none',
        priced: true,
        billedUsd: 0.025,
      });
    }
    const summary: CohortComparisonSummary = acc.summarize();
    expect(summary.enabled).toBe(true);
    expect(summary.ready).toBe(true);
    expect(summary.treatment.turns).toBe(22);
    expect(summary.holdout.turns).toBe(22);
    expect(summary.treatment.sessions).toBe(4);
    expect(summary.holdout.fiche_caused_breaks).toBe(1);
    expect(summary.delta_mean_input_tokens).toBeCloseTo(-1000, 1);
    expect(summary.delta_mean_usd_per_turn).toBeCloseTo(-0.015, 4);
    expect(summary.welch_t_stat).not.toBeNull();
    expect(summary.welch_t_stat!).toBeLessThan(-100);
  });

  it('routes holdout sessions untouched in createProxy while transforming treatment sessions', async () => {
    const seed = 'proxy-holdout-seed';
    let holdoutClientId = '';
    let treatmentClientId = '';
    for (let i = 0; i < 64 && (!holdoutClientId || !treatmentClientId); i += 1) {
      const cid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const preKey = await sha8(`fs:${cid}`);
      const c = assignSessionCohort(preKey, { pct: 50, seed });
      if (c === 'holdout' && !holdoutClientId) holdoutClientId = cid;
      if (c === 'treatment' && !treatmentClientId) treatmentClientId = cid;
    }
    expect(holdoutClientId).not.toBe('');
    expect(treatmentClientId).not.toBe('');

    const forwardedBodies: string[] = [];
    const events: ProxyEvent[] = [];
    const pendingTelemetry: Array<Promise<unknown>> = [];
    const proxy = createProxy({
      upstream: 'http://upstream.invalid',
      duplicateHoldMs: 0,
      holdoutPct: 50,
      holdoutSeed: seed,
      transform: { imageCompress: false, textHygiene: 'on' },
      waitUntil: (p) => {
        pendingTelemetry.push(p);
      },
      fetch: async (url, init) => {
        if (String(url).includes('/count_tokens')) {
          return new Response(JSON.stringify({ input_tokens: 100 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        forwardedBodies.push(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array));
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 120, output_tokens: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      onRequest: (e) => {
        events.push(e);
      },
    });

    const noisyLog = Array.from({ length: 40 }, (_, i) => `2026-11-29T12:00:${String(i).padStart(2, '0')}Z INFO worker step ${i} ok`).join('\n');
    const payload = {
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_1', content: noisyLog },
            { type: 'text', text: 'summarize' },
          ],
        },
      ],
    };
    const rawBody = JSON.stringify(payload);

    const resHoldout = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fiche-session-id': holdoutClientId,
        },
        body: rawBody,
      }),
    );
    expect(resHoldout.status).toBe(200);
    await resHoldout.text();

    const resTreat = await proxy(
      new Request('http://127.0.0.1:47821/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fiche-session-id': treatmentClientId,
        },
        body: rawBody,
      }),
    );
    expect(resTreat.status).toBe(200);
    await resTreat.text();
    await Promise.all(pendingTelemetry);

    expect(events).toHaveLength(2);
    expect(forwardedBodies[0]).toBe(rawBody);
    expect(events[0]?.info?.cohort).toBe('holdout');
    expect(events[0]?.info?.compressed).toBe(false);
    expect(events[0]?.info?.reason).toBe('holdout_passthrough');
    expect(events[0]?.info?.opticalOutcome).toBe('holdout');
    expect(events[0]?.info?.hygieneOutcome).toBe('holdout');

    expect(events[1]?.info?.cohort).toBe('treatment');
    expect(events[1]?.info?.compressed).toBe(true);
    expect(forwardedBodies[1]!.length).toBeLessThan(rawBody.length);
  });
});

describe('E7 — Per-stage timing, static memoization, and explicit budget', () => {
  it('emits stageMs and serializes stage_ms to TrackEvent', async () => {
    const noisyLog = Array.from({ length: 40 }, (_, i) => `2026-11-29T12:00:${String(i).padStart(2, '0')}Z INFO step ${i} ok`).join('\n');
    const res = await transformRequest(
      enc({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        system: 'You are a coding assistant.\n<!-- verbose internal note repeated across turns -->\nFollow rules.',
        messages: [
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_s1', content: noisyLog }],
          },
        ],
      }),
      { imageCompress: false, textHygiene: 'on' },
    );

    expect(res.info.stageMs).toBeDefined();
    expect(typeof res.info.stageMs?.parse).toBe('number');
    expect(typeof res.info.stageMs?.stage2_clean).toBe('number');

    const ev = toTrackEvent({
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      durationMs: 12,
      info: res.info,
    });
    expect(ev.stage_ms?.parse).toBeTypeOf('number');
    expect(ev.stage_ms?.stage2_clean).toBeTypeOf('number');
  });

  it('memoizes unchanged segmented static system text via PrefixMemoTape across turns', () => {
    resetGlobalPrefixTape();
    const longStatic = [
      '# Section One',
      ...Array.from(
        { length: 6 },
        (_, i) => `<!-- verbose HTML documentation comment block ${i}: keep all semantic rules untouched cleanly -->`,
      ),
      ...Array.from({ length: 12 }, (_, i) => `Guideline ${i}: Keep prefix bytes invariant.`),
    ].join('\n');

    const req1 = {
      system: longStatic,
      messages: [{ role: 'user', content: 'turn 1' }],
    };
    applyAnthropicTextHygiene(req1, { deepTextCompact: true, sessionKey: 'memo_s1' });
    const hitsAfterTurn1 = getGlobalPrefixTape().getStats().stage2Hits;

    const req2 = {
      system: longStatic,
      messages: [
        { role: 'user', content: 'turn 1' },
        { role: 'user', content: 'turn 2' },
      ],
    };
    const stats2 = applyAnthropicTextHygiene(req2, { deepTextCompact: true, sessionKey: 'memo_s1' });
    const hitsAfterTurn2 = getGlobalPrefixTape().getStats().stage2Hits;

    expect(hitsAfterTurn2).toBeGreaterThan(hitsAfterTurn1);
    expect(stats2.stages).toContain('tscg');
    expect(typeof stats2.stageMs?.tscg).toBe('number');
  });

  it('flags transformBudgetExceeded explicitly instead of silently passing through', async () => {
    let clock = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 20;
      return clock;
    });

    const noisyLog = Array.from({ length: 40 }, (_, i) => `2026-11-29T12:00:${String(i).padStart(2, '0')}Z INFO line ${i}`).join('\n');
    const res = await transformRequest(
      enc({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        messages: [
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu_b1', content: noisyLog }],
          },
        ],
      }),
      {
        imageCompress: false,
        textHygiene: 'on',
        transformBudgetMs: 5,
      },
    );

    expect(res.info.transformBudgetExceeded).toBe(true);
    expect(res.info.compressed).toBe(false);
    expect(res.info.reason).toBe('transform_budget_exceeded');
    const ev = toTrackEvent({
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      durationMs: 25,
      info: res.info,
    });
    expect(ev.transform_budget_exceeded).toBe(true);
  });
});

describe('Bold A — Immutable prefix hygiene (compress once, never mutate)', () => {
  it('keeps previously transmitted prefix messages byte-identical across 8+ turns', () => {
    resetGlobalPrefixTape();
    resetSessionState();

    const makeToolResult = (turn: number) => ({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: `tu_${turn}`,
          content: Array.from(
            { length: 45 },
            (_, line) => `2026-11-29T13:${String(turn).padStart(2, '0')}:${String(line).padStart(2, '0')}Z INFO build worker item=${line} status=ok`,
          ).join('\n'),
        },
      ],
    });
    const makeAssistant = (turn: number) => ({
      role: 'assistant',
      content: [{ type: 'text', text: `Checked batch ${turn}. Continuing to inspect next outputs.` }],
    });

    const rawHistory: Array<Record<string, unknown>> = [];
    const sentSnapshots: string[][] = [];

    for (let turn = 1; turn <= 8; turn += 1) {
      rawHistory.push(makeToolResult(turn));
      rawHistory.push(makeAssistant(turn));
      const cloneReq = {
        model: 'claude-sonnet-4-5',
        system: 'You are a helpful coding assistant.',
        messages: structuredClone(rawHistory),
      };
      const stats = applyAnthropicTextHygiene(cloneReq, {
        foldLogs: true,
        deepTextCompact: true,
        model: 'claude-sonnet-4-5',
        rawBodyBytes: JSON.stringify(cloneReq).length,
        sessionKey: 'bold_a_session',
        immutablePrefixHygiene: true,
        aggressiveToon: true,
      });
      if (turn === 1) {
        expect(stats.changed).toBe(true);
        expect(stats.stages).toContain('immutable_prefix');
      }
      expect(stats.stages).not.toContain('acdc_epoch');
      expect(stats.stages).not.toContain('markov_fold');
      expect(stats.stages).not.toContain('casi_delta');

      const serializedMessages = cloneReq.messages.map((m) => JSON.stringify(m));
      if (sentSnapshots.length > 0) {
        const prev = sentSnapshots[sentSnapshots.length - 1]!;
        expect(serializedMessages.slice(0, prev.length)).toEqual(prev);
      }
      sentSnapshots.push(serializedMessages);
    }
  });
});

describe('E10 — Google composition telemetry & prefix-stability digest', () => {
  it('breaks down Google sections and flags system, tools, and history mutations accurately', async () => {
    resetGooglePrefixDigests();

    const makeReq = (opts: {
      sys?: string;
      tools?: Array<{ functionDeclarations: Array<{ name: string; description: string }> }>;
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    }) =>
      enc({
        systemInstruction: { parts: [{ text: opts.sys ?? 'System prompt v1.' }] },
        tools: opts.tools ?? [{ functionDeclarations: [{ name: 'read', description: 'Read file' }] }],
        contents: opts.contents,
      });

    const t1 = await transformGoogleGenerateContent(
      makeReq({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Check image + history' },
              { inlineData: { mimeType: 'image/png', data: 'QUJDREVGR0g=' } },
            ],
          },
        ],
      }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-stable-1' },
    );
    const gc1 = t1.info.googleComposition!;
    expect(gc1.systemChars).toBe('System prompt v1.'.length);
    expect(gc1.inlineImageChars).toBe('QUJDREVGR0g='.length);
    expect(gc1.historyChars).toBe(0);
    expect(gc1.tailChars).toBe('Check image + history'.length);
    expect(gc1.prefixStable).toBeNull();
    expect(gc1.firstMutatedSection).toBeNull();

    // Turn 2: strictly append-only turn
    const t2 = await transformGoogleGenerateContent(
      makeReq({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Check image + history' },
              { inlineData: { mimeType: 'image/png', data: 'QUJDREVGR0g=' } },
            ],
          },
          { role: 'model', parts: [{ text: 'Looks good.' }] },
          { role: 'user', parts: [{ text: 'Next step' }] },
        ],
      }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-stable-1' },
    );
    expect(t2.info.googleComposition?.prefixStable).toBe(true);
    expect(t2.info.googleComposition?.firstMutatedSection).toBe('none');
    expect(t2.info.googleComposition?.historyChars).toBeGreaterThan(0);

    // TrackEvent carries snake_case google_composition
    const ev2 = toTrackEvent({
      method: 'POST',
      path: '/v1beta/models/gemini-2.5-flash:generateContent',
      status: 200,
      durationMs: 10,
      info: t2.info,
    });
    expect(ev2.google_composition?.prefix_stable).toBe(true);
    expect(ev2.google_composition?.first_mutated_section).toBe('none');

    // Mutating systemInstruction -> firstMutatedSection === 'system'
    const tSysMut = await transformGoogleGenerateContent(
      makeReq({
        sys: 'System prompt MUTATED.',
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'Check image + history' },
              { inlineData: { mimeType: 'image/png', data: 'QUJDREVGR0g=' } },
            ],
          },
          { role: 'model', parts: [{ text: 'Looks good.' }] },
          { role: 'user', parts: [{ text: 'Next step' }] },
        ],
      }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-stable-1' },
    );
    expect(tSysMut.info.googleComposition?.prefixStable).toBe(false);
    expect(tSysMut.info.googleComposition?.firstMutatedSection).toBe('system');

    // Mutating tools -> firstMutatedSection === 'tools'
    await transformGoogleGenerateContent(
      makeReq({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-tools-mut' },
    );
    const tToolsMut = await transformGoogleGenerateContent(
      makeReq({
        tools: [{ functionDeclarations: [{ name: 'write', description: 'Mutated tool' }] }],
        contents: [
          { role: 'user', parts: [{ text: 'hi' }] },
          { role: 'user', parts: [{ text: 'next' }] },
        ],
      }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-tools-mut' },
    );
    expect(tToolsMut.info.googleComposition?.prefixStable).toBe(false);
    expect(tToolsMut.info.googleComposition?.firstMutatedSection).toBe('tools');

    // Mutating earlier history -> firstMutatedSection === 'history'
    await transformGoogleGenerateContent(
      makeReq({ contents: [{ role: 'user', parts: [{ text: 'original turn 1' }] }] }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-hist-mut' },
    );
    const tHistMut = await transformGoogleGenerateContent(
      makeReq({
        contents: [
          { role: 'user', parts: [{ text: 'edited turn 1' }] },
          { role: 'user', parts: [{ text: 'turn 2' }] },
        ],
      }),
      'gemini-2.5-flash',
      { compress: false, clientSessionId: 'g-hist-mut' },
    );
    expect(tHistMut.info.googleComposition?.prefixStable).toBe(false);
    expect(tHistMut.info.googleComposition?.firstMutatedSection).toBe('history');
  });
});

describe('Stats & Dashboard exposure for Wave 2 telemetry', () => {
  it('folds and serves cohortComparison, stageLatencyMs, and budgetExceededEvents', async () => {
    const sum = newSummary();
    fold(sum, {
      ts: '2026-11-29T12:00:00Z',
      method: 'POST',
      path: '/v1/messages',
      model: 'claude-sonnet-4-5',
      status: 200,
      duration_ms: 50,
      compressed: true,
      cohort: 'treatment',
      input_tokens: 900,
      cache_read_tokens: 500,
      stage_ms: { parse: 1.5, stage2_clean: 3.2 },
    });
    fold(sum, {
      ts: '2026-11-29T12:00:01Z',
      method: 'POST',
      path: '/v1/messages',
      model: 'claude-sonnet-4-5',
      status: 200,
      duration_ms: 40,
      compressed: false,
      cohort: 'holdout',
      input_tokens: 1800,
      cache_read_tokens: 0,
      transform_budget_exceeded: true,
      stage_ms: { parse: 2.0 },
    });
    const jsonSummary = summaryToJson(sum) as {
      cohortComparison: CohortComparisonSummary;
      stageLatencyMs: Record<string, { count: number; p50: number }>;
      budgetExceededEvents: number;
    };
    expect(jsonSummary.cohortComparison.treatment.turns).toBe(1);
    expect(jsonSummary.cohortComparison.holdout.turns).toBe(1);
    expect(jsonSummary.stageLatencyMs.parse?.count).toBe(2);
    expect(jsonSummary.budgetExceededEvents).toBe(1);

    const dash = new DashboardState();
    dash.update({
      method: 'POST',
      path: '/v1/messages',
      model: 'claude-sonnet-4-5',
      status: 200,
      durationMs: 30,
      usage: { input_tokens: 500, output_tokens: 10, cache_read_input_tokens: 200 },
      info: {
        compressed: true,
        origChars: 1000,
        compressedChars: 400,
        imageCount: 0,
        imageBytes: 0,
        staticChars: 0,
        dynamicChars: 0,
        dynamicBlockCount: 0,
        cohort: 'treatment',
        priced: true,
        stageMs: { parse: 1.2, stage2_clean: 4.5 },
        transformBudgetExceeded: true,
      },
    });
    const statsJson = (await dash.serveStats().json()) as StatsPayload;
    expect(statsJson.budget_exceeded_events).toBe(1);
    expect(statsJson.stage_latency_ms?.stage2_clean?.count).toBe(1);
    expect((statsJson.cohort_comparison as { treatment?: { turns?: number } })?.treatment?.turns).toBe(1);
  });
});
