import type { LoadingSign, SettleRecord, SettleResult } from "../../model/types";

/** Longest wait after a step when no pattern gives the move's limit (spec §5.4, a call). */
export const DEFAULT_WAIT_LIMIT_MS = 15_000;

/** How often the wait looks again once something started. */
export const POLL_MS = 250;

/** The in-page settle's limits (spec §6 idea 3): 80 ms of quiet, at most 800 ms, or 3 s while a page loads. */
export const SETTLE_OPTIONS = { quietMs: 80, maxMs: 800, loadingMaxMs: 3000 } as const;

export interface WaitDeps {
  settle: () => Promise<SettleResult>;
  loadingSigns: () => Promise<LoadingSign[]>;
  /** The move's done signal (a pattern's, or the step's expectation); absent: a quiet, loaded page. */
  doneSignal?: () => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Waits after one step (spec §5.4 "Waiting after a click, on every site"): one settle; when
 * nothing started (no new address, no new request, the page not loading, no loading sign) the
 * step is done. Otherwise looks again every 250 ms until the done signal holds (without one:
 * a settle that finds the page loaded) and no loading sign is left, or the limit passes; then
 * the record names what is still loading. Probe errors never fail the step: a settle that
 * throws right after the step counts as something started (the page was likely replaced), and
 * later as loaded; loading signs that cannot be read count as none.
 */
export async function waitAfterStep(deps: WaitDeps, limitMs = DEFAULT_WAIT_LIMIT_MS): Promise<SettleRecord> {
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
  if (!started) return { ms: elapsed(), endedBy: "nothing_started", limitMs, stillLoading: [] };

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
    if (done && signs.length === 0) return { ms: elapsed(), endedBy, limitMs, stillLoading: [] };
    const left = limitMs - elapsed();
    if (left <= 0) return { ms: elapsed(), endedBy: "limit", limitMs, stillLoading: signs };
    await deps.sleep(Math.min(POLL_MS, left));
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
