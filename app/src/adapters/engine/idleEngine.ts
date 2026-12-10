import type { Engine } from "./Engine";

export interface IdleEngineOptions {
  /** A new engine for the same profile; building one launches nothing. */
  make(): Engine;
  /** Shut the browser after this long with no command. */
  idleMs: number;
  /** The user has a task that is running or waiting: keep their browser whatever the idle time. */
  hasActiveTask(): Promise<boolean>;
  now?: () => number;
  /** How often to look; default a minute. */
  checkEveryMs?: number;
  log?: (line: string) => void;
}

/**
 * A user's own browser that runs only while they use it. Commands go to the current engine (its
 * Chromium launches on the first one); after `idleMs` with no command and no active task it is
 * stopped and swapped for a fresh one, so the next command relaunches Chromium on the same profile
 * with its cookies. An idle user then costs no memory. Optional engine methods stay optional.
 */
export function idleEngine(opts: IdleEngineOptions): Engine & { idleCheck(): Promise<boolean> } {
  const now = opts.now ?? Date.now;
  let inner = opts.make();
  let used = false;
  let inFlight = 0;
  let lastUse = now();

  const idleCheck = async (): Promise<boolean> => {
    if (!used || inFlight > 0 || now() - lastUse < opts.idleMs) return false;
    if (await opts.hasActiveTask()) return false;
    if (inFlight > 0) return false;
    const old = inner;
    inner = opts.make();
    used = false;
    await old.stop().catch(() => undefined);
    opts.log?.("closed an idle browser");
    return true;
  };

  const timer = setInterval(() => void idleCheck().catch(() => undefined), opts.checkEveryMs ?? 60_000);
  timer.unref?.();

  const own: Record<string | symbol, unknown> = {
    idleCheck,
    start: () => inner.start(),
    stop: async () => {
      clearInterval(timer);
      used = false;
      await inner.stop();
    },
  };

  return new Proxy(own, {
    has: (_t, prop) => prop in own || prop in inner,
    get: (_t, prop) => {
      if (prop in own) return own[prop];
      const value = (inner as unknown as Record<string | symbol, unknown>)[prop];
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        inFlight++;
        used = true;
        const target = inner as unknown as Record<string | symbol, (...a: unknown[]) => unknown>;
        try {
          return await target[prop]!.apply(inner, args);
        } finally {
          inFlight--;
          lastUse = now();
        }
      };
    },
  }) as unknown as Engine & { idleCheck(): Promise<boolean> };
}
