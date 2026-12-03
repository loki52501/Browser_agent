import type { GateDecisionRecord, StepOutcome } from "../model/types";
import { modelImageSize } from "./snapshotText";

/** What the newest look's screenshot was taken of: the page address, the act count, and its sizes. */
export interface ScreenshotStamp {
  url: string;
  /** The task's act count when the screenshot was taken; any step sent to the engine since raises it. */
  actSeq: number;
  /** PNG pixels of the screenshot taken. */
  image: { width: number; height: number };
  /** Page (CSS) pixels of the viewport at that moment. */
  viewport: { width: number; height: number };
}

export type PointCheck = { ok: true; css: { x: number; y: number } } | { ok: false; error: string };

const NO_SCREENSHOT =
  "click_at needs the screenshot from your newest look. Call look first (pass includeScreenshot if none is attached).";
const STALE_SCREENSHOT = "The page has changed since that screenshot. Call look again before click_at.";

/** Model-image pixels -> page CSS px, refused when the screenshot is missing or stale or the point is outside it. */
export function resolveClickPoint(
  point: { x: number; y: number },
  stamp: ScreenshotStamp | undefined,
  now: { url: string; actSeq: number }
): PointCheck {
  if (!stamp) return { ok: false, error: NO_SCREENSHOT };
  if (stamp.url !== now.url || stamp.actSeq !== now.actSeq) {
    return { ok: false, error: STALE_SCREENSHOT };
  }
  const shown = modelImageSize(stamp.image);
  const inside =
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.x < shown.width &&
    point.y >= 0 &&
    point.y < shown.height;
  if (!inside) {
    return {
      ok: false,
      error: `Point (${point.x}, ${point.y}) is outside the screenshot (${shown.width} x ${shown.height}).`,
    };
  }
  return {
    ok: true,
    css: {
      x: Math.round((point.x * stamp.viewport.width) / shown.width),
      y: Math.round((point.y * stamp.viewport.height) / shown.height),
    },
  };
}

const COVERED_ERROR = /\b(covered|intercept|obscured)\b/i;

/** A click landed on something other than its target: the probe read other text there, or the engine said so. */
export function clickWasCovered(record: GateDecisionRecord | undefined, outcome: StepOutcome): boolean {
  if (record?.targetProbe === "ok" && record.matchedName === false) return true;
  return !outcome.ok && COVERED_ERROR.test(outcome.error ?? "");
}
