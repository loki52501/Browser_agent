import { describe, expect, it } from "vitest";
import type { PageSignature, Step } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { createDefaultGate } from "../src/runner/taskRunner";

const SHOP_URL = "http://127.0.0.1:4100";

const signature: PageSignature = {
  site: "127.0.0.1",
  url: `${SHOP_URL}/checkout`,
  pageType: "other",
  phase: "find",
  tags: [],
  goalWords: [],
  signatureHash: "sig-test",
};

const pointClick: Step = { action: "click_at", x: 120, y: 340, describe: "the blue button" };

describe("point clicks without facts fail closed", () => {
  it("DeterministicGate asks for full approval on click_at", () => {
    const gate = new DeterministicGate({ shopUrl: SHOP_URL });
    const result = gate.classifyStep(pointClick, signature, `${SHOP_URL}/checkout`);
    expect(result.needsApproval).toBe(true);
    expect(result.level).toBe("full");
    expect(result.record?.rule).toBe("point-no-facts");
  });

  it("createDefaultGate asks for full approval on click_at", () => {
    const gate = createDefaultGate(SHOP_URL);
    const result = gate.classifyStep(pointClick, signature, `${SHOP_URL}/checkout`);
    expect(result.needsApproval).toBe(true);
    expect(result.level).toBe("full");
    expect(result.record?.rule).toBe("point-no-facts");
    expect(result.record?.point).toEqual({ x: 120, y: 340, describe: "the blue button" });
  });

  it("createDefaultGate refuses a click_at inside an ad", () => {
    const gate = createDefaultGate(SHOP_URL);
    const result = gate.classifyStep(pointClick, signature, `${SHOP_URL}/x`, {
      session: "lead",
      target: { kind: "script", href: null, formMethod: null, region: "ad", matchedName: false, containerText: "", label: "" },
      page: { moneyInPlay: false, moneySignals: [] },
    });
    expect([result.needsApproval, result.refused, result.record?.rule]).toEqual([false, true, "ad-refused"]);
  });
});
