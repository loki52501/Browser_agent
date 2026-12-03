import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { PageStateRaw } from "../src/model/types";
import { renderPageView } from "../src/runner/primitives/pageView";

// Real sites only (owner rule): facts asserted here hold on the live pages whatever is showing today.
const FANDANGO = "https://www.fandango.com/avengers-doomsday-2026-237176/movie-overview?zip=94103";
const WIKIPEDIA = "https://en.wikipedia.org/wiki/Avengers:_Doomsday";

const HEADER_LINE = /^.* \| https:\/\/[^ ]+ \| requests \d+ \| dialogs \d+ \| errors \d+$/;
const CONTROL_LINE = /^\*?\[e\d+\] [a-z]+ ".*"/;

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("compact page view on real sites (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pageview-live-"));
    // The installed Chrome, as the app runs it: real sites block the bundled test browser.
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      profileDir,
      session: `pageview-live-${Date.now()}`,
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  /** Opens a real page and reads its state, retrying while the page is still filling in. */
  async function stateOf(url: string): Promise<PageStateRaw> {
    try {
      await engine.open(url);
    } catch (err) {
      // fandango.com's load event can take longer than the CLI's 25 s; the page is there by then.
      if (!/timed out|no response came back/i.test(String(err))) throw err;
    }
    let raw: PageStateRaw | null = null;
    for (let i = 0; i < 6; i++) {
      const res = await engine.pageState();
      expect(res.reason, res.detail).toBeUndefined();
      raw = res.value!;
      if (raw.blocks.filter((b) => b.kind === "control").length >= 10) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (process.env.PAGE_VIEW_DEBUG) {
      const name = new URL(url).hostname.replace(/\W+/g, "_");
      fs.writeFileSync(path.join(process.env.PAGE_VIEW_DEBUG, `${name}.txt`), renderPageView(raw!, null).text);
      fs.writeFileSync(path.join(process.env.PAGE_VIEW_DEBUG, `${name}.json`), JSON.stringify(raw, null, 1));
    }
    return raw!;
  }

  function checkCommonFacts(raw: PageStateRaw, host: string) {
    const { text, memory } = renderPageView(raw, null);
    const lines = text.split("\n");

    // One header line: title | address | requests | dialogs | errors.
    expect(lines[0]).toMatch(HEADER_LINE);
    expect(lines[0]).toContain(`https://${host}`);
    expect(text.length).toBeLessThanOrEqual(3000);

    // Headings as ##, controls as [id] role "name".
    expect(lines.some((l) => l.startsWith("## "))).toBe(true);
    expect(lines.filter((l) => CONTROL_LINE.test(l)).length).toBeGreaterThanOrEqual(5);
    // Nothing is marked new on the first look; the same page read again marks nothing new.
    expect(text).not.toMatch(/^\*/m);
    expect(renderPageView(raw, memory).text).not.toMatch(/^\*/m);

    // Controls carry snapshot refs; most of what the probe saw found its ref.
    const controls = raw.blocks.filter((b) => b.kind === "control");
    expect(controls.every((b) => b.ref === undefined || /^@e\d+$/.test(b.ref))).toBe(true);
    const refs = controls.map((b) => b.ref).filter((r): r is string => r !== undefined);
    expect(new Set(refs).size).toBe(refs.length);
    const inContent = controls.filter((b) => b.region === "main" || b.region === "popup");
    expect(inContent.filter((b) => b.ref !== undefined).length / inContent.length).toBeGreaterThan(0.5);

    // Page chrome is at most one count line (it may fall inside a cut), never its controls.
    const uncut = renderPageView(raw, null, 1_000_000).text;
    for (const region of ["header", "footer"] as const) {
      const chrome = controls.filter((b) => b.region === region);
      if (chrome.length === 0) continue;
      expect(uncut).toMatch(new RegExp(`^\\(${region}: ${chrome.length} controls\\)$`, "m"));
      expect(uncut.split("\n").filter((l) => l.startsWith(`(${region}:`))).toHaveLength(1);
      for (const b of chrome) if (b.ref) expect(uncut).not.toContain(`[${b.ref.slice(1)}] `);
    }
    // A page read only in part says so last, and adds no unread snapshot leftovers as content.
    if (raw.truncated) expect(lines.at(-1)).toBe("(page continues; the rest was not read)");

    // A pop-up, when one is open, is listed before the page behind it.
    if (raw.blocks.some((b) => b.region === "popup")) {
      expect(lines[1]).toBe("(pop-up)");
      expect(text.indexOf("(pop-up)")).toBeLessThan(text.indexOf("(behind a pop-up)"));
    }

    // A film or home page has no money in play and no sensitive values.
    expect(raw.moneyInPlay).toBe(false);
    expect(raw.hasSensitiveValue).toBeFalsy();
    return { text, lines };
  }

  it("fandango.com film page: compact, ref-joined view naming the film", async () => {
    const raw = await stateOf(FANDANGO);
    const { text } = checkCommonFacts(raw, "www.fandango.com");
    expect(raw.title).toMatch(/avengers/i);
    expect(text).toMatch(/^## .*avengers/im);
    // The date picker's buttons hide "FRI DEC 18" from the accessibility tree; their names
    // must still match the snapshot so each one gets a ref an act step can use.
    const dates = raw.blocks.filter(
      (b) => b.kind === "control" && b.role === "button" && /^(MON|TUES|WEDNES|THURS|FRI|SATUR|SUN)DAY, [A-Z]+ \d{1,2}\b/i.test(b.name ?? ""),
    );
    // (Dates scrolled out of the carousel are not in the snapshot, so not every one has a ref.)
    expect(dates.filter((b) => b.ref !== undefined).length).toBeGreaterThanOrEqual(3);
    expect(dates.every((b) => !/\b(MON|TUE|WED|THU|FRI|SAT|SUN) [A-Z]{3} \d{2}$/i.test(b.name ?? ""))).toBe(true);
    // The format filters ("all<span class=sr-only>formats</span>", upper-cased by CSS) join too.
    const formats = raw.blocks.filter((b) => b.kind === "control" && b.role === "radio" && /format/i.test(b.name ?? ""));
    expect(formats.length).toBeGreaterThanOrEqual(1);
    expect(formats.every((b) => b.ref !== undefined)).toBe(true);
    // A control nobody can name or act on (an all-aria-hidden offer card) is left out.
    expect(text).not.toMatch(/^(link|button) ""$/m);
  }, 180_000);

  // amctheatres.com answers automated Chrome with a Cloudflare block page, so the second real
  // site is the film's Wikipedia article: a long page, cut to the limit, with page chrome.
  it("wikipedia.org film article: long page cut to 3000, first 80% and last 20%", async () => {
    const raw = await stateOf(WIKIPEDIA);
    const { text, lines } = checkCommonFacts(raw, "en.wikipedia.org");
    expect(raw.title).toMatch(/avengers/i);
    expect(text).toMatch(/^## .*avengers/im);
    const cut = lines.findIndex((l) => l.startsWith("… (cut "));
    expect(cut).toBeGreaterThan(0);
    const at = text.indexOf("… (cut ");
    expect(at).toBeGreaterThan(3000 * 0.6);
    expect(at).toBeLessThanOrEqual(3000 * 0.8);
    expect(lines.length - cut - 1).toBeGreaterThan(0);
    // The site's own footer links never show as page content.
    expect(text).not.toMatch(/\] link "(Privacy policy|Powered by MediaWiki|Cookie statement)"$/m);
  }, 180_000);
});
