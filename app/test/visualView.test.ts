import { describe, expect, it } from "vitest";
import type { GateDecisionRecord, StepOutcome } from "../src/model/types";
import { clickWasCovered, resolveClickPoint, type ScreenshotStamp } from "../src/runner/visualView";

// The model is shown a 2560 x 1600 screenshot as 2449 x 1531 (MODEL_IMAGE_LIMITS, Task 4).
const stamp: ScreenshotStamp = {
  url: "https://x.test/p",
  actSeq: 3,
  image: { width: 2560, height: 1600 },
  viewport: { width: 1280, height: 800 },
};
const now = { url: "https://x.test/p", actSeq: 3 };
const NO_SHOT =
  "click_at needs the screenshot from your newest look. Call look first (pass includeScreenshot if none is attached).";
const STALE = "The page has changed since that screenshot. Call look again before click_at.";

describe("resolveClickPoint", () => {
  it.each([
    ["scales model-image pixels to page pixels", { x: 1225, y: 765 }, stamp, now, { ok: true, css: { x: 640, y: 400 } }],
    ["keeps a point on a small screenshot", { x: 10, y: 10 }, { ...stamp, image: { width: 1280, height: 800 } }, now, { ok: true, css: { x: 10, y: 10 } }],
    ["no screenshot", { x: 1, y: 1 }, undefined, now, { ok: false, error: NO_SHOT }],
    ["acted since", { x: 1, y: 1 }, stamp, { url: "https://x.test/p", actSeq: 4 }, { ok: false, error: STALE }],
    ["address changed", { x: 1, y: 1 }, stamp, { url: "https://x.test/q", actSeq: 3 }, { ok: false, error: STALE }],
    ["outside", { x: 2449, y: 10 }, stamp, now, { ok: false, error: "Point (2449, 10) is outside the screenshot (2449 x 1531)." }],
    ["negative", { x: -1, y: 10 }, stamp, now, { ok: false, error: "Point (-1, 10) is outside the screenshot (2449 x 1531)." }],
  ])("%s", (_l, p, s, n, want) => {
    expect(resolveClickPoint(p, s as ScreenshotStamp | undefined, n)).toEqual(want);
  });
});

describe("clickWasCovered", () => {
  it("is true when the probe read other text under the target, or the click failed as covered", () => {
    const ok = { step: { action: "click", role: "button", name: "Preview" }, ok: true, ms: 1 } as StepOutcome;
    const rec = (m: boolean): GateDecisionRecord => ({
      session: "lead",
      elementKind: "script",
      href: null,
      formMethod: null,
      region: "aside",
      moneyInPlay: false,
      moneySignals: [],
      rule: "lead-word-list",
      targetProbe: "ok",
      matchedName: m,
    });
    expect(clickWasCovered(rec(false), ok)).toBe(true);
    expect(clickWasCovered(rec(true), ok)).toBe(false);
    expect(clickWasCovered(undefined, { ...ok, ok: false, error: 'Element is covered by <div class="modal">' })).toBe(true);
    expect(clickWasCovered(rec(true), { ...ok, ok: false, error: "not found" })).toBe(false);
    expect(clickWasCovered({ ...rec(false), targetProbe: "timeout" }, ok)).toBe(false);
  });
});
