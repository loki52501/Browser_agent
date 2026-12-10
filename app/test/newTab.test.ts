import { describe, expect, it } from "vitest";
import { decideNewTab } from "../src/adapters/engine/newTab";
import { DeterministicGate } from "../src/runner/gate";

const gate = new DeterministicGate({ shopUrl: "http://127.0.0.1:4100" });
const realWeb = (url: string) => {
  const check = gate.checkOrigin(url, true);
  return check.allowed ? null : (check.reason ?? "blocked");
};
const shopOnly = (url: string) => {
  const check = gate.checkOrigin(url, false);
  return check.allowed ? null : (check.reason ?? "blocked");
};

const shop = "https://shop.example.com/cart";

describe("decideNewTab", () => {
  it("closes a tab that stayed blank", () => {
    expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url: "about:blank" }, realWeb)).toEqual({
      decision: "closed",
      reason: "blank",
    });
  });

  it("closes a duplicate of the opener's page, before or after the click, hash ignored", () => {
    expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url: `${shop}#top` }, realWeb).reason).toBe("duplicate");
    const next = "https://shop.example.com/receipt";
    expect(decideNewTab({ openerBefore: shop, openerAfter: next, url: next }, realWeb).reason).toBe("duplicate");
  });

  it("closes an ad, tracker or share tab, subdomains included", () => {
    expect(
      decideNewTab({ openerBefore: shop, openerAfter: shop, url: "https://ad.doubleclick.net/clk?x=1" }, realWeb),
    ).toEqual({ decision: "closed", reason: "ad_host", detail: "doubleclick.net" });
    expect(
      decideNewTab({ openerBefore: shop, openerAfter: shop, url: "https://www.facebook.com/sharer/sharer.php?u=x" }, realWeb).reason,
    ).toBe("ad_host");
    // facebook.com itself is not an ad host.
    expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url: "https://www.facebook.com/somepage" }, realWeb).decision).toBe(
      "focused",
    );
  });

  it("closes a tab the gate refuses: internal hosts, other origins without real web, non-http", () => {
    const internal = decideNewTab({ openerBefore: shop, openerAfter: shop, url: "http://169.254.169.254/latest/meta-data" }, realWeb);
    expect(internal.decision).toBe("closed");
    expect(internal.reason).toBe("gate_refused");
    expect(internal.detail).toMatch(/blocked/);
    const shopTab = "http://127.0.0.1:4100/";
    expect(decideNewTab({ openerBefore: shopTab, openerAfter: shopTab, url: "https://elsewhere.example.org/" }, shopOnly).reason).toBe(
      "gate_refused",
    );
    expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url: "file:///etc/passwd" }, realWeb).reason).toBe("gate_refused");
  });

  it("focuses a real page when the opener did not change (the link's point was the new tab)", () => {
    expect(
      decideNewTab({ openerBefore: shop, openerAfter: `${shop}#`, url: "https://shop.example.com/receipt.pdf" }, realWeb),
    ).toEqual({ decision: "focused", reason: "opened_for_this" });
  });

  it("focuses a sign-in pop-up by host or by path", () => {
    for (const url of [
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x",
      "https://appleid.apple.com/auth/authorize",
      "https://id.example.net/oauth/authorize?x=1",
      "https://example.net/login",
    ]) {
      expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url }, realWeb)).toMatchObject({
        decision: "focused",
        reason: "auth_popup",
      });
    }
    // A word that only contains "login" is not a sign-in path.
    expect(decideNewTab({ openerBefore: shop, openerAfter: shop, url: "https://example.net/loginhelp-articles" }, realWeb).reason).toBe(
      "opened_for_this",
    );
  });

  it("focuses but flags it as unclear when both tabs changed", () => {
    expect(
      decideNewTab(
        { openerBefore: shop, openerAfter: "https://shop.example.com/thanks", url: "https://partner.example.org/offer" },
        realWeb,
      ),
    ).toEqual({ decision: "focused", reason: "unclear" });
  });
});
