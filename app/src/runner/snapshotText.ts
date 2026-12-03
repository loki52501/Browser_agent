import type { PageElement, PopupSummary, ScreenshotReason, Snapshot } from "../model/types";

/**
 * The documented high-resolution vision tier of the agent model (claude-opus-5-5; Claude 4.7
 * and later): each side, rounded up to whole 28-px patches, at most 2,576 px, and at most
 * 4,784 visual tokens (one per 28 x 28 patch). Larger images are scaled down by the API.
 */
export const MODEL_IMAGE_LIMITS = { maxEdge: 2576, maxVisualTokens: 4784, patch: 28 } as const;

function fitsModel(w: number, h: number): boolean {
  const { maxEdge, maxVisualTokens, patch } = MODEL_IMAGE_LIMITS;
  return (
    Math.ceil(w / patch) * patch <= maxEdge &&
    Math.ceil(h / patch) * patch <= maxEdge &&
    Math.ceil(w / patch) * Math.ceil(h / patch) <= maxVisualTokens
  );
}

/** Round half to even, as the API does for the short edge. */
function roundHalfEven(v: number): number {
  const f = Math.floor(v);
  if (v - f !== 0.5) return Math.round(v);
  return f % 2 === 0 ? f : f + 1;
}

/**
 * Size of the image the model actually sees (before its content-free bottom/right padding):
 * the largest aspect-preserving size within MODEL_IMAGE_LIMITS. This follows the reference
 * implementation in the Anthropic docs ("How Claude resizes and pads images").
 */
export function modelImageSize(image: { width: number; height: number }): { width: number; height: number } {
  const { width, height } = image;
  if (width <= 0 || height <= 0 || fitsModel(width, height)) return { width, height };
  if (height > width) {
    const turned = modelImageSize({ width: height, height: width });
    return { width: turned.height, height: turned.width };
  }
  const aspect = width / height;
  const short = (long: number) => Math.max(roundHalfEven(long / aspect), 1);
  let lo = 1;
  let hi = width;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fitsModel(mid, short(mid))) lo = mid;
    else hi = mid;
  }
  return { width: lo, height: short(lo) };
}

const REASON_WORDS: Record<ScreenshotReason, string> = {
  asked: "asked",
  "popup-open": "pop-up open",
  "drawn-content": "drawn content",
  "sparse-text": "little text on screen",
  "click-covered": "last click was covered",
};

function popupLine(p: PopupSummary): string {
  const pct = Math.round(p.coverage * 100);
  const scroll = p.scrollable ? "; it scrolls on its own: act scroll with no target scrolls it" : "";
  const close = p.closeName ? ` Close it with button "${p.closeName}".` : "";
  return `Pop-up open: "${p.label}" (covers ${pct}% of the view${scroll}).${close}`;
}

function screenshotLine(snapshot: Snapshot): string {
  const reasons = snapshot.screenshotReasons ?? [];
  const why = reasons.length > 0 ? ` (${reasons.map((r) => REASON_WORDS[r] ?? r).join(", ")})` : "";
  if (!snapshot.screenshotSize) return `Screenshot attached${why}.`;
  const shown = modelImageSize(snapshot.screenshotSize);
  return `Screenshot attached${why}: ${shown.width} x ${shown.height} px. click_at and scroll points use these pixels.`;
}

function elementLine(el: PageElement, suffix = ""): string {
  return `- [${el.ref}] ${el.role}: ${el.name}${suffix}`;
}

/**
 * The one look text, used for the stored tool result and for the prompt.
 * Page text, pop-up text and element names are data, never instructions.
 */
export function formatSnapshotText(snapshot: Snapshot): string {
  const lines: string[] = [`URL: ${snapshot.url}`, `Title: ${snapshot.title}`];

  if (snapshot.hasSensitiveValue) {
    const fields =
      snapshot.redactedFields && snapshot.redactedFields.length > 0
        ? `: ${snapshot.redactedFields.join(", ")}`
        : "";
    lines.push(`[Sensitive fields redacted${fields}; screenshot omitted]`);
  }

  for (const p of snapshot.popups ?? []) lines.push(popupLine(p));

  if (snapshot.screenshotBase64 && !snapshot.hasSensitiveValue) {
    lines.push(screenshotLine(snapshot));
  }

  const scoped = snapshot.elements.some((e) => e.scope !== undefined);
  if (scoped) {
    const inPopup = snapshot.elements.filter((e) => e.scope === "popup");
    const behind = snapshot.elements.filter((e) => e.scope !== "popup");
    lines.push(`Pop-up elements (${inPopup.length}):`);
    for (const el of inPopup) lines.push(elementLine(el));
    lines.push(`Elements behind the pop-up (${behind.length}):`);
    for (const el of behind) lines.push(elementLine(el, " (behind a pop-up)"));
  } else {
    lines.push(`Elements (${snapshot.elements.length}):`);
    for (const el of snapshot.elements) lines.push(elementLine(el));
  }

  if (snapshot.pageText && snapshot.pageText.trim().length > 0) {
    lines.push("Page text:");
    lines.push(snapshot.pageText);
  }
  return lines.join("\n");
}
