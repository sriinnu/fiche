/**
 * Tests for Option 2 shadow-verified autonomous self-healing & upgrade supervisor (`src/self-heal.ts` + `fiche service self-heal`).
 *
 * All unit and integration tests here are strictly isolated:
 * - No interaction with live `:47821`, `~/.fiche/`, `~/Library/LaunchAgents/`, Homebrew, or `/Applications/FicheBar.app`.
 * - Shadow preflight spawns `dist/node.js` on an isolated ephemeral port against an ephemeral `tmpDir` and local mock upstream.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clearQuarantine,
  compareSemver,
  DEFAULT_SOAK_MS,
  detectInstallOrigin,
  emptySelfHealState,
  fetchLatestReleaseVersion,
  isUpgradeCandidate,
  isVersionQuarantined,
  loadSelfHealState,
  parseSemver,
  planSelfHeal,
  recordQuarantine,
  reloadLaunchdService,
  resolveSelfHealStatePath,
  runScopedHomebrewUpgrade,
  runShadowPreflight,
  saveSelfHealState,
  waitForLaunchdUnload,
  type SelfHealPlanInput,
} from '../src/self-heal.js';
import type { PathProbe } from '../src/service-paths.js';

function probeOf(table: Record<string, string>): PathProbe {
  return {
    realpath: (p) => (Object.prototype.hasOwnProperty.call(table, p) ? table[p]! : null),
  };
}

function basePlanInput(overrides: Partial<SelfHealPlanInput> = {}): SelfHealPlanInput {
  return {
    autoHealEnabled: true,
    allowRemoteUpgrade: false,
    channel: 'stable',
    installOrigin: 'local-dev',
    cliVersion: '0.20.1',
    daemonVersion: '0.20.1',
    daemonRunning: true,
    activeRequests: 0,
    plistInstalled: true,
    serviceIssues: [],
    remoteLatestVersion: null,
    state: emptySelfHealState('stable'),
    nowMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('SemVer helpers', () => {
  it('parses stable and prerelease versions with optional v prefix and build metadata', () => {
    expect(parseSemver('0.20.1')).toEqual({
      raw: '0.20.1',
      major: 0,
      minor: 20,
      patch: 1,
      prerelease: [],
    });
    expect(parseSemver('v1.2.3-rc.1+build.9')).toEqual({
      raw: '1.2.3-rc.1+build.9',
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['rc', 1],
    });
    expect(parseSemver('not-a-semver')).toBeNull();
    expect(parseSemver(null)).toBeNull();
  });

  it('orders versions monotonically including prereleases', () => {
    expect(compareSemver('0.20.1', '0.20.1')).toBe(0);
    expect(compareSemver('0.20.2', '0.20.1')).toBe(1);
    expect(compareSemver('0.20.1', '0.21.0')).toBe(-1);
    expect(compareSemver('0.21.0', '0.21.0-rc.1')).toBe(1);
    expect(compareSemver('0.21.0-rc.2', '0.21.0-rc.1')).toBe(1);
    expect(compareSemver('0.21.0-alpha.1', '0.21.0-beta.1')).toBe(-1);
  });

  it('enforces channel policy and monotonic forward-only upgrades', () => {
    expect(isUpgradeCandidate('0.20.2', '0.20.1', 'stable')).toBe(true);
    expect(isUpgradeCandidate('0.20.1', '0.20.1', 'stable')).toBe(false);
    expect(isUpgradeCandidate('0.20.0', '0.20.1', 'stable')).toBe(false);
    expect(isUpgradeCandidate('0.21.0-rc.1', '0.20.1', 'stable')).toBe(false);
    expect(isUpgradeCandidate('0.21.0-rc.1', '0.20.1', 'next')).toBe(true);
    expect(isUpgradeCandidate('0.21.0', '0.21.0-rc.1', 'next')).toBe(true);
  });
});

describe('detectInstallOrigin', () => {
  it('distinguishes homebrew, npm-global, and local-dev entrypoints', () => {
    const brewEntry = '/opt/homebrew/opt/fiche/libexec/lib/node_modules/@sriinnu/fiche/dist/node.js';
    const brewCellar = '/opt/homebrew/Cellar/fiche/0.20.1/libexec/lib/node_modules/@sriinnu/fiche/dist/node.js';
    expect(detectInstallOrigin(brewEntry, probeOf({ [brewEntry]: brewCellar }))).toBe('homebrew');

    const npmGlobal = '/usr/local/lib/node_modules/@sriinnu/fiche/dist/node.js';
    expect(detectInstallOrigin(npmGlobal, probeOf({ [npmGlobal]: npmGlobal }))).toBe('npm-global');

    const localDev = '/Users/u/work/inkling/dist/node.js';
    expect(detectInstallOrigin(localDev, probeOf({ [localDev]: localDev }))).toBe('local-dev');
  });
});

describe('Self-heal state & quarantine persistence', () => {
  it('saves, reloads, quarantines, and clears versions cleanly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-heal-state-'));
    try {
      const stateFile = path.join(tmp, 'self-heal-state.json');
      expect(loadSelfHealState(stateFile)).toEqual(emptySelfHealState('stable'));

      let state = emptySelfHealState('stable');
      state = recordQuarantine(state, 'v0.20.2', 'shadow failed', '2026-11-28T10:00:00Z');
      state = {
        ...state,
        lastCheckedAt: '2026-11-28T10:00:00Z',
        latestAvailable: '0.20.2',
        pendingSoak: {
          version: '0.20.2',
          previousVersion: '0.20.1',
          previousPlistXml: '<plist/>',
          cutoverAtMs: 1_700_000_000_000,
          soakMs: DEFAULT_SOAK_MS,
        },
      };
      saveSelfHealState(stateFile, state);

      const loaded = loadSelfHealState(stateFile);
      expect(isVersionQuarantined(loaded, '0.20.2')?.reason).toBe('shadow failed');
      expect(isVersionQuarantined(loaded, '0.20.3')).toBeNull();
      expect(loaded.pendingSoak?.version).toBe('0.20.2');

      const clearedOne = clearQuarantine(loaded, '0.20.2');
      expect(clearedOne.quarantined).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honors FICHE_SELF_HEAL_STATE env override when set', () => {
    const prev = process.env.FICHE_SELF_HEAL_STATE;
    process.env.FICHE_SELF_HEAL_STATE = '/tmp/custom-fiche-heal.json';
    try {
      expect(resolveSelfHealStatePath('/Users/someone')).toBe('/tmp/custom-fiche-heal.json');
    } finally {
      if (prev === undefined) delete process.env.FICHE_SELF_HEAL_STATE;
      else process.env.FICHE_SELF_HEAL_STATE = prev;
    }
  });
});

describe('planSelfHeal state machine', () => {
  it('returns disabled when autoHealEnabled is false and not forced', () => {
    const plan = planSelfHeal(
      basePlanInput({ autoHealEnabled: false, daemonRunning: false }),
    );
    expect(plan.action).toBe('disabled');
  });

  it('returns up_to_date when daemon and CLI match without issues', () => {
    const plan = planSelfHeal(basePlanInput());
    expect(plan.action).toBe('up_to_date');
    expect(plan.targetVersion).toBe('0.20.1');
  });

  it('defers when requests are active unless forceApply is set', () => {
    const deferred = planSelfHeal(
      basePlanInput({ cliVersion: '0.21.0', daemonVersion: '0.20.1', activeRequests: 2 }),
    );
    expect(deferred.action).toBe('defer_busy');

    const forced = planSelfHeal(
      basePlanInput({
        cliVersion: '0.21.0',
        daemonVersion: '0.20.1',
        activeRequests: 2,
        forceApply: true,
      }),
    );
    expect(forced.action).toBe('local_heal');
  });

  it('defers when launchd process is running even if /api/health timed out, unless forceApply is set', () => {
    const busyTimeoutPlan = planSelfHeal(
      basePlanInput({
        cliVersion: '0.21.1',
        daemonVersion: null,
        daemonRunning: false,
        launchdProcessRunning: true,
        launchdPid: 31247,
      }),
    );
    expect(busyTimeoutPlan.action).toBe('defer_busy');
    expect(busyTimeoutPlan.reason).toContain('pid 31247');

    const forcedBusyPlan = planSelfHeal(
      basePlanInput({
        cliVersion: '0.21.1',
        daemonVersion: null,
        daemonRunning: false,
        launchdProcessRunning: true,
        launchdPid: 31247,
        forceApply: true,
      }),
    );
    expect(forcedBusyPlan.action).toBe('local_heal');
  });

  it('plans local_heal when CLI is ahead of daemon or plist/skew issues exist', () => {
    const skewPlan = planSelfHeal(basePlanInput({ cliVersion: '0.21.0', daemonVersion: '0.20.1' }));
    expect(skewPlan.action).toBe('local_heal');
    expect(skewPlan.targetVersion).toBe('0.21.0');

    const offlinePlan = planSelfHeal(basePlanInput({ daemonRunning: false, daemonVersion: null }));
    expect(offlinePlan.action).toBe('local_heal');

    const plistPlan = planSelfHeal(
      basePlanInput({
        serviceIssues: [
          {
            code: 'plist_path_missing',
            severity: 'error',
            summary: 'missing node',
            detail: 'gone',
          },
        ],
      }),
    );
    expect(plistPlan.action).toBe('local_heal');
  });

  it('blocks remote_upgrade for local-dev or npm-global, allows homebrew, and skips quarantined', () => {
    const devPlan = planSelfHeal(
      basePlanInput({
        allowRemoteUpgrade: true,
        installOrigin: 'local-dev',
        remoteLatestVersion: '0.22.0',
      }),
    );
    expect(devPlan.action).toBe('up_to_date');

    const brewPlan = planSelfHeal(
      basePlanInput({
        allowRemoteUpgrade: true,
        installOrigin: 'homebrew',
        remoteLatestVersion: '0.22.0',
      }),
    );
    expect(brewPlan.action).toBe('remote_upgrade');
    expect(brewPlan.targetVersion).toBe('0.22.0');

    const quarantinedState = recordQuarantine(emptySelfHealState('stable'), '0.22.0', 'bad probe');
    const quarantinedPlan = planSelfHeal(
      basePlanInput({
        allowRemoteUpgrade: true,
        installOrigin: 'homebrew',
        remoteLatestVersion: '0.22.0',
        state: quarantinedState,
      }),
    );
    expect(quarantinedPlan.action).toBe('quarantined');

    const nextPatchPlan = planSelfHeal(
      basePlanInput({
        allowRemoteUpgrade: true,
        installOrigin: 'homebrew',
        remoteLatestVersion: '0.22.1',
        state: quarantinedState,
      }),
    );
    expect(nextPatchPlan.action).toBe('remote_upgrade');
    expect(nextPatchPlan.targetVersion).toBe('0.22.1');
  });

  it('handles pending soak lifecycle: soak_pending -> soak_passed, and rollback_required on failure', () => {
    const soakedState = {
      ...emptySelfHealState('stable'),
      pendingSoak: {
        version: '0.20.2',
        previousVersion: '0.20.1',
        previousPlistXml: '<plist/>',
        cutoverAtMs: 1_700_000_000_000,
        soakMs: 60_000,
      },
    };

    const pending = planSelfHeal(
      basePlanInput({
        cliVersion: '0.20.2',
        daemonVersion: '0.20.2',
        state: soakedState,
        nowMs: 1_700_000_030_000,
      }),
    );
    expect(pending.action).toBe('soak_pending');

    const passed = planSelfHeal(
      basePlanInput({
        cliVersion: '0.20.2',
        daemonVersion: '0.20.2',
        state: soakedState,
        nowMs: 1_700_000_065_000,
      }),
    );
    expect(passed.action).toBe('soak_passed');

    const soakBusyDeferred = planSelfHeal(
      basePlanInput({
        cliVersion: '0.20.2',
        daemonVersion: null,
        daemonRunning: false,
        launchdProcessRunning: true,
        launchdPid: 4242,
        state: soakedState,
        nowMs: 1_700_000_030_000,
      }),
    );
    expect(soakBusyDeferred.action).toBe('defer_busy');

    const soakWedgedRollback = planSelfHeal(
      basePlanInput({
        cliVersion: '0.20.2',
        daemonVersion: null,
        daemonRunning: false,
        launchdProcessRunning: true,
        launchdPid: 4242,
        state: {
          ...soakedState,
          consecutiveBusyTimeouts: 2,
          busySinceMs: 1_700_000_000_000,
        },
        nowMs: 1_700_000_070_000,
      }),
    );
    expect(soakWedgedRollback.action).toBe('rollback_required');

    const wedgedHealEscalation = planSelfHeal(
      basePlanInput({
        cliVersion: '0.21.2',
        daemonVersion: null,
        daemonRunning: false,
        launchdProcessRunning: true,
        launchdPid: 4242,
        state: {
          ...emptySelfHealState('stable'),
          consecutiveBusyTimeouts: 2,
          busySinceMs: 1_700_000_000_000,
        },
        nowMs: 1_700_000_070_000,
      }),
    );
    expect(wedgedHealEscalation.action).toBe('local_heal');

    const crashed = planSelfHeal(
      basePlanInput({
        cliVersion: '0.20.2',
        daemonRunning: false,
        daemonVersion: null,
        state: soakedState,
        nowMs: 1_700_000_010_000,
      }),
    );
    expect(crashed.action).toBe('rollback_required');
  });
});

describe('fetchLatestReleaseVersion & runScopedHomebrewUpgrade', () => {
  it('parses npm dist-tags respecting stable vs next channels', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          'dist-tags': {
            latest: '0.20.1',
            next: '0.21.0-rc.2',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    await expect(fetchLatestReleaseVersion({ channel: 'stable', fetchImpl: fakeFetch })).resolves.toBe('0.20.1');
    await expect(fetchLatestReleaseVersion({ channel: 'next', fetchImpl: fakeFetch })).resolves.toBe('0.21.0-rc.2');
  });

  it('upgrades strictly sriinnu/tap/fiche and installed fichebar cask', () => {
    const calls: string[][] = [];
    const res = runScopedHomebrewUpgrade({
      brewBin: '/opt/homebrew/bin/brew',
      execImpl: (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'list' && args[1] === '--cask') return 'fichebar\nother-cask\n';
        return '';
      },
    });
    expect(res).toEqual({ ok: true, upgradedFormula: true, upgradedCask: true });
    expect(calls).toEqual([
      ['update', '--quiet'],
      ['upgrade', '--formula', 'sriinnu/tap/fiche'],
      ['list', '--cask'],
      ['upgrade', '--cask', 'sriinnu/tap/fichebar'],
    ]);
  });
});

describe('Shadow preflight & CLI integration (dist/node.js)', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const distNode = path.join(repoRoot, 'dist', 'node.js');
  const pkgVersion = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;

  it('verifies /api/health, /proxy-stats, and POST /v1/messages against isolated ephemeral shadow daemon', async () => {
    const okResult = await runShadowPreflight({
      execPath: process.execPath,
      entryPath: distNode,
      expectedVersion: pkgVersion,
      timeoutMs: 15_000,
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.version).toBe(pkgVersion);
    expect(okResult.port).toBeTypeOf('number');

    const badVersionResult = await runShadowPreflight({
      execPath: process.execPath,
      entryPath: distNode,
      expectedVersion: '99.99.99',
      timeoutMs: 15_000,
    });
    expect(badVersionResult.ok).toBe(false);
    expect(badVersionResult.reason).toContain('mismatch');
  }, 30_000);

  it('executes `fiche service self-heal --check --json` against ephemeral mock health server cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-cli-heal-'));
    const stateFile = path.join(tmp, 'self-heal-state.json');
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid: process.pid, version: '0.20.0', active_requests: 0 }));
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [distNode, 'service', 'self-heal', '--check', '--json'],
            {
              env: {
                ...process.env,
                HOME: tmp,
                PORT: String(port),
                FICHE_PORT: String(port),
                FICHE_SELF_HEAL_STATE: stateFile,
                FICHE_PRICES: 'kosha',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          const out: string[] = [];
          const err: string[] = [];
          child.stdout?.on('data', (c) => out.push(String(c)));
          child.stderr?.on('data', (c) => err.push(String(c)));
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('self-heal --check timed out'));
          }, 15_000);
          child.once('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.once('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout: out.join(''), stderr: err.join('') });
          });
        },
      );
      expect(run.status).toBe(0);
      const parsed = JSON.parse(run.stdout) as {
        ok: boolean;
        action: string;
        check_only: boolean;
        install_origin: string;
        cli_version: string;
        daemon_version: string | null;
        target_version: string | null;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.action).toBe('local_heal');
      expect(parsed.check_only).toBe(true);
      expect(parsed.install_origin).toBe('local-dev');
      expect(parsed.cli_version).toBe(pkgVersion);
      expect(parsed.daemon_version).toBe('0.20.0');
      expect(parsed.target_version).toBe(pkgVersion);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reads /api/health reliably even under 700ms synchronous transform latency', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-cli-slow-health-'));
    const stateFile = path.join(tmp, 'self-heal-state.json');
    const mockServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, pid: process.pid, version: '0.20.0', active_requests: 0 }));
        }, 700);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const run = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [distNode, 'service', 'self-heal', '--check', '--json'],
            {
              env: {
                ...process.env,
                HOME: tmp,
                PORT: String(port),
                FICHE_PORT: String(port),
                FICHE_SELF_HEAL_STATE: stateFile,
                FICHE_PRICES: 'kosha',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          const out: string[] = [];
          const err: string[] = [];
          child.stdout?.on('data', (c) => out.push(String(c)));
          child.stderr?.on('data', (c) => err.push(String(c)));
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('slow health check timed out'));
          }, 15_000);
          child.once('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.once('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout: out.join(''), stderr: err.join('') });
          });
        },
      );
      expect(run.status).toBe(0);
      const parsed = JSON.parse(run.stdout) as {
        ok: boolean;
        action: string;
        daemon_version: string | null;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.daemon_version).toBe('0.20.0');
      expect(parsed.action).toBe('local_heal');
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Launchd async bootout drain & reload helpers', () => {
  it('uses atomic kickstart -k when plist is unchanged', async () => {
    const calls: string[][] = [];
    const res = await reloadLaunchdService({
      domainTarget: 'gui/501',
      serviceTarget: 'gui/501/com.sriinnu.fiche',
      plistPath: '/Users/u/Library/LaunchAgents/com.sriinnu.fiche.plist',
      plistChanged: false,
      runLaunchctl: (args) => {
        calls.push([...args]);
        return { status: 0, stdout: '', stderr: '' };
      },
      sleepImpl: async () => undefined,
    });
    expect(res.status).toBe(0);
    expect(calls).toEqual([['kickstart', '-k', 'gui/501/com.sriinnu.fiche']]);
  });

  it('waits for launchd print to report unloaded before calling bootstrap when plist changes', async () => {
    const calls: string[][] = [];
    let printCount = 0;
    let bootCount = 0;

    const res = await reloadLaunchdService({
      domainTarget: 'gui/501',
      serviceTarget: 'gui/501/com.sriinnu.fiche',
      plistPath: '/Users/u/Library/LaunchAgents/com.sriinnu.fiche.plist',
      plistChanged: true,
      bootoutWaitMs: 5_000,
      pollMs: 10,
      sleepImpl: async () => undefined,
      runLaunchctl: (args) => {
        calls.push([...args]);
        if (args[0] === 'bootout') return { status: 0, stdout: '', stderr: '' };
        if (args[0] === 'print') {
          printCount += 1;
          // Simulate 3 polls while old SSE stream drains, then launchd clears service (exit 113)
          return printCount <= 3
            ? { status: 0, stdout: 'state = running', stderr: '' }
            : { status: 113, stdout: '', stderr: 'Could not find service' };
        }
        if (args[0] === 'bootstrap') {
          bootCount += 1;
          // Simulate transient launchd EIO twice before succeeding cleanly
          if (bootCount <= 2) {
            return { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' };
          }
          return { status: 0, stdout: '', stderr: '' };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    expect(res.status).toBe(0);
    expect(printCount).toBe(4);
    expect(bootCount).toBe(3);
    expect(calls).toEqual([
      ['bootout', 'gui/501/com.sriinnu.fiche'],
      ['print', 'gui/501/com.sriinnu.fiche'],
      ['print', 'gui/501/com.sriinnu.fiche'],
      ['print', 'gui/501/com.sriinnu.fiche'],
      ['print', 'gui/501/com.sriinnu.fiche'],
      ['bootstrap', 'gui/501', '/Users/u/Library/LaunchAgents/com.sriinnu.fiche.plist'],
      ['bootstrap', 'gui/501', '/Users/u/Library/LaunchAgents/com.sriinnu.fiche.plist'],
      ['bootstrap', 'gui/501', '/Users/u/Library/LaunchAgents/com.sriinnu.fiche.plist'],
    ]);
  });

  it('returns false from waitForLaunchdUnload when service stays loaded past budget', async () => {
    const unloaded = await waitForLaunchdUnload({
      serviceTarget: 'gui/501/com.sriinnu.fiche',
      budgetMs: 0,
      pollMs: 10,
      sleepImpl: async () => undefined,
      runLaunchctl: () => ({ status: 0, stdout: 'state = running', stderr: '' }),
    });
    expect(unloaded).toBe(false);
  });
});
