import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentBrowserEngine } from "../src/adapters/engine/agentBrowser";

const FIX = path.resolve(__dirname, "fixtures/gate");
const fileUrl = (name: string) => pathToFileURL(path.join(FIX, name)).href;

describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)("engine probes (live)", () => {
  let engine: AgentBrowserEngine;
  let profileDir: string;

  beforeAll(async () => {
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "probes-live-"));
    engine = new AgentBrowserEngine({
      allowedOrigin: "*",
      chromePath: "",
      profileDir,
      session: `probes-live-${Date.now()}`,
    });
    await engine.start();
  });

  afterAll(async () => {
    await engine.stop();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  async function openFixture(name: string) {
    // The engine's open() only allows http(s); file:// fixtures go straight to the CLI.
    await (engine as unknown as { run(a: string[]): Promise<unknown> }).run(["open", fileUrl(name)]);
  }
  async function kindOf(name: string, role = "button") {
    await openFixture("kinds.html");
    return engine.describeTarget({ action: "click", role, name });
  }
  async function overlayTarget(name: string) {
    await openFixture("overlay.html");
    return engine.describeTarget({ action: "click", role: "button", name });
  }
  async function pageFactsOf(name: string) {
    await openFixture(name);
    const facts = await engine.pageFacts();
    expect(facts).not.toBeNull();
    return facts!;
  }

  it("classifies targets", async () => {
    expect(await kindOf("BUY TICKETS", "link")).toMatchObject({ kind: "link", href: "/showtimes", region: "main", matchedName: true });
    expect(await kindOf("Go")).toMatchObject({ kind: "get_submit", formMethod: "get" });
    expect(await kindOf("Buy Now")).toMatchObject({ kind: "post_submit", formMethod: "post" });
    expect(await kindOf("Continue")).toMatchObject({ kind: "script" });
    expect(await kindOf("Buy now", "link")).toMatchObject({ region: "ad" });
    expect(await kindOf("Home", "link")).toMatchObject({ region: "header" });
    expect(await kindOf("Hash link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("JS link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Method link", "link")).toMatchObject({ kind: "script" });
    expect(await kindOf("Expand submit")).toMatchObject({ kind: "post_submit" });
  }, 120_000);

  it("flags an overlay-covered target", async () => {
    expect(await overlayTarget("Place order")).toMatchObject({ matchedName: false });
    await openFixture("overlay-ok.html");
    expect(await engine.describeTarget({ action: "click", role: "button", name: "Book now" })).toMatchObject({ matchedName: false });
  }, 60_000);

  it("reads page money facts", async () => {
    expect((await pageFactsOf("checkout.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("promo-card.html")).moneyInPlay).toBe(false);
    expect((await pageFactsOf("saved-card.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("stripe-frame.html")).moneyInPlay).toBe(true);
    expect((await pageFactsOf("modal-card.html")).moneyInPlay).toBe(true);
  }, 120_000);
});
