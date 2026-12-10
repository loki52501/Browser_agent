import type { Range } from "../api/types";

/** The time ranges every screen shares, kept in the address as ?range=. */
export const RANGES = {
  "1h": { label: "Last hour", ms: 3_600_000 },
  "24h": { label: "Last 24 hours", ms: 86_400_000 },
  "7d": { label: "Last 7 days", ms: 7 * 86_400_000 },
  "30d": { label: "Last 30 days", ms: 30 * 86_400_000 },
} as const;

export type RangeKey = keyof typeof RANGES;
export const DEFAULT_RANGE: RangeKey = "24h";

/** Security reads a week by default: a slow password guesser shows over days, not one afternoon. */
export function defaultRangeFor(path: string): RangeKey {
  return path === "/monitor/security" ? "7d" : DEFAULT_RANGE;
}

export function rangeKey(params: URLSearchParams, fallback: RangeKey = DEFAULT_RANGE): RangeKey {
  const k = params.get("range");
  return k && k in RANGES ? (k as RangeKey) : fallback;
}

/** The range as epoch ms, rounded to the minute so the same address asks the same question. */
export function toRange(key: RangeKey): Range {
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  return { from: to - RANGES[key].ms, to };
}
