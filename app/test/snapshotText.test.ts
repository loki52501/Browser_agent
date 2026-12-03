import { describe, expect, it } from "vitest";
import type { Snapshot } from "../src/model/types";
import { formatSnapshotText, MODEL_IMAGE_LIMITS, modelImageSize } from "../src/runner/snapshotText";

const base: Snapshot = {
  url: "https://cinema.example/s",
  title: "Showtimes",
  elements: [{ ref: "@e1", role: "button", name: "Check Seats" }],
  pageText: "Showtimes",
};

describe("formatSnapshotText", () => {
  it("is today's text when no pop-up is open and no screenshot was taken", () => {
    expect(formatSnapshotText(base)).toBe(
      "URL: https://cinema.example/s\nTitle: Showtimes\nElements (1):\n- [@e1] button: Check Seats\nPage text:\nShowtimes",
    );
  });

  it("keeps today's sensitive line", () => {
    const text = formatSnapshotText({ ...base, hasSensitiveValue: true, redactedFields: ["Card number"] });
    expect(text).toContain("[Sensitive fields redacted: Card number; screenshot omitted]");
  });

  it("puts the pop-up first and marks the page behind it", () => {
    const text = formatSnapshotText({
      ...base,
      popups: [{ label: "AMC Example 16", coverage: 0.72, scrollable: true, closeName: "Close" }],
      elements: [
        { ref: "@e41", role: "button", name: "Close", scope: "popup" },
        { ref: "@e40", role: "button", name: "Buy Tickets", scope: "popup" },
        { ref: "@e1", role: "button", name: "Check Seats", scope: "behind" },
      ],
    });
    expect(text).toContain(
      'Pop-up open: "AMC Example 16" (covers 72% of the view; it scrolls on its own: act scroll with no target scrolls it). Close it with button "Close".',
    );
    expect(text.indexOf("Pop-up elements (2):")).toBeLessThan(text.indexOf("Elements behind the pop-up (1):"));
    expect(text).toContain("- [@e1] button: Check Seats (behind a pop-up)");
  });

  it("leaves out the scroll clause and the close sentence when they do not apply", () => {
    const text = formatSnapshotText({
      ...base,
      popups: [{ label: "Notice", coverage: 0.3, scrollable: false, closeName: null }],
    });
    expect(text).toContain('Pop-up open: "Notice" (covers 30% of the view).');
    expect(text).not.toContain("Close it with");
  });

  it("says why a screenshot is attached and which pixels click_at uses", () => {
    const text = formatSnapshotText({
      ...base,
      screenshotBase64: "AA==",
      screenshotReasons: ["popup-open", "drawn-content"],
      screenshotSize: { width: 2560, height: 1600 },
      viewport: { width: 1280, height: 800 },
    });
    expect(text).toContain(
      "Screenshot attached (pop-up open, drawn content): 2420 x 1512 px. click_at and scroll points use these pixels.",
    );
  });

  it("prints no screenshot line on a sensitive page", () => {
    const text = formatSnapshotText({ ...base, hasSensitiveValue: true, screenshotBase64: "AA==", screenshotReasons: ["asked"] });
    expect(text).not.toContain("Screenshot attached");
  });
});

describe("modelImageSize", () => {
  it("uses the documented high-resolution tier limits for the agent model", () => {
    expect(MODEL_IMAGE_LIMITS).toEqual({ maxEdge: 2576, maxVisualTokens: 4784, patch: 28 });
  });

  // Expected sizes are from the reference implementation in the Anthropic docs
  // ("How Claude resizes and pads images", vision-coordinates), high-resolution tier.
  it.each([
    [{ width: 1300, height: 885 }, { width: 1300, height: 885 }],
    [{ width: 1295, height: 879 }, { width: 1295, height: 879 }],
    [{ width: 1920, height: 1080 }, { width: 1920, height: 1080 }],
    [{ width: 2560, height: 1600 }, { width: 2420, height: 1512 }],
    [{ width: 2576, height: 1500 }, { width: 2520, height: 1467 }],
    [{ width: 3000, height: 1000 }, { width: 2576, height: 859 }],
    [{ width: 3840, height: 2160 }, { width: 2576, height: 1449 }],
    [{ width: 1000, height: 3000 }, { width: 859, height: 2576 }],
  ])("%o is shown as %o", (image, shown) => {
    expect(modelImageSize(image)).toEqual(shown);
  });
});
