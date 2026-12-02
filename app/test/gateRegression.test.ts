import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Snapshot, Step, TargetFacts } from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { DefaultSignatureBuilder } from "../src/model/memory/signature";

const gate = new DeterministicGate({});
const fx = JSON.parse(readFileSync(new URL("./fixtures/gate/fandango-search-2026-12-02.json", import.meta.url), "utf8")) as { snapshot: Snapshot; buyTicketsTarget: TargetFacts };
const step: Step = { action: "click", role: "link", name: "BUY TICKETS", nth: 0 };
const goal = "Check if there is availability of seeds for the movie Avengers: Doomsday.";

describe("fandango regression", () => {
  it("documents the old behaviour: without facts the link needs full approval", async () => {
    const signature = await new DefaultSignatureBuilder().build({ snapshot: fx.snapshot, goal } as never);
    expect(gate.classifyStep(step, signature, fx.snapshot.url).level).toBe("full");
  });

  it("with facts, the BUY TICKETS link needs no approval in either session", async () => {
    const signature = await new DefaultSignatureBuilder().build({ snapshot: fx.snapshot, goal } as never);
    for (const session of ["lead", "helper"] as const) {
      const res = gate.classifyStep(step, signature, fx.snapshot.url, { session, target: fx.buyTicketsTarget, page: { moneyInPlay: false, moneySignals: [] } });
      expect(res.needsApproval).toBe(false);
      expect(res.record?.rule).toBe("link-opens-page");
    }
  });

  it("never quotes the ad's $5", () => {
    const summary = gate.buildApprovalSummary(step, fx.snapshot, { session: "lead", target: fx.buyTicketsTarget, page: null });
    expect(summary).not.toContain("$5");
    expect(summary).toBe('About to "BUY TICKETS" on www.fandango.com (amount not shown)');
  });

  it("takes the amount from the button's own form", () => {
    const t = { ...fx.buyTicketsTarget, kind: "post_submit" as const, containerText: "Order total: $34.50\nPlace order" };
    expect(gate.buildApprovalSummary({ action: "click", role: "button", name: "Place order" }, fx.snapshot, { session: "lead", target: t, page: null }))
      .toBe('About to "Place order" on www.fandango.com for $34.50');
  });
});
