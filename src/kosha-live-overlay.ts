/**
 * Zero-release Day-0 Kosha live price overlay (Node-only).
 *
 * Watches `$KOSHA_REGISTRY` or `~/.kosha/registry.json` via lightweight
 * `statSync` mtime+size memoization and calls `setRuntimePriceOverlay(...)`
 * whenever a newer or expanded Kosha snapshot appears on disk. Compiled
 * `src/core/prices.generated.ts` remains the base seed so compiled `cwt`,
 * `cw1h`, and dated `chg` history steps are never lost.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PRICES, PRICE_ALIASES } from './core/prices.generated.js';
import {
  getRuntimePriceOverlay,
  priceMode,
  setRuntimePriceOverlay,
  type RuntimePriceOverlay,
} from './core/pricing.js';
import { buildKoshaPriceTable, type KoshaSnapshotLike } from './kosha-price-table.js';

export interface KoshaOverlayStatus {
  active: boolean;
  source: string | null;
  snapshot: string | null;
  discoveredAtMs: number;
  addedModels: number;
  updatedModels: number;
  lastCheckedAt: string | null;
}

let cachedFile: string | null = null;
let cachedMtimeMs = -1;
let cachedSize = -1;
let lastCheckedAt: string | null = null;
let watchTimer: ReturnType<typeof setInterval> | null = null;

function resolveRegistryCandidate(): string | null {
  const envPath = process.env.KOSHA_REGISTRY?.trim();
  if (envPath) {
    const abs = path.resolve(envPath);
    if (fs.existsSync(abs)) return abs;
  }
  const homeDefault = path.join(os.homedir(), '.kosha', 'registry.json');
  if (fs.existsSync(homeDefault)) return homeDefault;
  return null;
}

export function resetKoshaLiveOverlayCache(): void {
  cachedFile = null;
  cachedMtimeMs = -1;
  cachedSize = -1;
  lastCheckedAt = null;
  setRuntimePriceOverlay(null);
}

/**
 * Check `~/.kosha/registry.json` (or `$KOSHA_REGISTRY`) and refresh the
 * runtime price overlay only when the file path, mtime, or byte size changed.
 */
export function refreshKoshaLiveOverlay(explicitPath?: string): KoshaOverlayStatus {
  lastCheckedAt = new Date().toISOString();
  const disableOverlay = /^(0|false|no|off)$/i.test(process.env.FICHE_KOSHA_OVERLAY ?? '');
  if (!explicitPath && disableOverlay) {
    if (cachedFile !== null) {
      resetKoshaLiveOverlayCache();
    }
    return getKoshaLiveOverlayStatus();
  }
  const forceOverlay = /^(1|true|yes|on)$/i.test(process.env.FICHE_KOSHA_OVERLAY ?? '');
  if (!explicitPath && priceMode() !== 'kosha' && !forceOverlay) {
    return getKoshaLiveOverlayStatus();
  }
  const target = explicitPath ? path.resolve(explicitPath) : resolveRegistryCandidate();
  if (!target) {
    if (cachedFile !== null) {
      resetKoshaLiveOverlayCache();
    }
    return {
      active: false,
      source: null,
      snapshot: null,
      discoveredAtMs: 0,
      addedModels: 0,
      updatedModels: 0,
      lastCheckedAt,
    };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(target);
    if (!st.isFile()) return getKoshaLiveOverlayStatus();
  } catch {
    return getKoshaLiveOverlayStatus();
  }

  if (cachedFile === target && cachedMtimeMs === st.mtimeMs && cachedSize === st.size) {
    return getKoshaLiveOverlayStatus();
  }

  let parsed: KoshaSnapshotLike;
  try {
    const raw = fs.readFileSync(target, 'utf8');
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return getKoshaLiveOverlayStatus();
    parsed = obj as KoshaSnapshotLike;
  } catch {
    return getKoshaLiveOverlayStatus();
  }

  const built = buildKoshaPriceTable(parsed, PRICES, PRICE_ALIASES);
  // Only store keys that are NEW or changed relative to compiled PRICES so lookup stays lean.
  const overlayPrices: Record<string, (typeof built.prices)[string]> = {};
  let addedModels = 0;
  let updatedModels = 0;
  for (const [id, row] of Object.entries(built.prices)) {
    const base = PRICES[id];
    if (!base) {
      overlayPrices[id] = row;
      addedModels += 1;
    } else if (JSON.stringify(base) !== JSON.stringify(row)) {
      overlayPrices[id] = row;
      updatedModels += 1;
    }
  }
  const overlayAliases: Record<string, string> = {};
  for (const [alias, targetId] of Object.entries(built.aliases)) {
    if (PRICE_ALIASES[alias] !== targetId) {
      overlayAliases[alias] = targetId;
    }
  }

  cachedFile = target;
  cachedMtimeMs = st.mtimeMs;
  cachedSize = st.size;

  const overlay: RuntimePriceOverlay = {
    prices: overlayPrices,
    aliases: overlayAliases,
    snapshot: built.snapshot,
    discoveredAtMs: built.discoveredAtMs,
    source: target,
    addedModels,
    updatedModels,
  };
  setRuntimePriceOverlay(addedModels > 0 || updatedModels > 0 || Object.keys(overlayAliases).length > 0 ? overlay : null);
  return getKoshaLiveOverlayStatus();
}

export function getKoshaLiveOverlayStatus(): KoshaOverlayStatus {
  const ov = getRuntimePriceOverlay();
  return {
    active: ov !== null,
    source: ov?.source ?? null,
    snapshot: ov?.snapshot ?? null,
    discoveredAtMs: ov?.discoveredAtMs ?? 0,
    addedModels: ov?.addedModels ?? 0,
    updatedModels: ov?.updatedModels ?? 0,
    lastCheckedAt,
  };
}

/** Start a lightweight unref'd polling timer (default 60s) to pick up Kosha updates live. */
export function startKoshaLiveOverlayWatcher(intervalMs = 60_000): () => void {
  refreshKoshaLiveOverlay();
  if (watchTimer) clearInterval(watchTimer);
  watchTimer = setInterval(() => {
    refreshKoshaLiveOverlay();
  }, intervalMs);
  watchTimer.unref?.();
  return () => {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  };
}
