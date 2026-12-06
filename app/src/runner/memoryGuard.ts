import os from "node:os";

/**
 * Keeps the agents' browser tabs inside the server's RAM (a 4 GB box: each agent tab costs about
 * 100-250 MB). A helper opens its tab only when one more fits above the floor, and wraps up when
 * free memory falls under it.
 */
export interface MemoryGuard {
  /** Waits until one more tab fits; false when it never did within the wait, or `isCancelled()` turned true. */
  admitTab(isCancelled?: () => boolean): Promise<boolean>;
  /** Free memory is under the floor: running helpers should stop. */
  isLow(): boolean;
  freeMb(): number;
}

export interface MemoryGuardOptions {
  /** Never plan to go under this much free memory (MB). */
  floorMb: number;
  /** What one agent tab is expected to take (MB). */
  tabMb: number;
  /** How long a tab waits for memory before giving up (ms). */
  waitMs?: number;
  pollMs?: number;
  /** A just-admitted tab is still loading: count its cost for this long, until free memory shows it (ms). */
  loadingMs?: number;
  freeMb?: () => number;
  now?: () => number;
}

export function createMemoryGuard(opts: MemoryGuardOptions): MemoryGuard {
  const freeMb = opts.freeMb ?? (() => Math.floor(os.freemem() / 2 ** 20));
  const now = opts.now ?? Date.now;
  const waitMs = opts.waitMs ?? 60_000;
  const pollMs = opts.pollMs ?? 2_000;
  const loadingMs = opts.loadingMs ?? 20_000;
  let admittedAt: number[] = [];

  const fits = () => {
    admittedAt = admittedAt.filter((t) => now() - t < loadingMs);
    return freeMb() - admittedAt.length * opts.tabMb >= opts.floorMb + opts.tabMb;
  };

  return {
    async admitTab(isCancelled) {
      const deadline = now() + waitMs;
      for (;;) {
        if (isCancelled?.()) return false;
        if (fits()) {
          admittedAt.push(now());
          return true;
        }
        if (now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, pollMs));
      }
    },
    isLow: () => freeMb() < opts.floorMb,
    freeMb,
  };
}

/** Logs when free memory falls under the floor and when it recovers, checking every `everyMs`. */
export function watchMemory(guard: MemoryGuard, everyMs = 15_000, log: (line: string) => void = console.warn): () => void {
  let low = false;
  const timer = setInterval(() => {
    if (guard.isLow() === low) return;
    low = !low;
    log(
      low
        ? `[memory] low: ${guard.freeMb()} MB free; helpers stop and no new helper tabs open until it recovers`
        : `[memory] recovered: ${guard.freeMb()} MB free`,
    );
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
