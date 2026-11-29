/**
 * P5: Single TypeScript version constant.
 *
 * `scripts/build.mjs` injects `__FICHE_VERSION__` and `__INKLING_VERSION__`
 * at bundle time from `package.json`. Under unbundled test/dev runners (`vitest`,
 * `tsx`), `FALLBACK_FICHE_VERSION` is used — keep only this one fallback literal
 * in TypeScript (guarded against `package.json` by `tests/wave3-4-catalog-warp-version.test.ts`).
 *
 * Workers/Edge-safe: pure TS, zero Node APIs.
 */

declare const __FICHE_VERSION__: string | undefined;
declare const __INKLING_VERSION__: string | undefined;

export const FALLBACK_FICHE_VERSION = '0.21.0';

export const FICHE_VERSION: string =
  typeof __FICHE_VERSION__ === 'string' && __FICHE_VERSION__.length > 0
    ? __FICHE_VERSION__
    : typeof __INKLING_VERSION__ === 'string' && __INKLING_VERSION__.length > 0
      ? __INKLING_VERSION__
      : FALLBACK_FICHE_VERSION;
