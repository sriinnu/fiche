// Pure release policy for @sriinnu/fiche: semver precedence, dist-tag
// selection at stage time, `npm stage list --json` parsing, approval planning
// and post-approval dist-tag verification.
//
// No I/O here. scripts/release-dist-tag.mjs (CI) and scripts/release-approve.mjs
// (maintainer) shell out to npm and feed the results in; tests feed fixtures.
//
// Why: `npm stage publish` binds the dist-tag at stage time, while the tag only
// takes effect at `npm stage approve`, which performs no ordering check (npm
// 11.20.0 and 12.0.2 lib/commands/stage/approve.js just POST
// /-/stage/<id>/approve). On 2026-11-27, 0.20.0 was approved after 0.20.1 and
// `latest` moved backwards. Passing an explicit `--tag` additionally disables
// npm's own "Cannot implicitly apply the latest tag" guard
// (lib/commands/publish.js: it only runs when the tag is the default), so the
// guard is re-implemented here.

export const DIST_TAG_LATEST = 'latest';
export const DIST_TAG_NEXT = 'next';

export class ReleasePolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReleasePolicyError';
  }
}

// ---- SemVer 2.0.0 ----------------------------------------------------------

// The official SemVer 2.0.0 regex (semver.org, "Is there a suggested regular
// expression"), without a leading "v".
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/**
 * @typedef {{ major: number, minor: number, patch: number, prerelease: (string|number)[], build: string[], raw: string }} SemVer
 */

/** @returns {SemVer | null} */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = SEMVER_RE.exec(raw);
  if (!m) return null;
  const nums = [m[1], m[2], m[3]].map(Number);
  if (!nums.every(Number.isSafeInteger)) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id))
    : [];
  if (prerelease.some((id) => typeof id === 'number' && !Number.isSafeInteger(id))) return null;
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease,
    build: m[5] ? m[5].split('.') : [],
    raw,
  };
}

function requireSemver(raw, what) {
  const v = parseSemver(raw);
  if (!v) throw new ReleasePolicyError(`${what} is not a valid SemVer 2.0.0 version: ${JSON.stringify(raw)}`);
  return v;
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** SemVer 2.0.0 §11 precedence. Build metadata is ignored. @returns {-1|0|1} */
export function compareSemver(a, b) {
  const x = requireSemver(a, 'version');
  const y = requireSemver(b, 'version');
  const core = cmp(x.major, y.major) || cmp(x.minor, y.minor) || cmp(x.patch, y.patch);
  if (core !== 0) return core;
  const xp = x.prerelease;
  const yp = y.prerelease;
  if (xp.length === 0 || yp.length === 0) return cmp(yp.length, xp.length);
  for (let i = 0; i < Math.max(xp.length, yp.length); i += 1) {
    if (i >= xp.length) return -1;
    if (i >= yp.length) return 1;
    const xi = xp[i];
    const yi = yp[i];
    if (xi === yi) continue;
    const xNum = typeof xi === 'number';
    const yNum = typeof yi === 'number';
    if (xNum && yNum) return cmp(xi, yi);
    if (xNum) return -1;
    if (yNum) return 1;
    return cmp(xi, yi);
  }
  return 0;
}

export function isPrerelease(version) {
  return requireSemver(version, 'version').prerelease.length > 0;
}

// ---- dist-tags -------------------------------------------------------------

// Conservative dist-tag name rule; npm additionally forbids names that are
// valid SemVer ranges ("Tag name must not be a valid SemVer range").
const DIST_TAG_RE = /^[a-z][a-z0-9._-]*$/i;

export function assertValidDistTagName(tag) {
  if (typeof tag !== 'string' || !DIST_TAG_RE.test(tag) || /^v?\d/.test(tag)) {
    throw new ReleasePolicyError(`invalid dist-tag name: ${JSON.stringify(tag)} (expected [a-z][a-z0-9._-]*)`);
  }
  return tag;
}

/** Parse `npm view <pkg> dist-tags --json`. Strict: an object of tag -> SemVer. */
export function parseDistTags(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ReleasePolicyError(`dist-tags output is not JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ReleasePolicyError('dist-tags output is not a JSON object');
  }
  const out = {};
  for (const [tag, version] of Object.entries(parsed)) {
    requireSemver(version, `dist-tag "${tag}"`);
    out[tag] = version;
  }
  return out;
}

/**
 * Dist-tag CI passes to `npm stage publish --tag`: prereleases go to `next`,
 * stable versions to `latest`. Refuses any version that would not advance the
 * chosen tag (the guard npm skips once `--tag` is explicit).
 * @returns {{ tag: string, previous: string | null }}
 */
export function selectStageDistTag({ version, distTags }) {
  const tag = isPrerelease(version) ? DIST_TAG_NEXT : DIST_TAG_LATEST;
  const previous = Object.prototype.hasOwnProperty.call(distTags, tag) ? distTags[tag] : null;
  if (previous !== null && compareSemver(version, previous) <= 0) {
    throw new ReleasePolicyError(
      `refusing to stage ${version} with dist-tag "${tag}": "${tag}" is already ${previous}, ` +
        `so approving it would move "${tag}" backwards or onto a published version`,
    );
  }
  return { tag, previous };
}

// ---- npm stage list --json -------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {{ id: string, packageName: string, version: string, tag: string, status: string,
 *             shasum: string | null, createdAt: string | null }} StageItem
 */

/**
 * Parse `npm stage list <pkg> --json`. npm 11.20.0 and 12.0.2 print the
 * registry's `/-/stage` items verbatim (lib/commands/stage/list.js); field
 * names follow lib/utils/key-values.js `logStageItem`. Strict: any missing or
 * mistyped required field is an error naming the item and field.
 * @returns {StageItem[]}
 */
export function parseStageList(jsonText, packageName) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ReleasePolicyError(`npm stage list output is not JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new ReleasePolicyError('npm stage list --json output is not a JSON array');
  }
  return parsed.map((item, index) => {
    const where = `stage item #${index}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ReleasePolicyError(`${where} is not an object`);
    }
    const str = (key) => {
      const v = item[key];
      if (typeof v !== 'string' || v.length === 0) {
        throw new ReleasePolicyError(`${where} has no string "${key}" (got ${JSON.stringify(v)})`);
      }
      return v;
    };
    const optStr = (key) => {
      const v = item[key];
      if (v === undefined || v === null) return null;
      if (typeof v !== 'string') throw new ReleasePolicyError(`${where} "${key}" is not a string`);
      return v;
    };
    const id = str('id');
    if (!UUID_RE.test(id)) throw new ReleasePolicyError(`${where} id is not a UUID: ${id}`);
    const pkg = str('packageName');
    if (pkg !== packageName) {
      throw new ReleasePolicyError(`${where} is for ${pkg}, expected ${packageName}`);
    }
    const version = str('version');
    requireSemver(version, `${where} version`);
    return {
      id,
      packageName: pkg,
      version,
      tag: str('tag'),
      status: str('status'),
      shasum: optStr('shasum'),
      createdAt: optStr('createdAt'),
    };
  });
}

/** Status value of an approvable stage, as printed by npm 11.20.0 (`status: staged`). */
export const STAGE_STATUS_STAGED = 'staged';

// ---- approval planning -----------------------------------------------------

/**
 * Stages that can never be approved without moving their tag backwards:
 * their version is <= the tag's current value, or (given a target being
 * approved) <= the target's version on the same tag.
 * @param {StageItem[]} stages
 * @returns {StageItem[]}
 */
export function findSupersededStages(stages, distTags, target = null) {
  return stages.filter((s) => {
    if (s.status !== STAGE_STATUS_STAGED) return false;
    if (target && s.id === target.id) return false;
    const current = Object.prototype.hasOwnProperty.call(distTags, s.tag) ? distTags[s.tag] : null;
    if (current !== null && compareSemver(s.version, current) <= 0) return true;
    return Boolean(target && s.tag === target.tag && compareSemver(s.version, target.version) <= 0);
  });
}

/**
 * @typedef {{ kind: 'approve', stageId: string }
 *   | { kind: 'dist-tag-add', spec: string, tag: string }} ApprovalStep
 * @typedef {{ ok: true, target: StageItem, steps: ApprovalStep[], expectedDistTags: Record<string,string>,
 *             superseded: StageItem[], warnings: string[] }
 *   | { ok: false, reasons: string[], remedies: string[], superseded: StageItem[] }} ApprovalPlan
 */

/**
 * Decide whether approving `version` is safe and what exactly to run.
 *
 * Refuses when the target's staged tag would move backwards (target <= the
 * tag's current value) or when a higher version is staged on the same tag,
 * unless `as` asks for the version to end up on a different dist-tag. Because
 * `npm stage approve` has no `--tag`, `as` is implemented as approve, then
 * `npm dist-tag add <pkg>@<version> <as>`, then restoring the staged tag to
 * its previous version. Between those commands the staged tag briefly points
 * at the target; the plan says so in `warnings`.
 * @returns {ApprovalPlan}
 */
export function planApproval({ packageName, version, stageId = null, stages, distTags, as = null }) {
  requireSemver(version, 'requested version');
  if (as !== null) assertValidDistTagName(as);
  const staged = stages.filter((s) => s.status === STAGE_STATUS_STAGED);
  const matches = staged.filter((s) => s.version === version && (stageId === null || s.id === stageId));
  const fail = (reasons, remedies = []) => ({
    ok: false,
    reasons,
    remedies,
    superseded: findSupersededStages(stages, distTags),
  });

  if (matches.length === 0) {
    const known = staged.map((s) => `${s.version} (${s.id}, tag ${s.tag})`).join(', ') || 'none';
    return fail([`no staged item for ${packageName}@${version}${stageId ? ` with id ${stageId}` : ''}; staged: ${known}`]);
  }
  if (matches.length > 1) {
    return fail(
      [`${matches.length} staged items for ${packageName}@${version}: ${matches.map((s) => s.id).join(', ')}`],
      [`pick one with --id <stage-id>, then reject the others with \`npm stage reject <stage-id>\``],
    );
  }
  const target = matches[0];
  const tag = target.tag;
  const previous = Object.prototype.hasOwnProperty.call(distTags, tag) ? distTags[tag] : null;

  const reasons = [];
  if (previous !== null && compareSemver(target.version, previous) <= 0) {
    reasons.push(
      `${packageName}@${target.version} is staged with dist-tag "${tag}", which is already ${previous}; approving it would move "${tag}" ${compareSemver(target.version, previous) === 0 ? 'onto an already-published version' : 'backwards'}`,
    );
  }
  const higher = staged
    .filter((s) => s.id !== target.id && s.tag === tag && compareSemver(s.version, target.version) > 0)
    .sort((a, b) => compareSemver(b.version, a.version));
  if (higher.length > 0) {
    reasons.push(
      `a higher version is staged on "${tag}": ${higher.map((s) => `${s.version} (${s.id})`).join(', ')}`,
    );
  }

  if (as === null) {
    if (reasons.length > 0) {
      const remedies = [];
      if (higher.length > 0) remedies.push(`approve the highest stage instead: node scripts/release-approve.mjs ${higher[0].version}`);
      remedies.push(`reject this stage: npm stage reject ${target.id}`);
      remedies.push(`or publish it without keeping "${tag}": node scripts/release-approve.mjs ${target.version} --id ${target.id} --as <dist-tag>`);
      return fail(reasons, remedies);
    }
    return {
      ok: true,
      target,
      steps: [{ kind: 'approve', stageId: target.id }],
      expectedDistTags: { [tag]: target.version },
      superseded: findSupersededStages(stages, distTags, target),
      warnings: [],
    };
  }

  if (as === tag) {
    return fail([`--as ${as} is the tag the stage already carries; omit --as`]);
  }
  if (previous === null) {
    return fail([
      `--as cannot restore "${tag}" afterwards because "${tag}" has no current version; approve the highest stage first`,
    ]);
  }
  const asPrevious = Object.prototype.hasOwnProperty.call(distTags, as) ? distTags[as] : null;
  const warnings = [
    `between \`npm stage approve\` and the dist-tag restore, "${tag}" briefly points at ${target.version}`,
  ];
  if (asPrevious !== null && compareSemver(target.version, asPrevious) <= 0) {
    warnings.push(`"${as}" moves from ${asPrevious} down to ${target.version}`);
  }
  return {
    ok: true,
    target,
    steps: [
      { kind: 'approve', stageId: target.id },
      { kind: 'dist-tag-add', spec: `${packageName}@${target.version}`, tag: as },
      { kind: 'dist-tag-add', spec: `${packageName}@${previous}`, tag },
    ],
    expectedDistTags: { [as]: target.version, [tag]: previous },
    superseded: findSupersededStages(stages, distTags, target),
    warnings,
  };
}

/** Exact shell command for a plan step. */
export function renderStepCommand(step) {
  if (step.kind === 'approve') return `npm stage approve ${step.stageId}`;
  return `npm dist-tag add ${step.spec} ${step.tag}`;
}

/**
 * Compare the registry's dist-tags with what the plan intended.
 * @returns {{ ok: boolean, mismatches: { tag: string, expected: string, actual: string | null }[], remediation: string[] }}
 */
export function verifyDistTags({ packageName, expected, actual }) {
  const mismatches = [];
  for (const [tag, version] of Object.entries(expected)) {
    const got = Object.prototype.hasOwnProperty.call(actual, tag) ? actual[tag] : null;
    if (got !== version) mismatches.push({ tag, expected: version, actual: got });
  }
  return {
    ok: mismatches.length === 0,
    mismatches,
    remediation: mismatches.map((m) => `npm dist-tag add ${packageName}@${m.expected} ${m.tag}`),
  };
}
