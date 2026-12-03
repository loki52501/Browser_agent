import type { PageElement, PopupSummary, ScreenshotReason, Snapshot } from "../model/types";

/**
 * Long edge and pixel count the model is shown; larger images are scaled down by the API.
 * Values are the documented high-resolution vision limits for the agent model
 * (claude-opus-5-5, as Opus 4.7 and later): 2576 px long edge, about 3.75 MP (2576 x 1456).
 */
export const MODEL_IMAGE_LIMITS = { maxEdge: 2576, maxPixels: 3_750_656 } as const;

/** Size of the image the model actually sees, after the API's one-factor downscale. */
export function modelImageSize(image: { width: number; height: number }): { width: number; height: number } {
  const { width, height } = image;
  if (width <= 0 || height <= 0) return { width, height };
  const factor = Math.min(
    1,
    MODEL_IMAGE_LIMITS.maxEdge / Math.max(width, height),
    Math.sqrt(MODEL_IMAGE_LIMITS.maxPixels / (width * height)),
  );
  if (factor >= 1) return { width, height };
  return { width: Math.floor(width * factor), height: Math.floor(height * factor) };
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
