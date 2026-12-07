import { describe, expect, it } from "vitest";
import { createMemoryGuard } from "../src/runner/memoryGuard";

describe("memory guard", () => {
  it("admits tabs while one more fits above the floor, counting tabs that are still loading", async () => {
    let free = 1000;
    let t = 0;
    const guard = createMemoryGuard({ floorMb: 400, tabMb: 250, waitMs: 0, loadingMs: 20_000, freeMb: () => free, now: () => t });
    expect(await guard.admitTab()).toBe(true); // 1000 free
    expect(await guard.admitTab()).toBe(true); // 1000 - 250 loading = 750
    expect(await guard.admitTab()).toBe(false); // 1000 - 500 loading = 500, under 400 + 250

    // The two tabs finished loading: free memory now shows them.
    t = 20_000;
    free = 500;
    expect(await guard.admitTab()).toBe(false);
    free = 700;
    expect(await guard.admitTab()).toBe(true);
  });

  it("waits for memory to free up, then admits", async () => {
    let free = 500;
    let t = 0;
    const guard = createMemoryGuard({
      floorMb: 400,
      tabMb: 250,
      waitMs: 10_000,
      pollMs: 1,
      freeMb: () => {
        t += 1_000;
        if (t >= 3_000) free = 900;
        return free;
      },
      now: () => t,
    });
    expect(await guard.admitTab()).toBe(true);
  });

  it("gives up when cancelled while waiting", async () => {
    const guard = createMemoryGuard({ floorMb: 400, tabMb: 250, waitMs: 60_000, pollMs: 1, freeMb: () => 100 });
    let polls = 0;
    expect(await guard.admitTab(() => ++polls > 3)).toBe(false);
  });

  it("is low under the floor", () => {
    let free = 450;
    const guard = createMemoryGuard({ floorMb: 400, tabMb: 250, freeMb: () => free });
    expect(guard.isLow()).toBe(false);
    free = 399;
    expect(guard.isLow()).toBe(true);
  });
});
