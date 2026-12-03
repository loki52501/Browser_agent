import { expect, it } from "vitest";
import {
  composePageText,
  decideAutoScreenshot,
  mergePopupElements,
  pngSize,
  type PopupInfo,
  type ViewFacts,
  type VisualSignals,
} from "../src/adapters/engine/pageView";

const sig = (o: Partial<VisualSignals> = {}): VisualSignals => ({ viewportArea: 1_000_000, focusArea: 1_000_000, textChars: 2000, controls: 40, canvasArea: 0, largeSvgs: 0, opaqueFrames: 0, ...o });
const popup = (o: Partial<PopupInfo> = {}): PopupInfo => ({ label: "AMC Example 16", coverage: 0.7, scrollable: true, closeName: "Close", marker: "m-0", box: { x: 160, y: 20, width: 960, height: 760 }, text: "Avengers: Doomsday (2026)\n4:45p", ...o });
const view = (o: Partial<ViewFacts> = {}): ViewFacts => ({ viewport: { width: 1280, height: 800 }, popups: [], visual: sig(), ...o });

it.each([
  ["no pop-ups, no signals", view(), {}, []],
  ["pop-up open", view({ popups: [popup()] }), {}, ["popup-open"]],
  ["canvas fills 10% of the focus area", view({ visual: sig({ canvasArea: 100_000 }) }), {}, ["drawn-content"]],
  ["small canvas only", view({ visual: sig({ canvasArea: 99_999 }) }), {}, []],
  ["a large svg", view({ visual: sig({ largeSvgs: 1 }) }), {}, ["drawn-content"]],
  ["an unreadable frame", view({ visual: sig({ opaqueFrames: 1 }) }), {}, ["drawn-content"]],
  ["ad frames are not counted", view({ visual: sig({ opaqueFrames: 0 }) }), {}, []],
  ["large box, little text, few controls", view({ visual: sig({ textChars: 99, controls: 2 }) }), {}, ["sparse-text"]],
  ["little text but many controls", view({ visual: sig({ textChars: 99, controls: 3 }) }), {}, []],
  ["little text in a small focus box", view({ visual: sig({ textChars: 10, controls: 0, focusArea: 249_999 }) }), {}, []],
  ["last click covered", view(), { lastClickCovered: true }, ["click-covered"]],
  ["probe failed", null, {}, []],
  ["probe failed, click covered", null, { lastClickCovered: true }, ["click-covered"]],
  ["all at once, in fixed order", view({ popups: [popup()], visual: sig({ canvasArea: 500_000, textChars: 0, controls: 0 }) }), { lastClickCovered: true }, ["popup-open", "drawn-content", "sparse-text", "click-covered"]],
])("decideAutoScreenshot: %s", (_l, v, o, want) => {
  expect(decideAutoScreenshot(v as ViewFacts | null, o)).toEqual(want);
});

it("pngSize reads the IHDR width and height", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  expect(pngSize(png)).toEqual({ width: 1, height: 1 });
  expect(pngSize(Buffer.from("not a png"))).toBeNull();
});

it("mergePopupElements puts pop-up elements first, close button first, and drops page duplicates by ref", () => {
  const pop = [{ ref: "@e40", role: "button", name: "Buy Tickets" }, { ref: "@e41", role: "button", name: "Close" }];
  const page = [{ ref: "@e1", role: "button", name: "Check Seats" }, { ref: "@e40", role: "button", name: "Buy Tickets" }];
  expect(mergePopupElements([pop], page, ["Close"])).toEqual([
    { ref: "@e41", role: "button", name: "Close", scope: "popup" },
    { ref: "@e40", role: "button", name: "Buy Tickets", scope: "popup" },
    { ref: "@e1", role: "button", name: "Check Seats", scope: "behind" },
  ]);
});

it("mergePopupElements with no pop-ups returns the page list unchanged, without scope", () => {
  const page = [{ ref: "@e1", role: "link", name: "Home" }];
  expect(mergePopupElements([], page, [])).toEqual(page);
});

it("composePageText puts each pop-up's text first, then the page behind, capped", () => {
  const text = composePageText([popup()], "x".repeat(5000), 1800)!;
  expect(text.startsWith('Pop-up "AMC Example 16":\nAvengers: Doomsday (2026)\n4:45p\n\nPage behind the pop-up:\n')).toBe(true);
  expect(text.endsWith("x".repeat(1800))).toBe(true);
  expect(text).not.toContain("x".repeat(1801));
  expect(composePageText([], "body", 1800)).toBe("body");
  expect(composePageText([], undefined, 1800)).toBeUndefined();
});
