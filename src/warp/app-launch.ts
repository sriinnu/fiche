/**
 * Resolve macOS `.app` bundles for `fiche warp --app` and generate POSIX shell
 * helpers (`fiche shell-init`) so both CLIs and GUI provider apps route cleanly
 * through the local Fiche proxy.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  CLI_AGENT_CATALOG,
  DESKTOP_AGENT_CATALOG,
  matchDesktopAgentSpec,
  type CliAgentSpec,
  type DesktopAgentSpec,
  type DesktopAppFramework,
} from '../core/agent-catalog.js';

export interface ResolvedMacApp {
  readonly appPath: string;
  readonly executablePath: string;
  readonly appName: string;
  readonly bundleId?: string;
  readonly framework?: DesktopAppFramework;
  readonly isElectron: boolean;
  readonly proxyFlagSupported?: boolean;
}

const DEFAULT_APP_SEARCH_DIRS = ['/Applications', join(homedir(), 'Applications')] as const;

function sanitizeExecutableName(raw: string): string | null {
  const exe = raw.trim();
  if (!exe || exe === '.' || exe === '..' || exe.includes('/') || exe.includes('\\') || exe.includes('\0')) {
    return null;
  }
  return exe;
}

/** Parse a string Info.plist key from XML Info.plist without requiring macOS `plutil`. */
export function parseXmlPlistStringKey(infoPlistPath: string, keyName: string): string | null {
  let xml: string;
  try {
    xml = readFileSync(infoPlistPath, 'utf8');
  } catch {
    return null;
  }
  if (xml.startsWith('bplist')) return null;
  const escaped = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<key>\\s*${escaped}\\s*</key>\\s*<string>([^<]+)</string>`, 'i').exec(xml);
  if (!match?.[1]) return null;
  return match[1]
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
    .trim();
}

/** Parse CFBundleExecutable from an XML Info.plist without requiring macOS `plutil`. */
export function parseXmlBundleExecutable(infoPlistPath: string): string | null {
  const val = parseXmlPlistStringKey(infoPlistPath, 'CFBundleExecutable');
  return val ? sanitizeExecutableName(val) : null;
}

function readBundlePlistString(infoPlistPath: string, keyName: string): string | null {
  const pl = spawnSync('plutil', ['-extract', keyName, 'raw', '-o', '-', '--', resolve(infoPlistPath)], {
    encoding: 'utf8',
  });
  if (pl.status === 0) {
    const val = (pl.stdout ?? '').trim();
    if (val) return val;
  }
  return parseXmlPlistStringKey(infoPlistPath, keyName);
}

function readBundleExecutable(infoPlistPath: string): string | null {
  const exe = readBundlePlistString(infoPlistPath, 'CFBundleExecutable');
  return exe ? sanitizeExecutableName(exe) : null;
}

function findAppBundlePath(spec: string, searchDirs: readonly string[]): string | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;

  const direct = trimmed.endsWith('.app') ? trimmed : `${trimmed}.app`;
  if (trimmed.includes('/') || trimmed.startsWith('~')) {
    const expanded = trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : trimmed;
    const candidate = expanded.endsWith('.app') ? expanded : `${expanded}.app`;
    return existsSync(join(candidate, 'Contents/Info.plist')) ? candidate : null;
  }

  const targetLower = direct.toLowerCase();
  const bareLower = trimmed.toLowerCase();

  for (const dir of searchDirs) {
    try {
      const entries = readdirSync(dir);
      const matched = entries.find((entry) => {
        if (!entry.toLowerCase().endsWith('.app')) return false;
        const lower = entry.toLowerCase();
        return lower === targetLower || lower.slice(0, -4) === bareLower;
      });
      if (matched) {
        const resolved = join(dir, matched);
        if (existsSync(join(resolved, 'Contents/Info.plist'))) return resolved;
      }
    } catch {
      const exact = join(dir, direct);
      if (existsSync(join(exact, 'Contents/Info.plist'))) return exact;
    }
  }
  return null;
}

/** Resolve an installed macOS `.app` bundle by app name or `.app` path. */
export function resolveMacAppBundle(
  spec: string,
  searchDirs: readonly string[] = DEFAULT_APP_SEARCH_DIRS,
): ResolvedMacApp | null {
  const appPath = findAppBundlePath(spec, searchDirs);
  if (!appPath) return null;

  const infoPlistPath = join(appPath, 'Contents/Info.plist');
  const exeName = readBundleExecutable(infoPlistPath);
  if (!exeName) return null;

  const executablePath = join(appPath, 'Contents/MacOS', exeName);
  if (!existsSync(executablePath)) return null;

  const bundleId = readBundlePlistString(infoPlistPath, 'CFBundleIdentifier') ?? undefined;
  const hasCodexFramework = existsSync(join(appPath, 'Contents/Frameworks/Codex Framework.framework'));
  const hasElectronResources =
    existsSync(join(appPath, 'Contents/Frameworks/Electron Framework.framework')) ||
    existsSync(join(appPath, 'Contents/Resources/app.asar')) ||
    existsSync(join(appPath, 'Contents/Resources/app.asar.unpacked')) ||
    hasCodexFramework;
  const matchedSpec = matchDesktopAgentSpec(appPath) ?? (bundleId ? matchDesktopAgentSpec(bundleId) : undefined);
  const framework: DesktopAppFramework =
    hasCodexFramework
      ? 'codex'
      : matchedSpec?.framework === 'tauri' || matchedSpec?.framework === 'native'
        ? matchedSpec.framework
        : hasElectronResources
          ? (matchedSpec?.framework === 'codex' ? 'codex' : 'electron')
          : 'native';
  const isElectron = framework === 'electron' || framework === 'codex';
  const proxyFlagSupported = isElectron && (matchedSpec?.proxyFlagSupported ?? true);
  const appName = basename(appPath).replace(/\.app$/i, '');

  return { appPath, executablePath, appName, bundleId, framework, isElectron, proxyFlagSupported };
}

/** Build argv to launch a resolved macOS desktop app behind `fiche warp`. */
export function buildWarpAppArgs(
  app: ResolvedMacApp,
  proxyUrl: string,
  extraArgs: readonly string[] = [],
  opts?: { spkiPins?: readonly string[]; proxyBypassList?: string },
): string[] {
  const useProxyFlag = app.proxyFlagSupported ?? app.isElectron;
  if (useProxyFlag) {
    const args = [app.executablePath, `--proxy-server=${proxyUrl}`];
    if (opts?.proxyBypassList) {
      args.push(`--proxy-bypass-list=${opts.proxyBypassList}`);
    }
    if (opts?.spkiPins && opts.spkiPins.length > 0) {
      args.push(`--ignore-certificate-errors-spki-list=${opts.spkiPins.join(',')}`);
    }
    args.push(...extraArgs);
    return args;
  }
  return [app.executablePath, ...extraArgs];
}

export type AppControlExecFn = (
  cmd: string,
  args: readonly string[],
) => { status: number | null; stdout: string; stderr: string };

const defaultAppControlExec: AppControlExecFn = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

export function findRunningMacAppPids(
  app: Pick<ResolvedMacApp, 'appPath'>,
  execImpl: AppControlExecFn = defaultAppControlExec,
): number[] {
  const matchPrefix = `${app.appPath}/Contents/MacOS/`;
  const res = execImpl('pgrep', ['-f', matchPrefix]);
  if (res.status !== 0 && !res.stdout.trim()) return [];
  const pids: number[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^\d+$/.test(trimmed)) continue;
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
      pids.push(pid);
    }
  }
  return pids;
}

export async function quitMacAppGracefully(
  app: Pick<ResolvedMacApp, 'appPath' | 'appName' | 'bundleId'>,
  opts: {
    readonly timeoutMs?: number;
    readonly pollMs?: number;
    readonly execImpl?: AppControlExecFn;
    readonly sleepImpl?: (ms: number) => Promise<void>;
  } = {},
): Promise<{ ok: boolean; exitedPids: number[]; remainingPids: number[] }> {
  const exec = opts.execImpl ?? defaultAppControlExec;
  const initialPids = findRunningMacAppPids(app, exec);
  if (initialPids.length === 0) {
    return { ok: true, exitedPids: [], remainingPids: [] };
  }

  const safeTarget = (app.bundleId ?? app.appName).replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const script = app.bundleId
    ? `tell application id "${safeTarget}" to quit`
    : `tell application "${safeTarget}" to quit`;
  exec('osascript', ['-e', script]);

  const timeoutMs = Math.max(0, opts.timeoutMs ?? 4_000);
  const pollMs = Math.max(20, opts.pollMs ?? 200);
  const sleep = opts.sleepImpl ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + timeoutMs;

  let remaining = findRunningMacAppPids(app, exec);
  while (remaining.length > 0 && Date.now() < deadline) {
    await sleep(pollMs);
    remaining = findRunningMacAppPids(app, exec);
  }
  const remainingSet = new Set(remaining);
  const exitedPids = initialPids.filter((pid) => !remainingSet.has(pid));
  return {
    ok: remaining.length === 0,
    exitedPids,
    remainingPids: remaining,
  };
}

export interface DiscoveredCatalogDesktopAgent extends DesktopAgentSpec {
  readonly installed: boolean;
  readonly bundlePath: string | null;
  readonly bundleId: string | null;
}

export interface DiscoveredCatalogCliAgent extends CliAgentSpec {
  readonly installed: boolean;
  readonly binaryPath: string | null;
}

export function discoverInstalledDesktopAgents(
  searchDirs: readonly string[] = DEFAULT_APP_SEARCH_DIRS,
): DiscoveredCatalogDesktopAgent[] {
  return DESKTOP_AGENT_CATALOG.map((spec) => {
    let resolved: ResolvedMacApp | null = null;
    for (const alias of spec.bundleAliases) {
      resolved = resolveMacAppBundle(alias, searchDirs);
      if (resolved) break;
    }
    return {
      ...spec,
      ...(resolved?.framework ? { framework: resolved.framework } : {}),
      installed: Boolean(resolved),
      bundlePath: resolved?.appPath ?? null,
      bundleId: resolved?.bundleId ?? spec.bundleIds[0] ?? null,
    };
  });
}

export function discoverInstalledCliAgents(
  pathEnv: string = process.env.PATH ?? '',
  extraDirs: readonly string[] = [
    join(homedir(), '.local/bin'),
    join(homedir(), '.kimi-code/bin'),
    join(homedir(), '.opencode/bin'),
    join(homedir(), '.antigravity/antigravity/bin'),
    join(homedir(), '.volta/bin'),
    join(homedir(), '.local/share/mise/shims'),
    join(homedir(), '.bun/bin'),
    join(homedir(), '.cargo/bin'),
    join(homedir(), '.npm-global/bin'),
    join(homedir(), '.pnpm-global/bin'),
    join(homedir(), 'Library/pnpm'),
    join(homedir(), 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ],
): DiscoveredCatalogCliAgent[] {
  const dirs = [...new Set([...pathEnv.split(':'), ...extraDirs].filter((d) => d.length > 0))];
  const isExe = (p: string): boolean => {
    try {
      const st = statSync(p);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  };
  return CLI_AGENT_CATALOG.map((spec) => {
    let binaryPath: string | null = null;
    for (const dir of dirs) {
      const candidate = join(dir, spec.command);
      if (isExe(candidate)) {
        binaryPath = candidate;
        break;
      }
    }
    return {
      ...spec,
      installed: binaryPath !== null,
      binaryPath,
    };
  });
}

const CLI_WRAPPERS = CLI_AGENT_CATALOG.map((c) => c.command);

/** Render POSIX zsh/bash shell helpers (or transparent wrappers when `--wrap` is set). */
export function renderShellInitScript(opts: { wrap?: boolean; ficheBin?: string; port?: number } = {}): string {
  if (opts.port !== undefined) {
    if (!Number.isSafeInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
      throw new RangeError(`invalid shell-init port: ${String(opts.port)}`);
    }
  }
  const bin = opts.ficheBin?.trim() || 'fiche';
  const safeBin = `'${bin.replaceAll("'", `'\\''`)}'`;
  const lines: string[] = [
    '# Added by `fiche shell-init` — route coding agent CLIs & macOS apps via local Fiche proxy.',
    `export FICHE_BIN=${safeBin}`,
    ...(opts.port !== undefined ? [`export FICHE_PORT=${opts.port}`] : []),
    'fiche-app() { if [ "$#" -eq 0 ]; then "$FICHE_BIN" warp --app; else local app="$1"; shift; "$FICHE_BIN" warp --app "$app" -- "$@"; fi; }',
    'fclaude() { "$FICHE_BIN" warp -- claude "$@"; }',
    'fcodex() { "$FICHE_BIN" warp -- codex "$@"; }',
    'fribhu() { "$FICHE_BIN" warp -- ribhu "$@"; }',
    'fkimi() { "$FICHE_BIN" warp -- kimi "$@"; }',
    'fagy() { "$FICHE_BIN" warp -- agy "$@"; }',
    'fgemini() { "$FICHE_BIN" warp -- gemini "$@"; }',
    'fopencode() { "$FICHE_BIN" warp -- opencode "$@"; }',
    'fcursor() { "$FICHE_BIN" warp -- cursor-agent "$@"; }',
    'famp() { "$FICHE_BIN" warp -- amp "$@"; }',
    'fpi() { "$FICHE_BIN" warp -- pi "$@"; }',
    'faider() { "$FICHE_BIN" warp -- aider "$@"; }',
  ];

  if (opts.wrap) {
    lines.push('');
    lines.push('# Transparent CLI wrappers (set FICHE_BYPASS=1 to skip proxy for one invocation)');
    for (const cli of CLI_WRAPPERS) {
      if (cli === 'codex') {
        lines.push(
          'function codex { if [ "${FICHE_BYPASS:-0}" = "1" ]; then command codex "$@"; elif [ "${FICHE_WARP_ACTIVE:-0}" = "1" ] || ! command -v "$FICHE_BIN" >/dev/null 2>&1; then case "${FICHE_CODEX_KEEP_DAEMON:-}" in 1|true|TRUE|yes|YES|on|ON) command codex "$@"; return ;; esac; case "${1:-}" in app-server|remote-control|completion|update|help|--help|-h|--version|-V) command codex "$@"; return ;; esac; local _arg _has_daemon=0; for _arg in "$@"; do case "$_arg" in *daemon_auto_start*) _has_daemon=1; break ;; esac; done; if [ "$_has_daemon" -eq 1 ]; then command codex "$@"; else command codex -c features.daemon_auto_start=false "$@"; fi; else "$FICHE_BIN" warp -- codex "$@"; fi; }',
        );
      } else {
        lines.push(
          `function ${cli} { if [ "\${FICHE_BYPASS:-0}" = "1" ] || [ "\${FICHE_WARP_ACTIVE:-0}" = "1" ] || ! command -v "$FICHE_BIN" >/dev/null 2>&1; then command ${cli} "$@"; else "$FICHE_BIN" warp -- ${cli} "$@"; fi; }`,
        );
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
