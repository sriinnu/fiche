/**
 * Regression suite for:
 * 1. Automatic Immutable Prefix Mode on Anthropic 1h-TTL cache requests (`reqTtlSec === 3600`)
 *    unless explicitly overridden via `immutablePrefixHygiene`.
 * 2. Windowed per-model stats (`by_model_today`, `by_model_7d`) on `DashboardState.serveApiStats()`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resetGooglePrefixDigests, transformGoogleGenerateContent } from '../src/core/google.js';
import { resetGlobalPrefixTape } from '../src/core/prefix-tape.js';
import { resetSessionState } from '../src/core/session-state.js';
import { transformRequest } from '../src/core/transform.js';
import type { TrackEvent } from '../src/core/tracker.js';
import { DashboardState } from '../src/dashboard.js';
import type { StatsPayload } from '../src/dashboard/types.js';
import type { SessionsPaths } from '../src/sessions.js';

const enc = (obj: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(obj));

const tempDirs: string[] = [];

function makeTmpPaths(): SessionsPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-win-stats-'));
  tempDirs.push(dir);
  return {
    eventsFile: path.join(dir, 'events.jsonl'),
    sidecarDir: path.join(dir, '4xx-bodies'),
  };
}

function makeAnthropic1hBody(ttl: '1h' | '5m', sessionTag: string): Uint8Array {
  const prefixBlob = Array.from(
    { length: 45 },
    (_, i) => `2026-11-29T13:01:${String(i).padStart(2, '0')}Z INFO build worker prefix=${sessionTag} item=${i} status=ok`,
  ).join('\n');
  const frontierBlob = Array.from(
    { length: 45 },
    (_, i) => `2026-11-29T13:02:${String(i).padStart(2, '0')}Z INFO build worker tail=${sessionTag} item=${i} status=ok`,
  ).join('\n');
  return enc({
    model: 'claude-sonnet-4-5',
    max_tokens: 256,
    system: [
      {
        type: 'text',
        text: `System policy for ${sessionTag}: ` + 'Follow repository conventions carefully. '.repeat(30),
        cache_control: { type: 'ephemeral', ...(ttl === '1h' ? { ttl: '1h' } : {}) },
      },
    ],
    messages: [
      {
        role: 'user',
        content: `Initial request for ${sessionTag}: ` + 'inspect project tree and verify tests. '.repeat(25),
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: `tu_prefix_${sessionTag}`, name: 'read_log', input: { path: 'app.log' } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `tu_prefix_${sessionTag}`,
            content: prefixBlob,
          },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: `tu_tail_${sessionTag}`, name: 'run_check', input: { path: 'tail.log' } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `tu_tail_${sessionTag}`,
            content: frontierBlob,
          },
        ],
      },
    ],
  });
}

afterEach(() => {
  resetGlobalPrefixTape();
  resetSessionState();
  resetGooglePrefixDigests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Anthropic 1h-TTL auto immutablePrefixHygiene guard', () => {
  it('auto-enables immutablePrefixHygiene when ttl=1h and respects explicit false override', async () => {
    const auto1h = await transformRequest(makeAnthropic1hBody('1h', 'auto-1h'), {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
    });
    expect(auto1h.info.textHygieneStages ?? []).toContain('immutable_prefix');

    const optOut1h = await transformRequest(makeAnthropic1hBody('1h', 'opt-out-1h'), {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: false,
    });
    expect(optOut1h.info.textHygieneStages ?? []).not.toContain('immutable_prefix');

    const default5m = await transformRequest(makeAnthropic1hBody('5m', 'default-5m'), {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
    });
    expect(default5m.info.textHygieneStages ?? []).not.toContain('immutable_prefix');
  });
});

describe('Windowed by_model_today and by_model_7d on /proxy-stats', () => {
  it('partitions model savings cleanly into Today, 7d, and All-time buckets', async () => {
    const paths = makeTmpPaths();
    const now = new Date();
    const mkIsoAtDaysAgo = (daysAgo: number): string => {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 12, 0, 0);
      return d.toISOString();
    };
    const makeEv = (daysAgo: number, model: string, baselineTokens: number): TrackEvent => ({
      ts: mkIsoAtDaysAgo(daysAgo),
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      duration_ms: 120,
      model,
      compressed: true,
      reason: 'text_hygiene',
      baseline_tokens: baselineTokens,
      baseline_cacheable_tokens: baselineTokens,
      baseline_probe_status: 'ok',
      input_tokens: 1_000,
      output_tokens: 100,
      cache_read_tokens: 0,
      cache_create_tokens: 0,
      text_hygiene_saved_tokens: Math.max(0, baselineTokens - 1_000),
    });

    const events: TrackEvent[] = [
      makeEv(0, 'claude-opus-5-5', 25_000),
      makeEv(3, 'gemini-4-hydrogen-high', 30_000),
      makeEv(10, 'claude-fable-5-2', 40_000),
    ];
    fs.writeFileSync(paths.eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

    const state = new DashboardState();
    await state.replay(paths.eventsFile);
    const res = state.serveStats();
    const payload = (await res.json()) as StatsPayload;

    expect(Object.keys(payload.by_model ?? {}).sort()).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-5',
      'gemini-4-hydrogen-high',
    ]);
    expect(Object.keys(payload.by_model_7d ?? {}).sort()).toEqual([
      'claude-opus-5-5',
      'gemini-4-hydrogen-high',
    ]);
    expect(Object.keys(payload.by_model_today ?? {}).sort()).toEqual([
      'claude-opus-5-5',
    ]);
    expect(payload.by_model_today?.['claude-opus-5-5']?.requests).toBe(1);
    expect(payload.by_model_7d?.['gemini-4-hydrogen-high']?.requests).toBe(1);
    expect(payload.by_model_7d?.['claude-fable-5-2']).toBeUndefined();
  });
});

describe('Google Gemini immutablePrefixHygiene guard', () => {
  it('enables immutable_prefix cleanly when immutablePrefixHygiene is true and keeps library default backward-compatible', async () => {
    const mkGoogleBody = (tag: string): Uint8Array => {
      const prefixLog = Array.from(
        { length: 45 },
        (_, i) => `2026-11-30T13:01:${String(i).padStart(2, '0')}Z INFO build worker prefix=${tag} item=${i} status=ok`,
      ).join('\n');
      const tailLog = Array.from(
        { length: 45 },
        (_, i) => `2026-11-30T13:02:${String(i).padStart(2, '0')}Z INFO build worker tail=${tag} item=${i} status=ok`,
      ).join('\n');
      return enc({
        systemInstruction: {
          parts: [{ text: `System policy for ${tag}: Follow instructions carefully. `.repeat(20) }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: `Initial request for ${tag}: ` + 'inspect project files. '.repeat(20) }],
          },
          {
            role: 'model',
            parts: [{ functionCall: { name: 'read_log', args: { path: 'prefix.log' } } }],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'read_log', response: { output: prefixLog } } }],
          },
          {
            role: 'model',
            parts: [{ functionCall: { name: 'run_check', args: { path: 'tail.log' } } }],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'run_check', response: { output: tailLog } } }],
          },
        ],
      });
    };

    const enabledGoogle = await transformGoogleGenerateContent(
      mkGoogleBody('g-enabled'),
      'gemini-4-hydrogen-high',
      { compress: true, imageCompress: false, textHygiene: 'on', immutablePrefixHygiene: true },
    );
    expect(enabledGoogle.info.textHygieneStages ?? []).toContain('immutable_prefix');

    const defaultGoogle = await transformGoogleGenerateContent(
      mkGoogleBody('g-default'),
      'gemini-4-hydrogen-high',
      { compress: true, imageCompress: false, textHygiene: 'on' },
    );
    expect(defaultGoogle.info.textHygieneStages ?? []).not.toContain('immutable_prefix');
  });

  it('preserves consecutive/odd Google turn roles without collapsing messages[1] across turns', async () => {
    resetSessionState();
    resetGlobalPrefixTape();
    resetGooglePrefixDigests();
    const { recordOutboundPrefixChange } = await import('../src/core/prefix-attribution.js');

    const baseContents = [
      { role: 'user', parts: [{ text: 'First prompt context '.repeat(30) }] },
      { role: 'user', parts: [{ text: 'Second consecutive user message '.repeat(25) }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.ts' } }, thoughtSignature: 'sig_1' }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'line\n'.repeat(120) } } }] },
    ];

    const turn1In = enc({
      systemInstruction: { parts: [{ text: 'System policy '.repeat(25) }] },
      contents: baseContents,
    });
    const turn1Out = await transformGoogleGenerateContent(turn1In, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
    });
    const out1Obj = JSON.parse(new TextDecoder().decode(turn1Out.body)) as { contents: Array<{ role: string }> };
    // Must not merge the two leading user turns into one turn or shift message count.
    expect(out1Obj.contents).toHaveLength(4);
    expect(out1Obj.contents[0]?.role).toBe('user');
    expect(out1Obj.contents[1]?.role).toBe('user');

    recordOutboundPrefixChange({
      sessionKey: turn1Out.info.firstUserSha8,
      threadKey: turn1Out.info.firstUserSha8,
      wire: 'google',
      inbound: turn1In,
      outbound: turn1Out.body,
    });

    // Turn 2 appends model + user tool result without altering historical contents[0..3]
    const turn2In = enc({
      systemInstruction: { parts: [{ text: 'System policy '.repeat(25) }] },
      contents: [
        ...baseContents,
        { role: 'model', parts: [{ functionCall: { name: 'run_cmd', args: { cmd: 'ls' } }, thoughtSignature: 'sig_2' }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run_cmd', response: { output: 'ok\n'.repeat(120) } } }] },
      ],
    });
    const turn2Out = await transformGoogleGenerateContent(turn2In, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
    });
    const attr2 = recordOutboundPrefixChange({
      sessionKey: turn2Out.info.firstUserSha8,
      threadKey: turn2Out.info.firstUserSha8,
      wire: 'google',
      inbound: turn2In,
      outbound: turn2Out.body,
    });
    expect(attr2.attribution).toBe('none');
  });

  it('always replays already-sealed Stage-2 slots even if transformBudgetMs is tiny and skips speculative mmu_hydrate under immutablePrefixHygiene', async () => {
    resetSessionState();
    resetGlobalPrefixTape();
    resetGooglePrefixDigests();

    const noisyLog = Array.from(
      { length: 80 },
      (_, i) => `2026-11-30T14:00:${String(i).padStart(2, '0')}Z INFO worker step=${i} alphaTokenBeta cache_status=ok\r\x1b[32m`,
    ).join('\n');

    const skillBlock =
      'Available skills:\n' +
      Array.from({ length: 14 }, (_, i) => `- skill-num-${i} (/tmp/s${i}/SKILL.md): handles task ${i} ` + 'detail '.repeat(25)).join('\n');

    const turn1 = enc({
      systemInstruction: { parts: [{ text: skillBlock }] },
      contents: [
        { role: 'user', parts: [{ text: 'Fix worker alphaTokenBeta step carefully '.repeat(10) }] },
        { role: 'model', parts: [{ functionCall: { name: 'run_cmd', args: { cmd: 'run' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run_cmd', response: { output: noisyLog } } }] },
      ],
    });
    const out1 = await transformGoogleGenerateContent(turn1, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 500,
    });
    expect(out1.info.textHygieneStages ?? []).not.toContain('mmu_hydrate');
    const out1Obj = JSON.parse(new TextDecoder().decode(out1.body)) as { contents: Array<{ parts: Array<{ functionResponse?: { response?: { output?: string } } }> }> };
    const compressedHistoricalOut = out1Obj.contents[2]?.parts[0]?.functionResponse?.response?.output;
    expect(compressedHistoricalOut).toBeDefined();
    expect(compressedHistoricalOut!.length).toBeLessThan(noisyLog.length);

    // Turn 2 with a 0.001ms budget: budget immediately expires, yet the already-sealed
    // Stage-2 slot at contents[2] MUST still replay identically so the prefix never shifts.
    const turn2 = enc({
      systemInstruction: { parts: [{ text: skillBlock }] },
      contents: [
        { role: 'user', parts: [{ text: 'Fix worker alphaTokenBeta step carefully '.repeat(10) }] },
        { role: 'model', parts: [{ functionCall: { name: 'run_cmd', args: { cmd: 'run' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run_cmd', response: { output: noisyLog } } }] },
        { role: 'model', parts: [{ text: 'Checking alphaTokenBeta output.' }] },
        { role: 'user', parts: [{ text: 'Also check alphaTokenBeta errors' }] },
      ],
    });
    const out2 = await transformGoogleGenerateContent(turn2, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 0.001,
    });
    const out2Obj = JSON.parse(new TextDecoder().decode(out2.body)) as { contents: Array<{ parts: Array<{ functionResponse?: { response?: { output?: string } } }> }> };
    expect(out2Obj.contents[2]?.parts[0]?.functionResponse?.response?.output).toBe(compressedHistoricalOut);
    expect(out2.info.textHygieneStages ?? []).not.toContain('mmu_hydrate');
  });

  it('disables Stage-5 mmu_hydrate under immutablePrefixHygiene even with pg_<hex>, updates stub copy, and freezes Turn-1 skipped tscg', async () => {
    resetSessionState();
    resetGlobalPrefixTape();
    resetGooglePrefixDigests();

    const skillBlock =
      'Available skills:\n' +
      Array.from({ length: 14 }, (_, i) => `- skill-num-${i} (/tmp/s${i}/SKILL.md): handles task ${i} ` + 'detail '.repeat(25)).join('\n');

    const turn1 = enc({
      systemInstruction: { parts: [{ text: skillBlock }] },
      contents: [
        { role: 'user', parts: [{ text: 'Check skill-num-12 details please '.repeat(8) }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'line '.repeat(120) } } }] },
      ],
    });
    const out1 = await transformGoogleGenerateContent(turn1, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 500,
    });
    const out1Obj = JSON.parse(new TextDecoder().decode(out1.body)) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
    };
    const sysText = out1Obj.systemInstruction?.parts?.[0]?.text ?? '';
    expect(sysText).toContain('call page_in to hydrate');
    expect(sysText).not.toContain('mention name to auto-hydrate');

    const pgMatch = sysText.match(/\[(pg_[0-9a-f]{8,16})\]/);
    expect(pgMatch).not.toBeNull();
    const pgId = pgMatch![1]!;

    // Turn 2 explicitly mentions pg_<hex>; immutablePrefixHygiene MUST NOT mutate trailing user text with [fiche vm-hydrate].
    const turn2 = enc({
      systemInstruction: { parts: [{ text: skillBlock }] },
      contents: [
        { role: 'user', parts: [{ text: 'Check skill-num-12 details please '.repeat(8) }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { output: 'line '.repeat(120) } } }] },
        { role: 'model', parts: [{ text: 'Checking skill.' }] },
        { role: 'user', parts: [{ text: `Referencing ${pgId} and skill-num-12 now` }] },
      ],
    });
    const out2 = await transformGoogleGenerateContent(turn2, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 500,
    });
    expect(out2.info.textHygieneStages ?? []).not.toContain('mmu_hydrate');
    const out2Obj = JSON.parse(new TextDecoder().decode(out2.body)) as { contents: Array<{ parts: Array<{ text?: string }> }> };
    expect(out2Obj.contents[4]?.parts[0]?.text).toBe(`Referencing ${pgId} and skill-num-12 now`);

    // Fresh session where Turn 1 hits budget before tscg -> Turn 2 with generous budget MUST keep tscg skipped for prefix stability.
    resetSessionState();
    resetGlobalPrefixTape();
    resetGooglePrefixDigests();
    const tscgPayload = Array.from({ length: 6 }, (_, i) => `You MUST follow safety rule ${i}: ` + 'verify every invariant carefully before proceeding. '.repeat(8)).join('\n');
    const t1 = enc({
      systemInstruction: { parts: [{ text: tscgPayload }] },
      contents: [{ role: 'user', parts: [{ text: 'Freeze static tscg skip session test ' + 'x'.repeat(240) }] }],
    });
    const r1 = await transformGoogleGenerateContent(t1, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 0.0001,
    });
    expect(r1.info.textHygieneStages ?? []).not.toContain('tscg');

    const t2 = enc({
      systemInstruction: { parts: [{ text: tscgPayload }] },
      contents: [
        { role: 'user', parts: [{ text: 'Freeze static tscg skip session test ' + 'x'.repeat(240) }] },
        { role: 'model', parts: [{ text: 'ok' }] },
        { role: 'user', parts: [{ text: 'follow up' }] },
      ],
    });
    const r2 = await transformGoogleGenerateContent(t2, 'gemini-4-hydrogen-high', {
      compress: true,
      imageCompress: false,
      textHygiene: 'on',
      immutablePrefixHygiene: true,
      transformBudgetMs: 500,
    });
    expect(r2.info.textHygieneStages ?? []).not.toContain('tscg');
  });
});
