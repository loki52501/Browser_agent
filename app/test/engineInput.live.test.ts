import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { PageElement } from "../src/model/types";

// Real sites only (owner rule). Where a real page has no such control (a native date input, a
// JavaScript confirm), the test adds one to the real page, as settle.live.test.ts adds spinners.
const WIKIPEDIA = "https://en.wikipedia.org/wiki/Avengers:_Doomsday";
const FANDANGO = "https://www.fandango.com/";

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("click checks, sturdier input and dialogs on real sites (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-input-live-"));
    // The installed Chrome, as the app runs it: real sites block the bundled test browser.
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      profileDir,
      session: `engine-input-live-${Date.now()}`,
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  async function openTolerant(url: string): Promise<void> {
    try {
      await engine.open(url);
    } catch (err) {
      // fandango.com's load event can take longer than the CLI's 25 s; the page is there by then.
      if (!/timed out|no response came back/i.test(String(err))) throw err;
    }
  }

  async function evalJs(js: string): Promise<string> {
    const res = await (engine as unknown as { run(a: string[]): Promise<{ code: number; stdout: string }> }).run([
      "eval",
      "-b",
      Buffer.from(js, "utf8").toString("base64"),
    ]);
    expect(res.code).toBe(0);
    return res.stdout.trim();
  }

  /** A fresh snapshot (the engine's ref cache is refilled from it). */
  async function elements(): Promise<PageElement[]> {
    return (await engine.snapshot({ screenshot: "never" })).elements;
  }

  it("wikipedia.org: the first open of a session lands on the address; a link is clickable", async () => {
    await openTolerant(WIKIPEDIA);
    expect(await engine.url()).toContain("en.wikipedia.org/wiki/Avengers");
    const link = (await elements()).find((e) => e.role === "link" && /^Marvel (Studios|Comics|Cinematic Universe)$/.test(e.name));
    expect(link, "an article link").toBeDefined();
    expect(await engine.checkClickable({ action: "click", role: "link", name: link!.name, nth: 0 })).toEqual({ ok: true });
  }, 120_000);

  it("wikipedia.org: a click on a link under a fixed banner fails naming the banner, and the page is not left", async () => {
    await openTolerant(WIKIPEDIA);
    const link = (await elements()).find((e) => e.role === "link" && /^Marvel (Studios|Comics|Cinematic Universe)$/.test(e.name));
    expect(link, "an article link").toBeDefined();
    // A full-screen fixed layer, as a cookie wall draws one, on the real article.
    expect(
      await evalJs(`(function () {
        var d = document.createElement("div");
        d.className = "agent-test-mark";
        d.setAttribute("role", "dialog");
        d.setAttribute("aria-label", "We value your privacy");
        d.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4)";
        d.innerHTML = "<button>Accept all</button>";
        document.body.appendChild(d);
        return "ok";
      })()`),
    ).toContain("ok");
    await elements();
    const before = await engine.url();
    const [out] = await engine.act([{ action: "click", role: "link", name: link!.name, nth: 0 }]);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('covered by "We value your privacy"');
    expect(await engine.url()).toBe(before);
    await evalJs('document.querySelectorAll(".agent-test-mark").forEach(function (e) { e.remove(); }), "ok"');
  }, 120_000);

  it("wikipedia.org: the search box takes typed text with key events and reads it back", async () => {
    await openTolerant(WIKIPEDIA);
    const isField = (e: PageElement) => /^(searchbox|combobox|textbox)$/.test(e.role) && /search/i.test(e.name);
    let all = await elements();
    if (!all.some(isField)) {
      // In a narrow window the skin folds the field behind a "Search" button or link.
      const opener = all.find((e) => /^(button|link)$/.test(e.role) && /^search$/i.test(e.name));
      if (opener) {
        await engine.act([{ action: "click", role: opener.role, name: opener.name }]);
        // Let the search overlay finish its transition before the field is looked at.
        await engine.settle({ quietMs: 300, maxMs: 3000, loadingMaxMs: 3000 }).catch(() => undefined);
      }
      all = await elements();
    }
    const box = all.find(isField);
    expect(box, `the search field among ${JSON.stringify(all.filter((e) => /search/i.test(e.name)))}`).toBeDefined();
    const step = { action: "fill" as const, role: box!.role, name: box!.name, value: "Avengers Doomsday" };
    expect(["combobox", "text"]).toContain(await engine.inputKind(step));
    const res = await engine.typeText(step, "Avengers Doomsday");
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.readBack).toBe("Avengers Doomsday");
    // The autocomplete list reacts to key events: suggestions appear.
    await new Promise((r) => setTimeout(r, 1500));
    const after = await elements();
    expect(after.some((e) => /^(option|link)$/.test(e.role) && /avengers/i.test(e.name))).toBe(true);
  }, 120_000);

  it("fandango.com: typing into the site search reaches the field the page focuses", async () => {
    await openTolerant(FANDANGO);
    let els = await elements();
    for (const name of ["Continue", "Accept Cookies", "Accept All Cookies", "Accept"]) {
      if (els.some((e) => e.role === "button" && e.name === name)) {
        await engine.act([{ action: "click", role: "button", name }]);
        els = await elements();
        break;
      }
    }
    const field = els.find((e) => /^(searchbox|combobox|textbox)$/.test(e.role) && /search|movie|theater/i.test(e.name));
    expect(field, "a search field").toBeDefined();
    const res = await engine.typeText({ action: "fill", role: field!.role, name: field!.name, value: "Avengers" }, "Avengers");
    expect(res.readBack, JSON.stringify(res)).toBe("Avengers");
    expect(res.ok).toBe(true);
  }, 180_000);

  it("wikipedia.org: a native date and a native select are set directly and read back", async () => {
    await openTolerant(WIKIPEDIA);
    expect(
      await evalJs(`(function () {
        var host = document.querySelector("#mw-content-text") || document.body;
        var w = document.createElement("div");
        w.className = "agent-test-mark";
        w.innerHTML = '<label>Show date <input type="date" id="agent-test-date"></label>' +
          '<label>Seats <select id="agent-test-seats"><option value="1">One seat</option><option value="2">Two seats</option></select></label>';
        host.prepend(w);
        window.__agentChanged = 0;
        document.getElementById("agent-test-date").addEventListener("change", function () { window.__agentChanged++; });
        return "ok";
      })()`),
    ).toContain("ok");
    const els = await elements();
    const date = els.find((e) => /Show date/.test(e.name));
    const seats = els.find((e) => e.role === "combobox" && /Seats/.test(e.name));
    expect(date, "the date field").toBeDefined();
    expect(seats, "the seats select").toBeDefined();
    const dateStep = { action: "fill" as const, role: date!.role, name: date!.name, value: "2026-12-18" };
    expect(await engine.inputKind(dateStep)).toBe("native_date");
    expect(await engine.setValueDirect(dateStep, "2026-12-18")).toBe(true);
    expect(await evalJs('document.getElementById("agent-test-date").value')).toContain("2026-12-18");
    expect(await evalJs("String(window.__agentChanged)")).not.toContain('"0"');

    await elements();
    const seatStep = { action: "select" as const, role: seats!.role, name: seats!.name, value: "Two seats" };
    expect(await engine.inputKind(seatStep)).toBe("native_select");
    expect(await engine.setValueDirect(seatStep, "Two seats")).toBe(true);
    expect(await evalJs('document.getElementById("agent-test-seats").value')).toContain("2");
    await evalJs('document.querySelectorAll(".agent-test-mark").forEach(function (e) { e.remove(); }), "ok"');
  }, 120_000);

  it("wikipedia.org: a click that opens a confirm returns it as a dialog, answered by the dialog command", async () => {
    await openTolerant(WIKIPEDIA);
    expect(
      await evalJs(`(function () {
        var b = document.createElement("button");
        b.className = "agent-test-mark";
        b.textContent = "Delete list";
        b.addEventListener("click", function () { window.__agentAnswer = String(confirm("Are you sure?")); });
        (document.querySelector("#mw-content-text") || document.body).prepend(b);
        return "ok";
      })()`),
    ).toContain("ok");
    await elements();
    const [out] = await engine.act([{ action: "click", role: "button", name: "Delete list" }]);
    expect(out.ok, out.error).toBe(true);
    expect(out.dialog).toEqual({ message: "Are you sure?" });
    await engine.dialog({ accept: false });
    expect(await evalJs("String(window.__agentAnswer)")).toContain("false");
    await evalJs('document.querySelectorAll(".agent-test-mark").forEach(function (e) { e.remove(); }), "ok"');
  }, 120_000);
});
