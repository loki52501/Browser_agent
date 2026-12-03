import { describe, expect, it } from "vitest";
import { describeOutcome } from "../src/runner/primitives/outcome";
import { checkExpectation } from "../src/runner/primitives/expectations";
import type { PageElement, Step, StepOutcome } from "../src/model/types";

const A = "https://cinema.example/films/1";
const B = "https://cinema.example/films/1/showtimes";

const click = (name: string): Step => ({ action: "click", role: "button", name });
const ok: StepOutcome = { step: click("x"), ok: true, ms: 10 };
const fail = (error: string): StepOutcome => ({ step: click("x"), ok: false, error, ms: 10 });
const emptyState = { url: A, elements: [] as PageElement[], text: "" };

describe("describeOutcome", () => {
  it("names the new address when the URL changed", () => {
    expect(describeOutcome(click("Go"), { url: A }, { url: B, mutations: 40 }, ok).line).toBe(`ok click "Go" → went to ${B}`);
  });
  it("says page changed when the DOM changed in place", () => {
    expect(describeOutcome(click("Tab 2"), { url: A }, { url: A, mutations: 12 }, ok)).toEqual({ line: 'ok click "Tab 2" → page changed', changed: true });
  });
  it("says no change when nothing moved", () => {
    expect(describeOutcome(click("Noop"), { url: A }, { url: A, mutations: 0 }, ok)).toEqual({ line: 'ok click "Noop" → no change', changed: false });
  });
  it("reports a failure with its error", () => {
    expect(describeOutcome(click("Go"), { url: A }, { url: A, mutations: 0 }, fail('covered by "Accept cookies"')).line).toBe('failed: covered by "Accept cookies"');
  });
  it("a failed step that still changed the page is marked changed", () => {
    expect(describeOutcome(click("Go"), { url: A }, { url: A, mutations: 5 }, fail("timeout")).changed).toBe(true);
  });
  it("uses the step summary for non-element steps", () => {
    expect(describeOutcome({ action: "navigate", url: B }, { url: A }, { url: B, mutations: 3 }, ok).line).toBe(`ok navigate ${B} → went to ${B}`);
    expect(describeOutcome({ action: "press", key: "Enter" }, { url: A }, { url: A, mutations: 0 }, ok).line).toBe("ok press Enter → no change");
  });
  it("names a failure with no error text", () => {
    expect(describeOutcome(click("Go"), { url: A }, { url: A, mutations: 0 }, { step: click("Go"), ok: false, ms: 1 }).line).toBe('failed: click "Go"');
  });
});

describe("checkExpectation", () => {
  it("matches a URL as a substring", () => {
    expect(checkExpectation({ url: "/seats" }, { url: "https://x/showtime/9/seats", elements: [], text: "" })).toEqual({ met: true });
  });
  it("matches a URL as a regex when wrapped in slashes", () => {
    expect(checkExpectation({ url: "/showtime\\/\\d+\\/seats$/" }, { url: "https://x/showtime/9/seats", elements: [], text: "" })).toEqual({ met: true });
    expect(checkExpectation({ url: "/showtime\\/\\d+\\/seats$/" }, { url: "https://x/showtime/abc/seats", elements: [], text: "" }).met).toBe(false);
  });
  it("reports a URL that was not reached", () => {
    expect(checkExpectation({ url: "/seats" }, emptyState)).toEqual({ met: false, missing: `url "/seats" not reached (now ${A})` });
  });
  it("reports an element that did not appear", () => {
    expect(checkExpectation({ appears: { role: "button", name: "Select seats" } }, emptyState)).toEqual({ met: false, missing: 'button "Select seats" did not appear' });
  });
  it("finds an element by role and name, ignoring case and spacing", () => {
    const elements: PageElement[] = [{ ref: "@e3", role: "button", name: "  Select Seats " }];
    expect(checkExpectation({ appears: { role: "Button", name: "select seats" } }, { url: A, elements, text: "" })).toEqual({ met: true });
  });
  it("appears.text matches visible text or an element name", () => {
    expect(checkExpectation({ appears: { text: "seat map" } }, { url: A, elements: [], text: "The Seat Map is ready" })).toEqual({ met: true });
    expect(checkExpectation({ appears: { text: "Seat map" } }, { url: A, elements: [{ ref: "@e1", role: "region", name: "Seat map" }], text: "" })).toEqual({ met: true });
    expect(checkExpectation({ appears: { text: "Seat map" } }, emptyState)).toEqual({ met: false, missing: 'text "Seat map" did not appear' });
  });
  it("text is a case-insensitive substring of the visible text", () => {
    expect(checkExpectation({ text: "SOLD OUT" }, { url: A, elements: [], text: "This show is sold out." })).toEqual({ met: true });
    expect(checkExpectation({ text: "Sold out" }, emptyState)).toEqual({ met: false, missing: 'text "Sold out" not on the page' });
  });
  it("needs every field and lists each one missing", () => {
    expect(checkExpectation({ url: "/seats", text: "Seat map" }, emptyState)).toEqual({
      met: false,
      missing: `url "/seats" not reached (now ${A}); text "Seat map" not on the page`,
    });
  });
  it("an empty expectation is met", () => {
    expect(checkExpectation({}, emptyState)).toEqual({ met: true });
  });
});
