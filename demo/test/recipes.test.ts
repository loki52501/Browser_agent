import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileRecipes, groupByPage } from "../src/recipes";
import { interpret } from "../src/channels/terminal";

const click = (name: string) => ({ action: "click" as const, role: "button", name });

describe("groupByPage", () => {
  it("groups consecutive steps by path and keeps their order", () => {
    expect(groupByPage([{ step: click("a"), path: "/" }, { step: click("b"), path: "/cart" }, { step: click("c"), path: "/cart" }]))
      .toEqual([{ path: "/", steps: [click("a")] }, { path: "/cart", steps: [click("b"), click("c")] }]);
  });
});

describe("FileRecipes", () => {
  it("returns null when empty and the newest recipe after saving", async () => {
    const store = new FileRecipes(mkdtempSync(join(tmpdir(), "recipes-")));
    expect(store.latest()).toBeNull();
    store.save("first", [{ step: click("a"), path: "/" }]);
    await new Promise((r) => setTimeout(r, 5));
    store.save("second", [{ step: click("b"), path: "/" }]);
    expect(store.latest()).toEqual({ goal: "second", pages: [{ path: "/", steps: [click("b")] }] });
  });
});

describe("interpret", () => {
  it("reads approvals only while one is pending", () => {
    expect(interpret(" Y ", true)).toEqual({ kind: "approve" });
    expect(interpret("no", true)).toEqual({ kind: "cancel" });
    expect(interpret("y", false)).toEqual({ kind: "goal", goal: "y" });
  });
  it("reads replay and goals", () => {
    expect(interpret("Same order again", false)).toEqual({ kind: "replay" });
    expect(interpret("buy the kit bag", false)).toEqual({ kind: "goal", goal: "buy the kit bag" });
    expect(interpret("   ", false)).toEqual({ kind: "ignore" });
  });
});
