import { describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";
import type { PageTarget } from "../src/adapters/engine/cdpBrowser";
import type { Step } from "../src/model/types";

interface Page {
  url: string;
  title: string;
  openerId?: string;
}

interface FakeBrowser {
  pages: Map<string, Page>;
  active: string;
  calls: string[];
  nextId: number;
  open(url: string, title?: string): string;
}

/**
 * A browser shared by several sessions, as agent-browser and CDP show it. `pinned`: the session
 * stays on its tab after a click (--cdp --pin-tab); otherwise it follows a new tab by itself.
 * A click on a link runs its effect: it may open tabs and move the opener.
 */
function fakeBrowser(opts: { pinned: boolean; effects: Record<string, (b: FakeBrowser) => void> }) {
  const pages = new Map<string, Page>([
    ["A", { url: "https://shop.example.com/", title: "Shop" }],
    // Another session's tab and a tab it opened: never ours to touch.
    ["OTHER", { url: "https://other.example.com/", title: "Other" }],
    ["OTHER-KID", { url: "https://other.example.com/kid", title: "Kid", openerId: "OTHER" }],
  ]);
  const b: FakeBrowser = {
    pages,
    active: "A",
    calls: [] as string[],
    nextId: 1,
    /** Opens a tab from the active one. */
    open(url: string, title = ""): string {
      const id = `N${b.nextId++}`;
      pages.set(id, { url, title, openerId: b.active });
      if (!opts.pinned) b.active = id;
      return id;
    },
  };
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const exec = async (args: string[]) => {
    const cmd = args.slice(5).join(" ");
    b.calls.push(cmd);
    if (!pages.has(b.active) && opts.pinned && !cmd.startsWith("tab ")) {
      return { code: 1, stdout: "", stderr: `tab_gone: bound tab is gone (target ${b.active})` };
    }
    if (cmd === "tab list --json") {
      const tabs = [...pages].map(([targetId, p]) => ({ targetId, url: p.url, title: p.title, active: targetId === b.active }));
      return ok(JSON.stringify({ success: true, data: { tabs } }));
    }
    if (cmd === "get url") return ok(pages.get(b.active)?.url ?? "");
    if (cmd === "snapshot -i") return ok('- link "Open" [ref=e1]\n- button "Pay" [ref=e2]');
    if (cmd.startsWith("get box")) return { code: 1, stdout: "", stderr: "no box" };
    const click = /^batch --bail --json click @(e\d+)$/.exec(cmd);
    if (click) {
      opts.effects[click[1]]?.(b);
      return ok(JSON.stringify([{ command: ["click", `@${click[1]}`], result: { clicked: true }, success: true }]));
    }
    if (cmd === "batch --bail --json \"press -- Enter\"" || cmd.startsWith("batch")) return ok("[]");
    if (cmd === "tab close") {
      pages.delete(b.active);
      return ok();
    }
    const close = /^tab close (\S+)$/.exec(cmd);
    if (close) {
      if (!pages.delete(close[1])) return { code: 1, stdout: "", stderr: "no such tab" };
      return ok();
    }
    const sw = /^tab (\S+)$/.exec(cmd);
    if (sw && sw[1] !== "close") {
      if (!pages.has(sw[1])) return { code: 1, stdout: "", stderr: "no such tab" };
      b.active = sw[1];
      return ok();
    }
    return ok();
  };
  const targets = async (): Promise<PageTarget[]> =>
    [...pages].map(([targetId, p]) => ({ targetId, url: p.url, title: p.title, ...(p.openerId ? { openerId: p.openerId } : {}) }));
  return { b, exec, targets };
}

function engineFor(
  browser: ReturnType<typeof fakeBrowser>,
  opts: { pinned: boolean; refuse?: (url: string) => string | null; joined?: string[] },
) {
  return new AgentBrowserEngine({
    allowedOrigin: "*",
    chromePath: "",
    profileDir: "/x",
    session: `s-${Math.random().toString(36).slice(2)}`,
    ...(opts.pinned ? { cdp: "9333", tabGroup: "lead", joinTabGroup: async (id: string) => void opts.joined?.push(id) } : {}),
    exec: browser.exec,
    pageTargets: browser.targets,
    newTabBlankWaitMs: 0,
    ...(opts.refuse ? { refuseNewTab: opts.refuse } : {}),
  });
}

const clickOpen: Step = { action: "click", role: "link", name: "Open" };

/** No command ever switched to or closed a tab another session owns. */
function neverTouchedOthers(calls: string[]) {
  expect(calls.filter((c) => /OTHER/.test(c))).toEqual([]);
}

describe("a click that opens a new tab", () => {
  for (const pinned of [true, false]) {
    const mode = pinned ? "shared browser (pinned)" : "own browser (follows new tabs)";

    describe(mode, () => {
      it("closes a tab that stays blank and stays on its page", async () => {
        const browser = fakeBrowser({ pinned, effects: { e1: (b) => void b.open("about:blank") } });
        const engine = engineFor(browser, { pinned });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs).toMatchObject([{ decision: "closed", reason: "blank" }]);
        expect(browser.b.pages.has("N1")).toBe(false);
        expect(await engine.url()).toBe("https://shop.example.com/");
        neverTouchedOthers(browser.b.calls);
      });

      it("closes a duplicate of its page", async () => {
        const browser = fakeBrowser({ pinned, effects: { e1: (b) => void b.open("https://shop.example.com/#x") } });
        const engine = engineFor(browser, { pinned });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs?.[0]).toMatchObject({ decision: "closed", reason: "duplicate" });
        expect([...browser.b.pages.keys()]).toEqual(["A", "OTHER", "OTHER-KID"]);
      });

      it("closes an ad tab and names the host", async () => {
        const browser = fakeBrowser({ pinned, effects: { e1: (b) => void b.open("https://ad.doubleclick.net/clk", "Ad") } });
        const engine = engineFor(browser, { pinned });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs?.[0]).toMatchObject({ decision: "closed", reason: "ad_host", detail: "doubleclick.net" });
        expect(await engine.url()).toBe("https://shop.example.com/");
      });

      it("closes a tab whose origin the gate refuses", async () => {
        const browser = fakeBrowser({ pinned, effects: { e1: (b) => void b.open("http://10.0.0.5/admin") } });
        const engine = engineFor(browser, { pinned, refuse: (url) => (url.includes("10.0.0.5") ? "internal host" : null) });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs?.[0]).toMatchObject({ decision: "closed", reason: "gate_refused", detail: "internal host" });
        expect(browser.b.pages.has("N1")).toBe(false);
        expect(await engine.url()).toBe("https://shop.example.com/");
      });

      it("moves to a real page when its own page did not change", async () => {
        const joined: string[] = [];
        const browser = fakeBrowser({ pinned, effects: { e1: (b) => void b.open("https://shop.example.com/receipt.pdf", "Receipt") } });
        const engine = engineFor(browser, { pinned, joined });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs).toEqual([
          {
            decision: "focused",
            reason: "opened_for_this",
            tab: { n: 2, url: "https://shop.example.com/receipt.pdf", title: "Receipt" },
            opener: { n: 1, url: "https://shop.example.com/", title: "Shop" },
          },
        ]);
        expect(await engine.url()).toBe("https://shop.example.com/receipt.pdf");
        if (pinned) {
          // The tab it moved to is kept live (a background tab is throttled) and joins its group.
          const i = browser.b.calls.indexOf("tab N1");
          expect(browser.b.calls[i + 1]).toBe("tab keep live");
          expect(joined).toEqual(["N1"]);
        }
      });

      it("moves to a sign-in pop-up and goes back when the pop-up closes itself", async () => {
        const browser = fakeBrowser({
          pinned,
          effects: {
            e1: (b) => void b.open("https://accounts.google.com/o/oauth2/auth", "Sign in"),
            // "Allow" in the pop-up: it closes itself; an unpinned session falls back to some other tab.
            e2: (b) => {
              b.pages.delete(b.active);
              if (!pinned) b.active = "OTHER";
            },
          },
        });
        const engine = engineFor(browser, { pinned });
        const [first] = await engine.act([clickOpen]);
        expect(first.newTabs?.[0]).toMatchObject({ decision: "focused", reason: "auth_popup" });
        expect(await engine.url()).toBe("https://accounts.google.com/o/oauth2/auth");
        await engine.act([{ action: "click", role: "button", name: "Pay" }]);
        // Pinned: the next command meets tab_gone and heals to the opener. Unpinned: the next act or look does.
        if (!pinned) await engine.act([{ action: "press", key: "Enter" }]);
        expect(await engine.url()).toBe("https://shop.example.com/");
        expect(browser.b.calls).not.toContain("tab new about:blank");
        neverTouchedOthers(browser.b.calls.filter((c) => c !== "tab list --json"));
      });

      it("moves to the new tab but says it is unclear when both pages changed", async () => {
        const browser = fakeBrowser({
          pinned,
          effects: {
            e1: (b) => {
              const opener = b.active;
              b.open("https://partner.example.org/offer", "Offer");
              b.pages.get(opener)!.url = "https://shop.example.com/thanks";
            },
          },
        });
        const engine = engineFor(browser, { pinned });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs?.[0]).toMatchObject({
          decision: "focused",
          reason: "unclear",
          tab: { n: 2, url: "https://partner.example.org/offer" },
          opener: { n: 1, url: "https://shop.example.com/thanks" },
        });
        expect(await engine.url()).toBe("https://partner.example.org/offer");
      });

      it("never touches tabs another session opened, even ad tabs", async () => {
        const browser = fakeBrowser({
          pinned,
          effects: {
            e1: (b) => {
              b.pages.set("OTHER-AD", { url: "https://ad.doubleclick.net/x", title: "", openerId: "OTHER" });
            },
          },
        });
        const engine = engineFor(browser, { pinned });
        const [outcome] = await engine.act([clickOpen]);
        expect(outcome.newTabs).toBeUndefined();
        expect(browser.b.pages.has("OTHER-AD")).toBe(true);
        await engine.releaseTabs();
        await engine.stop();
        expect(browser.b.pages.has("OTHER-AD")).toBe(true);
        expect(browser.b.pages.has("OTHER-KID")).toBe(true);
        neverTouchedOthers(browser.b.calls);
      });
    });
  }

  it("does not look for tabs after a fill or a scroll", async () => {
    const browser = fakeBrowser({ pinned: true, effects: {} });
    const engine = engineFor(browser, { pinned: true });
    await engine.act([{ action: "scroll", direction: "down" }]);
    expect(browser.b.calls).not.toContain("tab list --json");
  });
});

describe("the task's own tabs", () => {
  /** Two clicks from tab 1, each opening a page in a new tab: tabs 1, 2 and 3. */
  async function threeTabs(pinned: boolean) {
    const browser = fakeBrowser({
      pinned,
      effects: {
        e1: (b) => void b.open(`https://shop.example.com/item/${b.nextId}`, `Item ${b.nextId}`),
      },
    });
    const engine = engineFor(browser, { pinned });
    await engine.act([clickOpen]);
    await engine.act([{ action: "tab", op: "back" }]);
    await engine.act([clickOpen]);
    return { browser, engine };
  }

  it("a tab step goes back, switches, and closes", async () => {
    const { browser, engine } = await threeTabs(true);
    expect((await engine.ownTabs()).map((t) => [t.n, t.current, t.opener])).toEqual([
      [1, false, undefined],
      [2, false, 1],
      [3, true, 1],
    ]);
    const [sw] = await engine.act([{ action: "tab", op: "switch", tab: 2 }]);
    expect(sw).toMatchObject({ ok: true, detail: "now in tab 2: https://shop.example.com/item/1" });
    expect(await engine.url()).toBe("https://shop.example.com/item/1");
    const [closed] = await engine.act([{ action: "tab", op: "close" }]);
    expect(closed.ok).toBe(true);
    expect(browser.b.pages.has("N1")).toBe(false);
    expect(await engine.url()).toBe("https://shop.example.com/");
    const [bad] = await engine.act([{ action: "tab", op: "switch", tab: 9 }]);
    expect(bad).toMatchObject({ ok: false, error: "no open tab 9; open tabs: 1, 3" });
    const [noBack] = await engine.act([{ action: "tab", op: "back" }]);
    expect(noBack.ok).toBe(false);
  });

  it("at task end goes back to its first tab and closes only the tabs it opened", async () => {
    const { browser, engine } = await threeTabs(false);
    await engine.releaseTabs();
    expect([...browser.b.pages.keys()]).toEqual(["A", "OTHER", "OTHER-KID"]);
    expect(await engine.url()).toBe("https://shop.example.com/");
    expect(await engine.ownTabs()).toEqual([{ n: 1, url: "https://shop.example.com/", title: "Shop", current: true }]);
  });

  it("on stop in a shared browser closes every tab it owns and nothing else", async () => {
    const { browser, engine } = await threeTabs(true);
    await engine.stop();
    expect([...browser.b.pages.keys()]).toEqual(["OTHER", "OTHER-KID"]);
    // Its first tab is closed as the bound tab, never by id.
    expect(browser.b.calls).not.toContain("tab close A");
    neverTouchedOthers(browser.b.calls);
  });

  it("keeps at most four tabs: a fifth closes the oldest tab it opened and is not in", async () => {
    const browser = fakeBrowser({
      pinned: true,
      effects: { e1: (b) => void b.open(`https://shop.example.com/p/${b.nextId}`) },
    });
    const engine = engineFor(browser, { pinned: true });
    for (let i = 0; i < 4; i++) await engine.act([clickOpen]);
    expect((await engine.ownTabs()).map((t) => t.n)).toEqual([1, 3, 4, 5]);
    expect(browser.b.pages.has("N1")).toBe(false);
    expect(browser.b.calls).not.toContain("tab close A");
    neverTouchedOthers(browser.b.calls);
  });
});
