/**
 * Who may receive fiche images.
 *
 * Strong readers (measured on dense or 14px pages, see FINDINGS.md): Gemini,
 * Fable 5 including 5.1/5.2 at the spaced profile, and Sol 5.6 / 6.1 on the
 * native 14px profile, plus any id with a passing calibration profile.
 * Everyone else (Claude 5.5, Grok, unmeasured ids such as claude-sonnet-5,
 * gpt-6.1-terra) gets its request as plain text, even when a chip or
 * FICHE_MODELS opts it in: opting in enables hygiene, not imaging.
 * Images of glyphs a model cannot read are not a saving.
 *
 * {@link readerDecision} is the one source of truth: readerTier(),
 * prefersText(), shouldImageModel() / imagingDecision() and the dashboard all
 * read it, so the tier shown can never disagree with what the proxy sends.
 *
 * `FICHE_FORCE_IMAGES=1` (or `INKLING_FORCE_IMAGES=1`) overrides the tier. It does not override the Codex
 * breakpoint ban.
 */

import { readBrandEnv } from './env.js';
import { getCalibratedProfileMatch } from './calibration.js';
import { hasGeminiMeasuredProfile } from './gemini-model-profiles.js';
import { imagingRejection } from './imaging-health.js';
import { rsiOpticalDemotion } from './rsi-governor.js';

export type ReaderTier = 'image' | 'text';

const GEMINI_READER_RE = /(?:^|\/)gemini(?:-|$|\[)/;
const IMAGE_READER = [
  GEMINI_READER_RE,
  /claude-fable-5/,
  /claude-opus-4[.-](?:[7-9]|\d{2,})(?:[-@.:]|$)/,
  /(?:^|\/)gpt-(?:5\.6|(?:[6-9]|\d{2,})(?:\.\d+)?)-sol(?:-|$|\[)/,
];

export function forceImagesEnabled(): boolean {
  const v = readBrandEnv('FORCE_IMAGES') ?? '';
  return /^(1|true|yes|on)$/i.test(v.trim());
}

function modelIds(model: string | null | undefined): string[] {
  const raw = (model ?? '').toLowerCase().replace(/\[[^\]]*\]/g, '');
  if (!raw) return [];
  const slash = raw.lastIndexOf('/');
  return slash >= 0 ? [raw, raw.slice(slash + 1)] : [raw];
}

/** Weak readers and text-routed families stay text even when a chip or
 *  FICHE_MODELS lists them. Unmeasured ids not listed here are text as well
 *  (readerCapability's final branch); this list only names known families. */
const TEXT_ONLY = [
  // Fail-closed: Claude Opus/Sonnet/Haiku 5.x, 6.x+ point releases (including
  // 5-5, 5-6, etc.) stay on 4-layer text hygiene until explicitly calibrated.
  // Dash, dot or Vertex `@version` spellings: claude-opus-5-6, claude-opus-5.5,
  // claude-opus-5-5@20261001.
  /claude-(?:opus|sonnet|haiku)-(?:5(?:[-.]\d+)?|[6-9](?:[-.]\d+)?|\d{2,}(?:[-.]\d+)?)(?:[-@.:]|$)/,
  /claude-(?:[\d.-]+)?haiku(?:[-@.:]|$)/,
  // Legacy / unmeasured OpenAI families routed to deterministic text hygiene.
  /(?:^|[/.])gpt-5\.5(?:[-@.:]|$)/,
  /(?:^|[/.])o[13](?:[-@.:]|$)/,
  /(?:^|[/.])o4-mini(?:[-@.:]|$)/,
  // grok-4.7, x-ai/grok-4.7, x-ai.grok-4.7.
  /(?:^|[/.])grok(?:-|$)/,
  // Gemini 4 hydrogen, carbon, neon, and Gemini Helium have no reading
  // measurements yet; keep them on 4-layer text hygiene until calibrated.
  /gemini-4-(?:hydrogen|carbon|neon)/,
  /gemini-helium(?:[-@.:]|$)/,
  // GPT-6+ Astra scored 2/15 hex and 26/98 gist on Spleen 5x8 (docs/BENCHMARKS.md);
  // keep all 6.x/7+ Astra releases on 4-layer text hygiene by default unless FICHE_FORCE_IMAGES=1.
  /(?:^|\/)gpt-(?:[6-9]|\d{2,})(?:\.\d+)?-astra(?:-|$|\[)/,
  // Third-party text / unmeasured coding families routed directly via warp or /to/.
  // Prefix-safe text hygiene still compresses tool outputs for these without imaging.
  /deepseek/i,
  /kimi/i,
  /moonshot/i,
  /(?:^|[/._-])glm-/i,
  /minimax/i,
  /qwen/i,
  /(?:^|[/._-])(?:meta-)?llama/i,
  /codellama/i,
  /(?:^|[/._-])(?:mistral|mixtral|codestral|devstral|ministral|magistral|pixtral)/i,
  /(?:^|[/._-])command-/i,
  /(?:^|[/._-])c4ai-aya/i,
  /(?:^|[/._-])gemma(?:-|$)/i,
  /(?:^|[/._-])gpt-oss(?:-|$)/i,
  /(?:^|[/._-])sonar(?:-|$)/i,
  /(?:^|[/._-])nova(?:-|$)/i,
  /(?:^|[/._-])jamba(?:-|$)/i,
  /(?:^|[/._-])mercury(?:-|$)/i,
  /(?:^|[/._-])solar(?:-|$)/i,
  /(?:^|[/._-])step-\d/i,
];

/** Why a request is (not) imaged. One value per decision path below. */
export type ImagingDecisionReason =
  /** FICHE_FORCE_IMAGES lifted the reader veto. */
  | 'force_images'
  /** A passing calibration profile for this id. */
  | 'calibrated_reader'
  /** A calibration profile that failed or bands the id text-only. */
  | 'calibrated_text_only'
  /** Measured strong reader (IMAGE_READER, measured Gemini profile). */
  | 'measured_reader'
  /** Measured weak reader or text-routed family (TEXT_ONLY). */
  | 'text_only_reader'
  /** No measurement and no calibration: text until measured. */
  | 'unmeasured_reader'
  /** Reader is capable, but the upstream refuses its imaged requests
   *  (imaging-health.ts); text until the hold ends. */
  | 'upstream_rejected'
  /** RSI Governor auto-demoted this model to text after sustained negative ROI. */
  | 'rsi_demoted'
  /** The model is not in the imaging scope (FICHE_MODELS / chips). */
  | 'not_in_scope'
  /** No model id to decide on. */
  | 'no_model';

export interface ReaderDecision {
  readonly tier: ReaderTier;
  readonly reason: ImagingDecisionReason;
  /** Human-readable detail, e.g. the upstream-rejection reason. */
  readonly detail?: string;
}

export interface ImagingDecision extends ReaderDecision {
  /** True when this request may be imaged: in scope AND tier === 'image'. */
  readonly image: boolean;
}

function calibratedDecision(passed: boolean): ReaderDecision {
  return passed
    ? { tier: 'image', reason: 'calibrated_reader' }
    : { tier: 'text', reason: 'calibrated_text_only' };
}

/** What the reader can read, ignoring scope and upstream health. Only a
 *  measured or calibrated reader, or FICHE_FORCE_IMAGES, is 'image'. */
function readerCapability(model: string | null | undefined, forceImages?: boolean): ReaderDecision {
  if (forceImages === true || (forceImages === undefined && forceImagesEnabled())) {
    return { tier: 'image', reason: 'force_images' };
  }
  const calMatch = getCalibratedProfileMatch(model);
  const calPassed = (m: NonNullable<typeof calMatch>): boolean =>
    m.profile.scores.passed && m.profile.band !== 'text-only';
  if (calMatch?.exact) return calibratedDecision(calPassed(calMatch));
  const ids = modelIds(model);
  if (ids.length === 0) return { tier: 'text', reason: 'no_model' };
  if (ids.some((id) => TEXT_ONLY.some((re) => re.test(id)))) return { tier: 'text', reason: 'text_only_reader' };
  if (calMatch) return calibratedDecision(calPassed(calMatch));
  if (ids.some((id) => GEMINI_READER_RE.test(id))) {
    return hasGeminiMeasuredProfile(model)
      ? { tier: 'image', reason: 'measured_reader' }
      : { tier: 'text', reason: 'unmeasured_reader' };
  }
  return ids.some((id) => IMAGE_READER.some((re) => re.test(id)))
    ? { tier: 'image', reason: 'measured_reader' }
    : { tier: 'text', reason: 'unmeasured_reader' };
}

/**
 * The effective reader tier and why: the reader's capability, switched to
 * text while the upstream is refusing this model's imaged requests. An
 * upstream rejection outranks FICHE_FORCE_IMAGES — forcing an image the
 * upstream refuses only loses the turn — and is visible on /proxy-stats.
 */
export function readerDecision(model: string | null | undefined, forceImages?: boolean): ReaderDecision {
  const cap = readerCapability(model, forceImages);
  if (cap.tier !== 'image') return cap;
  const rejection = imagingRejection(model);
  if (rejection) {
    return { tier: 'text', reason: 'upstream_rejected', detail: rejection.reason ?? undefined };
  }
  const demotion = rsiOpticalDemotion(model);
  if (demotion) {
    return { tier: 'text', reason: 'rsi_demoted', detail: demotion.reason };
  }
  return cap;
}

/** Effective reader tier. The dashboard shows this; imaging follows it. */
export function readerTier(model: string | null | undefined, forceImages?: boolean): ReaderTier {
  return readerDecision(model, forceImages).tier;
}

/** True when the effective tier is text. Same decision as {@link readerTier}. */
export function prefersText(model: string | null | undefined, forceImages?: boolean): boolean {
  return readerTier(model, forceImages) === 'text';
}

/**
 * The single "will this request be imaged" decision. Imaging requires the
 * model allowlist (`FICHE_MODELS` / default scope / chips) AND an effective
 * reader tier of 'image'. Opting a model in enables hygiene for it; it images
 * only when the reader is measured or calibrated, or FICHE_FORCE_IMAGES is set.
 * FICHE_FORCE_IMAGES lifts the reader veto but does not add a model to the
 * allowlist.
 */
export function imagingDecision(
  model: string | null | undefined,
  allowed: boolean,
  forceImages?: boolean,
): ImagingDecision {
  const r = readerDecision(model, forceImages);
  if (!allowed) return { ...r, image: false, reason: 'not_in_scope' };
  return { ...r, image: r.tier === 'image' };
}

/** Boolean form of {@link imagingDecision}. */
export function shouldImageModel(model: string | null | undefined, allowed: boolean, forceImages?: boolean): boolean {
  return imagingDecision(model, allowed, forceImages).image;
}
