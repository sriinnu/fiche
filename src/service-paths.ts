/**
 * launchd service path stability and `fiche service status` assessment.
 *
 * Why this exists: `process.execPath` and the realpath'd main module point at
 * versioned Homebrew kegs (`/opt/homebrew/Cellar/node/26.13.1_2/bin/node`,
 * `/opt/homebrew/Cellar/fiche/<ver>/libexec/...`). `brew upgrade` followed by
 * Homebrew's automatic cleanup deletes the old keg, so a LaunchAgent plist
 * that pins those paths cannot spawn the daemon any more. Homebrew's stable
 * alias for a keg is `<prefix>/opt/<formula>`, a symlink that `brew upgrade`
 * re-points to the new keg.
 *
 * Everything here is pure: filesystem access goes through an injected
 * {@link PathProbe}, so tests never touch launchd, Homebrew or the real FS.
 */

/** Homebrew prefixes: Apple silicon default first, then the Intel default. */
export const DEFAULT_HOMEBREW_PREFIXES: readonly string[] = ['/opt/homebrew', '/usr/local'];

/** Injected filesystem view. `realpath` mirrors `fs.realpathSync` but returns
 *  `null` instead of throwing when the path (or any link in it) doesn't resolve. */
export interface PathProbe {
  realpath(p: string): string | null;
}

export interface HomebrewCellarPath {
  prefix: string;
  formula: string;
  version: string;
  /** Path below the keg root, e.g. `bin/node`. Never empty. */
  rest: string;
  /** The stable alias `<prefix>/opt/<formula>/<rest>`. */
  optPath: string;
}

function isPlainSegment(segment: string | undefined): segment is string {
  return typeof segment === 'string' && segment !== '' && segment !== '.' && segment !== '..';
}

/**
 * Split `<prefix>/Cellar/<formula>/<version>/<rest>` into its parts. Returns
 * `null` for anything else, including the keg root itself (empty `rest`) and
 * paths with `.`/`..`/empty segments, which we refuse to reason about.
 */
export function parseHomebrewCellarPath(
  p: string,
  prefixes: readonly string[] = DEFAULT_HOMEBREW_PREFIXES,
): HomebrewCellarPath | null {
  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.replace(/\/+$/, '');
    const cellar = `${prefix}/Cellar/`;
    if (!p.startsWith(cellar)) continue;
    const segments = p.slice(cellar.length).split('/');
    const [formula, version, ...restSegments] = segments;
    if (!isPlainSegment(formula) || !isPlainSegment(version)) return null;
    if (restSegments.length === 0 || !restSegments.every(isPlainSegment)) return null;
    const rest = restSegments.join('/');
    return { prefix, formula, version, rest, optPath: `${prefix}/opt/${formula}/${rest}` };
  }
  return null;
}

export type VersionManager = 'nvm' | 'fnm' | 'volta' | 'asdf' | 'mise';

/** Per-version install roots of common Node version managers, relative to $HOME.
 *  None of them has a stable per-install alias we could map to safely. */
const VERSION_MANAGER_ROOTS: ReadonlyArray<{ manager: VersionManager; rel: string }> = [
  { manager: 'nvm', rel: '.nvm/versions/node/' },
  { manager: 'fnm', rel: '.fnm/node-versions/' },
  { manager: 'fnm', rel: '.local/share/fnm/node-versions/' },
  { manager: 'fnm', rel: 'Library/Application Support/fnm/node-versions/' },
  { manager: 'volta', rel: '.volta/tools/image/node/' },
  { manager: 'asdf', rel: '.asdf/installs/nodejs/' },
  { manager: 'mise', rel: '.local/share/mise/installs/node/' },
];

/** Which version manager owns `p`, or `null`. Only the default roots are known;
 *  a custom `NVM_DIR` etc. is not detected. */
export function detectVersionManagerPath(p: string, home: string): VersionManager | null {
  const base = home.replace(/\/+$/, '');
  for (const { manager, rel } of VERSION_MANAGER_ROOTS) {
    if (p.startsWith(`${base}/${rel}`)) return manager;
  }
  return null;
}

export type StablePathReason =
  /** Cellar path rewritten to its `opt/` alias; both resolve to the same file. */
  | 'mapped-to-opt'
  /** Neither a Homebrew Cellar path nor a known version-manager path. Kept. */
  | 'not-versioned'
  /** Cellar path, but the Cellar path itself doesn't resolve. Kept. */
  | 'source-missing'
  /** Cellar path, but `<prefix>/opt/<formula>/<rest>` doesn't resolve. Kept. */
  | 'opt-missing'
  /** Cellar path, but the `opt/` alias resolves to a different file (another
   *  keg is linked). Mapping would silently change the program. Kept. */
  | 'opt-mismatch'
  /** Pinned to a version-manager install dir; no stable alias exists. Kept. */
  | 'version-manager';

export interface StablePathDecision {
  original: string;
  /** The path to write into the plist. Equals `original` unless `mapped`. */
  path: string;
  mapped: boolean;
  reason: StablePathReason;
  detail: string;
}

export interface StablePathOptions {
  home: string;
  prefixes?: readonly string[];
}

/**
 * Choose the path to pin in the LaunchAgent plist for `original`.
 *
 * A Cellar path maps to its `opt/` alias only when both resolve to the exact
 * same file, so the plist runs the same binary today and follows `brew
 * upgrade` tomorrow. In every other case the original path is kept and
 * `reason`/`detail` say why.
 */
export function resolveStableServicePath(
  original: string,
  probe: PathProbe,
  opts: StablePathOptions,
): StablePathDecision {
  const keep = (reason: StablePathReason, detail: string): StablePathDecision => ({
    original,
    path: original,
    mapped: false,
    reason,
    detail,
  });

  const cellar = parseHomebrewCellarPath(original, opts.prefixes ?? DEFAULT_HOMEBREW_PREFIXES);
  if (cellar) {
    const sourceReal = probe.realpath(original);
    if (sourceReal === null) {
      return keep('source-missing', `${original} does not exist`);
    }
    const optReal = probe.realpath(cellar.optPath);
    if (optReal === null) {
      return keep('opt-missing', `Homebrew alias ${cellar.optPath} does not exist`);
    }
    if (optReal !== sourceReal) {
      return keep(
        'opt-mismatch',
        `Homebrew alias ${cellar.optPath} resolves to ${optReal}, not ${sourceReal}`,
      );
    }
    return {
      original,
      path: cellar.optPath,
      mapped: true,
      reason: 'mapped-to-opt',
      detail: `${cellar.formula} ${cellar.version} via stable Homebrew alias ${cellar.optPath}`,
    };
  }

  const manager = detectVersionManagerPath(original, opts.home);
  if (manager) {
    return keep(
      'version-manager',
      `${original} belongs to ${manager}; removing that version breaks the LaunchAgent`,
    );
  }
  return keep('not-versioned', 'not a versioned install path');
}

// ---- plist ProgramArguments ------------------------------------------------

export type PlistProgramArguments =
  | { ok: true; programArguments: string[] }
  | { ok: false; error: string };

/**
 * Parse `plutil -extract ProgramArguments json -o - <plist>` stdout. Strict:
 * anything other than a non-empty JSON array of non-empty strings is an error.
 */
export function parsePlutilProgramArgumentsJson(stdout: string): PlistProgramArguments {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    return { ok: false, error: `ProgramArguments is not valid JSON: ${(err as Error).message}` };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: 'ProgramArguments is not a non-empty array' };
  }
  if (!parsed.every((v): v is string => typeof v === 'string' && v.length > 0)) {
    return { ok: false, error: 'ProgramArguments contains a non-string or empty entry' };
  }
  return { ok: true, programArguments: parsed };
}

// ---- service status assessment ---------------------------------------------

export const SERVICE_INSTALL_COMMAND = 'fiche service install';
export const SERVICE_RESTART_COMMAND = 'fiche service restart';

export type ServiceIssueCode =
  | 'plist_unreadable'
  | 'plist_path_missing'
  | 'plist_path_versioned'
  | 'daemon_version_mismatch';

export interface ServiceIssue {
  code: ServiceIssueCode;
  severity: 'error' | 'warning';
  message: string;
  /** Exact command that fixes it, or `null` when no single command does. */
  remedy: string | null;
  /** The plist path argument concerned, when the issue is about one. */
  path?: string;
}

export interface ProgramPathCheck {
  /** Index in ProgramArguments. */
  index: number;
  path: string;
  exists: boolean;
  stability: StablePathDecision;
}

export interface ServiceStatusInput {
  plistInstalled: boolean;
  /** ProgramArguments read from the installed plist; ignored when not installed. */
  plist: PlistProgramArguments | null;
  probe: PathProbe;
  home: string;
  prefixes?: readonly string[];
  cliVersion: string;
  /** `/api/health` version. `null` when the daemon is unreachable or omits it. */
  daemonVersion: string | null;
  /** Entry script this CLI would install (already stabilised). Used to pick
   *  `restart` (same install) vs `install` (plist runs another install). */
  currentEntryPath: string;
}

export interface ServiceStatusAssessment {
  program_arguments: string[] | null;
  program_paths: ProgramPathCheck[];
  cli_version: string;
  daemon_version: string | null;
  /** `null` when the daemon version is unknown (daemon down or too old). */
  version_mismatch: boolean | null;
  issues: ServiceIssue[];
}

function sameFile(probe: PathProbe, a: string, b: string): boolean {
  if (a === b) return true;
  const ra = probe.realpath(a);
  return ra !== null && ra === probe.realpath(b);
}

/**
 * Check that every absolute path in the installed plist's ProgramArguments
 * exists and is not pinned to a versioned install, and compare the running
 * daemon's version with this CLI's.
 */
export function assessServiceStatus(input: ServiceStatusInput): ServiceStatusAssessment {
  const issues: ServiceIssue[] = [];
  const pathOpts: StablePathOptions = { home: input.home, prefixes: input.prefixes };
  let programArguments: string[] | null = null;
  const programPaths: ProgramPathCheck[] = [];

  if (input.plistInstalled) {
    if (!input.plist || !input.plist.ok) {
      issues.push({
        code: 'plist_unreadable',
        severity: 'error',
        message: `cannot read ProgramArguments from the LaunchAgent plist: ${input.plist?.error ?? 'no reader result'}`,
        remedy: SERVICE_INSTALL_COMMAND,
      });
    } else {
      programArguments = input.plist.programArguments;
      programArguments.forEach((arg, index) => {
        if (!arg.startsWith('/')) return;
        const exists = input.probe.realpath(arg) !== null;
        const stability = resolveStableServicePath(arg, input.probe, pathOpts);
        programPaths.push({ index, path: arg, exists, stability });
        if (!exists) {
          issues.push({
            code: 'plist_path_missing',
            severity: 'error',
            message: `LaunchAgent program path does not exist: ${arg} (launchd cannot start the daemon)`,
            remedy: SERVICE_INSTALL_COMMAND,
            path: arg,
          });
          return;
        }
        switch (stability.reason) {
          case 'mapped-to-opt':
            issues.push({
              code: 'plist_path_versioned',
              severity: 'warning',
              message: `LaunchAgent pins a versioned Homebrew path ${arg}; it breaks after \`brew upgrade\` cleanup. Stable alias: ${stability.path}`,
              remedy: SERVICE_INSTALL_COMMAND,
              path: arg,
            });
            break;
          case 'opt-mismatch':
            issues.push({
              code: 'plist_path_versioned',
              severity: 'warning',
              message: `LaunchAgent pins an outdated Homebrew keg: ${stability.detail}`,
              remedy: SERVICE_INSTALL_COMMAND,
              path: arg,
            });
            break;
          case 'opt-missing':
            issues.push({
              code: 'plist_path_versioned',
              severity: 'warning',
              message: `LaunchAgent pins a versioned Homebrew path ${arg} and ${stability.detail}`,
              remedy: null,
              path: arg,
            });
            break;
          case 'version-manager':
            issues.push({
              code: 'plist_path_versioned',
              severity: 'warning',
              message: `LaunchAgent pins a version-manager path: ${stability.detail}`,
              remedy: `put a Homebrew or system node first on PATH, then run \`${SERVICE_INSTALL_COMMAND}\``,
              path: arg,
            });
            break;
          case 'not-versioned':
          case 'source-missing':
            break;
        }
      });
    }
  }

  const versionMismatch = input.daemonVersion === null ? null : input.daemonVersion !== input.cliVersion;
  if (versionMismatch) {
    const plistEntry = programArguments ? programArguments[programArguments.length - 1] : undefined;
    const sameInstall = plistEntry !== undefined && sameFile(input.probe, plistEntry, input.currentEntryPath);
    issues.push({
      code: 'daemon_version_mismatch',
      severity: 'warning',
      message: sameInstall
        ? `daemon is outdated: running ${input.daemonVersion}, this CLI is ${input.cliVersion}`
        : `daemon runs ${input.daemonVersion}${plistEntry ? ` from ${plistEntry}` : ''}, this CLI is ${input.cliVersion} (${input.currentEntryPath})`,
      remedy: sameInstall ? SERVICE_RESTART_COMMAND : SERVICE_INSTALL_COMMAND,
    });
  }

  return {
    program_arguments: programArguments,
    program_paths: programPaths,
    cli_version: input.cliVersion,
    daemon_version: input.daemonVersion,
    version_mismatch: versionMismatch,
    issues,
  };
}

/** Human-readable lines for each issue, indented under the status headline. */
export function renderServiceIssueLines(issues: readonly ServiceIssue[]): string[] {
  return issues.map((issue) => {
    const tag = issue.severity === 'error' ? '[error]' : '[warn]';
    const fix = issue.remedy ? ` -> fix: ${issue.remedy}` : '';
    return `  ${tag} ${issue.message}${fix}`;
  });
}

/** Human-readable install notes for path decisions that need attention. */
export function renderStablePathNotes(decisions: readonly StablePathDecision[]): string[] {
  const lines: string[] = [];
  for (const d of decisions) {
    if (d.reason === 'mapped-to-opt') {
      lines.push(`  [info] ${d.original} -> ${d.path} (${d.detail})`);
    } else if (d.reason !== 'not-versioned') {
      lines.push(`  [warn] kept versioned path ${d.original}: ${d.detail}`);
    }
  }
  return lines;
}

export interface ProviderDetectionPlan<T extends string = string> {
  readonly nextEnabled: readonly T[];
  readonly additiveSet: readonly T[];
  readonly exactSet: readonly T[];
  readonly added: readonly T[];
  readonly kept: readonly T[];
  readonly removed: readonly T[];
}

/** Compute the additive (default) or exact replacement provider set and its diff. */
export function planDetectedProviders<T extends string>(args: {
  readonly currentEnabled: readonly T[];
  readonly detectedIds: readonly T[];
  readonly thirdPartyEnabled: readonly T[];
  readonly exact: boolean;
}): ProviderDetectionPlan<T> {
  const currentSet = new Set(args.currentEnabled);
  const exactSet = [...new Set([...args.detectedIds, ...args.thirdPartyEnabled])];
  const additiveSet = [...new Set([...args.currentEnabled, ...args.detectedIds])];
  const nextEnabled = args.exact ? exactSet : additiveSet;
  const nextSet = new Set(nextEnabled);
  const added = nextEnabled.filter((id) => !currentSet.has(id));
  const removed = args.exact ? args.currentEnabled.filter((id) => !nextSet.has(id)) : [];
  const kept = args.currentEnabled.filter((id) => nextSet.has(id));
  return { nextEnabled, additiveSet, exactSet, added, kept, removed };
}
