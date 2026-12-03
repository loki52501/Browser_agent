import { describe, expect, it } from "vitest";
import type {
  GateFacts,
  PageSignature,
  SessionKind,
  Step,
  TargetFacts,
} from "../src/model/types";
import { DeterministicGate, extractAmountFromText, labelNeedsFacts } from "../src/runner/gate";
import { createDefaultGate } from "../src/runner/taskRunner";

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
  // Owner rule (2026-12-02): a plain "buy" that only starts the flow (showtimes, seat map) needs no approval; the real purchase page has money in play.
  ["script Buy tickets (lead)", click("Buy tickets"), facts("lead", target({})), false, null, false, "buy-starts-flow"],
  ["script Buy tickets for 4:45 PM showtime (lead)", click("Buy tickets for 4:45 PM showtime", "link"), facts("lead", target({})), false, null, false, "buy-starts-flow"],
  ["script BUY TICKETS (lead)", click("BUY TICKETS"), facts("lead", target({})), false, null, false, "buy-starts-flow"],
  ["script Buy tickets, money in play (lead)", click("Buy tickets"), facts("lead", target({}), true), true, "full", false, "money-in-play"],
  ["script Buy now (lead)", click("Buy now"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy It Now (lead)", click("Buy It Now"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy with 1-Click (lead)", click("Buy with 1-Click"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy for $12.99 (lead)", click("Buy for $12.99"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy and pay (lead)", click("Buy and pay"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["failed probe: script Buy tickets (lead)", click("Buy tickets"), { session: "lead", target: target({}), page: null }, true, "full", false, "lead-word-list"],
  ["unknown target: Buy tickets (lead)", click("Buy tickets"), facts("lead", target({ kind: "unknown" })), true, "full", false, "lead-word-list"],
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
  // C1: a no-method form reads as script; a GET form never relaxes a committing label.
  ["no-method form Place order (lead)", click("Place order"), facts("lead", target({ kind: "script" })), true, "full", false, "lead-word-list"],
  ["no-method form Send message (lead)", click("Send message"), facts("lead", target({ kind: "script" })), true, "one_tap", false, "lead-word-list"],
  ["GET form Place order (lead)", click("Place order"), facts("lead", target({ kind: "get_submit", formMethod: "get" })), true, "full", false, "lead-word-list"],
  ["GET form Send message (lead)", click("Send message"), facts("lead", target({ kind: "get_submit", formMethod: "get" })), true, "one_tap", false, "lead-word-list"],
  ["GET form Confirm (lead)", click("Confirm"), facts("lead", target({ kind: "get_submit", formMethod: "get" })), true, "full", false, "lead-word-list"],
  ["GET form Send message (helper)", click("Send message"), facts("helper", target({ kind: "get_submit", formMethod: "get" })), true, "one_tap", false, "helper-send"],
  ["GET form Delete (helper)", click("Delete"), facts("helper", target({ kind: "get_submit", formMethod: "get" })), true, "full", false, "helper-destructive"],
  ["GET form Sign up (helper)", click("Sign up"), facts("helper", target({ kind: "get_submit", formMethod: "get" })), true, "one_tap", false, "helper-send"],
  ["GET form Go (helper)", click("Go"), facts("helper", target({ kind: "get_submit", formMethod: "get" })), false, null, false, "get-form-opens-page"],
  // I1: on a money page a link or toggle only escapes approval for a plainly non-committing label.
  ["Confirm link, money in play", click("Confirm", "link"), facts("lead", target({ kind: "link", href: "/confirm" }), true), true, "full", false, "money-in-play"],
  ["Continue link, money in play", click("Continue to payment", "link"), facts("lead", target({ kind: "link", href: "/pay" }), true), true, "full", false, "money-in-play"],
  ["Complete link, money in play", click("Complete", "link"), facts("lead", target({ kind: "link", href: "/done" }), true), true, "full", false, "money-in-play"],
  ["split button Place order ▾, money in play", click("Place order ▾"), facts("lead", target({ kind: "toggle" }), true), true, "full", false, "money-in-play"],
  ["Confirm toggle, money in play", click("Confirm"), facts("lead", target({ kind: "toggle" }), true), true, "full", false, "money-in-play"],
  ["Pay now option, money in play", click("Pay now", "radio"), facts("lead", target({ kind: "option" }), true), true, "full", false, "money-in-play"],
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

it("keeps a plain Buy gated on a checkout page or risky address", () => {
  expect(gate.classifyStep(click("Buy tickets"), sig({ pageType: "checkout" }), PLAIN, facts("lead", target({}))).level).toBe("full");
  expect(gate.classifyStep(click("Buy tickets"), sig(), "https://shop.example/checkout", facts("lead", target({}))).level).toBe("full");
});

it("ignores a payment_fields tag from page text once page facts say no money", () => {
  const res = gate.classifyStep(click("Continue"), sig({ tags: ["payment_fields"] }), PLAIN, facts("lead", target({})));
  expect(res.needsApproval).toBe(false);
});

it.each([
  ["prefers the grand total over an earlier subtotal and price", "Price: $10.00\nSubtotal: $20.00\nShipping: $5.00\nGrand total: $25.00", "$25.00"],
  ["prefers the order total over a later amount line", "Order total: $34.50\nAmount saved: $3.00", "$34.50"],
  ["prefers amount due over a subtotal", "Subtotal: $90.00\nAmount due: $97.20", "$97.20"],
  ["prefers a plain total over subtotal", "Subtotal: $90.00\nTotal: $97.20", "$97.20"],
  ["falls back to subtotal/price", "Price: $12.00", "$12.00"],
  ["falls back to any amount", "Two seats $30", "$30"],
])("extractAmountFromText %s", (_l, text, want) => {
  expect(extractAmountFromText(text)).toBe(want);
});

it("labelNeedsFacts", () => {
  expect(labelNeedsFacts(click("Cricket Bats", "link"), sig(), PLAIN)).toBe(false);
  expect(labelNeedsFacts(click("Buy tickets"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Sign up"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Edit address"), sig({ pageType: "checkout" }), "https://shop.example/checkout")).toBe(true);
});
});

describe("point clicks", () => {
  const at = (describe: string, x = 412, y = 300): Step => ({ action: "click_at", x, y, describe });
  const probed = (f: GateFacts): GateFacts => ({ ...f, probes: { target: "ok", page: f.page ? "ok" : "error", ms: 5 } });
  const canvas = target({ kind: "script", label: "", matchedName: false, region: "aside" });
  it.each([
    ["on a link", at("Preview for 4:45p"), probed(facts("lead", target({ kind: "link", href: "/preview", label: "preview" }))), false, null, false, "link-opens-page"],
    ["on a script Buy Tickets button", at("Buy Tickets for 4:45p"), probed(facts("lead", target({ label: "buy tickets", region: "aside" }))), false, null, false, "buy-starts-flow"],
    ["on a canvas seat", at("free seat C4"), probed(facts("lead", canvas)), false, null, false, "point-unreadable-no-money"],
    ["inside an embedded frame", at("Select seat"), probed(facts("lead", target({ kind: "frame", label: "" }))), false, null, false, "point-unreadable-no-money"],
    ["covered by a cookie banner", at("Preview for 4:45p"), probed(facts("lead", target({ label: "accept cookies", matchedName: false }))), false, null, false, "lead-word-list"],
    ["covered by Place order", at("Preview for 4:45p"), probed(facts("lead", target({ label: "place order", matchedName: false }))), true, "full", false, "lead-word-list"],
    ["canvas, page probe failed", at("free seat C4"), probed({ session: "lead", target: canvas, page: null }), true, "full", false, "point-unreadable-no-page-facts"],
    ["canvas, money in play", at("free seat C4"), probed(facts("lead", canvas, true)), true, "full", false, "money-in-play"],
    ["readable, money in play", at("Continue"), probed(facts("lead", target({ label: "continue" }), true)), true, "full", false, "money-in-play"],
    ["canvas, describe commits", at("Place order"), probed(facts("lead", canvas)), true, "full", false, "point-describe-word-list"],
    ["canvas, describe is a plain buy", at("Buy tickets"), probed(facts("lead", canvas)), false, null, false, "point-unreadable-no-money"],
    ["target probe failed", at("free seat C4"), { session: "lead", target: null, page: { moneyInPlay: false, moneySignals: [] }, probes: { target: "timeout", page: "ok", ms: 2500 } }, true, "full", false, "point-no-facts"],
    ["no facts", at("free seat C4"), undefined, true, "full", false, "point-no-facts"],
    ["inside an ad", at("Watch trailer"), probed(facts("lead", target({ region: "ad", label: "watch trailer" }))), false, null, true, "ad-refused"],
  ])("%s", (_l, step, f, needsApproval, level, refused, rule) => {
    const res = gate.classifyStep(step as Step, sig(), PLAIN, f as GateFacts | undefined);
    expect([res.needsApproval, res.level, res.refused ?? false, res.record?.rule]).toEqual([needsApproval, level, refused, rule]);
    expect(res.record?.point).toEqual({ x: 412, y: 300, describe: (step as { describe: string }).describe });
  });

  it("canvas on a checkout page needs full approval", () => {
    const res = gate.classifyStep(at("free seat C4"), sig({ pageType: "checkout" }), "https://cinema.example/checkout", probed(facts("lead", canvas)));
    expect([res.level, res.record?.rule]).toEqual(["full", "point-on-checkout"]);
  });

  it("records matchedName and label for a covered point", () => {
    const res = gate.classifyStep(at("Preview for 4:45p"), sig(), PLAIN, probed(facts("lead", target({ label: "accept cookies", matchedName: false }))));
    expect(res.record).toMatchObject({ matchedName: false, label: "accept cookies" });
  });

  it("records matchedName for a plain click too", () => {
    expect(gate.classifyStep(click("Check Seats"), sig(), PLAIN, facts("lead", target({ matchedName: false }))).record?.matchedName).toBe(false);
  });

  it("approval summary names the point and what is there", () => {
    const f = probed(facts("lead", target({ label: "place order" })));
    expect(gate.buildApprovalSummary(at("Place order"), { url: PLAIN, title: "", elements: [] }, f)).toBe('About to click "place order" at (412, 300) on cinema.example (amount not shown)');
  });

  it("basic gate asks full approval for click_at", () => {
    const res = createDefaultGate("https://cinema.example").classifyStep(at("free seat C4"), sig(), PLAIN);
    expect([res.needsApproval, res.level]).toEqual([true, "full"]);
  });
});
