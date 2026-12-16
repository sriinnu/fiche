import { afterEach, describe, expect, it } from 'vitest';
import { transformOpenAIResponses } from '../src/core/openai.js';
import { PREFIX_FINGERPRINT_MAX_MESSAGES, recordOutboundPrefixChange } from '../src/core/prefix-attribution.js';
import { createProxy, type ProxyEvent } from '../src/core/proxy.js';
import { recordStage2SealKey, resetSessionState, restoreSessionState, serializeSessionState } from '../src/core/session-state.js';
import { estimateTokensSavedSourced } from '../src/core/text-hygiene.js';

const header = 'Script completed\nWall time 0.145 seconds\nOutput:\n';
const task = { role: 'user', content: 'Inspect the tests without modifying files.' };
const text = (value: string) => ({ type: 'input_text', text: value });
const reminder = { role: 'developer', content: [text('Continue the review.')] };
const source = 'export function a() {\n  return "  a";\n}\n';
const bulkPayload = JSON.stringify(Array.from({ length: 50 }, (_, count) => ({ name: 'service', count })), null, 2);

function runScript(id: string, result: string, title = header, name = 'exec') {
  return [
    { type: 'custom_tool_call', call_id: id, name, input: 'inspect()' },
    { type: 'custom_tool_call_output', call_id: id, output: [text(title), text(result)] },
  ];
}

async function transform(input: unknown[], options = {}, fields = {}) {
  const request = { model: 'gpt-6.3-astra', input, ...fields };
  const raw = new TextEncoder().encode(JSON.stringify(request));
  const result = await transformOpenAIResponses(raw, {
    imageCompress: false, textHygiene: 'on', immutablePrefixHygiene: true, ...options,
  });
  const { info } = result;
  recordOutboundPrefixChange({
    wire: 'openai_responses', sessionKey: info.sessionKey ?? info.firstUserSha8,
    threadKey: info.firstUserSha8, inbound: raw, outbound: result.body,
  });
  return { sent: JSON.parse(new TextDecoder().decode(result.body)).input, info };
}

function codexProxy(fields: object) {
  const model = 'gpt-6.3-astra';
  const upstream: unknown[] = [];
  const events: ProxyEvent[] = [];
  const pending: Promise<unknown>[] = [];
  const proxy = createProxy({
    openAIUpstream: 'https://upstream.invalid',
    transform: { imageCompress: false, textHygiene: 'on', immutablePrefixHygiene: true },
    waitUntil: (p) => { pending.push(p); },
    onRequest: (event) => { events.push(event); },
    fetch: async (_url, init) => {
      upstream.push((await new Response(init?.body).json()).input);
      return Response.json({
        model, output: [], usage: { input_tokens: 20000, input_tokens_details: { cached_tokens: 19800 } },
      });
    },
  });
  const send = async (input: unknown[]) => {
    const res = await proxy(new Request('http://localhost/backend-api/codex/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-fiche-session-id': 'codex-thread' },
      body: JSON.stringify({ model, reasoning: { effort: 'medium' }, input, ...fields }),
    }));
    expect(res.status).toBe(200);
    await res.text();
    await Promise.all(pending);
    return Number(res.headers.get('x-fiche-saved-tokens'));
  };
  return { send, upstream, events };
}

afterEach(() => resetSessionState());

describe('Astra Responses with multipart Codex tool results', () => {
  it('saves actual input on short, clean output without changing source, tool arguments or status', async () => {
    const input = [task, ...runScript('one', source), reminder];
    const { sent, info } = await transform(input);
    const compact = sent[2].output[0].text;
    expect(compact).toBe('Script completed (0.145s)\n');
    expect(sent).toEqual([task, ...runScript('one', source, compact), reminder]);
    const measured = estimateTokensSavedSourced(header, compact);
    expect(measured.charEstimated).toBe(false);
    expect(measured.tokens).toBeGreaterThan(0);
    expect(info.textHygieneSavedTokens).toBe(measured.tokens);
    expect(info.textHygieneStages).toContain('codex_exec');
    expect(info.imageCount ?? 0).toBe(0);
  });

  it('groups matching search paths, keeps each source line exact and replays the same bytes', async () => {
    const file = 'packages/core/src/worker.ts';
    const hits = ['2:  let status = "   ";  ', '18:\tif (ok) {', '19:    done(":82:")'];
    const payload = ['start', ...hits.map(line => file + ':' + line), 'end', ''].join('\n');
    const [call, result] = runScript('search', payload);
    const search = { ...call, input: 'text(await tools.exec_command({cmd:"rg -n status packages"}))' };
    const input = [task, search, result];
    const { sent, info } = await transform(input);
    const grouped = sent[2].output[1].text;
    expect(grouped).toBe(['start', file + ' (3 matches)', ...hits, 'end', ''].join('\n'));
    const saved = estimateTokensSavedSourced(payload, grouped);
    expect(saved.charEstimated).toBe(false);
    expect(saved.tokens).toBeGreaterThan(0);
    expect(sent[1]).toEqual(search);
    expect(info.textHygieneStages).toContain('search_hits');
    expect((await transform([...input, reminder, reminder])).sent.slice(0, 3)).toEqual(sent);
    expect((await transform([task, call, result])).sent[2].output[1]).toEqual(text(payload));
  });

  it.each([
    ['packages/persistence/src/storage/log-handlers/task-status-adapter.ts', 64, 'lower'],
    ['src/last-branch-cleanup-task-status.ts', 41, 'equal'],
    ['src/core/log.ts', 64, 'higher'],
  ] as const)('keeps all hits for %s when grouping costs less or ties', async (file, count, groupCost) => {
    const hits = Array.from({ length: count }, (_, n) => (n * 3 + 2) + ':  let status = "   ' + n + '";  ');
    const payload = hits.map(line => file + ':' + line).join('\n') + '\n';
    const grouped = [file + ' (' + count + ' matches)', ...hits, ''].join('\n');
    const [call, result] = runScript('large-search', payload);
    const input = [task, { ...call, input: 'rg -n status packages' }, result];
    const legacy = await transform([task, call, result]);
    const pruned = legacy.sent[2].output[1].text;
    expect(legacy.info.textHygieneStages).toContain('density_prune');
    const before = serializeSessionState();
    resetSessionState();

    const { sent, info } = await transform(input);
    const keepAll = groupCost !== 'higher';
    const stage = keepAll ? 'search_hits' : 'density_prune';
    expect(info.textHygieneStages).toContain(stage);
    expect(sent[2].output[1].text).toBe(keepAll ? grouped : pruned);
    const savings = (s: string) => estimateTokensSavedSourced(payload, s).tokens;
    if (groupCost === 'equal') expect(savings(grouped)).toBe(savings(pruned));
    else expect(savings(grouped) > savings(pruned)).toBe(keepAll);
    const snapshot = serializeSessionState();
    resetSessionState();
    restoreSessionState(snapshot);
    expect((await transform([...input, reminder])).sent.slice(0, 3)).toEqual(sent);

    // Pre-upgrade seals used the call ID and payload, with no search policy marker.
    resetSessionState();
    restoreSessionState(before);
    expect((await transform(input)).sent[2].output[1].text).toBe(pruned);

    resetSessionState();
    const proxy = codexProxy({ prompt_cache_retention: '24h' });
    await proxy.send([task]);
    expect(await proxy.send(input)).toBeGreaterThan(0);
    expect(proxy.upstream[1]).toEqual(sent);
    expect(proxy.events[1]?.info?.textHygieneStages).toContain(stage);
  });

  it('leaves mixed, ambiguous and protected search output intact', async () => {
    const file = 'packages/core/src/worker.ts';
    const hits = [1, 2, 3].map(n => file + ':' + n + ':  let pass = true;');
    for (const [index, lines] of [
      hits.slice(0, 2), [...hits].reverse(), [hits[0], hits[0], hits[2]],
      ['```', ...hits, '```'], ['diff --git a/a b/a', '--- a/a', '+++ b/a', ...hits],
      [file + ' (3 matches)', ...hits],
    ].entries()) {
      const payload = lines.join('\n');
      const [call, result] = runScript('guard-' + index, payload);
      const input = [task, { ...call, input: 'rg pass' }, result];
      expect((await transform(input)).sent[2].output[1]).toEqual(text(payload));
    }
  });

  it('replays the same bytes after the tool moves into cached history and counts each part once', async () => {
    const first = [task, ...runScript('one', source)];
    const a = await transform(first);
    const second = [...first, reminder, ...runScript('two', 'failed assertion', header.replace('completed', 'failed'))];
    const b = await transform(second);
    expect(b.sent.slice(0, first.length)).toEqual(a.sent);
    expect(b.sent[5].output).toEqual([text('Script failed (0.145s)\n'), text('failed assertion')]);
    expect(b.info.textHygieneSavedTokens).toBeGreaterThan(a.info.textHygieneSavedTokens!);
    expect((await transform(second)).sent).toEqual(b.sent);
  });

  it.each([
    [{}, 0],
    [{ prompt_cache_retention: '24h' }, 0],
    [{ prompt_cache_retention: '24h' }, 1024],
  ] as const)(
    'compacts appended results before developer messages with %j and %i prior headers',
    async (fields, used) => {
      const { send, upstream, events } = codexProxy(fields);
      const earlier = [task, ...runScript('old', source), reminder, reminder];
      const input = [...earlier, ...runScript('one', source), ...runScript('two', 'ok'), reminder, reminder];
      const compact = 'Script completed (0.145s)\n';
      const expected = [
        ...earlier, ...runScript('one', source, compact), ...runScript('two', 'ok', compact), reminder, reminder,
      ];
      const saved = 2 * estimateTokensSavedSourced(header, compact).tokens;
      expect(await send(earlier)).toBe(0);
      const initial = events[0]!.info!;
      const key = initial.sessionKey ?? initial.firstUserSha8;
      for (let i = 0; i < used; i++) recordStage2SealKey(key, i.toString(16).padStart(16, '0'), 'sealedExecHeaders');
      if (used) expect(JSON.parse(serializeSessionState()).sessions[0].sealedExecHeaders).toHaveLength(used);
      expect(await send(input)).toBe(saved);
      expect(await send([...input, reminder])).toBe(saved);
      expect(upstream).toEqual([earlier, expected, [...expected, reminder]]);
      expect(events.slice(1).map(e => e.info?.prefixAttribution)).toEqual(['none', 'none']);
      expect(events.slice(1).map(e => e.info?.textHygieneSavedTokens)).toEqual([saved, saved]);
    },
  );

  it('requires matching client history and respects explicit cache markers', async () => {
    const history = [task, reminder];
    const appended = [...runScript('later', source), reminder, reminder];
    for (const [prefix, fields] of [
      [[task, { ...reminder, content: [text('edited')] }], {}],
      [history, { previous_response_id: 'resp_1' }],
      [history, { instructions: 'different instructions' }],
      [history, { prompt_cache_breakpoint: true, prompt_cache_retention: '24h' }],
    ] as const) {
      resetSessionState();
      await transform(history);
      const input = [...prefix, ...appended];
      expect((await transform(input, {}, fields)).sent).toEqual(input);
    }
  });

  it('respects explicit breakpoints on the last tool result even without downstream messages', async () => {
    const [call, output] = runScript('end', source);
    for (const [result, fields] of [
      [output, { prompt_cache_breakpoint: true }],
      [{ ...output, cache_control: { type: 'ephemeral' } }, {}],
      [{ ...output, output: [{ ...text(header), prompt_cache_breakpoint: true }, text(source)] }, {}],
    ] as const) {
      resetSessionState();
      await transform([task]);
      const input = [task, call, result];
      expect((await transform(input, {}, fields)).sent).toEqual(input);
    }
  });

  it('keeps already forwarded input unchanged after a client drops or replaces the tail', async () => {
    for (const next of [[], [task]]) {
      resetSessionState();
      const history = [task, ...runScript('old', source)];
      const prior = [...history, reminder, reminder];
      expect((await transform(prior)).sent).toEqual(prior);
      const input = [...history, ...next];
      expect((await transform(input)).sent).toEqual(input);
    }
  });

  it('only opens a long history after verifying every prior item, including the tail', async () => {
    const history = [task, ...Array(PREFIX_FINGERPRINT_MAX_MESSAGES).fill(reminder), { ...reminder, content: [text('tail')] }];
    const fields = { prompt_cache_retention: '24h' };
    const appended = [...runScript('fresh', source), reminder, reminder];
    await transform(history, {}, fields);
    const input = [...history, ...appended];
    const first = await transform(input, {}, fields);
    expect(first.sent.slice(0, history.length)).toEqual(history);
    expect(first.sent[history.length + 1].output[0].text).toBe('Script completed (0.145s)\n');
    expect((await transform(input, {}, fields)).sent).toEqual(first.sent);

    resetSessionState();
    await transform(history, {}, fields);
    const edited = [...history.slice(0, -2), { ...reminder, content: [text('edited')] }, history.at(-1), ...appended];
    expect((await transform(edited, {}, fields)).sent).toEqual(edited);
    expect((await transform(input.slice(0, -1), {}, fields)).sent).toEqual(input.slice(0, -1));
  });

  it('resumes fresh trims after 1,024 headers without rewriting an unsealed pre-upgrade tail', async () => {
    const first = [task, ...runScript('first', source)];
    const { info, sent } = await transform(first);
    const key = info.sessionKey ?? info.firstUserSha8;
    for (let i = 1; i < 1024; i++) recordStage2SealKey(key, i.toString(16).padStart(16, '0'), 'sealedExecHeaders');
    const old = serializeSessionState();
    resetSessionState();
    restoreSessionState(old);

    // The old release sent this last result unchanged when the table filled.
    const unsealed = runScript('unsealed', source);
    const history = [...first, ...unsealed];
    expect((await transform(history)).sent).toEqual([...sent, ...unsealed]);
    const input = [...history, ...runScript('fresh', source), reminder, reminder];
    const fresh = await transform(input);
    expect(fresh.sent.slice(0, history.length)).toEqual([...sent, ...unsealed]);
    expect(fresh.sent[history.length + 1].output[0].text).toBe('Script completed (0.145s)\n');
    expect(fresh.info.textHygieneSavedTokens).toBe(2 * (info.textHygieneSavedTokens ?? 0));
    const snapshot = serializeSessionState();
    expect(JSON.parse(snapshot).sessions[0].sealedExecHeaders).toHaveLength(1025);
    resetSessionState();
    restoreSessionState(snapshot);
    expect((await transform(input)).sent).toEqual(fresh.sent);
  });

  it.each([
    ['sealedStage2SlotKeys', 512, 'shell', bulkPayload],
    ['sealedExecHeaders', 16384, 'exec', source],
  ] as const)('leaves a new output intact when %s is full', async (field, limit, name, payload) => {
    const { info } = await transform([task]);
    const key = info.sessionKey ?? info.firstUserSha8;
    expect(key).toBeTruthy();
    for (let n = 0; n < limit; n++) recordStage2SealKey(key, n.toString(16).padStart(16, '0'), field);
    expect(JSON.parse(serializeSessionState()).sessions[0][field]).toHaveLength(limit);
    expect(recordStage2SealKey(key, 'ffffffffffffffff', field)).toBe(false);
    const input = [task, ...runScript('new', payload, header, name)];
    const first = await transform(input);
    expect(first.sent).toEqual(input);
    expect(first.info.reason).toBe('hygiene_seal_limit');
    expect(first.info.textHygieneSavedTokens ?? 0).toBe(0);
    expect((await transform([...input, reminder, reminder])).sent.slice(0, input.length)).toEqual(input);
  });

  it('keeps timing parts from crowding out larger payload savings and replays both after restart', async () => {
    await transform([task]);
    const history = [task, ...Array.from({ length: 512 }, (_, n) => runScript('cmd-' + n, source)).flat()];
    await transform(history);
    const input = [...history, ...runScript('bulk', bulkPayload)];
    const { sent } = await transform(input);
    const last = sent.at(-1).output;
    expect(last[0].text).not.toBe(header);
    expect(estimateTokensSavedSourced(bulkPayload, last[1].text).tokens).toBeGreaterThan(100);
    const persisted = serializeSessionState();
    expect(persisted).not.toContain('cmd-511');
    resetSessionState();
    restoreSessionState(persisted);
    expect((await transform([...input, reminder, reminder])).sent.slice(0, input.length)).toEqual(sent);
  });

  it('keeps the last timing part from a pre-upgrade session intact until the first verified append', async () => {
    const history = [task, ...runScript('old', bulkPayload)];
    const { sent } = await transform(history);
    const oldState = JSON.parse(serializeSessionState());
    delete oldState.sessions[0].sealedExecHeaders;
    sent[2].output[0] = text(header);
    resetSessionState();
    restoreSessionState(JSON.stringify(oldState));

    expect((await transform(history)).sent).toEqual(sent);
    const next = await transform([...history, ...runScript('new', source), reminder, reminder]);
    expect(next.sent.slice(0, history.length)).toEqual(sent);
    expect(next.sent[4].output[0].text).not.toBe(header);
  });

  it('only rewrites a standalone timing part in a matching text-only exec exchange', async () => {
    const [call, result] = runScript('payload', source);
    const input = [task, call, result];
    expect((await transform(input)).sent).not.toEqual(input);
    for (const pair of [
      [call, { ...result, output: [text(header)] }],
      [call, { ...result, output: [text(header), null] }],
      [call, { ...result, output: [text(header), { type: 'input_image', image_url: 'invalid' }] }],
      [call, { ...result, output: [text(header), { type: 'input_text' }] }],
      [{ ...call, type: 'function_call' }, result],
      [call, { ...result, type: 'function_call_output' }],
    ]) {
      const current = [task, ...pair];
      expect((await transform(current)).sent).toEqual(current);
    }
  });

  it('keeps unobserved historical results, ordinary tools, user text and unknown formats intact', async () => {
    for (const input of [
      [task, ...runScript('old', source), reminder, { role: 'assistant', content: 'Done' }],
      [task, ...runScript('read', source, header, 'read_file')],
      [task, ...runScript('other', source, header + 'do not omit this')],
      [task, { role: 'user', content: [text(header), text('example')] }],
      [task, { type: 'custom_tool_call_output', call_id: 'orphan', output: [text(header), text('output')] }],
    ]) {
      expect((await transform(input)).sent).toEqual(input);
    }
    const input = [task, ...runScript('off', source)];
    expect((await transform(input, { textHygiene: 'off' })).sent).toEqual(input);
  });
});
