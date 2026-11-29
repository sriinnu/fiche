/**
 * What fiche did to one request, as three separate facts.
 *
 * `reason` grew into one string answering three questions at once (was the
 * model in scope, did imaging run, did hygiene change anything), so rows were
 * mislabelled: `unsupported_model` on rows hygiene had compressed, and
 * `image_disabled` on rows where hygiene ran and changed nothing. `reason`
 * stays for existing readers; these fields answer each question on its own:
 *
 *  - `scope`:           which stages the request was eligible for.
 *  - `optical_outcome`: what the imaging stage did.
 *  - `hygiene_outcome`: what the text-hygiene stage did.
 *
 * Workers-safe: pure functions over TransformInfo-shaped input.
 */

import type { ImagingDecisionReason } from './reader-tier.js';

/**
 * - `imaging`:      imaging allowed for this request (hygiene may run too).
 * - `hygiene_only`: the model's family is in scope or hygiene is forced on,
 *                   but imaging is not allowed for it.
 * - `out_of_scope`: neither stage may run.
 * - `disabled`:     compression switched off for this request.
 */
export type FicheScope = 'imaging' | 'hygiene_only' | 'out_of_scope' | 'disabled';

/**
 * - `imaged`:            images were sent.
 * - `declined`:          imaging was allowed; the gate chose text (too small,
 *                        not profitable, budget, no history to collapse ...).
 *                        `reason` carries the gate's detail.
 * - `no_static_slab`:    imaging was allowed but the request carried no
 *                        system/tool text to image (e.g. a thread
 *                        continuation whose system prompt is server-side).
 * - `unpriced`:          imaging was allowed but the model has no verified
 *                        price row in kosha mode, so the gate passed through.
 * - `failed`:            the transform threw; the request went out unchanged.
 * - `not_eligible`:      imaging was not allowed for this request.
 * - `upstream_rejected`: imaging would be allowed, but the upstream has been
 *                        refusing this model's imaged requests (imaging-health.ts).
 */
export type OpticalOutcome =
  | 'imaged'
  | 'declined'
  | 'no_static_slab'
  | 'unpriced'
  | 'failed'
  | 'not_eligible'
  | 'upstream_rejected'
  | 'holdout';

/**
 * - `changed`:       hygiene rewrote text.
 * - `hydrated_only`: no rewrite; only MMU tail hydration was appended.
 * - `no_change`:     hygiene was eligible and left the request unchanged.
 * - `off`:           hygiene is switched off by mode.
 * - `not_eligible`:  the request was out of scope or compression was off.
 * - `holdout`:       assigned to the un-transformed control cohort.
 */
export type HygieneOutcome = 'changed' | 'hydrated_only' | 'no_change' | 'off' | 'not_eligible' | 'holdout';

export function resolveScope(args: {
  compressEnabled: boolean;
  imageThisRequest: boolean;
  hygieneEligible: boolean;
}): FicheScope {
  if (!args.compressEnabled) return 'disabled';
  if (args.imageThisRequest) return 'imaging';
  if (args.hygieneEligible) return 'hygiene_only';
  return 'out_of_scope';
}

/** The subset of TransformInfo the classifier reads. */
export interface OutcomeInfo {
  readonly compressed: boolean;
  readonly reason?: string;
  readonly imageCount?: number;
  readonly textHygieneSavedTokens?: number;
  readonly textHygieneCharEstimatedTokens?: number;
  readonly hydrationTokens?: number;
  readonly hydrationCharEstimatedTokens?: number;
  readonly baselineImagedTokens?: number;
  readonly baselineTokens?: number;
  readonly baselineProbeStatus?: 'ok' | 'partial' | 'failed';
  readonly textHygieneStages?: readonly string[];
  readonly cohort?: 'treatment' | 'holdout';
}

export type BaselineProvenanceSource =
  | 'count_tokens'
  | 'local_o200k_estimate'
  | 'local_char_estimate'
  | 'mixed'
  | 'none';

/**
 * Where the counterfactual baseline token count came from for this request.
 * Distinguishes upstream `count_tokens` probes from local o200k BPE or
 * chars/3.5 heuristics so dashboards never present heuristics as exact measurements.
 */
export function classifyBaselineSource(info: OutcomeInfo): BaselineProvenanceSource {
  if (info.baselineProbeStatus === 'ok' && (info.baselineTokens ?? 0) > 0) {
    return 'count_tokens';
  }
  const hygieneTok = info.textHygieneSavedTokens ?? 0;
  const charEst = info.textHygieneCharEstimatedTokens ?? 0;
  const hydTok = info.hydrationTokens ?? 0;
  const hydChar = info.hydrationCharEstimatedTokens ?? 0;
  const imagedTok = info.baselineImagedTokens ?? 0;
  const hasAnyDelta =
    info.compressed || hygieneTok > 0 || hydTok > 0 || imagedTok > 0;
  if (!hasAnyDelta) return 'none';
  const hasCharEst = charEst > 0 || hydChar > 0;
  const hasO200kEst =
    imagedTok > 0 ||
    Math.max(0, hygieneTok - charEst) > 0 ||
    Math.max(0, hydTok - hydChar) > 0;
  if (hasCharEst && hasO200kEst) return 'mixed';
  if (hasCharEst) return 'local_char_estimate';
  if (hasO200kEst) return 'local_o200k_estimate';
  return 'none';
}

/** Reason prefix of a request whose static slab was empty. Set in transform.ts. */
export const NO_STATIC_SLAB_REASON_PREFIX = 'below_min_chars (0 <';

export function classifyOutcomes(
  info: OutcomeInfo,
  ctx: {
    scope: FicheScope;
    imagingDecision?: ImagingDecisionReason;
    hygieneMode: 'on' | 'auto' | 'off';
    /** True when kosha mode has no gate rates for the model. */
    unpricedGate: boolean;
  },
): { opticalOutcome: OpticalOutcome; hygieneOutcome: HygieneOutcome } {
  if (info.cohort === 'holdout') {
    return { opticalOutcome: 'holdout', hygieneOutcome: 'holdout' };
  }
  const reason = info.reason ?? '';
  const failed = reason.startsWith('transform_error_fail_open');
  let opticalOutcome: OpticalOutcome;
  if (ctx.scope !== 'imaging') {
    opticalOutcome = ctx.imagingDecision === 'upstream_rejected' ? 'upstream_rejected' : 'not_eligible';
  } else if (info.compressed && (info.imageCount ?? 0) > 0) {
    opticalOutcome = 'imaged';
  } else if (failed) {
    opticalOutcome = 'failed';
  } else if (ctx.unpricedGate) {
    opticalOutcome = 'unpriced';
  } else if (reason.startsWith(NO_STATIC_SLAB_REASON_PREFIX)) {
    opticalOutcome = 'no_static_slab';
  } else {
    opticalOutcome = 'declined';
  }

  let hygieneOutcome: HygieneOutcome;
  if (ctx.scope === 'out_of_scope' || ctx.scope === 'disabled') {
    hygieneOutcome = 'not_eligible';
  } else if (ctx.hygieneMode === 'off') {
    hygieneOutcome = 'off';
  } else if ((info.textHygieneSavedTokens ?? 0) > 0 || (info.textHygieneStages?.length ?? 0) > 0) {
    hygieneOutcome = 'changed';
  } else if (reason === 'mmu_hydrate') {
    hygieneOutcome = 'hydrated_only';
  } else if (failed) {
    // The transform threw before hygiene could report anything.
    hygieneOutcome = 'no_change';
  } else {
    hygieneOutcome = 'no_change';
  }
  return { opticalOutcome, hygieneOutcome };
}
