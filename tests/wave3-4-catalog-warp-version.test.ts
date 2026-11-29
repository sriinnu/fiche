/**
 * Wave 3 + Wave 4 verification suite:
 * - P5: Single version source (`src/core/version.ts`) & guard against hardcoded release literals
 * - P6: Graceful single-instance quit/relaunch helpers (`findRunningMacAppPids`, `quitMacAppGracefully`)
 * - P8/P9: Unified CLI & desktop agent catalog (`src/core/agent-catalog.ts`, `fiche agents --json`, Tauri/Cline handling)
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CLI_AGENT_CATALOG,
  DESKTOP_AGENT_CATALOG,
  matchDesktopAgentSpec,
} from '../src/core/agent-catalog.js';
import { FALLBACK_FICHE_VERSION, FICHE_VERSION } from '../src/core/version.js';
import {
  buildWarpAppArgs,
  findRunningMacAppPids,
  quitMacAppGracefully,
  renderShellInitScript,
  resolveMacAppBundle,
} from '../src/warp/app-launch.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function walkFiles(dir: string, exts: ReadonlySet<string>): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(entry.name))) {
      results.push(full);
    }
  }
  return results;
}

describe('P5 — Single version source & literal hygiene', () => {
  it('matches package.json version and avoids hardcoded version literals in TS, Swift, and bundle.sh', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
    expect(FALLBACK_FICHE_VERSION).toBe(pkg.version);
    expect(FICHE_VERSION).toBe(pkg.version);

    const allowedFile = path.join(REPO_ROOT, 'src', 'core', 'version.ts');
    const tsFiles = walkFiles(path.join(REPO_ROOT, 'src'), new Set(['.ts']));
    const swiftFiles = walkFiles(path.join(REPO_ROOT, 'apps', 'macos-bar', 'Sources'), new Set(['.swift']));
    const bundleSh = path.join(REPO_ROOT, 'apps', 'macos-bar', 'bundle.sh');

    const offenders: string[] = [];
    for (const f of [...tsFiles, ...swiftFiles, bundleSh]) {
      if (f === allowedFile) continue;
      const content = fs.readFileSync(f, 'utf8');
      if (content.includes(pkg.version)) {
        offenders.push(path.relative(REPO_ROOT, f));
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('P9 — Shared agent catalog & Tauri/Cline handling', () => {
  it('keeps DESKTOP_AGENT_CATALOG and CLI_AGENT_CATALOG consistent with shell-init', () => {
    expect(DESKTOP_AGENT_CATALOG.length).toBe(16);
    expect(new Set(DESKTOP_AGENT_CATALOG.map((d) => d.id)).size).toBe(DESKTOP_AGENT_CATALOG.length);

    const cline = matchDesktopAgentSpec('Cline');
    expect(cline?.framework).toBe('tauri');
    expect(cline?.proxyFlagSupported).toBe(false);

    const zed = matchDesktopAgentSpec('/Applications/Zed.app');
    expect(zed?.framework).toBe('native');
    expect(zed?.proxyFlagSupported).toBe(false);

    const shellScript = renderShellInitScript({ wrap: true });
    for (const cli of CLI_AGENT_CATALOG) {
      expect(shellScript).toContain(`${cli.shellAlias}()`);
      expect(shellScript).toContain(`function ${cli.command} `);
    }
  });

  it('classifies synthetic Tauri bundle as non-Electron and omits --proxy-server', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-tauri-app-'));
    try {
      const appDir = path.join(tmp, 'Cline.app');
      const macOsDir = path.join(appDir, 'Contents', 'MacOS');
      fs.mkdirSync(macOsDir, { recursive: true });
      fs.writeFileSync(
        path.join(appDir, 'Contents', 'Info.plist'),
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Cline</string>
  <key>CFBundleIdentifier</key><string>bot.cline.desktop</string>
</dict></plist>`,
      );
      const binPath = path.join(macOsDir, 'Cline');
      fs.writeFileSync(binPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const resolved = resolveMacAppBundle('Cline', [tmp]);
      expect(resolved).not.toBeNull();
      expect(resolved?.bundleId).toBe('bot.cline.desktop');
      expect(resolved?.framework).toBe('tauri');
      expect(resolved?.proxyFlagSupported).toBe(false);
      expect(resolved?.isElectron).toBe(false);

      const args = buildWarpAppArgs(resolved!, 'http://127.0.0.1:50000');
      expect(args).toEqual([binPath]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes `fiche agents --json` from built CLI cleanly', () => {
    const distNode = path.join(REPO_ROOT, 'dist', 'node.js');
    const run = spawnSync(process.execPath, [distNode, 'agents', '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(run.status).toBe(0);
    const parsed = JSON.parse(run.stdout) as {
      ok: boolean;
      catalog_version: number;
      desktop_agents: Array<{ id: string; framework: string; proxy_flag_supported: boolean }>;
      cli_agents: Array<{ command: string; shell_alias: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.catalog_version).toBe(1);
    expect(parsed.desktop_agents.length).toBe(DESKTOP_AGENT_CATALOG.length);
    expect(parsed.cli_agents.length).toBe(CLI_AGENT_CATALOG.length);
    expect(parsed.desktop_agents.find((a) => a.id === 'cline')?.framework).toBe('tauri');
  });
});

describe('P6 — Graceful running-instance detection & relaunch helpers', () => {
  it('filters pgrep PIDs safely and quits via AppleScript bundle id with polling', async () => {
    const fakeApp = {
      appPath: '/Applications/Cursor.app',
      appName: 'Cursor',
      bundleId: 'com.todesktop.230313mzl4w4u92',
    };
    const pids = findRunningMacAppPids(fakeApp, () => ({
      status: 0,
      stdout: `${process.pid}\n4101\nnot-a-pid\n4102\n`,
      stderr: '',
    }));
    expect(pids).toEqual([4101, 4102]);

    const calls: string[][] = [];
    let pgrepCall = 0;
    const quitOk = await quitMacAppGracefully(fakeApp, {
      timeoutMs: 1_000,
      pollMs: 25,
      sleepImpl: async () => undefined,
      execImpl: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'osascript') return { status: 0, stdout: '', stderr: '' };
        pgrepCall += 1;
        return pgrepCall < 3
          ? { status: 0, stdout: '4101\n', stderr: '' }
          : { status: 1, stdout: '', stderr: '' };
      },
    });
    expect(quitOk).toEqual({ ok: true, exitedPids: [4101], remainingPids: [] });
    expect(calls[1]).toEqual([
      'osascript',
      '-e',
      'tell application id "com.todesktop.230313mzl4w4u92" to quit',
    ]);

    const stuck = await quitMacAppGracefully(fakeApp, {
      timeoutMs: 0,
      pollMs: 20,
      sleepImpl: async () => undefined,
      execImpl: () => ({ status: 0, stdout: '9999\n', stderr: '' }),
    });
    expect(stuck).toEqual({ ok: false, exitedPids: [], remainingPids: [9999] });
  });
});
