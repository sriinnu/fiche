/**
 * P1: the LaunchAgent plist must not pin versioned Homebrew kegs, and
 * `fiche service status` must catch missing plist paths and daemon/CLI skew.
 *
 * Live incident: ProgramArguments contained
 * `/opt/homebrew/Cellar/node/26.13.1_2/bin/node` (from `process.execPath`);
 * `brew upgrade node` + Homebrew's automatic cleanup deletes that keg, so the
 * next launchd spawn fails and FicheBar just shows "offline".
 *
 * Every filesystem / health interaction here is injected; nothing touches
 * launchd, Homebrew or the real daemon.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assessServiceStatus,
  detectVersionManagerPath,
  parseHomebrewCellarPath,
  parsePlutilProgramArgumentsJson,
  planDetectedProviders,
  renderServiceIssueLines,
  renderStablePathNotes,
  resolveStableServicePath,
  type PathProbe,
  type ServiceStatusInput,
} from '../src/service-paths.js';

/** Probe backed by an explicit path -> realpath table; anything absent is missing. */
function probeOf(table: Record<string, string>): PathProbe {
  return { realpath: (p) => (Object.prototype.hasOwnProperty.call(table, p) ? table[p]! : null) };
}

const HOME = '/Users/u';
const SHIM = `${HOME}/.fiche/bin/fiche-launchd-exec`;
const REPO_ENTRY = `${HOME}/src/inkling/dist/node.js`;
const CELLAR_NODE = '/opt/homebrew/Cellar/node/26.13.1_2/bin/node';
const OPT_NODE = '/opt/homebrew/opt/node/bin/node';
const BREW_ENTRY_REST = 'libexec/lib/node_modules/@sriinnu/fiche/dist/node.js';

describe('parseHomebrewCellarPath', () => {
  it('splits Apple silicon and Intel Cellar paths into prefix/formula/version/rest', () => {
    expect(parseHomebrewCellarPath(CELLAR_NODE)).toEqual({
      prefix: '/opt/homebrew',
      formula: 'node',
      version: '26.13.1_2',
      rest: 'bin/node',
      optPath: OPT_NODE,
    });
    expect(parseHomebrewCellarPath('/usr/local/Cellar/node/22.1.0/bin/node')?.optPath).toBe(
      '/usr/local/opt/node/bin/node',
    );
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node@22/22.21.0/bin/node')?.optPath).toBe(
      '/opt/homebrew/opt/node@22/bin/node',
    );
    expect(parseHomebrewCellarPath(`/opt/homebrew/Cellar/fiche/0.20.1/${BREW_ENTRY_REST}`)?.optPath).toBe(
      `/opt/homebrew/opt/fiche/${BREW_ENTRY_REST}`,
    );
  });

  it('rejects non-Cellar paths, keg roots, dot segments and look-alike prefixes', () => {
    expect(parseHomebrewCellarPath(OPT_NODE)).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/bin/node')).toBeNull();
    expect(parseHomebrewCellarPath(REPO_ENTRY)).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node/26.13.1_2')).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node/26.13.1_2/')).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node/../bin/node')).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node/1/./bin/node')).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrew/Cellar/node//bin/node')).toBeNull();
    expect(parseHomebrewCellarPath('/opt/homebrewx/Cellar/node/1/bin/node')).toBeNull();
    expect(parseHomebrewCellarPath('/home/linuxbrew/.linuxbrew/Cellar/node/1/bin/node')).toBeNull();
  });

  it('honours custom prefixes, with or without a trailing slash', () => {
    expect(
      parseHomebrewCellarPath('/home/linuxbrew/.linuxbrew/Cellar/node/1/bin/node', ['/home/linuxbrew/.linuxbrew/'])
        ?.optPath,
    ).toBe('/home/linuxbrew/.linuxbrew/opt/node/bin/node');
  });
});

describe('detectVersionManagerPath', () => {
  it('recognises the default nvm/fnm/volta/asdf/mise install roots under $HOME only', () => {
    expect(detectVersionManagerPath(`${HOME}/.nvm/versions/node/v22.22.0/bin/node`, HOME)).toBe('nvm');
    expect(detectVersionManagerPath(`${HOME}/.fnm/node-versions/v22/installation/bin/node`, HOME)).toBe('fnm');
    expect(detectVersionManagerPath(`${HOME}/.local/share/fnm/node-versions/v22/installation/bin/node`, HOME)).toBe('fnm');
    expect(
      detectVersionManagerPath(`${HOME}/Library/Application Support/fnm/node-versions/v22/installation/bin/node`, HOME),
    ).toBe('fnm');
    expect(detectVersionManagerPath(`${HOME}/.volta/tools/image/node/22.0.0/bin/node`, HOME)).toBe('volta');
    expect(detectVersionManagerPath(`${HOME}/.asdf/installs/nodejs/22.0.0/bin/node`, HOME)).toBe('asdf');
    expect(detectVersionManagerPath(`${HOME}/.local/share/mise/installs/node/22.0.0/bin/node`, HOME)).toBe('mise');
    expect(detectVersionManagerPath(`${HOME}/.volta/bin/node`, HOME)).toBeNull();
    expect(detectVersionManagerPath('/Users/other/.nvm/versions/node/v22/bin/node', HOME)).toBeNull();
    expect(detectVersionManagerPath(OPT_NODE, `${HOME}/`)).toBeNull();
  });
});

describe('resolveStableServicePath', () => {
  const opts = { home: HOME };

  it('maps a Cellar node binary to opt/ only when both resolve to the same file', () => {
    const d = resolveStableServicePath(CELLAR_NODE, probeOf({ [CELLAR_NODE]: CELLAR_NODE, [OPT_NODE]: CELLAR_NODE }), opts);
    expect(d).toEqual({
      original: CELLAR_NODE,
      path: OPT_NODE,
      mapped: true,
      reason: 'mapped-to-opt',
      detail: `node 26.13.1_2 via stable Homebrew alias ${OPT_NODE}`,
    });
  });

  it('maps Intel /usr/local kegs and a brew-installed fiche entry script', () => {
    const intel = '/usr/local/Cellar/node/22.1.0/bin/node';
    expect(
      resolveStableServicePath(intel, probeOf({ [intel]: intel, '/usr/local/opt/node/bin/node': intel }), opts).path,
    ).toBe('/usr/local/opt/node/bin/node');

    const brewEntry = `/opt/homebrew/Cellar/fiche/0.20.1/${BREW_ENTRY_REST}`;
    const optEntry = `/opt/homebrew/opt/fiche/${BREW_ENTRY_REST}`;
    const d = resolveStableServicePath(brewEntry, probeOf({ [brewEntry]: brewEntry, [optEntry]: brewEntry }), opts);
    expect(d.mapped).toBe(true);
    expect(d.path).toBe(optEntry);
  });

  it('keeps the original when opt/ links a different keg (upgrade without cleanup)', () => {
    const newer = '/opt/homebrew/Cellar/node/27.0.0/bin/node';
    const d = resolveStableServicePath(CELLAR_NODE, probeOf({ [CELLAR_NODE]: CELLAR_NODE, [OPT_NODE]: newer }), opts);
    expect(d).toMatchObject({ path: CELLAR_NODE, mapped: false, reason: 'opt-mismatch' });
    expect(d.detail).toBe(`Homebrew alias ${OPT_NODE} resolves to ${newer}, not ${CELLAR_NODE}`);
  });

  it('keeps the original when the opt/ alias or the Cellar path itself is missing', () => {
    expect(resolveStableServicePath(CELLAR_NODE, probeOf({ [CELLAR_NODE]: CELLAR_NODE }), opts)).toMatchObject({
      path: CELLAR_NODE,
      mapped: false,
      reason: 'opt-missing',
    });
    expect(resolveStableServicePath(CELLAR_NODE, probeOf({ [OPT_NODE]: CELLAR_NODE }), opts)).toMatchObject({
      path: CELLAR_NODE,
      mapped: false,
      reason: 'source-missing',
    });
  });

  it('leaves non-versioned paths alone and flags version-manager node binaries', () => {
    for (const p of [REPO_ENTRY, OPT_NODE, '/opt/homebrew/bin/node', SHIM]) {
      expect(resolveStableServicePath(p, probeOf({ [p]: p }), opts)).toMatchObject({
        path: p,
        mapped: false,
        reason: 'not-versioned',
      });
    }
    const nvm = `${HOME}/.nvm/versions/node/v22.22.0/bin/node`;
    expect(resolveStableServicePath(nvm, probeOf({ [nvm]: nvm }), opts)).toMatchObject({
      path: nvm,
      mapped: false,
      reason: 'version-manager',
    });
  });
});

describe('parsePlutilProgramArgumentsJson', () => {
  it('parses the exact `plutil -extract ProgramArguments json` output shape (escaped slashes)', () => {
    const stdout =
      '["\\/Users\\/u\\/.fiche\\/bin\\/fiche-launchd-exec","\\/opt\\/homebrew\\/Cellar\\/node\\/26.13.1_2\\/bin\\/node","\\/Users\\/u\\/src\\/inkling\\/dist\\/node.js"]';
    expect(parsePlutilProgramArgumentsJson(stdout)).toEqual({
      ok: true,
      programArguments: [SHIM, CELLAR_NODE, REPO_ENTRY],
    });
  });

  it('rejects malformed output strictly', () => {
    expect(parsePlutilProgramArgumentsJson('not json')).toMatchObject({ ok: false });
    expect(parsePlutilProgramArgumentsJson('[]')).toEqual({ ok: false, error: 'ProgramArguments is not a non-empty array' });
    expect(parsePlutilProgramArgumentsJson('{"a":1}')).toEqual({ ok: false, error: 'ProgramArguments is not a non-empty array' });
    expect(parsePlutilProgramArgumentsJson('["/a", 3]')).toEqual({
      ok: false,
      error: 'ProgramArguments contains a non-string or empty entry',
    });
    expect(parsePlutilProgramArgumentsJson('["/a", ""]')).toMatchObject({ ok: false });
  });
});

describe('assessServiceStatus', () => {
  const liveArgs = [SHIM, CELLAR_NODE, REPO_ENTRY];
  const base = (overrides: Partial<ServiceStatusInput> = {}): ServiceStatusInput => ({
    plistInstalled: true,
    plist: { ok: true, programArguments: liveArgs },
    probe: probeOf({
      [SHIM]: SHIM,
      [CELLAR_NODE]: CELLAR_NODE,
      [OPT_NODE]: CELLAR_NODE,
      [REPO_ENTRY]: REPO_ENTRY,
    }),
    home: HOME,
    cliVersion: '0.20.1',
    daemonVersion: '0.20.1',
    currentEntryPath: REPO_ENTRY,
    ...overrides,
  });

  it('live plist today: all paths exist, but the Cellar node pin is flagged with the install remedy', () => {
    const a = assessServiceStatus(base());
    expect(a.program_arguments).toEqual(liveArgs);
    expect(a.program_paths.map((p) => [p.index, p.path, p.exists, p.stability.reason])).toEqual([
      [0, SHIM, true, 'not-versioned'],
      [1, CELLAR_NODE, true, 'mapped-to-opt'],
      [2, REPO_ENTRY, true, 'not-versioned'],
    ]);
    expect(a.version_mismatch).toBe(false);
    expect(a.issues).toEqual([
      {
        code: 'plist_path_versioned',
        severity: 'warning',
        message: `LaunchAgent pins a versioned Homebrew path ${CELLAR_NODE}; it breaks after \`brew upgrade\` cleanup. Stable alias: ${OPT_NODE}`,
        remedy: 'fiche service install',
        path: CELLAR_NODE,
      },
    ]);
  });

  it('after `brew upgrade node` + cleanup: the pinned node is missing -> error', () => {
    const newer = '/opt/homebrew/Cellar/node/27.0.0/bin/node';
    const a = assessServiceStatus(
      base({ probe: probeOf({ [SHIM]: SHIM, [OPT_NODE]: newer, [REPO_ENTRY]: REPO_ENTRY }), daemonVersion: null }),
    );
    expect(a.program_paths[1]).toMatchObject({ path: CELLAR_NODE, exists: false });
    expect(a.issues).toEqual([
      {
        code: 'plist_path_missing',
        severity: 'error',
        message: `LaunchAgent program path does not exist: ${CELLAR_NODE} (launchd cannot start the daemon)`,
        remedy: 'fiche service install',
        path: CELLAR_NODE,
      },
    ]);
    expect(a.version_mismatch).toBeNull();
  });

  it('upgrade without cleanup: pinned keg still exists but opt/ moved on -> outdated-keg warning', () => {
    const newer = '/opt/homebrew/Cellar/node/27.0.0/bin/node';
    const a = assessServiceStatus(
      base({ probe: probeOf({ [SHIM]: SHIM, [CELLAR_NODE]: CELLAR_NODE, [OPT_NODE]: newer, [REPO_ENTRY]: REPO_ENTRY }) }),
    );
    expect(a.issues).toHaveLength(1);
    expect(a.issues[0]).toMatchObject({ code: 'plist_path_versioned', remedy: 'fiche service install' });
    expect(a.issues[0]!.message).toContain(`resolves to ${newer}`);
  });

  it('a plist re-installed with stable paths is clean', () => {
    const a = assessServiceStatus(base({ plist: { ok: true, programArguments: [SHIM, OPT_NODE, REPO_ENTRY] } }));
    expect(a.issues).toEqual([]);
    expect(a.program_paths.every((p) => p.exists)).toBe(true);
  });

  it('flags version-manager pins and a Cellar path without an opt/ alias', () => {
    const nvm = `${HOME}/.nvm/versions/node/v22.22.0/bin/node`;
    const a = assessServiceStatus(
      base({
        plist: { ok: true, programArguments: [nvm, REPO_ENTRY] },
        probe: probeOf({ [nvm]: nvm, [REPO_ENTRY]: REPO_ENTRY }),
      }),
    );
    expect(a.issues).toHaveLength(1);
    expect(a.issues[0]).toMatchObject({ code: 'plist_path_versioned', severity: 'warning', path: nvm });
    expect(a.issues[0]!.remedy).toContain('fiche service install');

    const b = assessServiceStatus(
      base({ probe: probeOf({ [SHIM]: SHIM, [CELLAR_NODE]: CELLAR_NODE, [REPO_ENTRY]: REPO_ENTRY }) }),
    );
    expect(b.issues).toEqual([
      expect.objectContaining({ code: 'plist_path_versioned', remedy: null, path: CELLAR_NODE }),
    ]);
  });

  it('skips non-absolute arguments', () => {
    const a = assessServiceStatus(base({ plist: { ok: true, programArguments: [OPT_NODE, '--flag', REPO_ENTRY] } }));
    expect(a.program_paths.map((p) => p.index)).toEqual([0, 2]);
  });

  it('reports an unreadable plist as an error and does not invent program paths', () => {
    const a = assessServiceStatus(base({ plist: { ok: false, error: 'No value at that key path' }, daemonVersion: null }));
    expect(a.program_arguments).toBeNull();
    expect(a.program_paths).toEqual([]);
    expect(a.issues).toEqual([
      {
        code: 'plist_unreadable',
        severity: 'error',
        message: 'cannot read ProgramArguments from the LaunchAgent plist: No value at that key path',
        remedy: 'fiche service install',
      },
    ]);
  });

  it('no plist installed: no path checks at all', () => {
    const a = assessServiceStatus(base({ plistInstalled: false, plist: null, daemonVersion: null }));
    expect(a).toMatchObject({ program_arguments: null, program_paths: [], issues: [], version_mismatch: null });
  });

  it('version skew against the same install -> restart; against another install -> install', () => {
    const stableArgs = [SHIM, OPT_NODE, REPO_ENTRY];
    const same = assessServiceStatus(base({ plist: { ok: true, programArguments: stableArgs }, daemonVersion: '0.20.0' }));
    expect(same.version_mismatch).toBe(true);
    expect(same.issues).toEqual([
      {
        code: 'daemon_version_mismatch',
        severity: 'warning',
        message: 'daemon is outdated: running 0.20.0, this CLI is 0.20.1',
        remedy: 'fiche service restart',
      },
    ]);

    const brewEntry = `/opt/homebrew/opt/fiche/${BREW_ENTRY_REST}`;
    const other = assessServiceStatus(
      base({
        plist: { ok: true, programArguments: stableArgs },
        daemonVersion: '0.20.0',
        currentEntryPath: brewEntry,
        probe: probeOf({ [SHIM]: SHIM, [OPT_NODE]: CELLAR_NODE, [REPO_ENTRY]: REPO_ENTRY, [brewEntry]: '/x/fiche.js' }),
      }),
    );
    expect(other.issues).toEqual([
      {
        code: 'daemon_version_mismatch',
        severity: 'warning',
        message: `daemon runs 0.20.0 from ${REPO_ENTRY}, this CLI is 0.20.1 (${brewEntry})`,
        remedy: 'fiche service install',
      },
    ]);
  });

  it('treats a stabilised and a Cellar entry of the same file as the same install', () => {
    const cellarEntry = `/opt/homebrew/Cellar/fiche/0.20.0/${BREW_ENTRY_REST}`;
    const optEntry = `/opt/homebrew/opt/fiche/${BREW_ENTRY_REST}`;
    const a = assessServiceStatus(
      base({
        plist: { ok: true, programArguments: [OPT_NODE, cellarEntry] },
        probe: probeOf({ [OPT_NODE]: CELLAR_NODE, [cellarEntry]: cellarEntry, [optEntry]: cellarEntry }),
        currentEntryPath: optEntry,
        daemonVersion: '0.19.0',
      }),
    );
    expect(a.issues.find((i) => i.code === 'daemon_version_mismatch')?.remedy).toBe('fiche service restart');
  });
});

describe('human rendering', () => {
  it('renders issues and install notes as indented tagged lines', () => {
    expect(
      renderServiceIssueLines([
        { code: 'plist_path_missing', severity: 'error', message: 'gone', remedy: 'fiche service install' },
        { code: 'plist_path_versioned', severity: 'warning', message: 'pinned', remedy: null },
      ]),
    ).toEqual(['  [error] gone -> fix: fiche service install', '  [warn] pinned']);

    const probe = probeOf({ [CELLAR_NODE]: CELLAR_NODE, [OPT_NODE]: CELLAR_NODE, [REPO_ENTRY]: REPO_ENTRY });
    const nvm = `${HOME}/.nvm/versions/node/v22.22.0/bin/node`;
    expect(
      renderStablePathNotes([
        resolveStableServicePath(CELLAR_NODE, probe, { home: HOME }),
        resolveStableServicePath(REPO_ENTRY, probe, { home: HOME }),
        resolveStableServicePath(nvm, probeOf({ [nvm]: nvm }), { home: HOME }),
      ]),
    ).toEqual([
      `  [info] ${CELLAR_NODE} -> ${OPT_NODE} (node 26.13.1_2 via stable Homebrew alias ${OPT_NODE})`,
      `  [warn] kept versioned path ${nvm}: ${nvm} belongs to nvm; removing that version breaks the LaunchAgent`,
    ]);
  });
});

// ---- CLI wiring (read-only; fake health server; no launchctl) ---------------

const tsx = path.resolve(process.cwd(), 'node_modules/.bin/tsx');
const entry = path.resolve(process.cwd(), 'src/node.ts');

describe('fiche service CLI wiring', () => {
  it('install --dry-run pins the stabilised node path and reports each decision', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-svc-paths-'));
    try {
      const res = spawnSync(tsx, [entry, 'service', 'install', '--dry-run', '--json'], {
        env: {
          ...process.env,
          HOME: tmp,
          PORT: '1',
          FICHE_PLIST_PATH: path.join(tmp, 'LaunchAgents', 'x.plist'),
          FICHE_SERVICE_NO_LAUNCHCTL: '1',
        },
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      const json = JSON.parse(res.stdout) as {
        plist_xml: string;
        program_paths: Array<{ original: string; path: string; mapped: boolean; reason: string }>;
      };
      expect(json.program_paths).toHaveLength(2);
      const [execDecision, entryDecision] = json.program_paths;
      // tsx re-execs node; the daemon binary is whatever `process.execPath` is in that child.
      expect(path.isAbsolute(execDecision!.original)).toBe(true);
      expect(json.plist_xml).toContain(`<string>${execDecision!.path}</string>`);
      expect(json.plist_xml).toContain(`<string>${entryDecision!.path}</string>`);
      if (execDecision!.mapped) {
        expect(json.plist_xml).not.toContain(`<string>${execDecision!.original}</string>`);
      }
      if (execDecision!.original.includes('/Cellar/')) {
        // On a Homebrew node the plist must carry the opt/ alias (or say why not).
        expect(execDecision!.mapped || ['opt-missing', 'opt-mismatch'].includes(execDecision!.reason)).toBe(true);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'status --json reads the plist via plutil, flags missing paths and daemon/CLI skew',
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fiche-svc-status-'));
      const server = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url === '/api/health' ? { ok: true, version: '0.0.0-test', pid: 4242 } : {}));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const addr = server.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        const missing = path.join(tmp, 'Cellar', 'node', '1.0.0', 'bin', 'node');
        const plistPath = path.join(tmp, 'x.plist');
        fs.writeFileSync(
          plistPath,
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0"><dict>',
            '<key>Label</key><string>x</string>',
            `<key>ProgramArguments</key><array><string>${missing}</string><string>${entry}</string></array>`,
            '</dict></plist>',
          ].join('\n'),
        );
        const run = (args: string[]) =>
          new Promise<{ status: number | null; stdout: string }>((resolve) => {
            // Async spawn so the in-process fake health server can answer.
            const child = spawn(tsx, [entry, 'service', 'status', ...args], {
              env: { ...process.env, HOME: tmp, PORT: String(port), FICHE_PLIST_PATH: plistPath },
            });
            let stdout = '';
            child.stdout.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
            child.on('close', (status) => resolve({ status, stdout }));
          });

        const jsonRun = await run(['--json']);
        expect(jsonRun.status).toBe(0);
        const json = JSON.parse(jsonRun.stdout) as {
          running: boolean;
          version: string;
          daemon_version: string;
          cli_version: string;
          version_mismatch: boolean;
          program_arguments: string[];
          program_paths: Array<{ path: string; exists: boolean }>;
          issues: Array<{ code: string; severity: string; path?: string; remedy: string | null }>;
        };
        expect(json.running).toBe(true);
        expect(json.version).toBe('0.0.0-test');
        expect(json.daemon_version).toBe('0.0.0-test');
        expect(typeof json.cli_version).toBe('string');
        expect(json.version_mismatch).toBe(true);
        expect(json.program_arguments).toEqual([missing, entry]);
        expect(json.program_paths).toEqual([
          expect.objectContaining({ path: missing, exists: false }),
          expect.objectContaining({ path: entry, exists: true }),
        ]);
        expect(json.issues.map((i) => i.code)).toEqual(['plist_path_missing', 'daemon_version_mismatch']);
        expect(json.issues[0]).toMatchObject({ severity: 'error', path: missing, remedy: 'fiche service install' });

        const human = await run([]);
        expect(human.status).toBe(0);
        expect(human.stdout).toContain('daemon=0.0.0-test');
        expect(human.stdout).toContain(`[error] LaunchAgent program path does not exist: ${missing}`);
        expect(human.stdout).toContain('[warn] ');
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('P10: planDetectedProviders keeps enabled providers additively by default and replaces first-party only under --exact', () => {
    const additive = planDetectedProviders({
      currentEnabled: ['anthropic', 'openai', 'openrouter'],
      detectedIds: ['google'],
      thirdPartyEnabled: ['openrouter'],
      exact: false,
    });
    expect(additive.nextEnabled).toEqual(['anthropic', 'openai', 'openrouter', 'google']);
    expect(additive.added).toEqual(['google']);
    expect(additive.kept).toEqual(['anthropic', 'openai', 'openrouter']);
    expect(additive.removed).toEqual([]);

    const exact = planDetectedProviders({
      currentEnabled: ['anthropic', 'openai', 'openrouter'],
      detectedIds: ['google'],
      thirdPartyEnabled: ['openrouter'],
      exact: true,
    });
    expect(exact.nextEnabled).toEqual(['google', 'openrouter']);
    expect(exact.added).toEqual(['google']);
    expect(exact.kept).toEqual(['openrouter']);
    expect(exact.removed).toEqual(['anthropic', 'openai']);
  });
});
