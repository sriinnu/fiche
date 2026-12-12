import type { PriceRow } from './prices.generated.js';

// Rows from the Nov 17 snapshot missing in the Dec 11 refresh. The
// boundary records when we observed the gap, not a provider retirement.
export const FIRST_MISSING_AT = Date.parse('2026-12-11T21:37:16.268Z');
export const PREVIOUS_PRICES: Readonly<Record<string, PriceRow>> = {
  "deep-research-pro-preview-12-2025": {"p":"google","in":2,"out":12,"cr":0.2},
  "gpt-5.3-codex-spark": {"p":"openai","in":1.75,"out":14,"cr":0.175},
  "qvq-max": {"p":"alibaba","in":1.2,"out":4.8},
  "qwen-mt-turbo": {"p":"alibaba","in":0.16,"out":0.49},
  "qwen-omni-turbo": {"p":"alibaba","in":0.07,"out":0.27},
  "qwen-omni-turbo-realtime": {"p":"alibaba","in":0.27,"out":1.07},
  "qwen-vl-max": {"p":"alibaba","in":0.8,"out":3.2},
  "qwen-vl-plus": {"p":"alibaba","in":0.21,"out":0.63},
  "qwen2-5-omni-7b": {"p":"alibaba","in":0.1,"out":0.4},
  "qwen3-14b": {"p":"alibaba","in":0.35,"out":1.4},
  "qwen3-235b-a22b": {"p":"alibaba","in":0.7,"out":2.8},
  "qwen3-32b": {"p":"alibaba","in":0.7,"out":2.8},
  "qwen3-8b": {"p":"alibaba","in":0.18,"out":0.7},
  "qwen3-coder-30b-a3b-instruct": {"p":"alibaba","in":0.45,"out":2.25},
  "qwen3-coder-480b-a35b-instruct": {"p":"alibaba","in":1.5,"out":7.5},
  "qwen3-livetranslate-flash-realtime": {"p":"alibaba","in":10,"out":10},
  "qwen3-omni-flash-realtime": {"p":"alibaba","in":0.52,"out":1.99},
  "qwen3-vl-235b-a22b": {"p":"alibaba","in":0.7,"out":2.8},
  "qwen3.6-max-preview": {"p":"alibaba","in":1.3,"out":7.8,"cr":0.13,"cw":1.625},
};
