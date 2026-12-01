import { describe, expect, it } from "vitest";
import { AgentBrowserEngine, buildCommand } from "../src/engine/agentBrowser";

function engineWith(replies: Record<string, string>) {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    const key = Object.keys(replies).find((k) => args.includes(k)) ?? "";
    return { code: 0, stdout: replies[key] ?? "", stderr: "" };
  };
  const engine = new AgentBrowserEngine({
    allowedOrigin: "http://127.0.0.1:4100",
    chromePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    profileDir: "C:\\demo dir\\.profile",
    session: "demo",
    exec,
  });
  return { engine, calls };
}

describe("buildCommand", () => {
  it("builds one argument array per step", () => {
    expect(buildCommand({ action: "click", role: "button", name: "Add to cart" }, "@e3")).toEqual([
      "click",
      "@e3",
    ]);
    expect(
      buildCommand(
        { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
        "@e5",
      ),
    ).toEqual(["fill", "@e5", "Asha Rao"]);
    expect(
      buildCommand(
        { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
        "@e7",
      ),
    ).toEqual(["select", "@e7", "Short Handle (SH)", "--by", "label"]);
  });
});

describe("AgentBrowserEngine", () => {
  it("refuses to open another origin and runs nothing", async () => {
    const { engine, calls } = engineWith({});
    await expect(engine.open("https://example.com/")).rejects.toThrow(/origin/);
    expect(calls).toEqual([]);
  });
  it("passes paths with spaces as single arguments", async () => {
    const { engine, calls } = engineWith({});
    await engine.open("http://127.0.0.1:4100/");
    expect(calls[0]).toContain("C:\\demo dir\\.profile");
    expect(calls[0]).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  });
  it("stops at the first step that does not resolve, without running a batch", async () => {
    const { engine, calls } = engineWith({ snapshot: `@e3 [button] "Add to cart"` });
    const out = await engine.act([
      { action: "click", role: "button", name: "Add to cart" },
      { action: "click", role: "button", name: "Missing" },
      { action: "click", role: "button", name: "Add to cart" },
    ]);
    expect(out.map((o) => o.ok)).toEqual([false]);
    expect(out[0].error).toBe('not found: button "Missing"');
    expect(calls.some((c) => c.includes("batch"))).toBe(false);
  });
  it("runs resolved steps in one batch --bail --json call and maps results", async () => {
    const batchOut = JSON.stringify([
      { success: true, data: {} },
      { success: false, error: "element covered" },
    ]);
    const { engine, calls } = engineWith({
      snapshot: `@e5 [textbox] "Full name"\n@e7 [combobox] "Size"\n@e3 [button] "Add to cart"`,
      batch: batchOut,
    });
    const out = await engine.act([
      { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
      { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
      { action: "click", role: "button", name: "Add to cart" },
    ]);
    const batchCall = calls.find((c) => c.includes("batch"));
    expect(batchCall).toBeDefined();
    expect(batchCall).toContain("--bail");
    expect(batchCall).toContain("--json");
    expect(batchCall).toContain('fill @e5 "Asha Rao"');
    expect(batchCall).toContain('select @e7 "Short Handle (SH)" --by label');
    expect(batchCall).toContain("click @e3");
    expect(out.map((o) => o.ok)).toEqual([true, false, false]);
    expect(out[1].error).toBe("element covered");
    expect(out[2].error).toBeDefined();
  });
  it("reads elements, url, and title in snapshot()", async () => {
    const { engine } = engineWith({
      snapshot: `- heading "Willow & Co. Cricket Store" [ref=e1] [level=1]\n- link "Grade-A English Willow Bat" [ref=e2]`,
      url: "http://127.0.0.1:4100/\n",
      title: "Willow & Co. Cricket Store\n",
    });
    const snap = await engine.snapshot();
    expect(snap).toEqual({
      url: "http://127.0.0.1:4100/",
      title: "Willow & Co. Cricket Store",
      elements: [
        { ref: "@e1", role: "heading", name: "Willow & Co. Cricket Store" },
        { ref: "@e2", role: "link", name: "Grade-A English Willow Bat" },
      ],
    });
  });
});
