import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import { idleEngine } from "../src/adapters/engine/idleEngine";

function fakeEngine(log: string[], id: number): Engine {
  return {
    start: async () => void log.push(`start ${id}`),
    stop: async () => void log.push(`stop ${id}`),
    open: async (url: string) => void log.push(`open ${id} ${url}`),
    snapshot: async () => ({}) as never,
    act: async () => [],
    url: async () => `about:${id}`,
    screenshot: async () => undefined,
    pageState: async () => ({ value: null }),
  };
}

function setup(active = false) {
  const log: string[] = [];
  let made = 0;
  let t = 0;
  let busy = active;
  const engine = idleEngine({
    make: () => fakeEngine(log, ++made),
    idleMs: 1000,
    hasActiveTask: async () => busy,
    now: () => t,
    checkEveryMs: 1e9,
  });
  return { engine, log, tick: (ms: number) => (t += ms), setBusy: (b: boolean) => (busy = b), made: () => made };
}

describe("idleEngine", () => {
  it("keeps optional methods optional", () => {
    const { engine } = setup();
    expect(typeof engine.pageState).toBe("function");
    expect(engine.probePage).toBeUndefined();
    expect("pageState" in engine).toBe(true);
    expect("probePage" in engine).toBe(false);
  });

  it("stops an idle browser and relaunches a fresh engine on the next command", async () => {
    const { engine, log, tick, made } = setup();
    await engine.open("https://a.test");
    tick(500);
    expect(await engine.idleCheck()).toBe(false);
    tick(600);
    expect(await engine.idleCheck()).toBe(true);
    expect(log).toEqual(["open 1 https://a.test", "stop 1"]);
    expect(await engine.url()).toBe("about:2");
    expect(made()).toBe(2);
  });

  it("never stops a browser that was not used", async () => {
    const { engine, tick, log } = setup();
    tick(10_000);
    expect(await engine.idleCheck()).toBe(false);
    expect(log).toEqual([]);
  });

  it("keeps the browser while the user has a task, however long it waits", async () => {
    const { engine, tick, setBusy } = setup(true);
    await engine.open("https://shop.test/cart");
    tick(60_000);
    expect(await engine.idleCheck()).toBe(false);
    setBusy(false);
    expect(await engine.idleCheck()).toBe(true);
  });
});
