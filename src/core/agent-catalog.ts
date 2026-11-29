/**
 * P9: Single shared catalog of supported coding-agent CLIs & macOS desktop bundles.
 *
 * Consumed by:
 * - `src/warp/app-launch.ts` (bundle resolution, framework detection, shell-init wrappers)
 * - `src/node.ts` (`fiche agents --json`)
 * - `apps/macos-bar` (`FicheBar` consumes `fiche agents --json` instead of drifting)
 *
 * Workers/Edge-safe: pure static catalog & lookup helpers, zero `node:*` imports.
 */

export type DesktopAppFramework = 'electron' | 'tauri' | 'native' | 'codex';

export interface DesktopAgentSpec {
  readonly id: string;
  readonly name: string;
  readonly displayName: string;
  readonly bundleAliases: readonly string[];
  readonly bundleIds: readonly string[];
  readonly framework: DesktopAppFramework;
  readonly proxyFlagSupported: boolean;
  readonly notes?: string;
}

export interface CliAgentSpec {
  readonly id: string;
  readonly command: string;
  readonly displayName: string;
  readonly shellAlias: string;
  readonly providerHint: string;
  readonly supportsWarp: boolean;
}

export const DESKTOP_AGENT_CATALOG: readonly DesktopAgentSpec[] = [
  {
    id: 'antigravity',
    name: 'Antigravity',
    displayName: 'Antigravity',
    bundleAliases: ['Antigravity'],
    bundleIds: ['com.google.antigravity', 'dev.antigravity.app'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'antigravity-ide',
    name: 'Antigravity IDE',
    displayName: 'Antigravity IDE',
    bundleAliases: ['Antigravity IDE'],
    bundleIds: ['com.google.antigravity.ide'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'cursor',
    name: 'Cursor',
    displayName: 'Cursor',
    bundleAliases: ['Cursor'],
    bundleIds: ['com.todesktop.230313mzl4w4u92', 'com.cursor.Cursor'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'claude',
    name: 'Claude',
    displayName: 'Claude',
    bundleAliases: ['Claude'],
    bundleIds: ['com.anthropic.claudefordesktop'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'windsurf',
    name: 'Windsurf',
    displayName: 'Windsurf',
    bundleAliases: ['Windsurf'],
    bundleIds: ['com.exafunction.windsurf'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'vscode',
    name: 'Visual Studio Code',
    displayName: 'Visual Studio Code',
    bundleAliases: ['Visual Studio Code', 'VSCode', 'Code'],
    bundleIds: ['com.microsoft.VSCode'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'vscode-insiders',
    name: 'Visual Studio Code - Insiders',
    displayName: 'VS Code Insiders',
    bundleAliases: ['Visual Studio Code - Insiders'],
    bundleIds: ['com.microsoft.VSCodeInsiders'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'zed',
    name: 'Zed',
    displayName: 'Zed',
    bundleAliases: ['Zed'],
    bundleIds: ['dev.zed.Zed'],
    framework: 'native',
    proxyFlagSupported: false,
    notes: 'Native Rust/GPUI bundle — uses CA/proxy env rather than Chromium --proxy-server',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    displayName: 'OpenCode',
    bundleAliases: ['OpenCode'],
    bundleIds: ['ai.opencode.desktop'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    displayName: 'ChatGPT (Codex)',
    bundleAliases: ['ChatGPT'],
    bundleIds: ['com.openai.chat'],
    framework: 'codex',
    proxyFlagSupported: true,
  },
  {
    id: 'codex',
    name: 'Codex',
    displayName: 'Codex',
    bundleAliases: ['Codex'],
    bundleIds: ['com.openai.codex'],
    framework: 'codex',
    proxyFlagSupported: true,
  },
  {
    id: 'deepseek-harness',
    name: 'DeepSeek Harness',
    displayName: 'DeepSeek Harness',
    bundleAliases: ['DeepSeek Harness'],
    bundleIds: ['com.deepseek.harness'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'kimi-code',
    name: 'Kimi Code',
    displayName: 'Kimi Code',
    bundleAliases: ['Kimi Code'],
    bundleIds: ['com.moonshot.kimicode'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'minimax-code',
    name: 'MiniMax Code',
    displayName: 'MiniMax Code',
    bundleAliases: ['MiniMax Code'],
    bundleIds: ['com.minimax.code'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
  {
    id: 'cline',
    name: 'Cline',
    displayName: 'Cline',
    bundleAliases: ['Cline'],
    bundleIds: ['bot.cline.desktop', 'com.cline.app'],
    framework: 'tauri',
    proxyFlagSupported: false,
    notes: 'Tauri/WebKit bundle — uses CA/proxy env rather than Chromium --proxy-server',
  },
  {
    id: 'runic',
    name: 'Runic',
    displayName: 'Runic',
    bundleAliases: ['Runic'],
    bundleIds: ['dev.runic.app'],
    framework: 'electron',
    proxyFlagSupported: true,
  },
];

export const CLI_AGENT_CATALOG: readonly CliAgentSpec[] = [
  { id: 'claude', command: 'claude', displayName: 'Claude Code', shellAlias: 'fclaude', providerHint: 'Anthropic', supportsWarp: true },
  { id: 'codex', command: 'codex', displayName: 'OpenAI Codex CLI', shellAlias: 'fcodex', providerHint: 'OpenAI / ChatGPT', supportsWarp: true },
  { id: 'ribhu', command: 'ribhu', displayName: 'Ribhu', shellAlias: 'fribhu', providerHint: 'Multi-provider', supportsWarp: true },
  { id: 'kimi', command: 'kimi', displayName: 'Kimi CLI', shellAlias: 'fkimi', providerHint: 'Moonshot Kimi', supportsWarp: true },
  { id: 'agy', command: 'agy', displayName: 'Antigravity CLI', shellAlias: 'fagy', providerHint: 'Google / CloudCode', supportsWarp: true },
  { id: 'gemini', command: 'gemini', displayName: 'Gemini CLI', shellAlias: 'fgemini', providerHint: 'Google Gemini', supportsWarp: true },
  { id: 'opencode', command: 'opencode', displayName: 'OpenCode', shellAlias: 'fopencode', providerHint: 'Multi-provider', supportsWarp: true },
  { id: 'cursor-agent', command: 'cursor-agent', displayName: 'Cursor Agent', shellAlias: 'fcursor', providerHint: 'Cursor / Multi-provider', supportsWarp: true },
  { id: 'amp', command: 'amp', displayName: 'Amp CLI', shellAlias: 'famp', providerHint: 'Anthropic / OpenAI', supportsWarp: true },
  { id: 'pi', command: 'pi', displayName: 'Pi CLI', shellAlias: 'fpi', providerHint: 'Multi-provider', supportsWarp: true },
  { id: 'aider', command: 'aider', displayName: 'Aider', shellAlias: 'faider', providerHint: 'Multi-provider', supportsWarp: true },
];

export function matchDesktopAgentSpec(nameOrPath: string): DesktopAgentSpec | undefined {
  const base = nameOrPath
    .trim()
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.app$/i, '')
    .toLowerCase();
  if (!base) return undefined;
  return DESKTOP_AGENT_CATALOG.find(
    (entry) =>
      entry.id === base ||
      entry.name.toLowerCase() === base ||
      entry.bundleAliases.some((a) => a.toLowerCase() === base) ||
      entry.bundleIds.some((bid) => bid.toLowerCase() === base),
  );
}
