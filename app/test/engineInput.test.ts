import { describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import { buildInputKindProbe } from "../src/adapters/engine/probes";
import { FakeEngine } from "./fakes/engine";
import type { Step } from "../src/model/types";

type Reply = { code?: number; stdout?: string; stderr?: string };
type Handler = (cmd: string[], probe: string | null) => Reply | string | undefined;

const ok = (data: Record<string, unknown>) => JSON.stringify({ success: true, data, error: null });

/**
 * An engine on a scripted `Exec`: `handler` sees the command after the base arguments and,
 * for `eval -b`, the decoded probe source. Every command is kept in `sent`.
 */
function scripted(handler: Handler) {
  const sent: string[][] = [];
  const engine = new AgentBrowserEngine({
    allowedOrigin: "*",
    chromePath: "C:\\chrome.exe",
    profileDir: "C:\\profile",
    session: `engine-input-${Math.random()}`,
    exec: async (args) => {
      const cmd = args.slice(args.indexOf("--headed") + 1);
      sent.push(cmd);
      const probe = cmd[0] === "eval" && cmd[1] === "-b" ? Buffer.from(cmd[2], "base64").toString("utf8") : null;
      const r = handler(cmd, probe);
      if (r === undefined) return { code: 0, stdout: "", stderr: "" };
      if (typeof r === "string") return { code: 0, stdout: r, stderr: "" };
      return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  });
  return { engine, sent };
}

const click = (name: string): Step => ({ action: "click", role: "button", name });
const fill = (name: string, value: string): Step => ({ action: "fill", role: "textbox", name, value });
const BOX = ok({ x: 100, y: 200, width: 80, height: 30 });
const batchOk = (n = 1) => JSON.stringify(Array.from({ length: n }, () => ({ success: true, result: {} })));

describe("click target check (§6 idea 5)", () => {
  it("fails a covered click naming the cover", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Go" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return JSON.stringify({ state: "covered", coveredBy: "Accept cookies" });
      if (cmd[0] === "batch") return batchOk();
    });
    const [out] = await engine.act([click("Go")]);
    expect(out).toMatchObject({ ok: false, error: 'covered by "Accept cookies"' });
    // Checked twice: once as it stood, once after scrolling it to the centre.
    expect(sent.filter((c) => c[0] === "eval").length).toBe(2);
    expect(sent).toContainEqual(["scrollintoview", "@e3"]);
    expect(sent.some((c) => c[0] === "batch")).toBe(false);
  });

  it("scrolls an off-screen target to centre and clicks", async () => {
    const probes: string[] = [];
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Go" [ref=e4]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) {
        probes.push(probe);
        return JSON.stringify({ state: probes.length === 1 ? "offscreen" : "ok" });
      }
      if (cmd[0] === "batch") return batchOk();
    });
    const [out] = await engine.act([click("Go")]);
    expect(out.ok, out.error).toBe(true);
    expect(sent).toContainEqual(expect.arrayContaining(["scrollintoview", "@e4"]));
    const scrollAt = sent.findIndex((c) => c[0] === "scrollintoview");
    const batchAt = sent.findIndex((c) => c[0] === "batch");
    expect(scrollAt).toBeGreaterThan(-1);
    expect(batchAt).toBeGreaterThan(scrollAt);
    // The second check centres the element before it looks again.
    expect(probes[0]).toContain("var CENTRE = false");
    expect(probes[1]).toContain("var CENTRE = true");
  });

  it("fails a disabled target without clicking", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Go" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return JSON.stringify({ state: "disabled" });
    });
    const [out] = await engine.act([click("Go")]);
    expect(out).toMatchObject({ ok: false, error: 'button "Go" is disabled' });
    expect(sent.some((c) => c[0] === "batch")).toBe(false);
  });

  it("clicks as today when the check cannot tell", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Go" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return { code: 1, stderr: "eval failed" };
      if (cmd[0] === "batch") return batchOk();
    });
    const [out] = await engine.act([click("Go")]);
    expect(out.ok).toBe(true);
    expect(sent.some((c) => c[0] === "batch")).toBe(true);
  });

  it("checks a click before the steps of its batch and runs them first when it fails", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]\n- button "Go" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return JSON.stringify({ state: "covered", coveredBy: "Chat with us" });
      if (cmd[0] === "batch") return batchOk(cmd.length - 3);
    });
    const out = await engine.act([fill("City", "Berkeley"), click("Go")]);
    expect(out.map((o) => o.ok)).toEqual([true, false]);
    expect(out[1].error).toBe('covered by "Chat with us"');
    const batches = sent.filter((c) => c[0] === "batch");
    expect(batches).toHaveLength(1);
    expect(batches[0]).toContain('fill @e2 Berkeley');
    expect(batches[0]).not.toContain("click @e3");
  });

  it("the fake engine, like the real one, skips the steps after a refused click", async () => {
    const fake = new FakeEngine({ clickability: { Go: { ok: false, reason: "covered", coveredBy: "Accept cookies" } } });
    const out = await fake.act([click("Go"), fill("City", "a"), click("Next")]);
    expect(out.map((o) => o.error)).toEqual(['covered by "Accept cookies"', "skipped after earlier failure", "skipped after earlier failure"]);
    expect(out.every((o) => !o.ok)).toBe(true);
  });

  it("checkClickable reports the cover for a step", async () => {
    const { engine } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Go" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return JSON.stringify({ state: "covered", coveredBy: "Accept cookies" });
    });
    expect(await engine.checkClickable(click("Go"))).toEqual({ ok: false, reason: "covered", coveredBy: "Accept cookies" });
    expect(await engine.checkClickable({ action: "press", key: "Enter" })).toEqual({ ok: true });
  });
});

describe("sturdier input (§6 idea 6)", () => {
  it("types with key events and reports a read-back mismatch", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_MARK_PROBE")) return JSON.stringify({ marked: true });
      if (probe?.includes("INPUT_STATE_PROBE"))
        return JSON.stringify({ active: { isTarget: true, editable: true, name: "City", value: "Berkele" } });
      if (cmd[0] === "get" && cmd[1] === "value") return ok({ value: "Berkele" });
    });
    expect(await engine.typeText!(fill("City", "Berkeley"), "Berkeley")).toEqual({ ok: false, readBack: "Berkele", focusMovedTo: undefined });
    expect(sent).toContainEqual(["fill", "@e2", "--", ""]);
    expect(sent).toContainEqual(["type", "@e2", "--", "Berkele"]);
    expect(sent).toContainEqual(["press", "--", "y"]);
    expect(sent).toContainEqual(["get", "value", "@e2", "--json"]);
    const typeAt = sent.findIndex((c) => c[0] === "type");
    expect(sent.findIndex((c) => c[0] === "press")).toBeGreaterThan(typeAt);
  });

  it("follows focus into an overlay input and types there", async () => {
    let states = 0;
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Search" [ref=e5]\n- textbox "Search" [ref=e6]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_MARK_PROBE")) return JSON.stringify({ marked: true });
      if (probe?.includes("INPUT_STATE_PROBE")) {
        states++;
        const value = states === 1 ? "y" : "Avengers Doomsday";
        return JSON.stringify({ active: { isTarget: false, related: true, editable: true, name: "Search movies, theaters", value } });
      }
    });
    const res = await engine.typeText!(fill("Search", "Avengers Doomsday"), "Avengers Doomsday");
    expect(res).toEqual({ ok: true, readBack: "Avengers Doomsday", focusMovedTo: "Search movies, theaters" });
    // Typed again where the focus went: select all, the text, the last key.
    const after = sent.slice(sent.findIndex((c) => c[0] === "press"));
    expect(after).toContainEqual(["press", "--", "Control+a"]);
    expect(after).toContainEqual(["keyboard", "type", "--", "Avengers Doomsda"]);
    expect(after.filter((c) => c[0] === "press" && c[2] === "y").length).toBe(2);
  });

  it("reads the field's box after clearing it, and again when the mark finds nothing there", async () => {
    let marks = 0;
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- combobox "Search Wikipedia" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_MARK_PROBE")) return JSON.stringify({ marked: ++marks > 1 });
      if (probe?.includes("INPUT_STATE_PROBE"))
        return JSON.stringify({ active: { isTarget: true, related: true, editable: true, name: "Search Wikipedia", value: "ab" } });
      if (cmd[0] === "get" && cmd[1] === "value") return ok({ value: "ab" });
    });
    expect((await engine.typeText!({ action: "fill", role: "combobox", name: "Search Wikipedia", value: "ab" }, "ab")).ok).toBe(true);
    expect(marks).toBe(2);
    const clearAt = sent.findIndex((c) => c[0] === "fill");
    const boxes = sent.map((c, i) => (c[0] === "get" && c[1] === "box" ? i : -1)).filter((i) => i >= 0);
    expect(boxes).toHaveLength(2);
    expect(boxes[0]).toBeGreaterThan(clearAt);
  });

  it("does not type again into an unrelated field the page focused", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_MARK_PROBE")) return JSON.stringify({ marked: true });
      if (probe?.includes("INPUT_STATE_PROBE"))
        return JSON.stringify({ active: { isTarget: false, related: false, editable: true, name: "Promo code", value: "y" } });
    });
    const res = await engine.typeText!(fill("City", "Berkeley"), "Berkeley");
    expect(res).toEqual({ ok: false, readBack: null, focusMovedTo: "Promo code" });
    expect(sent.some((c) => c[0] === "keyboard")).toBe(false);
    expect(sent).not.toContainEqual(["press", "--", "Control+a"]);
    // The state probe asks whether the focused field sits in a pop-up or is linked to the target.
    const stateProbe = sent
      .filter((c) => c[0] === "eval")
      .map((c) => Buffer.from(c[2], "base64").toString("utf8"))
      .find((p) => p.includes("INPUT_STATE_PROBE"));
    expect(stateProbe).toContain("openPopups");
    expect(stateProbe).toContain("aria-controls");
  });

  it("reports a failed type or key command as a failure", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (cmd[0] === "type") return { code: 1, stderr: "element detached" };
      if (probe?.includes("INPUT_STATE_PROBE")) return JSON.stringify({ active: { isTarget: true, related: true, editable: true, name: "City", value: "" } });
    });
    expect(await engine.typeText!(fill("City", "Berkeley"), "Berkeley")).toEqual({ ok: false, readBack: null });
    expect(sent.some((c) => c[0] === "press")).toBe(false);

    const pressFails = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (cmd[0] === "press") return { code: 1, stderr: "no page" };
      if (probe?.includes("INPUT_STATE_PROBE")) return JSON.stringify({ active: { isTarget: true, related: true, editable: true, name: "City", value: "" } });
    });
    expect(await pressFails.engine.typeText!(fill("City", "Berkeley"), "Berkeley")).toEqual({ ok: false, readBack: null });
  });

  it("sends a last space as the Space key and never puts the text in an error", async () => {
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_STATE_PROBE")) return JSON.stringify({ active: { isTarget: true, editable: true, name: "City", value: "" } });
      if (cmd[0] === "get" && cmd[1] === "value") return ok({ value: "ab " });
    });
    expect((await engine.typeText!(fill("City", "ab "), "ab ")).ok).toBe(true);
    expect(sent).toContainEqual(["press", "--", "Space"]);

    const failing = scripted((cmd) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]';
      if (cmd[0] === "fill") return { code: 1, stderr: "not_editable: cannot be filled" };
    });
    expect(await failing.engine.typeText!(fill("City", "secret-123"), "secret-123")).toEqual({ ok: false, readBack: null });
    expect(failing.sent.some((c) => c[0] === "type")).toBe(false);
  });

  it("names the input kind of a step's target", async () => {
    const kinds: Record<string, string> = { e1: "native_select", e2: "native_date", e3: "combobox" };
    let lastRef = "";
    const { engine } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- combobox "Language" [ref=e1]\n- textbox "Date" [ref=e2]\n- combobox "City" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") {
        lastRef = cmd[2].slice(1);
        return BOX;
      }
      if (probe?.includes("INPUT_KIND_PROBE")) return JSON.stringify({ kind: kinds[lastRef] });
    });
    expect(await engine.inputKind!({ action: "select", role: "combobox", name: "Language", value: "Deutsch" })).toBe("native_select");
    expect(await engine.inputKind!(fill("Date", "2026-12-18"))).toBe("native_date");
    expect(await engine.inputKind!({ action: "fill", role: "combobox", name: "City", value: "x" })).toBe("combobox");
    expect(await engine.inputKind!(fill("Nowhere", "x"))).toBe("other");
  });

  it("looks again after a short wait when no element has the target's box yet", async () => {
    let kindProbes = 0;
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- combobox "Search Wikipedia" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_KIND_PROBE")) return JSON.stringify({ kind: ++kindProbes === 1 ? "unknown" : "combobox" });
    });
    expect(await engine.inputKind!({ action: "fill", role: "combobox", name: "Search Wikipedia", value: "x" })).toBe("combobox");
    expect(kindProbes).toBe(2);
    // The box is read again before the second look.
    expect(sent.filter((c) => c[0] === "get" && c[1] === "box").length).toBe(2);

    const never = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- combobox "Search Wikipedia" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_KIND_PROBE")) return JSON.stringify({ kind: "unknown" });
    });
    expect(await never.engine.inputKind!({ action: "fill", role: "combobox", name: "Search Wikipedia", value: "x" })).toBe("other");
  });

  it("the input kind probe tells a missing element from a non-input", () => {
    const src = buildInputKindProbe({ x: 1, y: 2, width: 3, height: 4 });
    expect(src).toContain('kind: "unknown"');
    expect(src).toContain('var kind = "other"');
  });

  it("sets a native select and a native date directly", async () => {
    let kind = "native_select";
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- combobox "Language" [ref=e1]\n- textbox "Date" [ref=e2]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_KIND_PROBE")) return JSON.stringify({ kind });
      if (cmd[0] === "select") return ok({ selected: ["de"] });
      if (cmd[0] === "fill") return ok({ filled: true });
      if (cmd[0] === "get" && cmd[1] === "value") return ok({ value: "2026-12-18" });
    });
    expect(await engine.setValueDirect!({ action: "select", role: "combobox", name: "Language", value: "Deutsch" }, "Deutsch")).toBe(true);
    expect(sent).toContainEqual(["select", "@e1", "--by", "label", "--", "Deutsch"]);
    kind = "native_date";
    expect(await engine.setValueDirect!(fill("Date", "2026-12-18"), "2026-12-18")).toBe(true);
    expect(sent).toContainEqual(["fill", "@e2", "--", "2026-12-18"]);
    kind = "text";
    expect(await engine.setValueDirect!(fill("Date", "2026-12-18"), "2026-12-18")).toBe(false);
  });

  it("sets a native date through its value setter when a part of it is the target", async () => {
    // Chrome's tree shows a date input as Day, Month, Year spin buttons: fill on one is refused.
    let probeValue: string | null = "2026-12-18";
    const { engine, sent } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- spinbutton "Month Month" [ref=e7]: 0';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("INPUT_KIND_PROBE")) return JSON.stringify({ kind: "native_date" });
      if (probe?.includes("SET_DATE_PROBE")) return JSON.stringify({ value: probeValue });
      if (cmd[0] === "fill") return { code: 1, stderr: "not_editable" };
    });
    const step: Step = { action: "fill", role: "spinbutton", name: "Month Month", value: "2026-12-18" };
    expect(await engine.setValueDirect!(step, "2026-12-18")).toBe(true);
    const probes = sent.filter((c) => c[0] === "eval").map((c) => Buffer.from(c[2], "base64").toString("utf8"));
    expect(probes.some((p) => p.includes("SET_DATE_PROBE") && p.includes('"2026-12-18"'))).toBe(true);
    probeValue = "";
    expect(await engine.setValueDirect!(step, "2026-12-18")).toBe(false);
  });
});

describe("dialogs (§6 idea 11)", () => {
  it("reports dialogOpened as a dialog outcome", async () => {
    const { engine } = scripted((cmd, probe) => {
      if (cmd[0] === "snapshot") return '- button "Delete" [ref=e3]';
      if (cmd[0] === "get" && cmd[1] === "box") return BOX;
      if (probe?.includes("CLICKABLE_PROBE")) return JSON.stringify({ state: "ok" });
      if (cmd[0] === "batch")
        return JSON.stringify([
          {
            command: ["click", "@e3"],
            success: true,
            result: { clicked: "@e3", dialogOpened: true },
            warning: 'A JavaScript confirm dialog is blocking the page: "Are you sure?"',
          },
        ]);
      if (cmd[0] === "dialog" && cmd[1] === "status") return ok({ hasDialog: true, message: "Are you sure?", type: "confirm" });
    });
    const [out] = await engine.act([click("Delete")]);
    expect(out.ok).toBe(true);
    expect(out.dialog).toEqual({ message: "Are you sure?" });
  });

  it("stops the batch at a dialog and leaves an auto-accepted alert alone", async () => {
    let hasDialog = true;
    const { engine } = scripted((cmd) => {
      if (cmd[0] === "snapshot") return '- textbox "City" [ref=e2]\n- textbox "Zip" [ref=e4]';
      if (cmd[0] === "batch")
        return JSON.stringify([
          { success: true, result: { dialogOpened: true }, warning: 'dialog is blocking the page: "Leave?"' },
          { success: false, error: "blocked by dialog" },
        ]);
      if (cmd[0] === "dialog") return ok(hasDialog ? { hasDialog: true, message: "Leave?" } : { hasDialog: false });
    });
    const out = await engine.act([fill("City", "a"), fill("Zip", "1")]);
    expect(out[0]).toMatchObject({ ok: true, dialog: { message: "Leave?" } });
    expect(out[1]).toMatchObject({ ok: false, error: "skipped: a page dialog is open" });

    hasDialog = false;
    const again = await engine.act([fill("City", "a"), fill("Zip", "1")]);
    expect(again[0].dialog).toBeUndefined();
  });

  it("answers dialogs with the browser's dialog command", async () => {
    const { engine, sent } = scripted(() => ok({ handled: true }));
    await engine.dialog!({ accept: true, text: "--yes" });
    await engine.dialog!({ accept: false });
    expect(sent).toEqual([
      ["dialog", "accept", "--", "--yes"],
      ["dialog", "dismiss"],
    ]);
    const failing = scripted(() => ({ code: 1, stderr: "no dialog" }));
    await expect(failing.engine.dialog!({ accept: true })).rejects.toThrow(/dialog accept failed/);
  });
});

describe("blank tab first (§6 idea 11)", () => {
  it("opens about:blank before the first address of a session only", async () => {
    const { engine, sent } = scripted(() => undefined);
    await engine.open("https://www.fandango.com/");
    await engine.open("https://www.amctheatres.com/");
    expect(sent).toEqual([
      ["open", "about:blank"],
      ["open", "https://www.fandango.com/"],
      ["open", "https://www.amctheatres.com/"],
    ]);
  });
});
