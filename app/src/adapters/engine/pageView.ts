import { z } from "zod";
import type { PopupSummary, ScreenshotReason } from "../../model/types";
import type { ParsedPageElement } from "./snapshotParser";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An open pop-up as found by the in-page view probe. */
export interface PopupInfo extends PopupSummary {
  /** Full CSS selector that marks this pop-up in the page. */
  marker: string;
  box: Box;
  /** Pop-up text, already capped by the probe. */
  text: string;
}

/** Visual signals measured inside the focus box (top pop-up, else the viewport). */
export interface VisualSignals {
  viewportArea: number;
  focusArea: number;
  textChars: number;
  controls: number;
  canvasArea: number;
  largeSvgs: number;
  opaqueFrames: number;
}

export interface ViewFacts {
  viewport: { width: number; height: number };
  popups: PopupInfo[];
  visual: VisualSignals;
}

const BoxSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

const PopupInfoSchema = z.object({
  label: z.string(),
  coverage: z.number(),
  scrollable: z.boolean(),
  closeName: z.string().nullable(),
  marker: z.string(),
  box: BoxSchema,
  text: z.string(),
});

const VisualSignalsSchema = z.object({
  viewportArea: z.number(),
  focusArea: z.number(),
  textChars: z.number(),
  controls: z.number(),
  canvasArea: z.number(),
  largeSvgs: z.number(),
  opaqueFrames: z.number(),
});

export const ViewFactsSchema: z.ZodType<ViewFacts> = z.object({
  viewport: z.object({ width: z.number(), height: z.number() }),
  popups: z.array(PopupInfoSchema),
  visual: VisualSignalsSchema,
});

/** Thresholds for adding a screenshot on its own. */
export const AUTO_SHOT = {
  drawnCanvasShare: 0.1,
  sparseFocusShare: 0.25,
  sparseTextChars: 100,
  sparseControls: 3,
} as const;

/**
 * Decide, in code, whether a look needs a screenshot and why.
 * Reasons come in the fixed order popup-open, drawn-content, sparse-text, click-covered.
 * "asked" is added by the engine, not here.
 */
export function decideAutoScreenshot(
  view: ViewFacts | null,
  opts: { lastClickCovered?: boolean } = {},
): ScreenshotReason[] {
  const reasons: ScreenshotReason[] = [];
  if (view) {
    const v = view.visual;
    if (view.popups.length > 0) reasons.push("popup-open");
    if (v.canvasArea >= AUTO_SHOT.drawnCanvasShare * v.focusArea || v.largeSvgs > 0 || v.opaqueFrames > 0) {
      reasons.push("drawn-content");
    }
    if (
      v.focusArea >= AUTO_SHOT.sparseFocusShare * v.viewportArea &&
      v.textChars < AUTO_SHOT.sparseTextChars &&
      v.controls < AUTO_SHOT.sparseControls
    ) {
      reasons.push("sparse-text");
    }
  }
  if (opts.lastClickCovered) reasons.push("click-covered");
  return reasons;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height from a PNG's IHDR chunk, or null if the buffer is not a PNG. */
export function pngSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function isCloseElement(el: ParsedPageElement, closeName: string | null): boolean {
  return closeName !== null && (el.role === "button" || el.role === "link") && el.name === closeName;
}

/**
 * Pop-up elements first (topmost pop-up first, its close button at the front of its block),
 * then the page behind without elements already listed. Scope is set only when a pop-up
 * contributed at least one element.
 */
export function mergePopupElements(
  popupLists: ParsedPageElement[][],
  page: ParsedPageElement[],
  closeNames: (string | null)[],
): ParsedPageElement[] {
  if (!popupLists.some((list) => list.length > 0)) return page;
  const seen = new Set<string>();
  const out: ParsedPageElement[] = [];
  popupLists.forEach((list, i) => {
    const closeName = closeNames[i] ?? null;
    const closeIdx = list.findIndex((el) => isCloseElement(el, closeName));
    const ordered = closeIdx > 0 ? [list[closeIdx], ...list.filter((_, j) => j !== closeIdx)] : list;
    for (const el of ordered) {
      if (seen.has(el.ref)) continue;
      seen.add(el.ref);
      out.push({ ...el, scope: "popup" });
    }
  });
  for (const el of page) {
    if (seen.has(el.ref)) continue;
    seen.add(el.ref);
    out.push({ ...el, scope: "behind" });
  }
  return out;
}

/** Each pop-up's text first, then the page behind, with the body cut to bodyCap. */
export function composePageText(
  popups: PopupInfo[],
  bodyText: string | undefined,
  bodyCap: number,
): string | undefined {
  const body = bodyText === undefined ? undefined : bodyText.slice(0, bodyCap);
  if (popups.length === 0) return body;
  const parts = popups.map((p) => `Pop-up "${p.label}":\n${p.text}`);
  if (body !== undefined) parts.push(`Page behind the pop-up:\n${body}`);
  return parts.join("\n\n");
}
