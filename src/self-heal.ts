/**
 * Shadow-verified autonomous self-healing & upgrade supervisor for Fiche.
 *
 * Guarantees before touching the live LaunchAgent daemon or `/Applications/FicheBar.app`:
 *  1. Install-origin aware: only `homebrew` installs auto-upgrade from remote
 *     releases (`sriinnu/tap/fiche` + `sriinnu/tap/fichebar`); `local-dev`
 *     checkouts only self-heal against their local built workspace artifacts.
 *  2. Monotonic SemVer: strictly forward (`candidate > current`), stable `latest`
 *     by default (`next` opt-in), never downgrades or jumps channels unexpectedly.
 *  3. Shadow blue/green pre-flight: spawns the candidate `fiche` on `PORT=0`
 *     with isolated temp state + local mock upstream, verifies `/api/health`,
 *     `/proxy-stats`, AND a real optical/hygiene `POST /v1/messages` transform
 *     before live `:47821` is ever restarted.
 *  4. Quarantine & 60s soak rollback ledger: failed candidates are quarantined in
 *     `~/.fiche/self-heal-state.json`; post-cutover health loss triggers plist
 *     rollback + quarantine so Fiche never crash-loops on a bad release.
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PathProbe, ServiceIssue } from './service-paths.js';

export type SelfHealChannel = 'stable' | 'next';
export type InstallOrigin = 'homebrew' | 'npm-global' | 'local-dev';
export type SelfHealAction =
  | 'disabled'
  | 'soak_passed'
  | 'soak_pending'
  | 'rollback_required'
  | 'defer_busy'
  | 'quarantined'
  | 'local_heal'
  | 'remote_upgrade'
  | 'up_to_date';

export const DEFAULT_SOAK_MS = 60_000;
export const SELF_HEAL_BUSY_ESCALATE_TIMEOUTS = 3;
export const SELF_HEAL_BUSY_ESCALATE_WINDOW_MS = 60_000;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const MAX_QUARANTINED_ENTRIES = 16;

export interface ParsedSemver {
  readonly raw: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v(?=\d)/, '');
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return null;
  const prerelease = m[4]
    ? m[4].split('.').map((seg) => (/^(0|[1-9]\d*)$/.test(seg) ? Number(seg) : seg))
    : [];
  return {
    raw: trimmed,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai < bi ? -1 : 1;
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isUpgradeCandidate(
  candidate: string | null | undefined,
  current: string | null | undefined,
  channel: SelfHealChannel = 'stable',
): boolean {
  const pc = parseSemver(candidate);
  const pcur = parseSemver(current);
  if (!pc || !pcur) return false;
  if (channel === 'stable' && pc.prerelease.length > 0) return false;
  return compareSemver(pc.raw, pcur.raw) > 0;
}

export function detectInstallOrigin(entryPath: string, probe: PathProbe): InstallOrigin {
  const resolved = probe.realpath(entryPath);
  const candidates = [entryPath, resolved].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const p of candidates) {
    const norm = p.replace(/\\/g, '/');
    if (
      norm.includes('/opt/homebrew/Cellar/fiche/') ||
      norm.includes('/opt/homebrew/opt/fiche/') ||
      norm.includes('/usr/local/Cellar/fiche/') ||
      norm.includes('/usr/local/opt/fiche/')
    ) {
      return 'homebrew';
    }
  }
  for (const p of candidates) {
    const norm = p.replace(/\\/g, '/');
    if (norm.includes('/node_modules/@sriinnu/fiche/')) {
      return 'npm-global';
    }
  }
  return 'local-dev';
}

export interface QuarantineRecord {
  readonly version: string;
  readonly reason: string;
  readonly quarantinedAt: string;
}

export interface PendingSoakRecord {
  readonly version: string;
  readonly previousVersion: string | null;
  readonly previousPlistXml: string | null;
  readonly cutoverAtMs: number;
  readonly soakMs: number;
}

export interface SelfHealState {
  readonly format: 1;
  readonly channel: SelfHealChannel;
  readonly lastCheckedAt: string | null;
  readonly latestAvailable: string | null;
  readonly lastHealedAt: string | null;
  readonly lastHealedVersion: string | null;
  readonly quarantined: readonly QuarantineRecord[];
  readonly pendingSoak: PendingSoakRecord | null;
  readonly consecutiveBusyTimeouts?: number;
  readonly busySinceMs?: number | null;
}

export function emptySelfHealState(channel: SelfHealChannel = 'stable'): SelfHealState {
  return {
    format: 1,
    channel,
    lastCheckedAt: null,
    latestAvailable: null,
    lastHealedAt: null,
    lastHealedVersion: null,
    quarantined: [],
    pendingSoak: null,
    consecutiveBusyTimeouts: 0,
    busySinceMs: null,
  };
}

export function resolveSelfHealStatePath(homeDir: string = os.homedir()): string {
  const override = process.env.FICHE_SELF_HEAL_STATE?.trim();
  if (override) return override;
  return path.join(homeDir, '.fiche', 'self-heal-state.json');
}

export function loadSelfHealState(
  filePath: string,
  defaultChannel: SelfHealChannel = 'stable',
): SelfHealState {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SelfHealState> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.format !== 1) {
      return emptySelfHealState(defaultChannel);
    }
    const channel: SelfHealChannel = parsed.channel === 'next' ? 'next' : defaultChannel;
    const quarantined: QuarantineRecord[] = Array.isArray(parsed.quarantined)
      ? parsed.quarantined.filter(
          (q): q is QuarantineRecord =>
            Boolean(q) &&
            typeof q === 'object' &&
            typeof q.version === 'string' &&
            typeof q.reason === 'string' &&
            typeof q.quarantinedAt === 'string',
        )
      : [];
    const ps = parsed.pendingSoak;
    const pendingSoak: PendingSoakRecord | null =
      ps &&
      typeof ps === 'object' &&
      typeof ps.version === 'string' &&
      typeof ps.cutoverAtMs === 'number' &&
      Number.isFinite(ps.cutoverAtMs) &&
      typeof ps.soakMs === 'number' &&
      Number.isFinite(ps.soakMs)
        ? {
            version: ps.version,
            previousVersion: typeof ps.previousVersion === 'string' ? ps.previousVersion : null,
            previousPlistXml: typeof ps.previousPlistXml === 'string' ? ps.previousPlistXml : null,
            cutoverAtMs: ps.cutoverAtMs,
            soakMs: ps.soakMs,
          }
        : null;
    const consecutiveBusyTimeouts =
      typeof parsed.consecutiveBusyTimeouts === 'number' &&
      Number.isFinite(parsed.consecutiveBusyTimeouts) &&
      parsed.consecutiveBusyTimeouts >= 0
        ? Math.floor(parsed.consecutiveBusyTimeouts)
        : 0;
    const busySinceMs =
      typeof parsed.busySinceMs === 'number' && Number.isFinite(parsed.busySinceMs)
        ? parsed.busySinceMs
        : null;
    return {
      format: 1,
      channel,
      lastCheckedAt: typeof parsed.lastCheckedAt === 'string' ? parsed.lastCheckedAt : null,
      latestAvailable: typeof parsed.latestAvailable === 'string' ? parsed.latestAvailable : null,
      lastHealedAt: typeof parsed.lastHealedAt === 'string' ? parsed.lastHealedAt : null,
      lastHealedVersion: typeof parsed.lastHealedVersion === 'string' ? parsed.lastHealedVersion : null,
      quarantined,
      pendingSoak,
      consecutiveBusyTimeouts,
      busySinceMs,
    };
  } catch {
    return emptySelfHealState(defaultChannel);
  }
}

export function saveSelfHealState(filePath: string, state: SelfHealState): void {
  const dir = path.dirname(filePath);
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existed) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function isVersionQuarantined(
  state: SelfHealState,
  version: string | null | undefined,
): QuarantineRecord | null {
  if (!version) return null;
  const target = parseSemver(version)?.raw ?? version.trim();
  return state.quarantined.find((q) => (parseSemver(q.version)?.raw ?? q.version) === target) ?? null;
}

export function recordQuarantine(
  state: SelfHealState,
  version: string,
  reason: string,
  nowIso: string = new Date().toISOString(),
): SelfHealState {
  const norm = parseSemver(version)?.raw ?? version.trim();
  const filtered = state.quarantined.filter((q) => (parseSemver(q.version)?.raw ?? q.version) !== norm);
  const next = [{ version: norm, reason, quarantinedAt: nowIso }, ...filtered].slice(
    0,
    MAX_QUARANTINED_ENTRIES,
  );
  return {
    ...state,
    quarantined: next,
  };
}

export function clearQuarantine(state: SelfHealState, version?: string): SelfHealState {
  if (!version) return { ...state, quarantined: [] };
  const norm = parseSemver(version)?.raw ?? version.trim();
  return {
    ...state,
    quarantined: state.quarantined.filter((q) => (parseSemver(q.version)?.raw ?? q.version) !== norm),
  };
}

export interface SelfHealPlanInput {
  readonly autoHealEnabled: boolean;
  readonly forceApply?: boolean;
  readonly allowRemoteUpgrade: boolean;
  readonly channel: SelfHealChannel;
  readonly installOrigin: InstallOrigin;
  readonly cliVersion: string;
  readonly daemonVersion: string | null;
  readonly daemonRunning: boolean;
  readonly launchdProcessRunning?: boolean;
  readonly launchdPid?: number | null;
  readonly activeRequests: number | null;
  readonly plistInstalled: boolean;
  readonly serviceIssues: readonly ServiceIssue[];
  readonly remoteLatestVersion: string | null;
  readonly state: SelfHealState;
  readonly nowMs?: number;
}

export interface SelfHealPlan {
  readonly action: SelfHealAction;
  readonly targetVersion: string | null;
  readonly reason: string;
}

export function planSelfHeal(input: SelfHealPlanInput): SelfHealPlan {
  const nowMs = input.nowMs ?? Date.now();
  const force = input.forceApply === true;
  const nextBusyCount = (input.state.consecutiveBusyTimeouts ?? 0) + 1;
  const busySince = input.state.busySinceMs ?? nowMs;
  const busyEscalated =
    nextBusyCount >= SELF_HEAL_BUSY_ESCALATE_TIMEOUTS &&
    nowMs - busySince >= SELF_HEAL_BUSY_ESCALATE_WINDOW_MS;
  const soak = input.state.pendingSoak;
  if (soak) {
    const soakedVer = parseSemver(soak.version)?.raw ?? soak.version;
    const daemonNorm = parseSemver(input.daemonVersion)?.raw ?? input.daemonVersion;
    if (!input.daemonRunning && input.launchdProcessRunning && !force && !busyEscalated) {
      return {
        action: 'defer_busy',
        targetVersion: soakedVer,
        reason: `soaked daemon v${soakedVer}${input.launchdPid ? ` (pid ${input.launchdPid})` : ''} is running under launchd but /api/health timed out (busy); deferring soak check (${nextBusyCount}/${SELF_HEAL_BUSY_ESCALATE_TIMEOUTS})`,
      };
    }
    if (!input.daemonRunning || daemonNorm !== soakedVer) {
      return {
        action: 'rollback_required',
        targetVersion: soakedVer,
        reason: !input.daemonRunning
          ? busyEscalated
            ? `post-cutover daemon wedged during soak for v${soakedVer} (${nextBusyCount} health timeouts over ${Math.round((nowMs - busySince) / 1000)}s)`
            : `post-cutover daemon offline during soak for v${soakedVer}`
          : `post-cutover daemon reports ${daemonNorm ?? 'unknown'} instead of soaked v${soakedVer}`,
      };
    }
    if (nowMs >= soak.cutoverAtMs + soak.soakMs) {
      return {
        action: 'soak_passed',
        targetVersion: soakedVer,
        reason: `v${soakedVer} passed ${Math.round(soak.soakMs / 1000)}s post-cutover soak cleanly`,
      };
    }
    return {
      action: 'soak_pending',
      targetVersion: soakedVer,
      reason: `v${soakedVer} is healthy and still soaking (${Math.ceil((soak.cutoverAtMs + soak.soakMs - nowMs) / 1000)}s left)`,
    };
  }

  if (!input.autoHealEnabled && !force) {
    return {
      action: 'disabled',
      targetVersion: null,
      reason: 'auto-heal is disabled (FICHE_AUTO_HEAL=0 or preference off)',
    };
  }

  const hasPlistOrSkewIssue = input.serviceIssues.some(
    (issue) =>
      issue.code === 'plist_path_missing' ||
      issue.code === 'plist_path_versioned' ||
      issue.code === 'daemon_version_mismatch',
  );
  if (!input.daemonRunning && input.launchdProcessRunning && !force && !busyEscalated) {
    return {
      action: 'defer_busy',
      targetVersion: parseSemver(input.cliVersion)?.raw ?? input.cliVersion,
      reason: `daemon${input.launchdPid ? ` (pid ${input.launchdPid})` : ''} is running under launchd but /api/health timed out (busy); deferring self-heal (${nextBusyCount}/${SELF_HEAL_BUSY_ESCALATE_TIMEOUTS})`,
    };
  }
  const cliAheadOfDaemon =
    input.daemonVersion !== null &&
    parseSemver(input.cliVersion) !== null &&
    parseSemver(input.daemonVersion) !== null &&
    compareSemver(input.cliVersion, input.daemonVersion) > 0;
  const needsLocalHeal =
    (input.plistInstalled && (!input.daemonRunning || hasPlistOrSkewIssue)) || cliAheadOfDaemon;

  const remoteTarget =
    input.allowRemoteUpgrade &&
    input.installOrigin === 'homebrew' &&
    input.remoteLatestVersion &&
    isUpgradeCandidate(input.remoteLatestVersion, input.cliVersion, input.channel)
      ? (parseSemver(input.remoteLatestVersion)?.raw ?? input.remoteLatestVersion)
      : null;

  if (!needsLocalHeal && !remoteTarget) {
    return {
      action: 'up_to_date',
      targetVersion: input.cliVersion,
      reason: `daemon and CLI are healthy on v${input.cliVersion}`,
    };
  }

  const actionKind: 'local_heal' | 'remote_upgrade' = needsLocalHeal ? 'local_heal' : 'remote_upgrade';
  const targetVersion =
    actionKind === 'local_heal'
      ? (parseSemver(input.cliVersion)?.raw ?? input.cliVersion)
      : remoteTarget!;

  const qRec = isVersionQuarantined(input.state, targetVersion);
  if (qRec && !force) {
    return {
      action: 'quarantined',
      targetVersion,
      reason: `v${targetVersion} was quarantined (${qRec.reason}); staying on working runtime`,
    };
  }

  if ((input.activeRequests ?? 0) > 0 && !force) {
    return {
      action: 'defer_busy',
      targetVersion,
      reason: `deferring ${actionKind} for v${targetVersion} while ${input.activeRequests} request(s) are active`,
    };
  }

  if (actionKind === 'local_heal') {
    const why = !input.daemonRunning
      ? 'installed LaunchAgent daemon is offline'
      : cliAheadOfDaemon
        ? `CLI v${input.cliVersion} is newer than running daemon v${input.daemonVersion}`
        : `LaunchAgent issue detected (${input.serviceIssues.map((i) => i.code).join(', ') || 'drift'})`;
    return { action: 'local_heal', targetVersion, reason: why };
  }

  return {
    action: 'remote_upgrade',
    targetVersion,
    reason: `newer ${input.channel} Homebrew release v${targetVersion} available (current v${input.cliVersion})`,
  };
}

export interface ShadowPreflightOptions {
  readonly execPath: string;
  readonly entryPath: string;
  readonly expectedVersion?: string;
  readonly timeoutMs?: number;
}

export interface ShadowPreflightResult {
  readonly ok: boolean;
  readonly version: string | null;
  readonly port: number | null;
  readonly elapsedMs: number;
  readonly reason?: string;
}

async function terminateProcessQuietly(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // already exited
    }
  }
}

export async function runShadowPreflight(
  opts: ShadowPreflightOptions,
): Promise<ShadowPreflightResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(3_000, opts.timeoutMs ?? 15_000);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-shadow-'));
  let mockUpstream: Server | undefined;
  let child: ChildProcess | undefined;

  try {
    // Ephemeral loopback mock upstream to verify full optical/hygiene transform wiring.
    let upstreamPort = 0;
    mockUpstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_shadow_probe',
            type: 'message',
            role: 'assistant',
            model: 'claude-fable-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 42, output_tokens: 4 },
          }),
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      mockUpstream!.once('error', reject);
      mockUpstream!.listen(0, '127.0.0.1', () => {
        const addr = mockUpstream!.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('shadow mock upstream failed to bind ephemeral port'));
          return;
        }
        upstreamPort = addr.port;
        resolve();
      });
    });

    // Reserve an ephemeral loopback port (parseEnvPort rejects 0 to avoid falling back to 47821).
    let shadowPort = 0;
    const portProbe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        portProbe.once('error', reject);
        portProbe.listen(0, '127.0.0.1', () => {
          const addr = portProbe.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('shadow port probe failed to bind ephemeral port'));
            return;
          }
          shadowPort = addr.port;
          resolve();
        });
      });
    } finally {
      await new Promise<void>((resolve) => portProbe.close(() => resolve()));
    }

    const args =
      path.basename(opts.entryPath) === path.basename(opts.execPath) && opts.entryPath === opts.execPath
        ? []
        : [opts.entryPath];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: String(shadowPort),
      FICHE_PORT: String(shadowPort),
      HOST: '127.0.0.1',
      HOME: tmpDir,
      FICHE_LOG: path.join(tmpDir, 'events.jsonl'),
      FICHE_CONFIG: path.join(tmpDir, 'config.json'),
      FICHE_SESSION_STATE: 'off',
      FICHE_MMU_PERSIST: '0',
      FICHE_MODELS: 'claude-fable-5',
      FICHE_PRICES: 'kosha',
      FICHE_SHUTDOWN_DRAIN_MS: '1000',
      ANTHROPIC_UPSTREAM: `http://127.0.0.1:${upstreamPort}`,
    };
    delete env.LISTEN_PID;
    delete env.LISTEN_FDS;

    child = spawn(opts.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks: string[] = [];
    const errChunks: string[] = [];
    child.stdout?.on('data', (chunk) => outChunks.push(String(chunk)));
    child.stderr?.on('data', (chunk) => errChunks.push(String(chunk)));

    const listenPort = await new Promise<number>((resolve, reject) => {
      const deadline = setTimeout(() => {
        reject(new Error(`shadow daemon did not bind within ${timeoutMs}ms: ${errChunks.join('').trim()}`));
      }, timeoutMs);
      const checkLogs = () => {
        const joined = outChunks.join('');
        const match = /\[fiche\] listening on http:\/\/[^:\s]+:(\d+)/.exec(joined);
        if (match) {
          clearTimeout(deadline);
          resolve(Number(match[1]));
        }
      };
      child!.stdout?.on('data', checkLogs);
      child!.once('exit', (code, sig) => {
        clearTimeout(deadline);
        reject(
          new Error(
            `shadow daemon exited early (code=${code ?? 'null'}, signal=${sig ?? 'none'}): ${errChunks.join('').trim()}`,
          ),
        );
      });
      checkLogs();
    });

    const baseUrl = `http://127.0.0.1:${listenPort}`;
    const remainingMs = () => Math.max(1_000, timeoutMs - (Date.now() - startedAt));

    let healthData: { ok?: unknown; version?: unknown } | null = null;
    while (Date.now() - startedAt < timeoutMs) {
      try {
        const res = await fetch(`${baseUrl}/api/health`, {
          headers: { connection: 'close' },
          signal: AbortSignal.timeout(Math.min(2_000, remainingMs())),
        });
        if (res.ok) {
          healthData = (await res.json()) as { ok?: unknown; version?: unknown };
          break;
        }
        await res.body?.cancel().catch(() => undefined);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    if (!healthData || healthData.ok !== true || typeof healthData.version !== 'string') {
      return {
        ok: false,
        version: typeof healthData?.version === 'string' ? healthData.version : null,
        port: listenPort,
        elapsedMs: Date.now() - startedAt,
        reason: 'shadow /api/health check failed or timed out',
      };
    }

    if (opts.expectedVersion && healthData.version !== opts.expectedVersion) {
      return {
        ok: false,
        version: healthData.version,
        port: listenPort,
        elapsedMs: Date.now() - startedAt,
        reason: `shadow version mismatch: got ${healthData.version}, expected ${opts.expectedVersion}`,
      };
    }

    const statsRes = await fetch(`${baseUrl}/proxy-stats`, {
      headers: { connection: 'close' },
      signal: AbortSignal.timeout(Math.min(3_000, remainingMs())),
    });
    if (!statsRes.ok) {
      await statsRes.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        version: healthData.version,
        port: listenPort,
        elapsedMs: Date.now() - startedAt,
        reason: `shadow /proxy-stats returned HTTP ${statsRes.status}`,
      };
    }
    await statsRes.json();

    // Exercise optical + hygiene transform path through the shadow proxy before trusting candidate.
    const probeSystem = Array.from(
      { length: 90 },
      (_, i) => `Rule ${i}: Always verify checksum & cache invariance cleanly before edits.`,
    ).join('\n');
    const proxyRes = await fetch(`${baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        connection: 'close',
      },
      body: JSON.stringify({
        model: 'claude-fable-5',
        max_tokens: 16,
        system: probeSystem,
        messages: [{ role: 'user', content: 'shadow probe ping' }],
      }),
      signal: AbortSignal.timeout(Math.min(5_000, remainingMs())),
    });
    if (!proxyRes.ok) {
      await proxyRes.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        version: healthData.version,
        port: listenPort,
        elapsedMs: Date.now() - startedAt,
        reason: `shadow /v1/messages transform probe returned HTTP ${proxyRes.status}`,
      };
    }
    const probeJson = (await proxyRes.json()) as { type?: unknown };
    if (probeJson.type !== 'message') {
      return {
        ok: false,
        version: healthData.version,
        port: listenPort,
        elapsedMs: Date.now() - startedAt,
        reason: 'shadow /v1/messages probe returned unexpected payload',
      };
    }

    try {
      await fetch(`${baseUrl}/api/shutdown`, {
        method: 'POST',
        headers: { connection: 'close' },
        signal: AbortSignal.timeout(800),
      }).then((r) => r.body?.cancel().catch(() => undefined));
    } catch {
      // Best-effort clean shutdown
    }

    return {
      ok: true,
      version: healthData.version,
      port: listenPort,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      version: null,
      port: null,
      elapsedMs: Date.now() - startedAt,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await terminateProcessQuietly(child);
    if (mockUpstream) {
      await new Promise<void>((resolve) => mockUpstream!.close(() => resolve()));
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  }
}

export async function fetchLatestReleaseVersion(opts: {
  readonly channel?: SelfHealChannel;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
} = {}): Promise<string | null> {
  const channel: SelfHealChannel = opts.channel === 'next' ? 'next' : 'stable';
  const fetchFn = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchFn('https://registry.npmjs.org/@sriinnu%2Ffiche', {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = (await res.json()) as { 'dist-tags'?: Record<string, unknown> };
    const tags = data?.['dist-tags'];
    if (!tags || typeof tags !== 'object') return null;
    const latest = typeof tags.latest === 'string' && parseSemver(tags.latest) ? parseSemver(tags.latest)!.raw : null;
    if (channel === 'stable') {
      if (latest && parseSemver(latest)!.prerelease.length === 0) return latest;
      return null;
    }
    const nextTag = typeof tags.next === 'string' && parseSemver(tags.next) ? parseSemver(tags.next)!.raw : null;
    if (latest && nextTag) return compareSemver(nextTag, latest) > 0 ? nextTag : latest;
    return nextTag ?? latest;
  } catch {
    return null;
  }
}

export type BrewExecFn = (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => string;

const defaultBrewExec: BrewExecFn = (file, args, env) =>
  execFileSync(file, args, {
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

export interface ScopedUpgradeResult {
  readonly ok: boolean;
  readonly upgradedFormula: boolean;
  readonly upgradedCask: boolean;
  readonly reason?: string;
}

/** Upgrade strictly `sriinnu/tap/fiche` (and installed `sriinnu/tap/fichebar` cask); never touches unrelated formulas. */
export function runScopedHomebrewUpgrade(opts: {
  readonly brewBin?: string;
  readonly includeCask?: boolean;
  readonly execImpl?: BrewExecFn;
} = {}): ScopedUpgradeResult {
  const brew = opts.brewBin ?? (fs.existsSync('/opt/homebrew/bin/brew') ? '/opt/homebrew/bin/brew' : 'brew');
  const exec = opts.execImpl ?? defaultBrewExec;
  try {
    exec(brew, ['update', '--quiet']);
    exec(brew, ['upgrade', '--formula', 'sriinnu/tap/fiche'], { HOMEBREW_NO_AUTO_UPDATE: '1' });
    let upgradedCask = false;
    if (opts.includeCask !== false) {
      let hasCask = false;
      try {
        const casks = exec(brew, ['list', '--cask'], { HOMEBREW_NO_AUTO_UPDATE: '1' });
        hasCask = /\bfichebar\b/.test(casks);
      } catch {
        hasCask = false;
      }
      if (hasCask) {
        exec(brew, ['upgrade', '--cask', 'sriinnu/tap/fichebar'], { HOMEBREW_NO_AUTO_UPDATE: '1' });
        upgradedCask = true;
      }
    }
    return { ok: true, upgradedFormula: true, upgradedCask };
  } catch (err) {
    return {
      ok: false,
      upgradedFormula: false,
      upgradedCask: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface LaunchctlResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type LaunchctlExecFn = (args: string[]) => LaunchctlResult;

/** Exceeds DEFAULT_SHUTDOWN_DRAIN_MS (60s) + ExitTimeOut (65s) so launchd finishes reaping before re-bootstrap. */
export const DEFAULT_BOOTOUT_WAIT_MS = 70_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `launchctl print <serviceTarget>` until the service is fully unloaded from launchd or budget expires. */
export async function waitForLaunchdUnload(opts: {
  readonly serviceTarget: string;
  readonly runLaunchctl: LaunchctlExecFn;
  readonly budgetMs?: number;
  readonly pollMs?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const budgetMs = Math.max(0, opts.budgetMs ?? DEFAULT_BOOTOUT_WAIT_MS);
  const pollMs = Math.max(10, opts.pollMs ?? 250);
  const sleep = opts.sleepImpl ?? defaultSleep;
  const deadline = Date.now() + budgetMs;

  while (true) {
    const probe = opts.runLaunchctl(['print', opts.serviceTarget]);
    if (probe.status !== 0) return true;
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
}

/**
 * Reload a LaunchAgent service safely without colliding with async launchd `bootout` drain:
 * - If the plist is unchanged, uses `launchctl kickstart -k` first (atomic socket-preserving restart).
 * - Otherwise (or if kickstart fails), runs `bootout`, waits for `launchctl print` to clear, then
 *   retries `bootstrap` on transient launchd reap EIO errors.
 */
export async function reloadLaunchdService(opts: {
  readonly domainTarget: string;
  readonly serviceTarget: string;
  readonly plistPath: string;
  readonly plistChanged: boolean;
  readonly runLaunchctl: LaunchctlExecFn;
  readonly bootoutWaitMs?: number;
  readonly bootstrapAttempts?: number;
  readonly pollMs?: number;
  readonly sleepImpl?: (ms: number) => Promise<void>;
}): Promise<LaunchctlResult> {
  const pollMs = Math.max(10, opts.pollMs ?? 250);
  const maxAttempts = Math.max(1, opts.bootstrapAttempts ?? 25);
  const sleep = opts.sleepImpl ?? defaultSleep;

  if (!opts.plistChanged) {
    const kicked = opts.runLaunchctl(['kickstart', '-k', opts.serviceTarget]);
    if (kicked.status === 0) return kicked;
  }

  opts.runLaunchctl(['bootout', opts.serviceTarget]);
  await waitForLaunchdUnload({
    serviceTarget: opts.serviceTarget,
    runLaunchctl: opts.runLaunchctl,
    budgetMs: opts.bootoutWaitMs,
    pollMs,
    sleepImpl: sleep,
  });

  let boot = opts.runLaunchctl(['bootstrap', opts.domainTarget, opts.plistPath]);
  for (let attempt = 1; attempt < maxAttempts && boot.status !== 0; attempt += 1) {
    await sleep(pollMs);
    boot = opts.runLaunchctl(['bootstrap', opts.domainTarget, opts.plistPath]);
  }
  return boot;
}
