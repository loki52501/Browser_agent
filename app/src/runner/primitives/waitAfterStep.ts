import type { LoadingSign, SettleRecord, SettleResult } from "../../model/types";
import { progressed, type ProgressSnapshot } from "./progress";

/** Longest wait after a step when no pattern gives the move's limit (spec §5.4, a call). */
export const DEFAULT_WAIT_LIMIT_MS = 15_000;

/** Past the limit, a page that progressed since the last check gets this much more. */
export const EXTEND_MS = 5_000;

/** Past the limit, a page with no change for this long has stalled. */
export const STALL_MS = 20_000;

/** No wait goes past this, progress or not (a page whose text changes forever). */
export const MAX_WAIT_MS = 60_000;

/** How often the wait looks again once something started. */
export const POLL_MS = 250;

/** The in-page settle's limits (spec §6 idea 3): 80 ms of quiet, at most 800 ms, or 3 s while a page loads. */
export const SETTLE_OPTIONS = { quietMs: 80, maxMs: 800, loadingMaxMs: 3000 } as const;

export interface WaitDeps {
  settle: () => Promise<SettleResult>;
  loadingSigns: () => Promise<LoadingSign[]>;
  /** The move's done signal (a pattern's, or the step's expectation); absent: a quiet, loaded page. */
  doneSignal?: () => Promise<boolean>;
  /** A cheap look at the page; with it, a page still loading at the limit is waited on while it progresses. */
  progress?: () => Promise<ProgressSnapshot>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Waits after one step (spec §5.4 "Waiting after a click, on every site"): one settle; when
 * nothing started (no new address, no new request, the page not loading, no loading sign) the
 * step is done. Otherwise looks again every 250 ms until the done signal holds (without one:
 * a settle that finds the page loaded) and no loading sign is left, or the limit passes; then
 * the record names what is still loading. With a progress probe, a page still loading at the
 * limit is looked at again: one that changed since the last look gets 5 s more, one with no
 * change for `stallMs` ends the wait as "stalled". Probe errors never fail the step: a settle that
 * throws right after the step counts as something started (the page was likely replaced), and
 * later as loaded; loading signs that cannot be read count as none.
 */
export async function waitAfterStep(deps: WaitDeps, limitMs = DEFAULT_WAIT_LIMIT_MS, stallMs = STALL_MS): Promise<SettleRecord> {
  const start = deps.now();
  const elapsed = () => deps.now() - start;
  const signsNow = async (): Promise<LoadingSign[]> => {
    try {
      return await deps.loadingSigns();
    } catch {
      return [];
    }
  };

  let first: SettleResult | null = null;
  try {
    first = await deps.settle();
  } catch {
    first = null;
  }
  let signs = await signsNow();
  const started = first === null || first.started.urlChanged || first.started.requests > 0 || first.started.loading || signs.length > 0;
  if (!started) return { ms: elapsed(), endedBy: "nothing_started", limitMs, extendedMs: 0, stillLoading: [] };

  const look = async (): Promise<ProgressSnapshot | null> => {
    try {
      return (await deps.progress?.()) ?? null;
    } catch {
      return null;
    }
  };
  let seen = deps.progress ? await look() : null;
  let changedAt = elapsed();
  let until = limitMs;
  const record = (endedBy: SettleRecord["endedBy"], stillLoading: LoadingSign[]): SettleRecord => {
    const ms = elapsed();
    return { ms, endedBy, limitMs, extendedMs: Math.max(0, ms - limitMs), stillLoading };
  };

  const endedBy = deps.doneSignal ? "done_signal" : "quiet";
  // Without a done signal, the page counts as done once a settle finds it loaded.
  let loaded = first !== null && !first.started.loading;
  for (;;) {
    let done: boolean;
    if (deps.doneSignal) {
      try {
        done = await deps.doneSignal();
      } catch {
        done = false;
      }
    } else {
      done = loaded;
    }
    if (done && signs.length === 0) return record(endedBy, []);
    if (elapsed() >= until) {
      if (!deps.progress || elapsed() >= MAX_WAIT_MS) return record("limit", signs);
      const now = await look();
      if (now && seen && progressed(seen, now)) {
        changedAt = elapsed();
        until = Math.min(changedAt + EXTEND_MS, MAX_WAIT_MS);
      } else if (elapsed() - changedAt >= stallMs) {
        return record("stalled", signs);
      } else {
        until = Math.min(elapsed() + 1_000, changedAt + stallMs, MAX_WAIT_MS);
      }
      seen = now ?? seen;
    }
    await deps.sleep(Math.min(POLL_MS, Math.max(until - elapsed(), 0)) || POLL_MS);
    if (!deps.doneSignal) {
      try {
        loaded = !(await deps.settle()).started.loading;
      } catch {
        loaded = true;
      }
    }
    signs = await signsNow();
  }
}

/** How long a tool call spent waiting on pages, and the most telling way a wait ended. */
export interface WaitSummary {
  waitedMs: number;
  extendedMs: number;
  endedBy: SettleRecord["endedBy"] | null;
}

const ENDED_RANK: Record<SettleRecord["endedBy"], number> = { nothing_started: 0, quiet: 1, done_signal: 2, limit: 3, stalled: 4 };

export function waitSummary(records: readonly SettleRecord[]): WaitSummary {
  let endedBy: SettleRecord["endedBy"] | null = null;
  for (const r of records) if (endedBy === null || ENDED_RANK[r.endedBy] > ENDED_RANK[endedBy]) endedBy = r.endedBy;
  return {
    waitedMs: records.reduce((n, r) => n + r.ms, 0),
    extendedMs: records.reduce((n, r) => n + (r.extendedMs ?? 0), 0),
    endedBy,
  };
}
