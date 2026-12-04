import { describe, expect, it } from "vitest";
import type { Engine } from "../src/adapters/engine/Engine";
import type { Snapshot, Step } from "../src/model/types";
import { isConsentDismissal } from "../src/runner/consent";

function engine(o: { url?: string; popupLabel?: string | null; pageText?: string; money?: boolean | null }): Engine {
  return {
    url: async () => o.url ?? "https://www.fandango.com/grand-lake-theatre-aafca/theater-page",
    snapshot: async () =>
      ({
        url: "",
        title: "",
        elements: [],
        pageText: o.pageText ?? "",
        popups: o.popupLabel === null ? [] : [{ label: o.popupLabel ?? "Privacy", coverage: 0.5, scrollable: false, closeName: null }],
      }) as unknown as Snapshot,
    probePage: async () => ({ value: o.money === null ? null : { moneyInPlay: o.money ?? false, moneySignals: [] } }),
  } as unknown as Engine;
}
const click = (name: string): Step => ({ action: "click", role: "button", name });

describe("consent dismissal (owner rule: cookie/privacy pop-ups may be answered)", () => {
  it("allows Continue on Fandango's Privacy pop-up when no money is in play", async () => {
    expect(await isConsentDismissal(engine({ pageText: "Privacy. By continuing you agree to the Versant terms of use." }), click("Continue"))).toBe(true);
    expect(await isConsentDismissal(engine({ popupLabel: "Cookie preferences" }), click("Reject all"))).toBe(true);
  });

  it("refuses when money is in play, the probe failed, or the page is a checkout", async () => {
    expect(await isConsentDismissal(engine({ money: true }), click("Continue"))).toBe(false);
    expect(await isConsentDismissal(engine({ money: null }), click("Continue"))).toBe(false);
    expect(await isConsentDismissal(engine({ url: "https://shop.example/checkout/step2" }), click("Continue"))).toBe(false);
  });

  it("refuses with no pop-up, a non-consent pop-up, or a non-consent button", async () => {
    expect(await isConsentDismissal(engine({ popupLabel: null }), click("Continue"))).toBe(false);
    expect(await isConsentDismissal(engine({ popupLabel: "Select tickets", pageText: "2 adults $34.00" }), click("Continue"))).toBe(false);
    expect(await isConsentDismissal(engine({}), click("Place order"))).toBe(false);
    expect(await isConsentDismissal(engine({}), { action: "fill", role: "textbox", name: "Continue", value: "x" } as Step)).toBe(false);
  });
});
