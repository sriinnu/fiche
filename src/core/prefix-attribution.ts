/**
 * Prefix-change ledger (E1a): did Fiche's outbound bytes for a conversation
 * change relative to what Fiche itself sent on that conversation's previous
 * request, where did they first change, and who caused it?
 *
 * Provider prompt caches (Anthropic explicit, OpenAI/Gemini implicit) reuse the
 * longest unchanged prefix. Once any byte inside the previously-sent prefix
 * changes, everything after it is re-billed. So the question accounting needs
 * answered is not "did the request change" (every turn appends) but "did a
 * byte that was already sent change, and was it Fiche or the client?".
 *
 * Each request body is reduced to an ordered list of units, in Anthropic's
 * documented cache-prefix order (tools, system, messages), and each unit to a
 * 64-bit digest (prefix-tape's dual FNV-1a). Unit 0 = tools, unit 1 = system
 * (`system` / `instructions` / `systemInstruction`), unit 2+k = message k
 * (`messages` / `input` / `contents`). The same reduction is applied to the
 * client's inbound body and to Fiche's outbound body; comparing each with the
 * same thread's previous request gives the first divergent unit on each side.
 *
 * Attribution:
 *  - `none`    Fiche's outbound prefix is unchanged (pure append or truncation).
 *  - `fiche`   Fiche's outbound prefix changed while the client's inbound
 *              prefix did not. Any cache shortfall is Fiche's cost.
 *  - `client`  The client changed its own prefix at or before the first
 *              outbound change, so the unproxied request would have lost the
 *              cache from the same point.
 *  - `mixed`   Both changed and Fiche's first change came earlier. Fiche caused
 *              part of the loss, but its token share is not measurable here.
 *  - `unknown` No basis to attribute (see `reason`). Never defaulted to Fiche.
 *
 * Canonicalization drops cache-marker keys (`cache_control`,
 * `prompt_cache_breakpoint`): they are not cached content, and clients move
 * them every turn. Everything else is hashed exactly as JSON-serialized.
 *
 * Workers-safe: no Node imports, no Node globals.
 */

import { exchangePrefixLedgerEntry, priorChatInput, priorResponsesInput } from './session-state.js';
import { tapeHash64Hex, tapeHash64Words } from './prefix-tape.js';

export type PrefixWire = 'anthropic' | 'openai_chat' | 'openai_responses' | 'google';
export type PrefixAttribution = 'none' | 'fiche' | 'client' | 'mixed' | 'unknown';
export type PrefixUnknownReason =
  /** First request seen for this thread since daemon start (or after a reset). */
  | 'no_prior'
  /** No session key / thread key, so there is nothing to compare against. */
  | 'no_session'
  /** A body was not JSON or lacked the expected message array. */
  | 'unparseable'
  /** Server-held thread (`previous_response_id`, Anthropic `thread.continue`):
   *  the body is a delta, so prefix comparison is meaningless. */
  | 'server_thread'
  /** Both sides changed inside `messages` and the inbound/outbound message
   *  counts differ (e.g. history collapse), so positions cannot be aligned. */
  | 'unaligned'
  /** No divergence inside the fingerprinted range, but the common range
   *  extends past {@link PREFIX_FINGERPRINT_MAX_MESSAGES}. */
  | 'unit_cap';

export type PrefixSection = 'tools' | 'system' | 'messages';

export interface PrefixPosition {
  readonly section: PrefixSection;
  /** Zero-based message index; present only for `section === 'messages'`. */
  readonly index?: number;
}

export interface PrefixChange {
  readonly attribution: PrefixAttribution;
  readonly reason?: PrefixUnknownReason;
  /** First unit of Fiche's outbound body that differs from Fiche's previous
   *  outbound body. Absent when the outbound prefix was unchanged or unknown. */
  readonly outboundFirstChange?: PrefixPosition;
  /** First unit of the client's inbound body that differs from its previous
   *  inbound body. Absent when the inbound prefix was unchanged or unknown. */
  readonly inboundFirstChange?: PrefixPosition;
}

/** Ordered unit digests of one request body. */
export interface PrefixFingerprint {
  /** Two uint32 words per stored unit. */
  readonly words: Uint32Array;
  /** Units stored in `words` (≤ HEADER_UNITS + PREFIX_FINGERPRINT_MAX_MESSAGES). */
  readonly storedUnits: number;
  /** Units the body really has (may exceed `storedUnits`). */
  readonly totalUnits: number;
  /** A single digest can prove a long Responses append without locating a change. */
  readonly tailHash?: string;
}

export type FingerprintResult =
  | { readonly ok: true; readonly fingerprint: PrefixFingerprint }
  | { readonly ok: false; readonly reason: 'unparseable' | 'server_thread' };

/** Messages fingerprinted per request. Bounds memory at 16 KiB per direction
 *  per thread; longer conversations compare their first 2048 messages. */
export const PREFIX_FINGERPRINT_MAX_MESSAGES = 2048;
const HEADER_UNITS = 2; // tools, system
const ABSENT_UNIT = '\u0000absent';
const CACHE_MARKER_KEYS = new Set(['cache_control', 'prompt_cache_breakpoint']);

function dropCacheMarkers(key: string, value: unknown): unknown {
  return CACHE_MARKER_KEYS.has(key) ? undefined : value;
}

function unitText(value: unknown): string {
  if (value === undefined || value === null) return ABSENT_UNIT;
  return JSON.stringify(value, dropCacheMarkers) ?? ABSENT_UNIT;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

interface WireSections {
  readonly tools: unknown;
  readonly system: unknown;
  readonly messages: readonly unknown[];
}

function sectionsFor(obj: Record<string, unknown>, wire: PrefixWire): WireSections | 'unparseable' | 'server_thread' {
  switch (wire) {
    case 'anthropic': {
      const thread = asRecord(obj.thread);
      if (thread?.type === 'continue') return 'server_thread';
      if (!Array.isArray(obj.messages)) return 'unparseable';
      return { tools: obj.tools, system: obj.system, messages: obj.messages };
    }
    case 'openai_chat': {
      if (!Array.isArray(obj.messages)) return 'unparseable';
      // Chat Completions carries system/developer turns inside `messages`.
      return { tools: obj.tools, system: undefined, messages: obj.messages };
    }
    case 'openai_responses': {
      if (typeof obj.previous_response_id === 'string' && obj.previous_response_id !== '') {
        return 'server_thread';
      }
      const input = obj.input;
      const messages = Array.isArray(input) ? input : typeof input === 'string' ? [input] : undefined;
      if (!messages) return 'unparseable';
      return { tools: obj.tools, system: obj.instructions, messages };
    }
    case 'google': {
      // Code Assist (`/v1internal:*`) wraps the GenerateContent request in
      // `{ model, project, user_prompt_id, request: {...} }`; per-turn envelope
      // ids are not part of the cached prefix and are deliberately excluded.
      const inner = asRecord(obj.request);
      const target = inner && Array.isArray(inner.contents) ? inner : obj;
      if (!Array.isArray(target.contents)) return 'unparseable';
      return {
        tools: target.tools,
        system: target.systemInstruction ?? target.system_instruction,
        messages: target.contents,
      };
    }
  }
}

/** Reduce a request body to its ordered prefix-unit digests. */
export function fingerprintRequestBody(body: Uint8Array, wire: PrefixWire): FingerprintResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { ok: false, reason: 'unparseable' };
  }
  return fingerprintParsedRequest(parsed, wire);
}

function fingerprintParsedRequest(parsed: unknown, wire: PrefixWire): FingerprintResult {
  const obj = asRecord(parsed);
  if (!obj) return { ok: false, reason: 'unparseable' };
  const sections = sectionsFor(obj, wire);
  if (sections === 'unparseable' || sections === 'server_thread') return { ok: false, reason: sections };
  const storedMessages = Math.min(sections.messages.length, PREFIX_FINGERPRINT_MAX_MESSAGES);
  const storedUnits = HEADER_UNITS + storedMessages;
  const words = new Uint32Array(storedUnits * 2);
  tapeHash64Words(unitText(sections.tools), words, 0);
  tapeHash64Words(unitText(sections.system), words, 2);
  for (let i = 0; i < storedMessages; i++) {
    tapeHash64Words(unitText(sections.messages[i]), words, (HEADER_UNITS + i) * 2);
  }
  let tailHash: string | undefined;
  if (wire === 'openai_responses' || wire === 'openai_chat') {
    for (let i = storedMessages; i < sections.messages.length; i++) {
      tailHash = tapeHash64Hex((tailHash ?? '') + unitText(sections.messages[i]));
    }
  }
  return {
    ok: true,
    fingerprint: { words, storedUnits, totalUnits: HEADER_UNITS + sections.messages.length, tailHash },
  };
}

/** Only open a larger suffix on a verified append. Protect shared history on a rewind. */
export function forwardedChatCount(
  req: { tools?: unknown; messages?: unknown },
  sessionKey: string,
  threadKey?: string,
): number | undefined {
  if (!Array.isArray(req.messages)) return;
  const prev = priorChatInput(sessionKey, threadKey);
  if (prev === 'unverified') return req.messages.length;
  if (!prev) return;
  const count = prev.totalUnits - HEADER_UNITS;
  if (count < 1) return;
  const prefix = prev.tailHash ? { ...req, messages: req.messages.slice(0, count) } : req;
  const current = fingerprintParsedRequest(prefix, 'openai_chat');
  if (!current.ok) return;
  const diff = firstDivergentUnit(prev, current.fingerprint);
  if (diff === -1) return Math.min(count, req.messages.length);
  if (diff === 'beyond_cap') {
    return count < req.messages.length && prev.tailHash && prev.tailHash === current.fingerprint.tailHash
      ? count : req.messages.length;
  }
  if (diff === current.fingerprint.totalUnits - 1) return req.messages.length - 1;
}

/** Only open a larger suffix on a verified append. Protect shared history on a rewind. */
export function forwardedResponsesCount(
  req: { input?: unknown },
  sessionKey: string,
  threadKey?: string,
): number | undefined {
  if (!Array.isArray(req.input)) return;
  const prev = priorResponsesInput(sessionKey, threadKey);
  if (prev === 'unverified') return req.input.length;
  if (!prev) return;
  const count = prev.totalUnits - HEADER_UNITS;
  if (count < 1) return;
  // Hash exactly the previously sent range, excluding any new suffix.
  const prefix = prev.tailHash ? { ...req, input: req.input.slice(0, count) } : req;
  const current = fingerprintParsedRequest(prefix, 'openai_responses');
  if (!current.ok) return;
  const diff = firstDivergentUnit(prev, current.fingerprint);
  if (diff === -1) return Math.min(count, req.input.length);
  if (diff === 'beyond_cap') {
    return count < req.input.length && prev.tailHash && prev.tailHash === current.fingerprint.tailHash
      ? count : req.input.length;
  }
  // The default two-item window must not rewrite a shared penultimate item.
  if (diff === current.fingerprint.totalUnits - 1) return req.input.length - 1;
}

/**
 * First unit index at which `cur` diverges from `prev` within their common
 * range; `-1` when `prev` and `cur` agree on every shared unit (append-only or
 * truncation, neither of which invalidates a cached prefix); `'beyond_cap'`
 * when no divergence was found but part of the common range was not stored.
 */
export function firstDivergentUnit(prev: PrefixFingerprint, cur: PrefixFingerprint): number | 'beyond_cap' {
  const comparable = Math.min(prev.storedUnits, cur.storedUnits);
  for (let u = 0; u < comparable; u++) {
    const w = u * 2;
    if (prev.words[w] !== cur.words[w] || prev.words[w + 1] !== cur.words[w + 1]) return u;
  }
  return Math.min(prev.totalUnits, cur.totalUnits) > comparable ? 'beyond_cap' : -1;
}

function unitPosition(unit: number): PrefixPosition {
  if (unit === 0) return { section: 'tools' };
  if (unit === 1) return { section: 'system' };
  return { section: 'messages', index: unit - HEADER_UNITS };
}

/** Attribute an outbound prefix change given both sides' previous and current fingerprints. */
export function attributePrefixChange(
  prev: { readonly inbound: PrefixFingerprint; readonly outbound: PrefixFingerprint } | undefined,
  cur: { readonly inbound: PrefixFingerprint; readonly outbound: PrefixFingerprint },
): PrefixChange {
  if (!prev) return { attribution: 'unknown', reason: 'no_prior' };
  const out = firstDivergentUnit(prev.outbound, cur.outbound);
  if (out === -1) return { attribution: 'none' };
  if (out === 'beyond_cap') return { attribution: 'unknown', reason: 'unit_cap' };
  const outboundFirstChange = unitPosition(out);
  const inb = firstDivergentUnit(prev.inbound, cur.inbound);
  if (inb === -1) return { attribution: 'fiche', outboundFirstChange };
  if (inb === 'beyond_cap') return { attribution: 'unknown', reason: 'unit_cap', outboundFirstChange };
  const inboundFirstChange = unitPosition(inb);
  // Units 0/1 (tools/system) occupy the same index on both sides; message
  // indices are only comparable when Fiche kept the message count unchanged on
  // both requests (no history collapse, no injected turn).
  const aligned =
    prev.inbound.totalUnits === prev.outbound.totalUnits &&
    cur.inbound.totalUnits === cur.outbound.totalUnits;
  const comparable = aligned || Math.min(out, inb) < HEADER_UNITS;
  if (!comparable) {
    return { attribution: 'unknown', reason: 'unaligned', outboundFirstChange, inboundFirstChange };
  }
  return {
    attribution: out < inb ? 'mixed' : 'client',
    outboundFirstChange,
    inboundFirstChange,
  };
}

export interface RecordOutboundPrefixArgs {
  /** Session-state key (`info.sessionKey ?? info.firstUserSha8`). */
  readonly sessionKey: string | undefined;
  /** Conversation thread within the session (`info.firstUserSha8`). Main
   *  thread and subagents share a session key but not a first user turn. */
  readonly threadKey: string | undefined;
  readonly wire: PrefixWire;
  /** The client's body in the outbound wire format (after any wire bridge). */
  readonly inbound: Uint8Array;
  /** The exact bytes Fiche forwards upstream. */
  readonly outbound: Uint8Array;
}

/**
 * Compare this request with the thread's previous one, record this request as
 * the new comparison point, and return the attribution. Call once per request
 * that is actually forwarded, after the final outbound body is known.
 */
export function recordOutboundPrefixChange(args: RecordOutboundPrefixArgs): PrefixChange {
  const { sessionKey, wire } = args;
  const threadKey = args.threadKey ?? sessionKey;
  if (!sessionKey || !threadKey) return { attribution: 'unknown', reason: 'no_session' };
  const outFp = fingerprintRequestBody(args.outbound, wire);
  const inFp = args.inbound === args.outbound ? outFp : fingerprintRequestBody(args.inbound, wire);
  if (!outFp.ok || !inFp.ok) {
    // Forget the thread: comparing the next request against an older one would
    // attribute two turns of change to one.
    exchangePrefixLedgerEntry(sessionKey, threadKey, undefined);
    const reason = !outFp.ok ? outFp.reason : (inFp as { reason: 'unparseable' | 'server_thread' }).reason;
    return { attribution: 'unknown', reason };
  }
  const cur = { wire, inbound: inFp.fingerprint, outbound: outFp.fingerprint };
  const prev = exchangePrefixLedgerEntry(sessionKey, threadKey, cur);
  return attributePrefixChange(prev, cur);
}
