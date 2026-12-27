/**
 * Atomic, 0o600 disk persistence for the closed-loop RSI Governor (`~/.fiche/rsi-state.json`).
 *
 * Node-only module: never imported from `src/core/`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  hydrateRsiState,
  isRsiStateDirty,
  markRsiStateClean,
  serializeRsiState,
} from './core/rsi-governor.js';

export function resolveRsiStatePath(eventsFile?: string): string {
  const override = process.env.FICHE_RSI_STATE?.trim();
  if (override) return path.resolve(override);
  if (eventsFile) return path.join(path.dirname(eventsFile), 'rsi-state.json');
  return path.join(os.homedir(), '.fiche', 'rsi-state.json');
}

export function loadRsiStateFile(filePath: string): number {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return hydrateRsiState(JSON.parse(raw));
  } catch {
    return 0;
  }
}

export function saveRsiStateFile(filePath: string): boolean {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeRsiState(), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    markRsiStateClean();
    return true;
  } catch {
    return false;
  }
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let configuredPath: string | null = null;

export function configureRsiPersistence(filePath: string | null): void {
  configuredPath = filePath;
  if (filePath) {
    loadRsiStateFile(filePath);
  }
}

export function scheduleRsiSave(delayMs = 5_000): void {
  if (!configuredPath || !isRsiStateDirty() || flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (configuredPath && isRsiStateDirty()) {
      saveRsiStateFile(configuredPath);
    }
  }, delayMs);
  flushTimer.unref?.();
}

export function flushRsiState(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (configuredPath && isRsiStateDirty()) {
    saveRsiStateFile(configuredPath);
  }
}
