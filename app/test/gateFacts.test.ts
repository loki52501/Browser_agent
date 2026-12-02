import { describe, expect, it } from "vitest";
import type {
  GateFacts,
  PageSignature,
  SessionKind,
  Step,
  TargetFacts,
} from "../src/model/types";
import { DeterministicGate, labelNeedsFacts } from "../src/runner/gate";

const gate = new DeterministicGate({});
const PLAIN = "https://cinema.example/films/avengers";
const sig = (o: Partial<PageSignature> = {}): PageSignature => ({ site: "cinema.example", url: PLAIN, pageType: "other", phase: "find", tags: [], goalWords: [], signatureHash: "t", ...o });
const target = (o: Partial<TargetFacts>): TargetFacts => ({ kind: "script", href: null, formMethod: null, region: "main", matchedName: true, containerText: "", ...o });
const facts = (session: SessionKind, t: TargetFacts | null, money = false): GateFacts => ({ session, target: t, page: { moneyInPlay: money, moneySignals: money ? ["card field cc-number"] : [] } });
const click = (name: string, role = "button"): Step => ({ action: "click", role, name });

describe("gate facts", () => {
it.each([
  ["link opens a page (lead)", click("BUY TICKETS", "link"), facts("lead", target({ kind: "link", href: "/showtimes" })), false, null, false, "link-opens-page"],
  ["link opens a page (helper)", click("BUY TICKETS", "link"), facts("helper", target({ kind: "link", href: "/showtimes" })), false, null, false, "link-opens-page"],
  ["GET form opens a page", click("Go"), facts("lead", target({ kind: "get_submit", formMethod: "get" })), false, null, false, "get-form-opens-page"],
  ["POST Buy Now (lead)", click("Buy Now"), facts("lead", target({ kind: "post_submit", formMethod: "post" })), true, "full", false, "lead-word-list"],
  ["script Buy tickets (lead)", click("Buy tickets"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy tickets (helper)", click("Buy tickets"), facts("helper", target({})), false, null, false, "helper-moves-through-site"],
  ["script Buy tickets, money in play (helper)", click("Buy tickets"), facts("helper", target({}), true), true, "full", false, "money-in-play"],
  ["Place order link, money in play", click("Place order", "link"), facts("lead", target({ kind: "link", href: "/order/place" }), true), true, "full", false, "money-in-play"],
  ["Edit cart link, money in play", click("Edit cart", "link"), facts("lead", target({ kind: "link", href: "/cart" }), true), false, null, false, "link-opens-page"],
  ["toggle, money in play", click("Show order details"), facts("lead", target({ kind: "toggle" }), true), false, null, false, "non-committing-control"],
  ["shipping radio, money in play", click("Standard shipping", "radio"), facts("lead", target({ kind: "option" }), true), false, null, false, "non-committing-control"],
  ["Continue, money in play", click("Continue"), facts("lead", target({}), true), true, "full", false, "money-in-play"],
  ["ad link", click("Buy now", "link"), facts("lead", target({ kind: "link", href: "https://ads.example/x", region: "ad" })), false, null, true, "ad-refused"],
  ["helper send", click("Send message"), facts("helper", target({})), true, "one_tap", false, "helper-send"],
  ["helper sign up", click("Sign up"), facts("helper", target({})), true, "one_tap", false, "helper-send"],
  ["helper delete", click("Delete"), facts("helper", target({})), true, "full", false, "helper-destructive"],
  ["failed probe: Place order link (lead)", click("Place order", "link"), { session: "lead", target: target({ kind: "link", href: "/order/place" }), page: null }, true, "full", false, "lead-word-list"],
  ["failed probe: Pay now GET form (lead)", click("Pay now"), { session: "lead", target: target({ kind: "get_submit", formMethod: "get" }), page: null }, true, "full", false, "lead-word-list"],
  ["failed probe: Pay now script (helper)", click("Pay now"), { session: "helper", target: target({}), page: null }, true, "full", false, "lead-word-list"],
  ["unmatched target", click("Buy Now"), facts("helper", target({ matchedName: false })), true, "full", false, "lead-word-list"],
  ["hash link", click("Buy now", "link"), facts("lead", target({ kind: "link", href: "#" })), true, "full", false, "lead-word-list"],
  ["javascript link", click("Place order", "link"), facts("lead", target({ kind: "link", href: "javascript:void(0)" })), true, "full", false, "lead-word-list"],
])("%s", (_l, step, f, needsApproval, level, refused, rule) => {
  const res = gate.classifyStep(step as Step, sig(), PLAIN, f as GateFacts);
  expect(res.needsApproval).toBe(needsApproval);
  expect(res.level).toBe(level);
  expect(res.refused ?? false).toBe(refused);
  expect(res.record?.rule).toBe(rule);
});

it("keeps today's risky-address upgrade for the lead", () => {
  const res = gate.classifyStep(click("Apply"), sig({ pageType: "checkout" }), "https://shop.example/checkout", facts("lead", target({})));
  expect(res.level).toBe("full");
});

it("ignores a payment_fields tag from page text once page facts say no money", () => {
  const res = gate.classifyStep(click("Continue"), sig({ tags: ["payment_fields"] }), PLAIN, facts("lead", target({})));
  expect(res.needsApproval).toBe(false);
});

it("labelNeedsFacts", () => {
  expect(labelNeedsFacts(click("Cricket Bats", "link"), sig(), PLAIN)).toBe(false);
  expect(labelNeedsFacts(click("Buy tickets"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Sign up"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Edit address"), sig({ pageType: "checkout" }), "https://shop.example/checkout")).toBe(true);
});
});
