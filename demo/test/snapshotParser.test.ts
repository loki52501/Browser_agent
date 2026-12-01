import { describe, expect, it } from "vitest";
import { parseSnapshot, resolveStep } from "../src/engine/snapshotParser";

const formatA = `@e1 [heading] "Willow & Co. Cricket Store" [level=1]
@e2 [link] "Grade-A English Willow Bat"
@e3 [button] "Add to cart"`;
const formatB = `- heading "Willow & Co. Cricket Store" [ref=e1] [level=1]
- link "Grade-A English Willow Bat" [ref=e2]
- button "Add to cart" [ref=e3]`;

describe("parseSnapshot", () => {
  it.each([
    ["@-first", formatA],
    ["dash", formatB],
  ])("reads the %s format", (_n, text) => {
    expect(parseSnapshot(text)).toEqual([
      { ref: "@e1", role: "heading", name: "Willow & Co. Cricket Store" },
      { ref: "@e2", role: "link", name: "Grade-A English Willow Bat" },
      { ref: "@e3", role: "button", name: "Add to cart" },
    ]);
  });
  it("skips lines it does not understand", () => {
    expect(parseSnapshot('garbage\n@e9 [button] "Pay ₹18,500"')).toEqual([
      { ref: "@e9", role: "button", name: "Pay ₹18,500" },
    ]);
  });
  it("handles indented dash lines, hints, and escaped quotes", () => {
    const text = [
      '  - button "Say \\"Hi\\"" [ref=e10] hint="greet"',
      '@e11 [textbox] "Full name" hint="name"',
    ].join("\n");
    expect(parseSnapshot(text)).toEqual([
      { ref: "@e10", role: "button", name: 'Say "Hi"' },
      { ref: "@e11", role: "textbox", name: "Full name" },
    ]);
  });
});

describe("resolveStep", () => {
  const els = parseSnapshot(formatA + `\n@e4 [button] "Add to cart"`);
  it("finds an exact, unique match", () => {
    expect(
      resolveStep(els, { action: "click", role: "link", name: "Grade-A English Willow Bat" }),
    ).toEqual({ ref: "@e2" });
  });
  it("refuses a near match", () => {
    expect(
      resolveStep(els, { action: "click", role: "link", name: "English Willow Bat" }),
    ).toEqual({ error: 'not found: link "English Willow Bat"' });
  });
  it("refuses an ambiguous match", () => {
    expect(resolveStep(els, { action: "click", role: "button", name: "Add to cart" })).toEqual({
      error: 'ambiguous: button "Add to cart"',
    });
  });
});
