/**
 * Explicit `prompt_cache_breakpoint` eligibility and runtime rejection store.
 *
 * Explicit breakpoints are opt-in (see `openai.ts` / `gpt-model-profiles.ts`),
 * and are unconditionally banned on:
 *  - ChatGPT Codex paths (`/backend-api/codex/...`) and `chatgpt.com` hosts
 *  - ChatGPT OAuth bearer JWTs (`oauth-jwt`) and requests carrying `chatgpt-account-id`
 *  - Any `(host, model)` pair that recently returned HTTP 400 naming `prompt_cache_breakpoint`
 *
 * Zero Node built-in imports and edge-runtime safe (Workers-safe).
 */

export type BreakpointCredentialKind =
  | 'none'
  | 'anthropic-key'
  | 'anthropic-bearer'
  | 'oauth-jwt'
  | 'api-key-bearer'
  | 'opaque-bearer';

export interface PromptCacheRoute {
  pathname?: string | null;
  upstream?: string | null;
  credential?: BreakpointCredentialKind | null;
  hasChatGptAccountHeader?: boolean;
  model?: string | null;
}

export interface BreakpointRejectionRecord {
  readonly key: string;
  readonly host: string;
  readonly model: string;
  readonly rejectedAt: number;
  readonly rejectedUntil: number;
  readonly reason: string;
}

export const BREAKPOINT_REJECTION_HOLD_MS = 24 * 60 * 60_000;
const MAX_TRACKED_BREAKPOINT_KEYS = 256;
const DEFAULT_OPENAI_UPSTREAM = 'https://api.openai.com';

const breakpointRejections = new Map<string, BreakpointRejectionRecord>();

function hostOf(upstream: string): string {
  const trimmed = upstream.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`)
      .hostname.toLowerCase()
      .replace(/\.+$/, '');
  } catch {
    return trimmed.toLowerCase().replace(/\.+$/, '');
  }
}

function normalizeHost(upstream: string | null | undefined): string {
  const trimmed = (upstream ?? '').trim();
  return hostOf(trimmed || DEFAULT_OPENAI_UPSTREAM);
}

function normalizeModel(model: string | null | undefined): string {
  return (model ?? '').toLowerCase().replace(/\[[^\]]*\]/g, '').trim();
}

function unqualifiedModel(normalized: string): string {
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1).trim() : normalized;
}

function rejectionKey(host: string, model: string): string {
  return `${host}::${model}`;
}

function pruneExpiredBreakpointRejections(now: number): void {
  for (const [key, entry] of breakpointRejections) {
    if (entry.rejectedUntil <= now) {
      breakpointRejections.delete(key);
    }
  }
}

/** True when an HTTP response is a 400 rejecting `prompt_cache_breakpoint`. */
export function isPromptCacheBreakpointError(
  status: number,
  bodyText: string | null | undefined,
): boolean {
  return status === 400 && typeof bodyText === 'string' && /\bprompt_cache_breakpoint\b/i.test(bodyText);
}

/** Record a learned HTTP 400 rejection for `(upstream host, model)`. */
export function notePromptCacheBreakpointRejection(args: {
  upstream?: string | null;
  model?: string | null;
  reason?: string;
  now?: number;
}): void {
  const model = normalizeModel(args.model);
  if (!model) return;
  const host = normalizeHost(args.upstream);
  const now = typeof args.now === 'number' && Number.isFinite(args.now) ? args.now : Date.now();
  const key = rejectionKey(host, model);
  const reason = (args.reason ?? 'upstream rejected prompt_cache_breakpoint with HTTP 400')
    .trim()
    .slice(0, 240) || 'upstream rejected prompt_cache_breakpoint with HTTP 400';

  pruneExpiredBreakpointRejections(now);

  const existing = breakpointRejections.get(key);
  const shouldWarn = !existing || existing.rejectedUntil <= now;

  // Refresh insertion order so Map order reflects recency for bounded eviction.
  if (existing) {
    breakpointRejections.delete(key);
  } else if (breakpointRejections.size >= MAX_TRACKED_BREAKPOINT_KEYS) {
    const oldestKey = breakpointRejections.keys().next().value;
    if (oldestKey !== undefined) {
      breakpointRejections.delete(oldestKey);
    }
  }

  breakpointRejections.set(key, {
    key,
    host,
    model,
    rejectedAt: now,
    rejectedUntil: now + BREAKPOINT_REJECTION_HOLD_MS,
    reason,
  });

  if (shouldWarn) {
    console.warn(
      `[fiche] prompt_cache_breakpoint rejected by ${host} for model ${model}; suppressing for 24h (${reason})`,
    );
  }
}

/** True when `(upstream host, model)` has an active learned rejection. */
export function isPromptCacheBreakpointRejected(
  args: { upstream?: string | null; model?: string | null },
  now = Date.now(),
): boolean {
  const model = normalizeModel(args.model);
  if (!model) return false;
  const bare = unqualifiedModel(model);
  if (!bare) return false;
  const host = normalizeHost(args.upstream);
  const safeNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  pruneExpiredBreakpointRejections(safeNow);

  if (breakpointRejections.has(rejectionKey(host, model))) return true;
  if (bare !== model && breakpointRejections.has(rejectionKey(host, bare))) return true;
  for (const entry of breakpointRejections.values()) {
    if (entry.host === host && unqualifiedModel(entry.model) === bare) return true;
  }
  return false;
}

/** Return a snapshot of active learned breakpoint rejections (after pruning expired entries). */
export function promptCacheBreakpointRejectionsSnapshot(now = Date.now()): BreakpointRejectionRecord[] {
  const safeNow = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  pruneExpiredBreakpointRejections(safeNow);
  return [...breakpointRejections.values()].map((entry) => ({ ...entry }));
}

/** Clear all learned breakpoint rejections (intended for tests). */
export function resetPromptCacheBreakpointHealth(): void {
  breakpointRejections.clear();
}

/** True when this route may receive an explicit prompt_cache_breakpoint. */
export function supportsExplicitPromptCacheBreakpoint(
  route: PromptCacheRoute = {},
  now = Date.now(),
): boolean {
  const path = route.pathname ?? '';
  // Every Codex path (/responses, /responses/compact, ...), bare or prefixed.
  if (/(^|\/)backend-api\/codex(\/|$)/.test(path)) return false;
  const host = hostOf(route.upstream ?? '');
  if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com')) return false;
  if (route.credential === 'oauth-jwt' || route.hasChatGptAccountHeader === true) return false;
  if (route.model && isPromptCacheBreakpointRejected({ upstream: route.upstream, model: route.model }, now)) {
    return false;
  }
  return true;
}

// The only breakpoint this proxy injects is `{ mode: 'explicit' }` on a
// content part (openai.ts). Match that object as a key/value pair: after a
// comma, or right after `{`. Inside a JSON string the quotes are escaped, so
// `,"` and `{"` cannot match there.
const AFTER_COMMA = /,\s*"prompt_cache_breakpoint"\s*:\s*\{\s*"mode"\s*:\s*"explicit"\s*\}/g;
const AFTER_BRACE = /(?<=\{)\s*"prompt_cache_breakpoint"\s*:\s*\{\s*"mode"\s*:\s*"explicit"\s*\}\s*,?/g;

/** Drop breakpoint objects of the injected shape, editing the text in place.
 *  Nothing else is reserialized, so large integers, number spellings and
 *  key order survive, and a tool schema with a property of the same name is
 *  left alone. Bodies without the key are returned unchanged, so a Codex
 *  passthrough stays byte-identical. */
export function scrubPromptCacheBreakpoint(body: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(body);
  if (!text.includes('"prompt_cache_breakpoint"')) return body;
  const next = text.replace(AFTER_COMMA, '').replace(AFTER_BRACE, '');
  if (next === text) return body;
  try {
    JSON.parse(next);
  } catch {
    return body;
  }
  return new TextEncoder().encode(next);
}

export function bodyHasPromptCacheBreakpoint(body: Uint8Array | string): boolean {
  const text = typeof body === 'string' ? body : new TextDecoder().decode(body);
  return text.includes('"prompt_cache_breakpoint"');
}
