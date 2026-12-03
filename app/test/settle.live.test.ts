import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { SettleRecord, SettleResult } from "../src/model/types";
import { SETTLE_OPTIONS, waitAfterStep } from "../src/runner/primitives/waitAfterStep";

// Real sites only (owner rule). Assertions hold whatever the pages show today.
const FANDANGO = "https://www.fandango.com/avengers-doomsday-2026-237176/movie-overview?zip=94103";
const WIKIPEDIA = "https://en.wikipedia.org/wiki/Avengers:_Doomsday";
const DATE_BUTTON = /^(MON|TUES|WEDNES|THURS|FRI|SATUR|SUN)DAY, ([A-Z]+) (\d{1,2})$/i;

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("settling and waiting after a step on real sites (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "settle-live-"));
    // The installed Chrome, as the app runs it: real sites block the bundled test browser.
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      profileDir,
      session: `settle-live-${Date.now()}`,
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  /** waitAfterStep on the real engine, keeping every settle it saw. */
  async function waitNow(doneSignal?: () => Promise<boolean>): Promise<{ rec: SettleRecord; settles: SettleResult[] }> {
    const settles: SettleResult[] = [];
    const rec = await waitAfterStep({
      settle: async () => {
        const s = await engine.settle(SETTLE_OPTIONS);
        settles.push(s);
        return s;
      },
      loadingSigns: () => engine.loadingSigns(),
      ...(doneSignal ? { doneSignal } : {}),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    return { rec, settles };
  }

  async function openTolerant(url: string): Promise<void> {
    try {
      await engine.open(url);
    } catch (err) {
      // fandango.com's load event can take longer than the CLI's 25 s; the page is there by then.
      if (!/timed out|no response came back/i.test(String(err))) throw err;
    }
  }

  function checkSettleShape(s: SettleResult) {
    expect(s.tookMs).toBeGreaterThanOrEqual(0);
    // At most 800 ms, or 3 s while the page loads (a little slack for the timer).
    expect(s.tookMs).toBeLessThanOrEqual(SETTLE_OPTIONS.loadingMaxMs + 200);
    expect(s.started.requests).toBeGreaterThanOrEqual(0);
    expect(s.mutations).toBeGreaterThanOrEqual(0);
  }

  it("wikipedia.org: an idle page reads as nothing started; a link click is waited for until the new page settles", async () => {
    await openTolerant(WIKIPEDIA);
    const afterOpen = await waitNow();
    expect(afterOpen.rec.endedBy).not.toBe("limit");
    // The first settle in a new document counts as a new address.
    expect(afterOpen.settles[0].started.urlChanged).toBe(true);
    afterOpen.settles.forEach(checkSettleShape);

    // Nothing was done: within three tries (a stray beacon may fire), the page reads as nothing started.
    const idle: SettleRecord[] = [];
    for (let i = 0; i < 3 && !idle.some((r) => r.endedBy === "nothing_started"); i++) idle.push((await waitNow()).rec);
    expect(idle.map((r) => r.endedBy)).toContain("nothing_started");
    expect(await engine.loadingSigns()).toEqual([]);

    const snap = await engine.snapshot();
    const link = snap.elements.find((e) => e.role === "link" && /^Marvel (Studios|Comics|Cinematic Universe)$/.test(e.name));
    expect(link, "an article link to follow").toBeDefined();
    const before = await engine.url();
    // The article links the same page more than once; take the first.
    const [out] = await engine.act([{ action: "click", role: "link", name: link!.name, nth: 0 }]);
    expect(out.ok, out.error).toBe(true);
    const { rec, settles } = await waitNow();
    expect(rec.endedBy).toBe("quiet");
    expect(rec.ms).toBeLessThan(rec.limitMs);
    expect(rec.stillLoading).toEqual([]);
    expect(settles[0].started.urlChanged).toBe(true);
    const after = await engine.url();
    expect(after).not.toBe(before);
    expect(decodeURIComponent(after)).toContain(link!.name.replace(/ /g, "_"));
  }, 180_000);

  it("wikipedia.org: loading sign outside main content is ignored", async () => {
    await openTolerant(WIKIPEDIA);
    await waitNow();
    expect(await engine.loadingSigns()).toEqual([]);
    // Spinners put into the real page's own footer and into a block labelled as an ad are not
    // signs; the same spinner in the article is.
    const put = (where: string) =>
      `(function () {
        var host = ${where};
        if (!host) return "no host";
        var s = document.createElement("div");
        s.className = "agent-test-mark loading-spinner";
        s.style.cssText = "display:block;width:24px;height:24px;border:3px solid #999";
        host.appendChild(s);
        return "ok";
      })()`;
    const evalJs = async (js: string) => {
      const res = await (engine as unknown as { run(a: string[]): Promise<{ code: number; stdout: string }> }).run([
        "eval",
        "-b",
        Buffer.from(js, "utf8").toString("base64"),
      ]);
      expect(res.code).toBe(0);
      return res.stdout.trim();
    };
    expect(await evalJs(put('document.querySelector("footer")'))).toContain("ok");
    expect(
      await evalJs(
        put(
          '(function(){var a=document.createElement("div");a.className="agent-test-mark";a.setAttribute("aria-label","Advertisement");(document.querySelector("#mw-content-text")||document.body).prepend(a);return a;})()',
        ),
      ),
    ).toContain("ok");
    expect(await engine.loadingSigns()).toEqual([]);

    expect(await evalJs(put('document.querySelector("#mw-content-text")'))).toContain("ok");
    const signs = await engine.loadingSigns();
    expect(signs).toEqual([{ kind: "spinner", detail: "div.agent-test-mark" }]);
    await evalJs('document.querySelectorAll(".agent-test-mark").forEach(function (e) { e.remove(); }), "ok"');
    expect(await engine.loadingSigns()).toEqual([]);
  }, 180_000);

  it("fandango.com: a date click that loads showtimes behind a placeholder is waited for until it clears", async () => {
    await openTolerant(FANDANGO);
    expect((await waitNow()).rec.endedBy).not.toBe("limit");

    // The privacy banner covers the page on a first visit; close it if it is there.
    let snap = await engine.snapshot();
    for (const name of ["Continue", "Accept Cookies", "Accept All Cookies", "Accept"]) {
      if (snap.elements.some((e) => e.role === "button" && e.name === name)) {
        await engine.act([{ action: "click", role: "button", name }]);
        await waitNow();
        snap = await engine.snapshot();
        break;
      }
    }
    const date = snap.elements.find((e) => e.role === "button" && DATE_BUTTON.test(e.name) && !/selected/i.test(e.name));
    expect(date, "a date button that is not the selected day").toBeDefined();
    const [out] = await engine.act([{ action: "click", role: "button", name: date!.name }]);
    expect(out.ok, out.error).toBe(true);

    // Done when the address names a date and no loading sign is left in the showtimes.
    const { rec, settles } = await waitNow(async () => /[?&]date=\d{4}-\d{2}-\d{2}/.test(await engine.url()));
    expect(rec.endedBy).toBe("done_signal");
    expect(rec.ms).toBeLessThan(rec.limitMs);
    expect(rec.stillLoading).toEqual([]);
    // The click started something: a new address (history push) and requests for showtimes.
    expect(settles[0].started.urlChanged || settles[0].started.requests > 0).toBe(true);
    settles.forEach(checkSettleShape);
    expect(await engine.loadingSigns()).toEqual([]);
  }, 240_000);
});
