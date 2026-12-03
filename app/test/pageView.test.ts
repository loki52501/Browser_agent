import { describe, expect, it } from "vitest";
import {
  composePageText,
  decideAutoScreenshot,
  joinBlocksToRefs,
  mergePopupElements,
  pngSize,
  type PopupInfo,
  type ViewFacts,
  type VisualSignals,
} from "../src/adapters/engine/pageView";
import { redactPageBlocks } from "../src/adapters/engine/redaction";
import type { PageStateRaw } from "../src/model/types";
import { renderPageView } from "../src/runner/primitives/pageView";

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

// Compact page view (plan 2, task 2)

describe("redactPageBlocks", () => {
  it("redacts sensitive control values and text lines, keeping order", () => {
    const out = redactPageBlocks("https://shop.example/pay", "Pay", [
      { region: "main", kind: "heading", text: "Payment" },
      { region: "main", kind: "control", ref: "@e1", role: "textbox", name: "Card number", value: "4242 4242 4242 4242" },
      { region: "main", kind: "text", text: "Security code: 123" },
      { region: "main", kind: "control", ref: "@e2", role: "textbox", name: "City", value: "Leeds" },
    ]);
    expect(out.hasSensitiveValue).toBe(true);
    expect(out.blocks.map((b) => b.text ?? b.value)).toEqual(["Payment", "[REDACTED]", "Security code: [REDACTED]", "Leeds"]);
  });
});

type Block = PageStateRaw["blocks"][number];

function raw(blocks: Block[], over: Partial<PageStateRaw> = {}): PageStateRaw {
  return {
    url: "https://cinema.example/films/1",
    title: "Avengers showtimes",
    openRequests: 2,
    dialogs: [],
    loadErrors: [],
    blocks,
    scriptHosts: [],
    loadingSigns: [],
    moneyInPlay: false,
    ...over,
  };
}

const ctl = (region: Block["region"], ref: string, role: string, name: string, extra: Partial<Block> = {}): Block => ({
  region,
  kind: "control",
  ref,
  role,
  name,
  ...extra,
});

const headerControls = Array.from({ length: 6 }, (_, i) => ctl("header", `@e${100 + i}`, "link", `Nav ${i}`));
const footerControls = Array.from({ length: 12 }, (_, i) => ctl("footer", `@e${200 + i}`, "link", `Foot ${i}`));

const baseBlocks: Block[] = [
  { region: "popup", kind: "heading", text: "Sign up for news", level: 2 },
  ctl("popup", "@e1", "button", "Close"),
  ...headerControls,
  { region: "main", kind: "heading", text: "Showtimes", level: 2 },
  { region: "main", kind: "text", text: "Avengers: Endgame, 3h 1m" },
  ctl("main", "@e7", "combobox", "Tickets", { value: "1", state: ["expanded"] }),
  { region: "main", kind: "text", text: "Buy tickets" },
  ctl("main", "@e8", "button", "Buy tickets"),
  { region: "ad", kind: "control", ref: "@e50", role: "link", name: "Cheap flights" },
  ...footerControls,
];

const pv = renderPageView(raw(baseBlocks), null);
const first = pv;
const rawWithNewSeatButton = raw([...baseBlocks.slice(0, -12), ctl("main", "@e31", "button", "Select seats"), ...footerControls]);

const hugeRaw = raw([
  ...Array.from({ length: 400 }, (_, i): Block => ({ region: "main", kind: "text", text: `Card ${i}: a showing at 7:${String(i % 60).padStart(2, "0")} pm in screen ${i}` })),
  ctl("main", "@e999", "button", "Submit"),
]);

describe("joinBlocksToRefs", () => {
  it("joins controls to snapshot refs by role and name, in order, taking the snapshot's names", () => {
    const blocks: Block[] = [
      { region: "popup", kind: "control", role: "button", name: "Close" },
      { region: "main", kind: "text", text: "Hello" },
      { region: "main", kind: "control", role: "button", name: "Book" },
      { region: "main", kind: "control", role: "button", name: "Book" },
      { region: "main", kind: "control", role: "textbox", name: "Search  films", value: "end" },
      { region: "main", kind: "control", role: "summary", name: "More" },
      { region: "main", kind: "control", role: "button", name: "Ghost" },
    ];
    const joined = joinBlocksToRefs(blocks, [
      { ref: "@e1", role: "button", name: "Book" },
      { ref: "@e2", role: "button", name: "Book" },
      { ref: "@e3", role: "textbox", name: "Search films" },
      { ref: "@e4", role: "button", name: "Close" },
      { ref: "@e5", role: "button", name: "more" },
      { ref: "@e6", role: "link", name: "Only in the snapshot" },
      { ref: "", role: "option", name: "No ref" },
      { ref: "@e7", role: "heading", name: "Showtimes" },
    ]);
    expect(joined.map((b) => b.ref)).toEqual(["@e4", undefined, "@e1", "@e2", "@e3", "@e5", undefined, "@e6"]);
    expect(joined[4]).toMatchObject({ name: "Search films", value: "end" });
    expect(joined[5]).toMatchObject({ role: "button", name: "more" });
    expect(joined[7]).toMatchObject({ region: "main", kind: "control", role: "link", name: "Only in the snapshot" });
  });
  it("adds no snapshot leftovers when the probe stopped early (they would be footer links shown as main)", () => {
    const joined = joinBlocksToRefs(
      [{ region: "main", kind: "control", role: "link", name: "Cast" }],
      [
        { ref: "@e1", role: "link", name: "Cast" },
        { ref: "@e2", role: "link", name: "Privacy policy" },
      ],
      { truncated: true },
    );
    expect(joined.map((b) => b.ref)).toEqual(["@e1"]);
  });
});

describe("renderPageView", () => {
  it("starts with one header line", () =>
    expect(pv.text.split("\n")[0]).toBe("Avengers showtimes | https://cinema.example/films/1 | requests 2 | dialogs 0 | errors 0"));
  it("renders headings as ##", () => expect(pv.text).toContain("## Showtimes"));
  it('renders controls as [id] role "name" = "value" state', () =>
    expect(pv.text).toContain('[e7] combobox "Tickets" = "1" expanded'));
  it("drops text that a control's name already says", () => expect(pv.text.match(/Buy tickets/g)!.length).toBe(1));
  it("collapses header, footer and ads to one line each", () => {
    expect(pv.text).toMatch(/^\(header: 6 controls\)$/m);
    expect(pv.text).toMatch(/^\(footer: 12 controls\)$/m);
    expect(pv.text).toMatch(/^\(ad: 1 hidden\)$/m);
    expect(pv.text).not.toContain("Nav 3");
    expect(pv.text).not.toContain("Cheap flights");
  });
  it("marks controls new since the last look with *", () => {
    const second = renderPageView(rawWithNewSeatButton, first.memory);
    expect(second.text).toContain('*[e31] button "Select seats"');
    expect(second.text).not.toContain("*[e7]");
  });
  it("marks nothing new on the first look", () => expect(pv.text).not.toMatch(/^\*/m));
  it("cuts at 3000 keeping first 80% and last 20%", () => {
    const v = renderPageView(hugeRaw, null);
    expect(v.text.length).toBeLessThanOrEqual(3000);
    expect(v.text).toContain("… (cut ");
    expect(v.text.endsWith('[e999] button "Submit"')).toBe(true);
    const cutAt = v.text.indexOf("… (cut ");
    expect(cutAt).toBeGreaterThan(2000);
    expect(cutAt).toBeLessThanOrEqual(2400);
    expect(v.text.split("\n")[0]).toContain("Avengers showtimes");
  });
  it("leaves a page under the limit whole", () => expect(pv.text).not.toContain("… (cut "));
  it("leaves out a control with neither ref nor name (nothing could use it)", () => {
    const v = renderPageView(raw([{ region: "main", kind: "control", role: "link", name: "" }, ctl("main", "@e2", "button", "")]), null);
    expect(v.text).not.toContain('link ""');
    expect(v.text).toContain('[e2] button ""');
  });
  it("says so on the last line when the page was too long to read to the end", () => {
    const v = renderPageView(raw([ctl("main", "@e1", "button", "Book")], { truncated: true }), null);
    expect(v.text.split("\n").at(-1)).toBe("(page continues; the rest was not read)");
    expect(renderPageView(hugeRaw, null).text).not.toContain("(page continues");
  });
  it("keeps the not-read note when a long, unfinished page is cut", () => {
    const v = renderPageView({ ...hugeRaw, truncated: true }, null);
    expect(v.text.length).toBeLessThanOrEqual(3000);
    expect(v.text.endsWith('[e999] button "Submit"\n(page continues; the rest was not read)')).toBe(true);
  });
  it("keeps plan 1's pop-up-first order", () =>
    expect(pv.text.indexOf("(pop-up)")).toBeLessThan(pv.text.indexOf("(behind a pop-up)")));
  it("writes no pop-up lines when none is open", () => {
    const v = renderPageView(raw(baseBlocks.filter((b) => b.region !== "popup")), null);
    expect(v.text).not.toContain("(pop-up)");
    expect(v.text).not.toContain("(behind a pop-up)");
  });
  it("counts dialogs and load errors in the header", () => {
    const v = renderPageView(raw([], { dialogs: ["Leave site?"], loadErrors: ["404 cdn.example/app.js"], openRequests: 0 }), null);
    expect(v.text.split("\n")[0]).toBe("Avengers showtimes | https://cinema.example/films/1 | requests 0 | dialogs 1 | errors 1");
  });
  it("keeps duplicate controls apart in memory by nth", () => {
    const two = raw([ctl("main", "@e1", "button", "Book"), ctl("main", "@e2", "button", "Book")]);
    const one = renderPageView(raw([ctl("main", "@e1", "button", "Book")]), null);
    const v = renderPageView(two, one.memory);
    expect(v.text).toContain('\n[e1] button "Book"');
    expect(v.text).toContain('*[e2] button "Book"');
  });
});
