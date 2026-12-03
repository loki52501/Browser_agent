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

describe("point clicks fail closed until the point gate exists", () => {
  it("DeterministicGate asks for full approval on click_at", () => {
    const gate = new DeterministicGate({ shopUrl: SHOP_URL });
    const result = gate.classifyStep(pointClick, signature, `${SHOP_URL}/checkout`);
    expect(result.needsApproval).toBe(true);
    expect(result.level).toBe("full");
    expect(result.reason).toBe("Point clicks need full approval until the point gate exists");
  });

  it("createDefaultGate asks for full approval on click_at", () => {
    const gate = createDefaultGate(SHOP_URL);
    const result = gate.classifyStep(pointClick, signature, `${SHOP_URL}/checkout`);
    expect(result.needsApproval).toBe(true);
    expect(result.level).toBe("full");
    expect(result.reason).toBe("Point clicks need full approval until the point gate exists");
  });
});
