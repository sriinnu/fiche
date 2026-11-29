/**
 * Per-model record of how the upstream answers imaged requests.
 *
 * A reader can be measured as able to read fiche images and still have its
 * imaged requests refused by the provider or account in front of it (observed
 * 2026-11: claude-sonnet-5 returned 429 on 216/216 imaged requests while the
 * same account's text requests to it returned 200). Without a state for this,
 * every turn re-sends an image the upstream will refuse.
 *
 * The rule, kept deliberately narrow so an outage is not mistaken for an
 * imaging refusal:
 *  - {@link IMAGING_REJECTION_THRESHOLD} consecutive 4xx responses to imaged
 *    requests for one model, AND
 *  - a text (non-imaged) request to the same model succeeded within
 *    {@link IMAGING_REJECTION_TEXT_WINDOW_MS} of the latest rejection.
 * Both hold: the model is `rejected` and the reader tier switches it to text
 * until {@link IMAGING_REJECTION_HOLD_MS} has passed. Only the first holds: the
 * model is `suspect` — exposed, but not switched, because nothing shows that
 * text would fare better.
 *
 * Every transition is logged with its reason, and the state is exposed on
 * /proxy-stats. A 5xx says nothing about imaging and leaves the count alone.
 *
 * In-memory and per process, like the rest of the session state. Workers-safe:
 * no Node imports, no Node globals.
 */

/** Consecutive imaged 4xx before the state can leave `ok`. */
export const IMAGING_REJECTION_THRESHOLD = 3;
/** How recent a text success must be to attribute the 4xx run to imaging. */
export const IMAGING_REJECTION_TEXT_WINDOW_MS = 15 * 60_000;
/** How long a `rejected` model stays on text before imaging is tried again. */
export const IMAGING_REJECTION_HOLD_MS = 60 * 60_000;

const MAX_TRACKED_MODELS = 256;

export type ImagingHealthState = 'ok' | 'suspect' | 'rejected';

export interface ImagingHealthSnapshot {
  readonly model: string;
  readonly state: ImagingHealthState;
  readonly consecutive_imaged_4xx: number;
  /** HTTP status of the latest imaged 4xx; null when none was seen. */
  readonly last_imaged_status: number | null;
  /** Epoch ms of the latest text success; null when none was seen. */
  readonly last_text_ok_at: number | null;
  /** Epoch ms the model entered `rejected`; null otherwise. */
  readonly rejected_at: number | null;
  /** Epoch ms the text switch ends; null unless `rejected`. */
  readonly rejected_until: number | null;
  /** Why the state is not `ok`; null when it is. */
  readonly reason: string | null;
}

export interface ImagingHealthTransition {
  readonly model: string;
  readonly from: ImagingHealthState;
  readonly to: ImagingHealthState;
  readonly reason: string;
  readonly at: number;
}

interface Entry {
  state: ImagingHealthState;
  consecutive: number;
  lastImagedStatus: number | null;
  lastTextOkAt: number | null;
  rejectedAt: number | null;
  rejectedUntil: number | null;
  reason: string | null;
}

const entries = new Map<string, Entry>();

type TransitionLogger = (t: ImagingHealthTransition) => void;

const defaultLogger: TransitionLogger = (t) => {
  // One line per transition, never per request. console exists on Node and Workers.
  console.warn(`[fiche] imaging_health model=${t.model} ${t.from}->${t.to}: ${t.reason}`);
};
let logger: TransitionLogger = defaultLogger;

/** Replace the transition logger; `null` restores the console default. */
export function setImagingHealthLogger(fn: TransitionLogger | null): void {
  logger = fn ?? defaultLogger;
}

function keyFor(model: string | null | undefined): string | null {
  const k = (model ?? '').toLowerCase().replace(/\[[^\]]*\]/g, '').trim();
  return k || null;
}

function emptyEntry(): Entry {
  return {
    state: 'ok',
    consecutive: 0,
    lastImagedStatus: null,
    lastTextOkAt: null,
    rejectedAt: null,
    rejectedUntil: null,
    reason: null,
  };
}

function entryFor(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    if (entries.size >= MAX_TRACKED_MODELS) {
      // Evict the oldest healthy entry; never drop a live rejection silently.
      for (const [k, v] of entries) {
        if (v.state === 'ok') {
          entries.delete(k);
          break;
        }
      }
    }
    e = emptyEntry();
    entries.set(key, e);
  }
  return e;
}

function transition(key: string, e: Entry, to: ImagingHealthState, reason: string, at: number): void {
  const from = e.state;
  e.state = to;
  e.reason = to === 'ok' ? null : reason;
  if (to === 'rejected') {
    e.rejectedAt = at;
    e.rejectedUntil = at + IMAGING_REJECTION_HOLD_MS;
  } else {
    e.rejectedAt = null;
    e.rejectedUntil = null;
  }
  if (from !== to) logger({ model: key, from, to, reason, at });
}

/** Expire a finished hold. Called on every read so the state never outlives it. */
function settle(key: string, e: Entry, now: number): void {
  if (e.state === 'rejected' && e.rejectedUntil !== null && now >= e.rejectedUntil) {
    e.consecutive = 0;
    transition(
      key,
      e,
      'ok',
      `imaging_rejection_hold_expired: ${Math.round(IMAGING_REJECTION_HOLD_MS / 60_000)} min text hold ended; imaging is eligible again`,
      now,
    );
  }
}

function evaluate(key: string, e: Entry, now: number): void {
  if (e.consecutive < IMAGING_REJECTION_THRESHOLD) return;
  const textRecent = e.lastTextOkAt !== null && now - e.lastTextOkAt <= IMAGING_REJECTION_TEXT_WINDOW_MS;
  if (textRecent) {
    if (e.state === 'rejected') return;
    transition(
      key,
      e,
      'rejected',
      `imaging_rejected_upstream: ${e.consecutive} consecutive 4xx on imaged requests ` +
        `(last ${e.lastImagedStatus ?? 'unknown'}) while text requests to this model succeeded; ` +
        `sending text for ${Math.round(IMAGING_REJECTION_HOLD_MS / 60_000)} min`,
      now,
    );
  } else if (e.state === 'ok') {
    transition(
      key,
      e,
      'suspect',
      `imaging_suspect: ${e.consecutive} consecutive 4xx on imaged requests ` +
        `(last ${e.lastImagedStatus ?? 'unknown'}); no recent text success for this model, ` +
        'so the failures are not attributed to imaging and imaging continues',
      now,
    );
  } else if (e.state === 'suspect') {
    // Keep the reason current while suspect.
    e.reason =
      `imaging_suspect: ${e.consecutive} consecutive 4xx on imaged requests ` +
      `(last ${e.lastImagedStatus ?? 'unknown'}); no recent text success for this model, ` +
      'so the failures are not attributed to imaging and imaging continues';
  }
}

/**
 * Record one upstream answer. `imaged` means the request that reached the
 * upstream carried fiche images. Statuses fiche generated locally (a 413
 * from its own size guard) must not be passed here.
 */
export function noteImagingOutcome(
  model: string | null | undefined,
  outcome: { imaged: boolean; status: number; nowMs?: number },
): void {
  const key = keyFor(model);
  if (!key) return;
  const { imaged, status } = outcome;
  if (!Number.isFinite(status)) return;
  const now = outcome.nowMs ?? Date.now();
  const e = entryFor(key);
  settle(key, e, now);
  if (imaged) {
    if (status < 400) {
      e.consecutive = 0;
      e.lastImagedStatus = null;
      if (e.state !== 'ok') {
        transition(key, e, 'ok', `imaging_recovered: imaged request returned ${status}`, now);
      }
    } else if (status < 500) {
      e.consecutive += 1;
      e.lastImagedStatus = status;
      evaluate(key, e, now);
    }
    return;
  }
  if (status < 400) {
    e.lastTextOkAt = now;
    evaluate(key, e, now);
  }
}

/** The active rejection for a model, or null when imaging is not switched off. */
export function imagingRejection(
  model: string | null | undefined,
  nowMs: number = Date.now(),
): ImagingHealthSnapshot | null {
  const key = keyFor(model);
  if (!key) return null;
  const e = entries.get(key);
  if (!e) return null;
  settle(key, e, nowMs);
  return e.state === 'rejected' ? snapshot(key, e) : null;
}

function snapshot(key: string, e: Entry): ImagingHealthSnapshot {
  return {
    model: key,
    state: e.state,
    consecutive_imaged_4xx: e.consecutive,
    last_imaged_status: e.lastImagedStatus,
    last_text_ok_at: e.lastTextOkAt,
    rejected_at: e.rejectedAt,
    rejected_until: e.rejectedUntil,
    reason: e.reason,
  };
}

/** Snapshot for one model; `null` when the model has no recorded answers. */
export function imagingHealthFor(
  model: string | null | undefined,
  nowMs: number = Date.now(),
): ImagingHealthSnapshot | null {
  const key = keyFor(model);
  if (!key) return null;
  const e = entries.get(key);
  if (!e) return null;
  settle(key, e, nowMs);
  return snapshot(key, e);
}

/** Every model whose state is not `ok`, for /proxy-stats and FicheBar. */
export function imagingHealthIssues(nowMs: number = Date.now()): ImagingHealthSnapshot[] {
  const out: ImagingHealthSnapshot[] = [];
  for (const [key, e] of entries) {
    settle(key, e, nowMs);
    if (e.state !== 'ok') out.push(snapshot(key, e));
  }
  return out;
}

/** Test hook: forget every model. */
export function resetImagingHealth(): void {
  entries.clear();
}
