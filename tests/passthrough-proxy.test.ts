/**
 * Pass-through through the real proxy wiring (createProxy). Each test fails if
 * the proxy rewrites a request it should leave alone (out-of-scope model,
 * compress off, or a weak or unmeasured reader even when listed in scope),
 * stops imaging a strong reader, or sends prompt_cache_breakpoint to Codex.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createProxy, type ProxyEvent } from '../src/core/proxy.js';
import type { TransformOptions } from '../src/core/transform.js';
import {
  bodyHasPromptCacheBreakpoint,
  resetPromptCacheBreakpointHealth,
} from '../src/core/codex-cache.js';
import { imagingHealthFor, resetImagingHealth } from '../src/core/imaging-health.js';

// Weak readers are listed on purpose: being in scope must not image them.
const SCOPE = 'claude-opus-5-5,claude-fable-5,gpt-5.6-sol,gpt-6.2-sol,grok-4.7,gemini';
let ambientModels: string | undefined;
let ambientFicheModels: string | undefined;
let ambientForce: string | undefined;
let ambientFicheBp: string | undefined;
let ambientInklingBp: string | undefined;
let ambientFicheProfiles: string | undefined;
let ambientInklingProfiles: string | undefined;
function restoreEnv(name: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[name];
  else process.env[name] = prev;
}
beforeAll(() => {
  ambientModels = process.env.INKLING_MODELS;
  ambientFicheModels = process.env.FICHE_MODELS;
  ambientForce = process.env.INKLING_FORCE_IMAGES;
  ambientFicheBp = process.env.FICHE_OPENAI_CACHE_BREAKPOINTS;
  ambientInklingBp = process.env.INKLING_OPENAI_CACHE_BREAKPOINTS;
  ambientFicheProfiles = process.env.FICHE_GPT_PROFILES;
  ambientInklingProfiles = process.env.INKLING_GPT_PROFILES;
  delete process.env.FICHE_MODELS;
  process.env.INKLING_MODELS = SCOPE;
  delete process.env.INKLING_FORCE_IMAGES;
});
afterEach(() => {
  resetPromptCacheBreakpointHealth();
  resetImagingHealth();
  restoreEnv('FICHE_OPENAI_CACHE_BREAKPOINTS', ambientFicheBp);
  restoreEnv('INKLING_OPENAI_CACHE_BREAKPOINTS', ambientInklingBp);
  restoreEnv('FICHE_GPT_PROFILES', ambientFicheProfiles);
  restoreEnv('INKLING_GPT_PROFILES', ambientInklingProfiles);
});
afterAll(() => {
  if (ambientModels === undefined) delete process.env.INKLING_MODELS;
  else process.env.INKLING_MODELS = ambientModels;
  if (ambientFicheModels === undefined) delete process.env.FICHE_MODELS;
  else process.env.FICHE_MODELS = ambientFicheModels;
  if (ambientForce === undefined) delete process.env.INKLING_FORCE_IMAGES;
  else process.env.INKLING_FORCE_IMAGES = ambientForce;
});

function rows(n: number): string {
  return JSON.stringify({
    events: Array.from({ length: n }, (_, i) => ({
      id: i + 1,
      status: 'ok',
      path: 'src/core/hybrid.ts',
      note: 'proxy wiring fixture row',
    })),
  });
}

const TOOL_JSON = rows(60);
const FENCED_DRAFT = `Plan:\n\`\`\`json\n${rows(30)}\n\`\`\``;

function anthropicBody(model: string): string {
  return JSON.stringify({
    model,
    max_tokens: 64,
    metadata: { user_id: JSON.stringify({ device: 'd'.repeat(40), session: rows(8) }) },
    system: [{ type: 'text', text: 'Follow the repository conventions.' }],
    tools: [{ name: 'Write', description: rows(10), input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: `Fix the indentation of this:\n${rows(20)}` },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: FENCED_DRAFT, signature: 'sig-abc' },
          { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { path: 'a.json', content: rows(30) } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: TOOL_JSON }] },
    ],
  });
}

const UPSTREAM_OK = () => new Response(JSON.stringify({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  usage: { input_tokens: 1, output_tokens: 1 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

async function send(
  path: string,
  body: string,
  transform: TransformOptions = {},
  extra: { openAIUpstream?: string } = {},
): Promise<{ upstream: string; url: string; event?: ProxyEvent }> {
  const real = globalThis.fetch;
  let upstream = '';
  let url = '';
  globalThis.fetch = (async (req: Request | string | URL, init?: RequestInit) => {
    const r = req instanceof Request ? req : new Request(String(req), init);
    url = r.url;
    upstream = await r.text();
    return UPSTREAM_OK();
  }) as typeof fetch;
  let event: ProxyEvent | undefined;
  try {
    const proxy = createProxy({ transform, onRequest: (e) => { event = e; }, ...extra });
    const res = await proxy(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }));
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    globalThis.fetch = real;
  }
  return { upstream, url, event };
}

const BIG = { charsPerToken: 1, minCompressChars: 1 };

describe('proxy pass-through', () => {
  it('leaves out-of-scope claude-sonnet-5-5 byte-identical even with aggressive thresholds', async () => {
    const body = anthropicBody('claude-sonnet-5-5');
    const { upstream, event } = await send('/v1/messages', body, BIG);
    expect(upstream).toBe(body);
    expect(event?.info?.imageCount ?? 0).toBe(0);
  });

  it.each(['claude-opus-5-5', 'grok-4.7'])(
    'never images %s: leaves byte-identical with textHygiene off and applies lossless @toon in auto mode',
    async (model) => {
      const body = anthropicBody(model);
      const { upstream: offUpstream, event: offEvent } = await send('/v1/messages', body, { ...BIG, textHygiene: 'off' });
      expect(offUpstream).toBe(body);
      expect(offEvent?.info?.imageCount ?? 0).toBe(0);

      const { upstream, event } = await send('/v1/messages', body, BIG);
      expect(event?.info?.imageCount ?? 0).toBe(0);
      const rawParsed = JSON.parse(body);
      const outParsed = JSON.parse(upstream);
      expect(outParsed.metadata).toEqual(rawParsed.metadata);
      expect(outParsed.messages[0]).toEqual(rawParsed.messages[0]);
      expect(outParsed.messages[1]).toEqual(rawParsed.messages[1]);
      expect(outParsed.messages[2].content[0].content).toContain('@toon');
    },
  );

  it('images Gemini 4 argon but leaves unmeasured hydrogen byte-identical', async () => {
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: 'System instruction. '.repeat(300) }] },
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    });
    async function gemini(model: string): Promise<string> {
      const real = globalThis.fetch;
      const forwarded: string[] = [];
      globalThis.fetch = (async (req: Request | string | URL, init?: RequestInit) => {
        const r = req instanceof Request ? req : new Request(String(req), init);
        // No countTokens probe: the proxy keeps its local profitability call.
        if (r.url.includes(':countTokens')) return new Response('no', { status: 503 });
        forwarded.push(await r.text());
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 1 },
        }), { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch;
      try {
        const proxy = createProxy({ upstream: 'http://gateway.test', transform: { compress: true } });
        const res = await proxy(new Request(
          `http://localhost/google-ai-studio/v1beta/models/${model}:generateContent`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body },
        ));
        await res.text();
        await new Promise((r) => setTimeout(r, 20));
      } finally {
        globalThis.fetch = real;
      }
      expect(forwarded).toHaveLength(1);
      return forwarded[0]!;
    }
    expect(await gemini('gemini-4-argon')).toContain('inlineData');
    expect(await gemini('gemini-4-hydrogen')).toBe(body);
  });

  it('still images a strong reader', async () => {
    const fable = await send('/v1/messages', anthropicBody('claude-fable-5'), BIG);
    expect(fable.event?.info?.imageCount ?? 0).toBeGreaterThan(0);
    expect(fable.upstream).not.toBe(anthropicBody('claude-fable-5'));
  });

  it('leaves an out-of-scope model byte-identical', async () => {
    const body = anthropicBody('claude-opus-4-8');
    const { upstream } = await send('/v1/messages', body, BIG);
    expect(upstream).toBe(body);
  });

  it('leaves a strong reader byte-identical when compress is false', async () => {
    const body = anthropicBody('claude-fable-5');
    const { upstream } = await send('/v1/messages', body, { ...BIG, compress: false });
    expect(upstream).toBe(body);
  });

  it('sends no prompt_cache_breakpoint on Option C default for both api.openai.com and chatgpt.com', async () => {
    delete process.env.FICHE_OPENAI_CACHE_BREAKPOINTS;
    delete process.env.INKLING_OPENAI_CACHE_BREAKPOINTS;
    delete process.env.FICHE_GPT_PROFILES;
    delete process.env.INKLING_GPT_PROFILES;
    const body = JSON.stringify({
      model: 'gpt-5.6-sol',
      instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
      input: [{ role: 'user', content: 'Reply with exactly: OK' }],
    });
    const big = { charsPerToken: 1, minCompressChars: 1 };
    const openai = await send('/v1/responses', body, big, { openAIUpstream: 'https://api.openai.com' });
    expect(openai.url).toContain('api.openai.com');
    expect(openai.upstream).not.toContain('"prompt_cache_breakpoint"');
    const codex = await send('/backend-api/codex/responses', body, big, { openAIUpstream: 'https://chatgpt.com' });
    expect(codex.url).toContain('chatgpt.com');
    expect(codex.upstream).not.toContain('"prompt_cache_breakpoint"');
  });

  it('issue #79: strips and suppresses prompt_cache_breakpoint for oauth-jwt on api.openai.com even when opted in', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const syntheticJwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.c2ln';
    const body = JSON.stringify({
      model: 'gpt-6.2-sol',
      instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
      input: [{
        role: 'user',
        content: [{ type: 'input_text', text: 'Reply with OK', prompt_cache_breakpoint: { mode: 'explicit' } }],
      }],
    });
    const forwarded: string[] = [];
    let event: ProxyEvent | undefined;
    const proxy = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      onRequest: (e) => { event = e; },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        forwarded.push(await req.text());
        return UPSTREAM_OK();
      },
    });
    const res = await proxy(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${syntheticJwt}`,
      },
      body,
    }));
    expect(res.status).toBe(200);
    await res.text();
    expect(forwarded).toHaveLength(1);
    expect(event?.info?.compressed).toBe(true);
    expect(event?.info?.imageCount ?? 0).toBeGreaterThan(0);
    expect(bodyHasPromptCacheBreakpoint(forwarded[0]!)).toBe(false);
  });

  it('issue #79: treats lowercase bearer scheme oauth-jwt identically (RFC 9110)', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const syntheticJwt = 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyIn0.c2ln';
    const body = JSON.stringify({
      model: 'gpt-6.2-sol',
      instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
      input: [{ role: 'user', content: 'Reply with OK' }],
    });
    const forwarded: string[] = [];
    const proxy = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        forwarded.push(await req.text());
        return UPSTREAM_OK();
      },
    });
    const res = await proxy(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `bearer ${syntheticJwt}`,
      },
      body,
    }));
    expect(res.status).toBe(200);
    await res.text();
    expect(forwarded).toHaveLength(1);
    expect(bodyHasPromptCacheBreakpoint(forwarded[0]!)).toBe(false);
  });

  it('suppresses prompt_cache_breakpoint when chatgpt-account-id header is present even with API key and opt-in', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const body = JSON.stringify({
      model: 'gpt-6.2-sol',
      instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
      input: [{ role: 'user', content: 'Reply with OK' }],
    });
    const forwarded: string[] = [];
    let event: ProxyEvent | undefined;
    const proxy = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      onRequest: (e) => { event = e; },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        forwarded.push(await req.text());
        return UPSTREAM_OK();
      },
    });
    const res = await proxy(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-proj-test123',
        'chatgpt-account-id': 'acct_synthetic_123',
      },
      body,
    }));
    expect(res.status).toBe(200);
    await res.text();
    expect(forwarded).toHaveLength(1);
    expect(event?.info?.compressed).toBe(true);
    expect(event?.info?.imageCount ?? 0).toBeGreaterThan(0);
    expect(bodyHasPromptCacheBreakpoint(forwarded[0]!)).toBe(false);
  });

  it('performs 1-shot fail-open scrub-and-replay on HTTP 400 prompt_cache_breakpoint and memoizes rejection', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const body = JSON.stringify({
      model: 'gpt-6.2-sol',
      instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
      input: [{ role: 'user', content: 'Reply with OK' }],
    });
    const seen: Array<{ text: string; contentLength: string | null }> = [];
    const proxy = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const text = await req.text();
        seen.push({ text, contentLength: req.headers.get('content-length') });
        if (bodyHasPromptCacheBreakpoint(text)) {
          return new Response(
            JSON.stringify({ error: { message: 'prompt_cache_breakpoint is not supported on this model' } }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          );
        }
        return UPSTREAM_OK();
      },
    });

    const reqInit = (): RequestInit => ({
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-proj-test123',
        'content-length': String(new TextEncoder().encode(body).byteLength),
      },
      body,
    });

    // Turn 1: initial attempt carries breakpoint -> 400, replayed once scrubbed -> 200.
    const res1 = await proxy(new Request('http://localhost/v1/responses', reqInit()));
    expect(res1.status).toBe(200);
    await res1.text();
    expect(seen).toHaveLength(2);
    expect(bodyHasPromptCacheBreakpoint(seen[0]!.text)).toBe(true);
    expect(bodyHasPromptCacheBreakpoint(seen[1]!.text)).toBe(false);
    // Outbound replay must not carry a stale content-length header.
    const replayLen = seen[1]!.contentLength;
    expect(replayLen === null || Number(replayLen) === new TextEncoder().encode(seen[1]!.text).byteLength).toBe(true);
    // The recovered 400 must not count as an imaged-4xx failure.
    expect(imagingHealthFor('gpt-6.2-sol')?.consecutive_imaged_4xx ?? 0).toBe(0);

    // Turn 2: learned rejection suppresses breakpoint pre-flight (1 upstream call).
    const res2 = await proxy(new Request('http://localhost/v1/responses', reqInit()));
    expect(res2.status).toBe(200);
    await res2.text();
    expect(seen).toHaveLength(3);
    expect(bodyHasPromptCacheBreakpoint(seen[2]!.text)).toBe(false);
  });

  it('does not replay on unrelated 400 or client-authored breakpoint 400 and preserves the 400 body', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';

    // Case A: fiche injected breakpoint, but upstream returns an unrelated 400.
    const unrelatedErr = JSON.stringify({ error: { message: 'invalid parameter: temperature' } });
    let callsA = 0;
    const proxyA = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      fetch: async () => {
        callsA += 1;
        return new Response(unrelatedErr, { status: 400, headers: { 'content-type': 'application/json' } });
      },
    });
    const resA = await proxyA(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-proj-test123' },
      body: JSON.stringify({
        model: 'gpt-6.2-sol',
        instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
        input: [{ role: 'user', content: 'Reply with OK' }],
      }),
    }));
    expect(resA.status).toBe(400);
    expect(await resA.text()).toBe(unrelatedErr);
    expect(callsA).toBe(1);

    // Case B: client authored prompt_cache_breakpoint, upstream returns 400 naming it.
    const bpErr = JSON.stringify({ error: { message: 'prompt_cache_breakpoint is not supported on this model' } });
    let callsB = 0;
    const proxyB = createProxy({
      openAIUpstream: 'https://api.openai.com',
      transform: { charsPerToken: 1, minCompressChars: 1 },
      fetch: async () => {
        callsB += 1;
        return new Response(bpErr, { status: 400, headers: { 'content-type': 'application/json' } });
      },
    });
    const resB = await proxyB(new Request('http://localhost/v1/responses', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-proj-test123' },
      body: JSON.stringify({
        model: 'gpt-6.2-sol',
        instructions: 'These are detailed instructions for the coding agent. '.repeat(400),
        input: [{
          role: 'user',
          content: [{ type: 'input_text', text: 'Reply with OK', prompt_cache_breakpoint: { mode: 'explicit' } }],
        }],
      }),
    }));
    expect(resB.status).toBe(400);
    expect(await resB.text()).toBe(bpErr);
    expect(callsB).toBe(1);
  });

});
