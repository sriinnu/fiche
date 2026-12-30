import { afterEach, describe, expect, it } from 'vitest';
import { transformOpenAIResponses } from '../src/core/openai.js';
import { resolveGptProfile } from '../src/core/gpt-model-profiles.js';
import {
  BREAKPOINT_REJECTION_HOLD_MS,
  bodyHasPromptCacheBreakpoint,
  isPromptCacheBreakpointError,
  isPromptCacheBreakpointRejected,
  notePromptCacheBreakpointRejection,
  promptCacheBreakpointRejectionsSnapshot,
  resetPromptCacheBreakpointHealth,
  scrubPromptCacheBreakpoint,
  supportsExplicitPromptCacheBreakpoint,
} from '../src/core/codex-cache.js';
import { transformAnyRequest } from '../src/core/request-transform.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const INSTRUCTIONS = 'These are detailed instructions for the coding agent. '.repeat(400);

function solBody(model = 'gpt-5.6-sol') {
  return enc.encode(JSON.stringify({
    model,
    instructions: INSTRUCTIONS,
    input: [{ role: 'user', content: 'Reply with exactly: inkling OK' }],
  }));
}

function restoreEnv(name: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[name];
  else process.env[name] = prev;
}

describe('ChatGPT Codex prompt_cache_breakpoint', () => {
  const prevInklingProfiles = process.env.INKLING_GPT_PROFILES;
  const prevFicheProfiles = process.env.FICHE_GPT_PROFILES;
  const prevInklingFlag = process.env.INKLING_OPENAI_CACHE_BREAKPOINTS;
  const prevFicheFlag = process.env.FICHE_OPENAI_CACHE_BREAKPOINTS;
  const prevInklingModels = process.env.INKLING_MODELS;
  const prevFicheModels = process.env.FICHE_MODELS;

  afterEach(() => {
    resetPromptCacheBreakpointHealth();
    restoreEnv('INKLING_GPT_PROFILES', prevInklingProfiles);
    restoreEnv('FICHE_GPT_PROFILES', prevFicheProfiles);
    restoreEnv('INKLING_OPENAI_CACHE_BREAKPOINTS', prevInklingFlag);
    restoreEnv('FICHE_OPENAI_CACHE_BREAKPOINTS', prevFicheFlag);
    restoreEnv('INKLING_MODELS', prevInklingModels);
    restoreEnv('FICHE_MODELS', prevFicheModels);
  });

  it('treats Codex paths, chatgpt.com, OAuth JWT, account headers, and rejected models as incapable', () => {
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/backend-api/codex/responses',
      upstream: 'https://chatgpt.com',
    })).toBe(false);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://chatgpt.com',
    })).toBe(false);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/backend-api/codex/responses/compact',
      upstream: 'https://api.openai.com',
    })).toBe(false);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'oauth-jwt',
      model: 'gpt-6.2-sol',
    })).toBe(false);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'api-key-bearer',
      hasChatGptAccountHeader: true,
      model: 'gpt-6.2-sol',
    })).toBe(false);

    const t0 = 1_700_000_000_000;
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'api-key-bearer',
      model: 'gpt-6.2-sol',
    }, t0)).toBe(true);
    expect(supportsExplicitPromptCacheBreakpoint({ pathname: '/v1/responses' }, t0)).toBe(true);

    notePromptCacheBreakpointRejection({
      upstream: 'https://api.openai.com',
      model: 'openai/gpt-6.2-sol',
      reason: 'upstream_http_400_prompt_cache_breakpoint',
      now: t0,
    });
    expect(isPromptCacheBreakpointRejected({
      upstream: 'https://api.openai.com',
      model: 'gpt-6.2-sol',
    }, t0 + 1000)).toBe(true);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'api-key-bearer',
      model: 'gpt-6.2-sol',
    }, t0 + 1000)).toBe(false);
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'api-key-bearer',
      model: 'openai/gpt-6.2-sol',
    }, t0 + 1000)).toBe(false);
    expect(promptCacheBreakpointRejectionsSnapshot(t0 + 1000)).toHaveLength(1);

    // Different host remains eligible.
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://gateway.example.com',
      credential: 'api-key-bearer',
      model: 'gpt-6.2-sol',
    }, t0 + 1000)).toBe(true);

    // Rejection expires after BREAKPOINT_REJECTION_HOLD_MS.
    expect(supportsExplicitPromptCacheBreakpoint({
      pathname: '/v1/responses',
      upstream: 'https://api.openai.com',
      credential: 'api-key-bearer',
      model: 'gpt-6.2-sol',
    }, t0 + BREAKPOINT_REJECTION_HOLD_MS)).toBe(true);
    expect(promptCacheBreakpointRejectionsSnapshot(t0 + BREAKPOINT_REJECTION_HOLD_MS)).toHaveLength(0);
  });

  it('classifies HTTP 400 prompt_cache_breakpoint errors strictly', () => {
    expect(isPromptCacheBreakpointError(400, '{"error":{"message":"Unknown parameter: prompt_cache_breakpoint"}}')).toBe(true);
    expect(isPromptCacheBreakpointError(400, 'prompt_cache_breakpoint is not supported on this model')).toBe(true);
    expect(isPromptCacheBreakpointError(400, '{"error":{"message":"prompt_cache_breakpoint"}}')).toBe(true);
    expect(isPromptCacheBreakpointError(400, '{"error":{"message":"invalid temperature"}}')).toBe(false);
    expect(isPromptCacheBreakpointError(401, '{"error":{"message":"prompt_cache_breakpoint"}}')).toBe(false);
    expect(isPromptCacheBreakpointError(500, '{"error":{"message":"prompt_cache_breakpoint"}}')).toBe(false);
    expect(isPromptCacheBreakpointError(400, null)).toBe(false);
    expect(isPromptCacheBreakpointError(400, undefined)).toBe(false);
  });

  it('defaults Option C off for Sol profiles and emits no prompt_cache_breakpoint', async () => {
    delete process.env.INKLING_GPT_PROFILES;
    delete process.env.FICHE_GPT_PROFILES;
    delete process.env.INKLING_OPENAI_CACHE_BREAKPOINTS;
    delete process.env.FICHE_OPENAI_CACHE_BREAKPOINTS;
    expect(resolveGptProfile('gpt-5.6-sol').cacheBreakpoints).toBeUndefined();
    const result = await transformOpenAIResponses(solBody(), { charsPerToken: 1, minCompressChars: 1 });
    expect(result.info.compressed).toBe(true);
    expect(bodyHasPromptCacheBreakpoint(result.body)).toBe(false);
  });

  it('injects the breakpoint when opted in via INKLING_GPT_PROFILES', async () => {
    process.env.INKLING_GPT_PROFILES = JSON.stringify({ 'gpt-5.6-sol': { cacheBreakpoints: true } });
    expect(resolveGptProfile('gpt-5.6-sol').cacheBreakpoints).toBe(true);
    const result = await transformOpenAIResponses(solBody(), { charsPerToken: 1, minCompressChars: 1 });
    expect(result.info.compressed).toBe(true);
    expect(bodyHasPromptCacheBreakpoint(result.body)).toBe(true);
    const out = JSON.parse(dec.decode(result.body)) as { input: Array<{ content?: Array<Record<string, unknown>> }> };
    const parts = out.input.flatMap((item) => item.content ?? []);
    expect(parts.some((part) => part.prompt_cache_breakpoint)).toBe(true);
  });

  it('injects on FICHE_OPENAI_CACHE_BREAKPOINTS=1 for exactStaticBaseline profiles and lets profile false override', async () => {
    delete process.env.INKLING_GPT_PROFILES;
    delete process.env.FICHE_GPT_PROFILES;
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';

    const optedIn = await transformOpenAIResponses(solBody('gpt-5.6-sol'), {
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(bodyHasPromptCacheBreakpoint(optedIn.body)).toBe(true);

    process.env.FICHE_GPT_PROFILES = JSON.stringify({ 'gpt-5.6-sol': { cacheBreakpoints: false } });
    expect(resolveGptProfile('gpt-5.6-sol').cacheBreakpoints).toBe(false);
    const overridden = await transformOpenAIResponses(solBody('gpt-5.6-sol'), {
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(bodyHasPromptCacheBreakpoint(overridden.body)).toBe(false);
  });

  it('omits the breakpoint when the caller marks the route incapable', async () => {
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    for (const model of ['gpt-5.6-sol', 'gpt-6.1-sol', 'gpt-6-astra']) {
      const result = await transformOpenAIResponses(solBody(model), {
        charsPerToken: 1,
        minCompressChars: 1,
        explicitPromptCacheBreakpoints: false,
      });
      expect(bodyHasPromptCacheBreakpoint(result.body), model).toBe(false);
    }
  });

  it('transformAnyRequest respects learned model rejections even when options.route is omitted', async () => {
    process.env.FICHE_MODELS = 'gpt-6.2-sol';
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const before = await transformAnyRequest(solBody('gpt-6.2-sol'), {
      model: 'gpt-6.2-sol',
      wire: 'responses',
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(before.report.imaged).toBe(true);
    expect(before.report.promptCacheBreakpoint).toBe(true);
    expect(bodyHasPromptCacheBreakpoint(before.body)).toBe(true);

    notePromptCacheBreakpointRejection({
      upstream: 'https://api.openai.com',
      model: 'gpt-6.2-sol',
      reason: 'upstream_http_400_prompt_cache_breakpoint',
    });

    const after = await transformAnyRequest(solBody('gpt-6.2-sol'), {
      model: 'gpt-6.2-sol',
      wire: 'responses',
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(after.report.imaged).toBe(true);
    expect(after.report.promptCacheBreakpoint).toBe(false);
    expect(bodyHasPromptCacheBreakpoint(after.body)).toBe(false);
  });

  it('strips a planted breakpoint and does not reintroduce one on Codex or oauth-jwt routes', async () => {
    process.env.FICHE_MODELS = 'gpt-5.6-sol,gpt-6.2-sol';
    process.env.FICHE_OPENAI_CACHE_BREAKPOINTS = '1';
    const planted = enc.encode(JSON.stringify({
      model: 'gpt-5.6-sol',
      instructions: INSTRUCTIONS,
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi', prompt_cache_breakpoint: { mode: 'explicit' } }] }],
    }));
    expect(bodyHasPromptCacheBreakpoint(scrubPromptCacheBreakpoint(planted))).toBe(false);

    const codexResult = await transformAnyRequest(planted, {
      model: 'gpt-5.6-sol',
      wire: 'responses',
      route: { pathname: '/backend-api/codex/responses', upstream: 'https://chatgpt.com' },
      explicitPromptCacheBreakpoints: false,
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(codexResult.report.imaged).toBe(true);
    expect(codexResult.report.promptCacheBreakpoint).toBe(false);
    expect(bodyHasPromptCacheBreakpoint(codexResult.body)).toBe(false);

    const oauthResult = await transformAnyRequest(planted, {
      model: 'gpt-6.2-sol',
      wire: 'responses',
      route: {
        pathname: '/v1/responses',
        upstream: 'https://api.openai.com',
        credential: 'oauth-jwt',
        model: 'gpt-6.2-sol',
      },
      charsPerToken: 1,
      minCompressChars: 1,
    });
    expect(oauthResult.report.imaged).toBe(true);
    expect(oauthResult.report.promptCacheBreakpoint).toBe(false);
    expect(bodyHasPromptCacheBreakpoint(oauthResult.body)).toBe(false);
  });
});
