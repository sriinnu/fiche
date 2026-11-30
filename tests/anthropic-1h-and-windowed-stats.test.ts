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
});
