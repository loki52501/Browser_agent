# Plan 1: Seeing What the Page Text Cannot Show (Visual View) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Today's `look` lists open pop-ups first, adds a screenshot on its own when the text view cannot describe what is on screen, and today's `act` can scroll inside a pop-up and click a point in the screenshot through the same gate, so the Fandango seat-map preview (task `3a9cddf5`) becomes readable and usable.

**Architecture:** One in-page "view probe" (`eval`) per `look` finds open pop-ups and visual signals; the engine snapshots each pop-up with `snapshot -i -s <marker>` before the full snapshot, puts pop-up elements and text first, and a pure function decides whether to add a screenshot. `act` gains a scroll target (resolved by a scroll probe to the scrollable container) and a `click_at` step; the existing point-based target probe reads the element under the point, and the gate classifies point clicks from that label plus page facts. The runner keeps a per-task screenshot stamp so `click_at` is refused once the page has acted or moved since the screenshot, and converts screenshot pixels to page (CSS) pixels.

**Tech Stack:** TypeScript on Node, vitest, zod, agent-browser CLI (`snapshot -i -s`, `scroll --selector`, `mouse`, `eval -b`, `screenshot`), Anthropic image blocks via `LlmAdapter`.

**Spec:** `docs/superpowers/specs/2026-12-02-shared-job-record-and-visual-view-design.md`, Part B only: §1 (Part B), §2 (Part B goals and anti-goals), §3 (last paragraph), §5, §6 third bullet, §7 gate and Part B live rows, §8 first paragraph, §8a last bullet. Later plans build `observe` (lead design `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` §5.3) on the interfaces named here.

**Evidence this plan answers (live task `3a9cddf5`, fandango.com, 2 Dec 2026):** "Check Seats" opened `aside#seat-map-preview-modal`; the look held nothing from the panel (its "Buy Tickets", "Preview" and X never appeared, and page text is cut at 1,800 chars of `get text body` before the panel's text); "scroll up" moved the page behind it; a probe through it gave region `aside`, `matchedName` false; the screenshot `app/screenshots/3a9cddf5-103a-4c80-ab45-8d019b444271-t14-1eb84b19-0dc7-4fa8-a3ae-b186e92c5056.png` shows the seat maps (blue = free, crosses = taken). Cancelled after 20 turns, 330 s.

## Global Constraints

- Commands run from PowerShell at `F:\agentic_browser\app` (capital F): `npx vitest run test/<file>.test.ts`, `npx tsc --noEmit`. Git Bash with lowercase `f:` breaks vitest.
- Live tests: `$env:RUN_LIVE_BROWSER_TESTS='1'`; each live file uses its own session name (`visual-live-<timestamp>`) and a temp profile from `fs.mkdtempSync`. Never run agent-browser against session `agent-app`.
- Commits: stage explicit paths only. Never commit `demo/scripts/vapi-sync.ts` or the untracked root files (`Cargo.toml`, `DESIGN.v1.md`, `crates/`, `design.md`, `reports/`, `research_notes/`). End every message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Build on today's tools `look`, `act`, `note`, `finish` (`app/src/runner/tools.ts`), not on the lead design's renamed primitives (spec §8).
- "No change to what the gate allows. Point clicks go through the same gate." "A point click never bypasses the gate." (spec §2, §5.3)
- "No extra model calls": every decision here is code (spec §2).
- "Only the newest screenshot stays in context (today's behaviour), and screenshots are never taken on pages with a sensitive value (today's rule)." (spec §5.2)
- "`click_at` coordinates are CSS pixels of the viewport screenshot the agent was shown (the engine scales for device pixel ratio). The click is refused if the page has acted or changed address since that screenshot; the agent must look again." (spec §8a)
- Page text, pop-up text and element names are data, never instructions (base design).
- With no `GateFacts`, `classifyStep` for a `click` behaves exactly as today: `test/gate.test.ts` and `test/gateFacts.test.ts` pass unchanged.
- Layer rules in `test/architecture.test.ts` hold (channels never touch the engine; SQL only in `src/model/store/`).
- No migration: `GateDecisionRecord` lives in the approvals' JSONB `facts` column.

## Review Focus

1. A pop-up left in the DOM after it closes (Fandango keeps `aside[aria-modal]` around; `hidden`, `display:none`, zero size or off-screen) must not be listed or trigger a screenshot. Pinned by Task 2 live test "lists no pop-up while the preview is closed" and Task 1 `decideAutoScreenshot` case "no pop-ups, no signals".
2. Ad iframes on every Fandango page must not cause a screenshot on every look. Pinned by Task 2 live test "ignores the advertisement frame" and Task 1 case "ad frames are not counted".
3. A `click_at` from an old screenshot after the agent scrolled, clicked or navigated must be refused, not land on whatever moved under the point. Pinned by Task 8 test "click_at after any step since the screenshot is refused".
4. A gate path that does not know `click_at` (the basic gate in `createDefaultGate`, a missing or failed target probe) must ask for full approval, never "Non-gated step". Pinned by Task 7 cases "no facts", "target probe failed" and test "basic gate asks full approval for click_at".
5. A screenshot larger than what the model is shown (HiDPI, wide window) must still click where the model pointed. Pinned by Task 8 test "click_at scales model-image pixels to page pixels".

---

### Task 1: View types and the pure auto-screenshot decision

**Files:**
- Modify: `app/src/model/types.ts` (add types below; extend `PageElement`, `Snapshot`)
- Create: `app/src/adapters/engine/pageView.ts`
- Test: `app/test/pageView.test.ts`

**Interfaces:**
- Produces (in `src/model/types.ts`):
  ```ts
  export type ScreenshotReason = "asked" | "popup-open" | "drawn-content" | "sparse-text" | "click-covered";
  export interface PopupSummary { label: string; coverage: number; scrollable: boolean; closeName: string | null; }
  // PageElement gains: scope?: "popup" | "behind"   (set only while a pop-up is open)
  // Snapshot gains:
  //   popups?: PopupSummary[]; screenshotReasons?: ScreenshotReason[];
  //   viewport?: { width: number; height: number };        // CSS px at snapshot time
  //   screenshotSize?: { width: number; height: number };  // PNG px of the screenshot taken
  ```
- Produces (in `src/adapters/engine/pageView.ts`):
  ```ts
  export interface Box { x: number; y: number; width: number; height: number }
  export interface PopupInfo extends PopupSummary { marker: string; box: Box; text: string }
  export interface VisualSignals { viewportArea: number; focusArea: number; textChars: number; controls: number; canvasArea: number; largeSvgs: number; opaqueFrames: number }
  export interface ViewFacts { viewport: { width: number; height: number }; popups: PopupInfo[]; visual: VisualSignals }
  export const ViewFactsSchema: z.ZodType<ViewFacts>;
  export const AUTO_SHOT: { drawnCanvasShare: 0.1; sparseFocusShare: 0.25; sparseTextChars: 100; sparseControls: 3 };
  export function decideAutoScreenshot(view: ViewFacts | null, opts?: { lastClickCovered?: boolean }): ScreenshotReason[];
  export function pngSize(buf: Buffer): { width: number; height: number } | null;
  export function mergePopupElements(popupLists: ParsedPageElement[][], page: ParsedPageElement[], closeNames: (string | null)[]): ParsedPageElement[];
  export function composePageText(popups: PopupInfo[], bodyText: string | undefined, bodyCap: number): string | undefined;
  ```

- [ ] **Step 1: Write the failing test** `app/test/pageView.test.ts`

```ts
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
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run test/pageView.test.ts`
Expected: FAIL, cannot resolve `../src/adapters/engine/pageView`.

- [ ] **Step 3: Add the types, then implement `pageView.ts`**

Reasons are emitted in the fixed order `popup-open`, `drawn-content`, `sparse-text`, `click-covered` (`asked` is added by the engine, Task 3). `drawn-content`: `canvasArea >= AUTO_SHOT.drawnCanvasShare * focusArea || largeSvgs > 0 || opaqueFrames > 0`. `sparse-text`: `focusArea >= AUTO_SHOT.sparseFocusShare * viewportArea && textChars < 100 && controls < 3`. `pngSize` checks the 8-byte PNG signature and reads big-endian width/height at bytes 16 and 20. `mergePopupElements` keeps the pop-ups' own order (topmost pop-up first), moves the element whose `role` is `button` or `link` and whose `name` equals that pop-up's close name to the front of its block, drops page elements whose ref already appeared, and sets `scope` only when `popupLists` has at least one non-empty list. `composePageText` slices `bodyText` to `bodyCap` before joining (pop-up text is already capped by the probe).

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run test/pageView.test.ts` then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add app/src/model/types.ts app/src/adapters/engine/pageView.ts app/test/pageView.test.ts
git commit -m "feat(view): pop-up and auto-screenshot types with the pure decision"
```

---

### Task 2: Fandango-style fixture and the in-page view probe

**Files:**
- Create: `app/test/fixtures/visual/seat-preview.html`
- Modify: `app/src/adapters/engine/probes.ts` (add `POPUP_HELPER`, `POPUP_RULES`, `buildViewProbe`)
- Modify: `app/src/adapters/engine/agentBrowser.ts` (add `probeView`)
- Modify: `app/src/adapters/engine/Engine.ts` (optional `probeView` on `Engine`)
- Test: `app/test/engineView.test.ts` (scripted fake exec), `app/test/visualView.live.test.ts` (live)

**Interfaces:**
- Consumes: `ViewFacts`, `ViewFactsSchema` (Task 1).
- Produces (in `probes.ts`):
  ```ts
  export const POPUP_RULES: { dialogMinShare: 0.05; panelMinShare: number /* 1/3 */; maxPopups: 2; textCap: 1500 };
  /** JS source: function openPopups() -> Element[] (topmost first), shared by the view and scroll probes. */
  export const POPUP_HELPER: string;
  /** Marks each open pop-up with data-agent-popup="<token>-<i>" and returns JSON ViewFacts. */
  export function buildViewProbe(token: string): string;
  ```
- Produces (on `AgentBrowserEngine`, optional on `Engine`): `probeView(opts?: ProbeOptions): Promise<ProbeResult<ViewFacts>>` (new random token per call; `marker` in each `PopupInfo` is the full CSS selector `[data-agent-popup="<token>-<i>"]`).

**Fixture `seat-preview.html`** (reproduces the Fandango case; every name below is used by later live tests):
- `<main>`: `h1` "Avengers: Doomsday showtimes"; section "AMC Example 16" with three rows, each a time span and `<button type="button" class="check" data-time="…">Check Seats</button>` for `12:15a`, `1:00p`, `4:45p`; filler paragraphs totalling over 2,500 characters so the first 1,800 chars of body text never reach the panel; body `min-height: 3000px` so the page itself scrolls; one `<iframe aria-label="Advertisement" width="300" height="250" srcdoc="<p>ad</p>">`.
- At the end of `<body>`: `<aside id="seat-map-preview-modal" aria-modal="true" aria-label="AMC Example 16" hidden>`, `position:fixed; top:20px; left:160px; right:160px; bottom:20px`. Header `<h2>AMC Example 16</h2><button type="button" aria-label="Close">×</button>`; body `<div class="preview-body">` with `overflow-y:auto` filling the rest. Three `<section class="card" data-time="…">` (520 px tall each, so 4:45p starts below the panel's fold), each with `<h3>Avengers: Doomsday (2026)</h3>`, the time, `<button type="button" class="buy">Buy Tickets</button>`, `<button type="button" class="preview">Preview</button>` and `<canvas width="420" height="260">`.
- Script: "Check Seats" sets `aside.hidden = false`; "Close" sets it back; "Buy Tickets" sets `location.hash = "buy-" + time.replace(/[^0-9a-z]/gi, "-")`. Each canvas draws rows A–F, seats 1–10: seat square 24 px at `x = 30 + (n-1)*36`, `y = 40 + r*34`; free seats filled `#3b82f6`, taken seats drawn as grey "×". Free: 12:15a A1–A4; 1:00p none; 4:45p C3, C4, C5. A canvas click pushes `"<time> <seat>"` (e.g. `"4:45p C4"`) to `window.__seatClicks`. `window.seatPoint(time, seat)` scrolls that card to the centre of the panel and returns the seat centre in viewport CSS px.

- [ ] **Step 1: Write the failing fake-exec test** `app/test/engineView.test.ts`

Test helpers in this file (later tasks use them): `make`, `encoded` and `FACTS` copied from `test/engineProbes.test.ts` (scripted `exec`, unique session per engine); `decodedEvals(calls): string[]` decodes every `eval -b` payload with `Buffer.from(arg, "base64").toString()`; `tmpPng()` returns a fresh path under `os.tmpdir()`; `makeView(opts)` is a scripted engine that answers by decoded probe source (view probe contains `data-agent-popup`, scroll probe contains `data-agent-scroll`) and by command (`snapshot -i -s`, `snapshot -i`, `get text body`, `box`, `screenshot <path>` writing the 1×1 PNG). `makeView` options, added as tasks need them: `popup` (Task 3), `fullSnapshot`, `viewEvalCode` (Task 3), `scrollOut`, `scrollEvalCode`, `box` (Task 5).

```ts
it("probeView evaluates the view probe and parses ViewFacts", async () => {
  const facts = { viewport: { width: 1280, height: 800 }, popups: [], visual: { viewportArea: 1024000, focusArea: 1024000, textChars: 900, controls: 12, canvasArea: 0, largeSvgs: 0, opaqueFrames: 0 } };
  const { engine, calls } = make({ evalOut: encoded(facts) });
  expect((await engine.probeView()).value).toEqual(facts);
  const evalArgs = calls.find((c) => c.includes("eval"))!;
  expect(Buffer.from(evalArgs[evalArgs.indexOf("-b") + 1], "base64").toString()).toContain("data-agent-popup");
});

it("probeView gives a reason, not facts, on bad output", async () => {
  expect((await make({ evalOut: encoded({ popups: "x" }) }).engine.probeView()).reason).toBe("schema");
  expect((await make({ evalOut: "", evalCode: 1 }).engine.probeView()).reason).toBe("eval-failed");
});
```

- [ ] **Step 2: Write the failing live test** `app/test/visualView.live.test.ts`

Same harness as `test/engineProbes.live.test.ts` (http server on `127.0.0.1:0` serving `fixtures/visual/*.html`, temp profile, session `visual-live-${Date.now()}`, `describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)`). Helpers: `openPreview()` opens the fixture and runs `act([{ action: "click", role: "button", name: "Check Seats", nth: 2 }])`; `evalJs(src): Promise<string>` runs `eval` through the engine's private `run` (as the existing live file does) and returns the unwrapped value.

```ts
it("lists no pop-up while the preview is closed", async () => {
  await engine.open(`${base}/seat-preview.html`);
  expect((await engine.probeView()).value!.popups).toEqual([]);
});

it("finds the open preview with its close button and own scrollbar", async () => {
  await openPreview();
  const v = (await engine.probeView()).value!;
  expect(v.popups).toHaveLength(1);
  expect(v.popups[0]).toMatchObject({ label: "AMC Example 16", scrollable: true, closeName: "Close" });
  expect(v.popups[0].coverage).toBeGreaterThan(0.33);
  expect(v.popups[0].text).toContain("Buy Tickets");
  expect(v.visual.canvasArea).toBeGreaterThan(0);
});

it("ignores the advertisement frame", async () => {
  await engine.open(`${base}/seat-preview.html`);
  expect((await engine.probeView()).value!.visual.opaqueFrames).toBe(0);
});
```

- [ ] **Step 3: Run both to verify they fail**

Run: `npx vitest run test/engineView.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts`
Expected: FAIL (`probeView` is not a function).

- [ ] **Step 4: Implement `POPUP_HELPER`, `buildViewProbe`, `probeView`**

`openPopups()`: candidates are `dialog[open]`, `[role=dialog]`, `[role=alertdialog]`, `[aria-modal=true]` whose visible box covers at least `dialogMinShare` of the viewport, plus elements whose computed `position` is `fixed` or `sticky` covering at least `panelMinShare` (scan at most the first 4,000 elements of `body`). Visible means not `hidden`, `display` not `none`, `visibility` not `hidden`, `opacity > 0`, and a non-zero intersection with the viewport. Drop candidates contained in another candidate. Topmost first: the candidate that `elementFromPoint` at its box centre lands inside wins; ties in reverse document order. Keep `maxPopups`.

Per pop-up: `label` = `aria-label`, else `aria-labelledby` text, else first heading's text, else `tag#id`; `coverage` = visible area / viewport area; `scrollable` = the pop-up or a descendant has `scrollHeight > clientHeight + 4` with `overflow-y` `auto|scroll|overlay`; `closeName` = accessible name (`aria-label`, else trimmed text) of the first `button,[role=button],a` inside whose name matches `/^(close|dismiss|×|✕|x)\b|\bclose\b/i`; `text` = `innerText` collapsed and cut to `textCap`.

Visual signals inside the focus box (top pop-up's visible box, else the viewport): `canvasArea` = summed visible area of canvases at least 100×100; `largeSvgs` = visible `svg` at least 200×200; `opaqueFrames` = visible iframes at least 200×150 that are not ads (reuse `AD_HELPER` `isAd` on the frame and its ancestors; also treat `title`/`aria-label` "advertisement" as an ad) and whose `contentDocument` is null or whose body text is under 20 chars; `textChars` = length of visible text nodes whose parent box intersects the focus box (cap 5,000 nodes); `controls` = visible interactive elements (same selector as the target probe's control list) intersecting the focus box.

- [ ] **Step 5: Run both to verify they pass**

Run: `npx vitest run test/engineView.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add app/test/fixtures/visual/seat-preview.html app/src/adapters/engine/probes.ts app/src/adapters/engine/agentBrowser.ts app/src/adapters/engine/Engine.ts app/test/engineView.test.ts app/test/visualView.live.test.ts
git commit -m "feat(engine): view probe finds open pop-ups and drawn content"
```

---

### Task 3: Snapshot lists pop-ups first and adds a screenshot when needed

**Files:**
- Modify: `app/src/adapters/engine/Engine.ts` (`SnapshotOptions`)
- Modify: `app/src/adapters/engine/agentBrowser.ts` (`snapshot`)
- Modify: `app/src/adapters/engine/redaction.ts` (`redactElement` keeps `scope`)
- Test: `app/test/engineView.test.ts`, `app/test/visualView.live.test.ts`

**Interfaces:**
- Consumes: `probeView` (Task 2); `decideAutoScreenshot`, `mergePopupElements`, `composePageText`, `pngSize` (Task 1).
- Produces: `SnapshotOptions` gains `screenshot?: "always" | "auto" | "never"` and `lastClickCovered?: boolean`. When `screenshot` is absent, today's `includeScreenshot` behaviour is kept exactly. The returned `Snapshot` carries `popups` (the `PopupSummary` fields only), `viewport`, and, when a screenshot was taken, `screenshotReasons` (`["asked"]` for `"always"`) and `screenshotSize`. The probe cache holds the merged element list, so `act` resolves pop-up elements.

- [ ] **Step 1: Write the failing fake-exec tests** (append to `test/engineView.test.ts`)

Script `exec` so the view-probe eval returns a `ViewFacts` with one pop-up (`marker` `[data-agent-popup="t-0"]`, `closeName` "Close", `text` "4:45p Buy Tickets"), `snapshot -i -s …` returns `- button "Buy Tickets" [ref=e40]\n- button "Close" [ref=e41]`, plain `snapshot -i` returns `- button "Check Seats" [ref=e1]\n- button "Buy Tickets" [ref=e40]`, `get text body` returns 5,000 × "x", and `screenshot <path>` writes the 1×1 PNG to the path.

```ts
it("snapshots the pop-up before the page and lists its elements first", async () => {
  const { engine, calls } = makeView({ popup: true });
  const snap = await engine.snapshot({ screenshot: "never" });
  const order = calls.map((c) => (c.includes("-s") ? "scoped" : c.includes("snapshot") ? "full" : c.includes("eval") ? "eval" : "")).filter(Boolean);
  expect(order.slice(0, 3)).toEqual(["eval", "scoped", "full"]);
  expect(calls.find((c) => c.includes("-s"))).toContain('[data-agent-popup="t-0"]');
  expect(snap.elements.map((e) => `${e.scope}:${e.name}`)).toEqual(["popup:Close", "popup:Buy Tickets", "behind:Check Seats"]);
  expect(snap.popups).toEqual([{ label: "AMC Example 16", coverage: 0.7, scrollable: true, closeName: "Close" }]);
  expect(snap.pageText!.startsWith('Pop-up "AMC Example 16":\n4:45p Buy Tickets')).toBe(true);
});

it("auto mode takes a screenshot for an open pop-up and says why", async () => {
  const snap = await makeView({ popup: true }).engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
  expect(snap.screenshotBase64).toBeDefined();
  expect(snap.screenshotReasons).toEqual(["popup-open"]);
  expect(snap.screenshotSize).toEqual({ width: 1, height: 1 });
  expect(snap.viewport).toEqual({ width: 1280, height: 800 });
});

it("auto mode with nothing to see takes no screenshot", async () => {
  const { engine, calls } = makeView({ popup: false });
  const snap = await engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
  expect(calls.some((c) => c.includes("screenshot"))).toBe(false);
  expect(snap.screenshotReasons).toBeUndefined();
});

it("auto mode honours a covered last click", async () => {
  const snap = await makeView({ popup: false }).engine.snapshot({ screenshot: "auto", lastClickCovered: true, screenshotPath: tmpPng() });
  expect(snap.screenshotReasons).toEqual(["click-covered"]);
});

it("never takes a screenshot on a page with a sensitive value, even with a pop-up", async () => {
  const snap = await makeView({ popup: true, fullSnapshot: '- textbox "Card number": 4242 4242 4242 4242 [ref=e9]' }).engine.snapshot({ screenshot: "auto", screenshotPath: tmpPng() });
  expect(snap.hasSensitiveValue).toBe(true);
  expect(snap.screenshotBase64).toBeUndefined();
});

it("a failed view probe leaves today's snapshot", async () => {
  const snap = await makeView({ viewEvalCode: 1 }).engine.snapshot({ screenshot: "auto" });
  expect(snap.popups).toBeUndefined();
  expect(snap.elements.every((e) => e.scope === undefined)).toBe(true);
  expect(snap.screenshotBase64).toBeUndefined();
});

it("act clicks a pop-up element from the merged snapshot without a new snapshot", async () => {
  const { engine, calls } = makeView({ popup: true });
  await engine.snapshot({ screenshot: "never" });
  const before = calls.filter((c) => c.includes("snapshot")).length;
  await engine.act([{ action: "click", role: "button", name: "Close" }]);
  expect(calls.filter((c) => c.includes("snapshot")).length).toBe(before);
  expect(calls.at(-1)!.join(" ")).toContain("click @e41");
});
```

- [ ] **Step 2: Add live assertions** (append to `test/visualView.live.test.ts`)

```ts
it("look after Check Seats shows the preview first, with a screenshot", async () => {
  await openPreview();
  const snap = await engine.snapshot({ screenshot: "auto" });
  expect(snap.elements[0]).toMatchObject({ role: "button", name: "Close", scope: "popup" });
  expect(snap.elements.filter((e) => e.name === "Buy Tickets" && e.scope === "popup")).toHaveLength(3);
  expect(snap.elements.filter((e) => e.name === "Buy Tickets")).toHaveLength(3);
  expect(snap.elements.some((e) => e.name === "Preview" && e.scope === "popup")).toBe(true);
  expect(snap.pageText!.startsWith('Pop-up "AMC Example 16":')).toBe(true);
  expect(snap.pageText).toContain("4:45p");
  expect(snap.screenshotReasons).toEqual(expect.arrayContaining(["popup-open", "drawn-content"]));
  expect(snap.screenshotBase64).toBeDefined();
});

it("refs from the merged snapshot click inside the pop-up", async () => {
  await openPreview();
  await engine.snapshot({ screenshot: "never" });
  const [o] = await engine.act([{ action: "click", role: "button", name: "Buy Tickets", nth: 2 }]);
  expect(o.ok).toBe(true);
  expect(await engine.url()).toMatch(/#buy-4-45p$/);
});
```

- [ ] **Step 3: Run to verify they fail**

Run: `npx vitest run test/engineView.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts`
Expected: FAIL (no `scope`, no `popups`, no scoped snapshot).

- [ ] **Step 4: Implement the new `snapshot` order**

Order inside `snapshot()`: clear the probe cache; `probeView()`; for each pop-up `snapshot -i -s <marker>` (a failed scoped snapshot contributes an empty list); full `snapshot -i` last, so its refs are the newest; merge with `mergePopupElements`; cache the merged list; read title and body text; `composePageText(popups, bodyText, MAX_PAGE_TEXT_CHARS)` before redaction; redact (keeping `scope`); then screenshots. Mode is `opts.screenshot` when given, else today's `wantBase64` logic. `"always"` gives reasons `["asked"]`; `"auto"` takes one only when `decideAutoScreenshot(view, { lastClickCovered })` is non-empty; `"never"` takes none. The sensitive-value rule wins over every mode. When a screenshot is taken, set `screenshotSize = pngSize(buffer)` and `viewport` from the view facts (fall back to `viewport()`).

If the live test "refs from the merged snapshot click inside the pop-up" fails because the full snapshot invalidates the scoped refs, swap the order (full first, scoped after) and resolve pop-up elements from the scoped refs; the test stays the same.

- [ ] **Step 5: Run to verify they pass, and that today's engine tests still pass**

Run: `npx vitest run test/engineView.test.ts test/engineProbes.test.ts test/engine.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts test/engineProbes.live.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add app/src/adapters/engine/Engine.ts app/src/adapters/engine/agentBrowser.ts app/src/adapters/engine/redaction.ts app/test/engineView.test.ts app/test/visualView.live.test.ts
git commit -m "feat(engine): look lists open pop-ups first and adds a screenshot when text cannot show the page"
```

---

### Task 4: One look text for the stored result and the prompt

**Files:**
- Create: `app/src/runner/snapshotText.ts`
- Modify: `app/src/runner/taskRunner.ts` (`formatSnapshotResultText` delegates), `app/src/runner/contextBuilder.ts` (`formatFullLookText` delegates)
- Test: `app/test/snapshotText.test.ts`; `app/test/contextBuilder.test.ts` unchanged

**Interfaces:**
- Consumes: `Snapshot` fields from Task 1.
- Produces (in `snapshotText.ts`):
  ```ts
  /** Long edge and pixel count the model is shown; larger images are scaled down by the API. */
  export const MODEL_IMAGE_LIMITS: { maxEdge: 1568; maxPixels: 1_191_016 };
  export function modelImageSize(image: { width: number; height: number }): { width: number; height: number };
  export function formatSnapshotText(snapshot: Snapshot): string;
  ```

- [ ] **Step 1: Write the failing test** `app/test/snapshotText.test.ts`

```ts
const base: Snapshot = { url: "https://cinema.example/s", title: "Showtimes", elements: [{ ref: "@e1", role: "button", name: "Check Seats" }], pageText: "Showtimes" };

it("is today's text when no pop-up is open and no screenshot was taken", () => {
  expect(formatSnapshotText(base)).toBe("URL: https://cinema.example/s\nTitle: Showtimes\nElements (1):\n- [@e1] button: Check Seats\nPage text:\nShowtimes");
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
  expect(text).toContain('Pop-up open: "AMC Example 16" (covers 72% of the view; it scrolls on its own: act scroll with no target scrolls it). Close it with button "Close".');
  expect(text.indexOf("Pop-up elements (2):")).toBeLessThan(text.indexOf("Elements behind the pop-up (1):"));
  expect(text).toContain("- [@e1] button: Check Seats (behind a pop-up)");
});

it("says why a screenshot is attached and which pixels click_at uses", () => {
  const text = formatSnapshotText({ ...base, screenshotBase64: "AA==", screenshotReasons: ["popup-open", "drawn-content"], screenshotSize: { width: 2560, height: 1600 }, viewport: { width: 1280, height: 800 } });
  expect(text).toContain("Screenshot attached (pop-up open, drawn content): 1380 x 862 px. click_at and scroll points use these pixels.");
});

it("modelImageSize keeps small images and scales large ones by one factor", () => {
  expect(modelImageSize({ width: 1300, height: 885 })).toEqual({ width: 1300, height: 885 });
  expect(modelImageSize({ width: 2560, height: 1600 })).toEqual({ width: 1380, height: 862 });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run test/snapshotText.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `formatSnapshotText` and `modelImageSize`; make both old formatters call it**

`modelImageSize`: factor `min(1, maxEdge / max(w, h), sqrt(maxPixels / (w * h)))`, each side `Math.floor`. Reason words: `asked` "asked", `popup-open` "pop-up open", `drawn-content` "drawn content", `sparse-text` "little text on screen", `click-covered` "last click was covered". Coverage prints as a whole percent; the "it scrolls on its own…" clause appears only when `scrollable`; the "Close it with…" sentence only when `closeName` is set. The screenshot line is printed only when `screenshotBase64` is present and the snapshot is not sensitive. `contextBuilder`'s empty-elements "- (none)" and result-text fallback stay in `contextBuilder` around the shared text.

Verify `MODEL_IMAGE_LIMITS` against the Anthropic vision docs for the model in `config.agentModel` before committing; if the documented limit differs, change the constants and the expected numbers in the test together.

- [ ] **Step 4: Run to verify it passes, with today's context tests**

Run: `npx vitest run test/snapshotText.test.ts test/contextBuilder.test.ts test/runner.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/src/runner/snapshotText.ts app/src/runner/taskRunner.ts app/src/runner/contextBuilder.ts app/test/snapshotText.test.ts
git commit -m "feat(look): pop-up first in the look text, with the screenshot's reason and size"
```

---

### Task 5: Scroll inside what the agent sees

**Files:**
- Modify: `app/src/model/types.ts` (`Step` scroll, `ScrollTarget`, `StepOutcome.detail`)
- Modify: `app/src/adapters/engine/probes.ts` (`buildScrollTargetProbe`)
- Modify: `app/src/adapters/engine/agentBrowser.ts` (`buildScrollCommand`, scroll resolution in `act`)
- Modify: step formatters `app/src/runner/taskRunner.ts` (`formatStepText`, result line shows `detail`), `app/src/runner/checkpoint.ts`, `app/src/model/memory/safetyFilter.ts`, `app/src/channels/panel/server.ts`
- Test: `app/test/engineView.test.ts`, `app/test/visualView.live.test.ts`

**Interfaces:**
- Consumes: `POPUP_HELPER` (Task 2).
- Produces:
  ```ts
  export type ScrollTarget = { role: string; name: string; nth?: number } | { x: number; y: number };
  // Step: { action: "scroll"; direction: "down" | "up"; target?: ScrollTarget }
  // StepOutcome gains: detail?: string   e.g. "scrolled the pop-up"
  export interface ScrollResolution { scope: "popup" | "element" | "page"; selector: string | null; amount: number }
  export function buildScrollTargetProbe(point: { x: number; y: number } | null, marker: string): string; // probes.ts, returns JSON ScrollResolution
  export function buildScrollCommand(step: Extract<Step, { action: "scroll" }>, res: ScrollResolution | null): string[]; // agentBrowser.ts
  ```
  A point target is in page CSS px (the runner converts screenshot pixels in Task 8). `act` resolves each scroll at the moment it builds that step's command; the runner calls `act` one step at a time.

- [ ] **Step 1: Write the failing fake-exec tests**

```ts
it("buildScrollCommand", () => {
  const down = { action: "scroll", direction: "down" } as const;
  expect(buildScrollCommand(down, null)).toEqual(["scroll", "down", "1000"]);
  expect(buildScrollCommand(down, { scope: "page", selector: null, amount: 1000 })).toEqual(["scroll", "down", "1000"]);
  expect(buildScrollCommand(down, { scope: "popup", selector: '[data-agent-scroll="k"]', amount: 600 })).toEqual(["scroll", "down", "600", "--selector", '[data-agent-scroll="k"]']);
});

it("scroll with no target asks the scroll probe and scrolls the pop-up", async () => {
  const { engine, calls } = makeView({ scrollOut: { scope: "popup", selector: '[data-agent-scroll="k"]', amount: 600 } });
  const [o] = await engine.act([{ action: "scroll", direction: "up" }]);
  expect(o).toMatchObject({ ok: true, detail: "scrolled the pop-up" });
  expect(calls.find((c) => c.includes("batch"))!.join(" ")).toContain('scroll up 600 --selector');
});

it("scroll at a point passes the point to the probe", async () => {
  const { engine, calls } = makeView({ scrollOut: { scope: "element", selector: '[data-agent-scroll="k"]', amount: 300 } });
  await engine.act([{ action: "scroll", direction: "down", target: { x: 640, y: 400 } }]);
  const src = decodedEvals(calls).find((s) => s.includes("data-agent-scroll"))!;
  expect(src).toContain("640");
  expect(src).toContain("400");
});

it("scroll at an element resolves its ref and box centre first", async () => {
  const { engine, calls } = makeView({ fullSnapshot: '- region "Seat map" [ref=e7]', box: "x: 100\ny: 200\nwidth: 400\nheight: 300", scrollOut: { scope: "element", selector: '[data-agent-scroll="k"]', amount: 240 } });
  await engine.act([{ action: "scroll", direction: "down", target: { role: "region", name: "Seat map" } }]);
  expect(calls.some((c) => c.includes("box") && c.includes("@e7"))).toBe(true);
  expect(decodedEvals(calls).find((s) => s.includes("data-agent-scroll"))).toContain("300"); // centre x 300, y 350
});

it("a failed scroll probe falls back to today's page scroll", async () => {
  const { engine, calls } = makeView({ scrollEvalCode: 1 });
  const [o] = await engine.act([{ action: "scroll", direction: "down" }]);
  expect(o.ok).toBe(true);
  expect(calls.find((c) => c.includes("batch"))!.join(" ")).toContain("scroll down 1000");
});
```

Live (append):

```ts
it("scroll with the preview open moves the preview, not the page", async () => {
  await openPreview();
  await engine.act([{ action: "scroll", direction: "down" }]);
  expect(Number(await evalJs("document.querySelector('.preview-body').scrollTop"))).toBeGreaterThan(0);
  expect(Number(await evalJs("window.scrollY"))).toBe(0);
});

it("scroll at a point outside the preview moves the page", async () => {
  await openPreview();
  await engine.act([{ action: "scroll", direction: "down", target: { x: 60, y: 400 } }]);
  expect(Number(await evalJs("window.scrollY"))).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/engineView.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

Scroll probe: start at `elementFromPoint(point)` when given, else the top element of `openPopups()`, else return page. Walk up to the first element with `scrollHeight > clientHeight + 4` and `overflow-y` `auto|scroll|overlay`; with no point and a pop-up, if neither the pop-up nor an ancestor scrolls, take its largest scrollable descendant. `document.scrollingElement`, `html` and `body` count as page. Mark the chosen element `data-agent-scroll="<marker>"`; `amount = Math.round(clientHeight * 0.8)`; `scope` is `popup` when the element is inside an open pop-up. `detail`: "scrolled the pop-up", "scrolled the area under the point" / "scrolled <role> \"<name>\"", "scrolled the page". A scroll with an element target counts as needing the snapshot in `act` (like click/fill/select). Formatter text: `scroll down`, `scroll down in region "Seat map"`, `scroll down at (640, 400)`.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/engineView.test.ts test/engine.test.ts test/runner.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add app/src/model/types.ts app/src/adapters/engine/probes.ts app/src/adapters/engine/agentBrowser.ts app/src/runner/taskRunner.ts app/src/runner/checkpoint.ts app/src/model/memory/safetyFilter.ts app/src/channels/panel/server.ts app/test/engineView.test.ts app/test/visualView.live.test.ts
git commit -m "feat(act): scroll goes to the container under a target or the open pop-up"
```

---

### Task 6: The `click_at` step in the engine, and the point probe

**Files:**
- Modify: `app/src/model/types.ts` (`Step` click_at; `TargetFacts.label?`)
- Modify: `app/src/adapters/engine/probes.ts` (`buildTargetProbe` also returns `label`)
- Modify: `app/src/adapters/engine/agentBrowser.ts` (`act` click_at path, `probePoint`, `TargetFactsSchema`)
- Modify: `app/src/adapters/engine/Engine.ts` (optional `probePoint`)
- Modify: step formatters (same four files as Task 5)
- Modify: `app/src/model/memory/learning.ts` (`skill_create` rejects click_at)
- Test: `app/test/engineView.test.ts`, `app/test/visualView.live.test.ts`, `app/test/learning.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // Step: { action: "click_at"; x: number; y: number; describe: string }   x, y in page CSS px when they reach the engine
  // TargetFacts gains: label?: string   (the control's text the probe already computes, collapsed, max 300 chars)
  probePoint?(point: { x: number; y: number }, describe: string, opts?: ProbeOptions): Promise<ProbeResult<TargetFacts>>;
  ```
  `act([click_at])` clicks with `mouse move x y` / `mouse down left` / `mouse up left` and clears the probe cache. `act` refuses a `click_at` that is not the only step: outcome `{ ok: false, error: "click_at must be the only step in an engine act() call" }`, nothing sent. `probePoint` evaluates `buildTargetProbe(x, y, describe)` directly, with no snapshot, scroll or box; `matchedName` then says whether the text under the point matches `describe`.

- [ ] **Step 1: Write the failing tests**

```ts
it("click_at clicks the page point with the mouse", async () => {
  const { engine, calls } = makeView({});
  const [o] = await engine.act([{ action: "click_at", x: 412, y: 300, describe: "free seat C4" }]);
  expect(o.ok).toBe(true);
  expect(calls.at(-1)).toEqual(expect.arrayContaining(["batch", "mouse move 412 300", "mouse down left", "mouse up left"]));
  expect(calls.some((c) => c.includes("snapshot"))).toBe(false);
});

it("click_at must be alone in an engine act call", async () => {
  const { engine, calls } = makeView({});
  const out = await engine.act([{ action: "click_at", x: 1, y: 1, describe: "x" }, { action: "wait", ms: 200 }]);
  expect(out[0]).toMatchObject({ ok: false, error: "click_at must be the only step in an engine act() call" });
  expect(calls.some((c) => c.includes("batch"))).toBe(false);
});

it("probePoint reads the element under the point without a snapshot", async () => {
  const { engine, calls } = make({ evalOut: encoded({ ...FACTS, kind: "script", label: "" }) });
  expect((await engine.probePoint!({ x: 412, y: 300 }, "free seat C4")).value).toMatchObject({ kind: "script", label: "" });
  expect(calls.some((c) => c.includes("snapshot") || c.includes("box"))).toBe(false);
});
```

`learning.test.ts`: a `skill_create` proposal from a done task whose steps include `{ action: "click_at", x: 1, y: 2, describe: "seat" }` returns `{ accepted: false, reason: "Skills cannot replay click_at: screen points do not carry over between runs." }` and stores no skill.

Live (append):

```ts
it("click_at hits a seat drawn on the canvas, and the point probe sees an unreadable canvas in the aside", async () => {
  await openPreview();
  const p = JSON.parse(await evalJs("JSON.stringify(seatPoint('4:45p', 'C4'))")) as { x: number; y: number };
  const facts = (await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "free seat C4")).value!;
  expect(facts).toMatchObject({ region: "aside", label: "" });
  const [o] = await engine.act([{ action: "click_at", x: Math.round(p.x), y: Math.round(p.y), describe: "free seat C4" }]);
  expect(o.ok).toBe(true);
  expect(await evalJs("JSON.stringify(window.__seatClicks)")).toContain("4:45p C4");
});

it("the point probe reads a button's label", async () => {
  await openPreview();
  const p = JSON.parse(await evalJs("(() => { const b = document.querySelector('.card .preview').getBoundingClientRect(); return JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height / 2 }); })()"));
  expect((await engine.probePoint({ x: Math.round(p.x), y: Math.round(p.y) }, "Preview")).value).toMatchObject({ label: "preview", matchedName: true });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/engineView.test.ts test/learning.test.ts`; then the live file as before.
Expected: FAIL.

- [ ] **Step 3: Implement**

Target probe: add `out.label = text.slice(0, 300)` (the normalised text it already computes); schema field `label: z.string().optional()`. Formatter text: `click_at (412, 300) "free seat C4"`; panel: `Click at (412, 300): free seat C4`.

- [ ] **Step 4: Run to verify they pass, with today's probe tests**

Run: `npx vitest run test/engineView.test.ts test/engineProbes.test.ts test/learning.test.ts`; then `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts test/engineProbes.live.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add app/src/model/types.ts app/src/adapters/engine/probes.ts app/src/adapters/engine/agentBrowser.ts app/src/adapters/engine/Engine.ts app/src/runner/taskRunner.ts app/src/runner/checkpoint.ts app/src/model/memory/safetyFilter.ts app/src/channels/panel/server.ts app/src/model/memory/learning.ts app/test/engineView.test.ts app/test/visualView.live.test.ts app/test/learning.test.ts
git commit -m "feat(engine): click_at step and a point probe that reads the label under the point"
```

---

### Task 7: The gate for point clicks

**Files:**
- Modify: `app/src/model/types.ts` (`GateRule`, `GateDecisionRecord`)
- Modify: `app/src/runner/gate.ts` (`classifyStep`, `buildApprovalSummary`)
- Modify: `app/src/runner/taskRunner.ts` (`createDefaultGate` handles click_at)
- Test: `app/test/gateFacts.test.ts` (new `describe("point clicks")`), `app/test/gate.test.ts` unchanged

**Interfaces:**
- Consumes: `Step` click_at, `TargetFacts.label` (Task 6).
- Produces:
  ```ts
  // GateRule adds: "point-no-facts" | "point-unreadable-no-money" | "point-unreadable-no-page-facts" | "point-on-checkout" | "point-describe-word-list"
  // GateDecisionRecord adds: matchedName?: boolean; label?: string; point?: { x: number; y: number; describe: string }
  ```
  `matchedName` is recorded for every click and click_at that had target facts (spec §6).

Rules for `click_at` (spec §5.3), in order; every branch records `point` (CSS px, as passed in) and, when a target is known, `label` and `matchedName`:
1. No `facts`, or `facts.probes?.target` is not `"ok"` while the engine has a probe, or `facts.target` is null: full, `point-no-facts`.
2. `target.region === "ad"`: refused, `ad-refused`.
3. Readable (`kind` not `frame`/`unknown` and `label` non-empty): classify a synthesised `{ action: "click", role: <"link" for link, else "button">, name: label }` with the same facts and `matchedName: true` (whatever is under the point is what gets clicked). Then apply the describe check (below); the higher level wins.
4. Unreadable: `facts.page === null` gives full, `point-unreadable-no-page-facts`; `moneyInPlay` gives full, `money-in-play`; a checkout-ish page (same test as the buy rule: `pageType === "checkout"`, `phase === "pay"`, or risky URL) gives full, `point-on-checkout`; otherwise the describe check, else none, `point-unreadable-no-money`.
5. Describe check: `describe` gives a level when it matches the word list and is not a plain buy (`isPlainBuyLabel`) on a non-checkout-ish page; a level raised by it records `point-describe-word-list`.

- [ ] **Step 1: Write the failing tests** (append to `test/gateFacts.test.ts`; import `createDefaultGate` from `../src/runner/taskRunner`)

```ts
describe("point clicks", () => {
  const at = (describe: string, x = 412, y = 300): Step => ({ action: "click_at", x, y, describe });
  const probed = (f: GateFacts): GateFacts => ({ ...f, probes: { target: "ok", page: f.page ? "ok" : "error", ms: 5 } });
  const canvas = target({ kind: "script", label: "", matchedName: false, region: "aside" });
  it.each([
    ["on a link", at("Preview for 4:45p"), probed(facts("lead", target({ kind: "link", href: "/preview", label: "preview" }))), false, null, false, "link-opens-page"],
    ["on a script Buy Tickets button", at("Buy Tickets for 4:45p"), probed(facts("lead", target({ label: "buy tickets", region: "aside" }))), false, null, false, "buy-starts-flow"],
    ["on a canvas seat", at("free seat C4"), probed(facts("lead", canvas)), false, null, false, "point-unreadable-no-money"],
    ["inside an embedded frame", at("Select seat"), probed(facts("lead", target({ kind: "frame", label: "" }))), false, null, false, "point-unreadable-no-money"],
    ["covered by a cookie banner", at("Preview for 4:45p"), probed(facts("lead", target({ label: "accept cookies", matchedName: false }))), false, null, false, "lead-word-list"],
    ["covered by Place order", at("Preview for 4:45p"), probed(facts("lead", target({ label: "place order", matchedName: false }))), true, "full", false, "lead-word-list"],
    ["canvas, page probe failed", at("free seat C4"), probed({ session: "lead", target: canvas, page: null }), true, "full", false, "point-unreadable-no-page-facts"],
    ["canvas, money in play", at("free seat C4"), probed(facts("lead", canvas, true)), true, "full", false, "money-in-play"],
    ["readable, money in play", at("Continue"), probed(facts("lead", target({ label: "continue" }), true)), true, "full", false, "money-in-play"],
    ["canvas, describe commits", at("Place order"), probed(facts("lead", canvas)), true, "full", false, "point-describe-word-list"],
    ["canvas, describe is a plain buy", at("Buy tickets"), probed(facts("lead", canvas)), false, null, false, "point-unreadable-no-money"],
    ["target probe failed", at("free seat C4"), { session: "lead", target: null, page: { moneyInPlay: false, moneySignals: [] }, probes: { target: "timeout", page: "ok", ms: 2500 } }, true, "full", false, "point-no-facts"],
    ["no facts", at("free seat C4"), undefined, true, "full", false, "point-no-facts"],
    ["inside an ad", at("Watch trailer"), probed(facts("lead", target({ region: "ad", label: "watch trailer" }))), false, null, true, "ad-refused"],
  ])("%s", (_l, step, f, needsApproval, level, refused, rule) => {
    const res = gate.classifyStep(step as Step, sig(), PLAIN, f as GateFacts | undefined);
    expect([res.needsApproval, res.level, res.refused ?? false, res.record?.rule]).toEqual([needsApproval, level, refused, rule]);
    expect(res.record?.point).toEqual({ x: 412, y: 300, describe: (step as { describe: string }).describe });
  });

  it("canvas on a checkout page needs full approval", () => {
    const res = gate.classifyStep(at("free seat C4"), sig({ pageType: "checkout" }), "https://cinema.example/checkout", probed(facts("lead", canvas)));
    expect([res.level, res.record?.rule]).toEqual(["full", "point-on-checkout"]);
  });

  it("records matchedName and label for a covered point", () => {
    const res = gate.classifyStep(at("Preview for 4:45p"), sig(), PLAIN, probed(facts("lead", target({ label: "accept cookies", matchedName: false }))));
    expect(res.record).toMatchObject({ matchedName: false, label: "accept cookies" });
  });

  it("records matchedName for a plain click too", () => {
    expect(gate.classifyStep(click("Check Seats"), sig(), PLAIN, facts("lead", target({ matchedName: false }))).record?.matchedName).toBe(false);
  });

  it("approval summary names the point and what is there", () => {
    const f = probed(facts("lead", target({ label: "place order" })));
    expect(gate.buildApprovalSummary(at("Place order"), { url: PLAIN, title: "", elements: [] }, f)).toBe('About to click "place order" at (412, 300) on cinema.example (amount not shown)');
  });

  it("basic gate asks full approval for click_at", () => {
    const res = createDefaultGate("https://cinema.example").classifyStep(at("free seat C4"), sig(), PLAIN);
    expect([res.needsApproval, res.level]).toEqual([true, "full"]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run test/gateFacts.test.ts`
Expected: FAIL (click_at classified "Non-gated step").

- [ ] **Step 3: Implement the rules above in `DeterministicGate.classifyStep` and `createDefaultGate`**

Approval summary for click_at uses the target's `label`, else `describe`: `About to click "<label>" at (x, y) on <host>` plus today's amount suffix from `containerText`.

- [ ] **Step 4: Run to verify it passes, and that today's gate tests still pass**

Run: `npx vitest run test/gateFacts.test.ts test/gate.test.ts test/gateRegression.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add app/src/model/types.ts app/src/runner/gate.ts app/src/runner/taskRunner.ts app/test/gateFacts.test.ts
git commit -m "feat(gate): point clicks are classified from what lies under the point and the page facts"
```

---

### Task 8: Runner: auto screenshots on look, fresh-screenshot rule and scaling for click_at

**Files:**
- Create: `app/src/runner/visualView.ts`
- Modify: `app/src/runner/taskRunner.ts` (`takeLookSnapshot`, `handleLookTool`, `collectGateFacts`, `executeStepSequence`, `runSingleStepWithInflight`, `handleNavigateTool`, hand-off resume and recovery look)
- Modify: `app/test/fakes/engine.ts` (honour new snapshot options; `probePoint`)
- Test: `app/test/visualView.test.ts` (pure), `app/test/visualRunner.test.ts` (runner with fakes)

**Interfaces:**
- Consumes: `modelImageSize` (Task 4), `probePoint` (Task 6), click_at gate rules (Task 7), `SnapshotOptions.screenshot`/`lastClickCovered` (Task 3).
- Produces (in `visualView.ts`):
  ```ts
  export interface ScreenshotStamp { url: string; actSeq: number; image: { width: number; height: number }; viewport: { width: number; height: number } }
  export type PointCheck = { ok: true; css: { x: number; y: number } } | { ok: false; error: string };
  /** Model-image pixels -> page CSS px, refused when the screenshot is missing or stale or the point is outside it. */
  export function resolveClickPoint(point: { x: number; y: number }, stamp: ScreenshotStamp | undefined, now: { url: string; actSeq: number }): PointCheck;
  export function clickWasCovered(record: GateDecisionRecord | undefined, outcome: StepOutcome): boolean;
  ```
  Error texts (exact): no stamp: `"click_at needs the screenshot from your newest look. Call look first (pass includeScreenshot if none is attached)."`; stale: `"The page has changed since that screenshot. Call look again before click_at."`; outside: `"Point (x, y) is outside the screenshot (W x H)."` with the model-image size.
- Produces (runner behaviour later plans rely on): per-task `screenshotStamps`, `actSeq` and `lastClickCovered` maps in `TaskRunner`; `handleLookTool` asks the engine for `screenshot: includeScreenshot ? "always" : "auto"`; hand-off resume and recovery looks use `"never"` and clear the stamp; `actSeq` rises before every step sent to the engine and every `navigate` tool call; a point-target scroll is converted with `resolveClickPoint` too.
- FakeEngine: `ScriptedPage` gains `autoScreenshotReasons?: ScreenshotReason[]`, `popups?: PopupSummary[]`; options gain `pointFacts?: TargetFacts | Error | null` and `screenshotSize?: { width: number; height: number }`; it records `snapshotCalls: SnapshotOptions[]` and `probePointCalls`. Snapshot: `"always"` gives a screenshot with reasons `["asked"]`; `"auto"` gives one when the page lists reasons or `lastClickCovered` is set; screenshots carry `screenshotSize` (default 1280×800) and `viewport` (the fake's viewport).

- [ ] **Step 1: Write the failing pure test** `app/test/visualView.test.ts`

```ts
const stamp: ScreenshotStamp = { url: "https://x.test/p", actSeq: 3, image: { width: 2560, height: 1600 }, viewport: { width: 1280, height: 800 } };
it.each([
  ["scales model-image pixels to page pixels", { x: 690, y: 431 }, stamp, { url: "https://x.test/p", actSeq: 3 }, { ok: true, css: { x: 640, y: 400 } }],
  ["no screenshot", { x: 1, y: 1 }, undefined, { url: "https://x.test/p", actSeq: 3 }, { ok: false, error: "click_at needs the screenshot from your newest look. Call look first (pass includeScreenshot if none is attached)." }],
  ["acted since", { x: 1, y: 1 }, stamp, { url: "https://x.test/p", actSeq: 4 }, { ok: false, error: "The page has changed since that screenshot. Call look again before click_at." }],
  ["address changed", { x: 1, y: 1 }, stamp, { url: "https://x.test/q", actSeq: 3 }, { ok: false, error: "The page has changed since that screenshot. Call look again before click_at." }],
  ["outside", { x: 1380, y: 10 }, stamp, { url: "https://x.test/p", actSeq: 3 }, { ok: false, error: "Point (1380, 10) is outside the screenshot (1380 x 862)." }],
])("resolveClickPoint: %s", (_l, p, s, now, want) => expect(resolveClickPoint(p, s, now)).toEqual(want));

it("clickWasCovered", () => {
  const ok = { step: { action: "click", role: "button", name: "Preview" }, ok: true, ms: 1 } as StepOutcome;
  const rec = (m: boolean): GateDecisionRecord => ({ session: "lead", elementKind: "script", href: null, formMethod: null, region: "aside", moneyInPlay: false, moneySignals: [], rule: "lead-word-list", targetProbe: "ok", matchedName: m });
  expect(clickWasCovered(rec(false), ok)).toBe(true);
  expect(clickWasCovered(rec(true), ok)).toBe(false);
  expect(clickWasCovered(undefined, { ...ok, ok: false, error: 'Element is covered by <div class="modal">' })).toBe(true);
  expect(clickWasCovered(rec(true), { ...ok, ok: false, error: "not found" })).toBe(false);
});
```

- [ ] **Step 2: Write the failing runner tests** `app/test/visualRunner.test.ts`

Use the `setup()` / `startTask()` / `waitForCondition` pattern of `test/gateRunner.test.ts` (FakeStore, FakeLlm, FakeEngine, `DeterministicGate`, `scopeModel`), with a `screenshotDir` from `fs.mkdtempSync`.

```ts
it("look adds a screenshot when the engine finds a pop-up, without being asked", async () => {
  // page "/" has popups [AMC Example 16] and autoScreenshotReasons ["popup-open"]; LLM: look {}, then finish
  expect(engine.snapshotCalls[0]).toMatchObject({ screenshot: "auto", lastClickCovered: false });
  const look = (await store.toolCalls.listByTask(taskId)).find((t) => t.toolName === "look")!;
  expect(look.screenshotPath).not.toBeNull();
  expect(look.resultText).toContain("Screenshot attached (pop-up open)");
});

it("click_at without a screenshot is refused and nothing is clicked", async () => {
  // LLM: act [click_at 10,10 "seat"], then finish
  expect(engine.ran).toEqual([]);
  expect(actCall.resultText).toContain("Call look first");
});

it("click_at after any step since the screenshot is refused", async () => {
  // LLM: look {includeScreenshot:true}; act [scroll down]; act [click_at 10,10 "seat"]; finish
  expect(engine.ran.map((s) => s.action)).toEqual(["scroll"]);
  expect(lastAct.resultText).toContain("Call look again before click_at");
});

it("click_at scales model-image pixels to page pixels", async () => {
  // screenshotSize 2560x1600, viewport 1280x800, pointFacts canvas; LLM: look {includeScreenshot:true}; act [click_at 690,431 "free seat C4"]; finish
  expect(engine.probePointCalls[0]).toEqual({ point: { x: 640, y: 400 }, describe: "free seat C4" });
  expect(engine.ran[0]).toEqual({ action: "click_at", x: 640, y: 400, describe: "free seat C4" });
});

it("click_at on an unreadable spot runs in a look-up task", async () => {
  // LLM: look {includeScreenshot:true}; act [click_at 10,10 "free seat C4"]; finish. Scope classified "lookup"; pointFacts { kind: "script", label: "", region: "aside", matchedName: false, ... }; pageFacts no money
  expect(engine.ran.map((s) => s.action)).toEqual(["click_at"]);
  expect(actCall.resultJson.gateDecisions[0]).toMatchObject({ rule: "point-unreadable-no-money", point: { x: 10, y: 10, describe: "free seat C4" } });
  expect(store.snapshotState().approvals.filter((a) => a.taskId === taskId)).toEqual([]);
});

it("click_at with money in play is blocked in a look-up task and asks full approval in an action task", async () => {
  // run once per scope with pageFacts { moneyInPlay: true, moneySignals: ["card field cc-number"] }
  // lookup: engine.ran empty, result contains "Blocked in a look-up task"
  // action: one pending approval with level "full" and facts.rule "money-in-play"
});

it("a covered click makes the next look take a screenshot", async () => {
  // targetFacts { "Preview": { ..., matchedName: false } }; LLM: act [click button Preview]; look {}; finish
  expect(engine.snapshotCalls.at(-1)).toMatchObject({ screenshot: "auto", lastClickCovered: true });
});

it("a look without a screenshot clears the stamp", async () => {
  // LLM: look {includeScreenshot:true}; look {} (page has no reasons); act [click_at 10,10 "x"]; finish
  expect(engine.ran).toEqual([]);
});
```

Fill each comment with the FakeLlm queue and FakeEngine options it names; the assertions above are the contract.

- [ ] **Step 3: Run to verify they fail**

Run: `npx vitest run test/visualView.test.ts test/visualRunner.test.ts`
Expected: FAIL.

- [ ] **Step 4: Implement `visualView.ts`, the FakeEngine options, and the runner wiring**

`resolveClickPoint`: compare `url` and `actSeq` first (stale), then bounds against `modelImageSize(stamp.image)` (`0 <= x < width`, same for y), then `css = round(point * viewport / modelImage)` per axis. `clickWasCovered`: `record?.targetProbe === "ok" && record.matchedName === false`, or a failed outcome whose error matches `/\b(covered|intercept|obscured)\b/i`.

Runner: in `executeStepSequence`, for `click_at` run `resolveClickPoint` before the gate (failure ends the act with that error, like a refused step); pass the CSS-pixel step to `collectGateFacts`, the gate and `runSingleStepWithInflight`, so the stored outcome and record show page pixels. `collectGateFacts` calls `engine.probePoint` for `click_at` (same timeouts and probe status as clicks; missing `probePoint` gives status `skipped`). After each `click`/`click_at`, set `lastClickCovered` from `clickWasCovered`. `handleLookTool` reads and clears `lastClickCovered`, and sets the stamp when the final snapshot has `screenshotBase64`, `screenshotSize` and `viewport`, else deletes it. Recovery look and hand-off resume delete the stamp.

- [ ] **Step 5: Run to verify they pass, with the runner suites**

Run: `npx vitest run test/visualView.test.ts test/visualRunner.test.ts test/gateRunner.test.ts test/runner.test.ts test/recovery.test.ts test/handoff.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 6: Commit**

```bash
git add app/src/runner/visualView.ts app/src/runner/taskRunner.ts app/test/fakes/engine.ts app/test/visualView.test.ts app/test/visualRunner.test.ts
git commit -m "feat(runner): automatic look screenshots and click_at against the newest screenshot only"
```

---

### Task 9: Offer the new abilities to the model

Last on purpose: the model is offered `click_at` and scroll targets only once the gate (Task 7) and the freshness rule (Task 8) are in place.

**Files:**
- Modify: `app/src/runner/tools.ts` (`DEFAULT_SYSTEM_PROMPT`, `look` and `act` descriptions, `STEP_SCHEMAS`)
- Test: `app/test/contextBuilder.test.ts` (tool list), new cases in `app/test/visualRunner.test.ts`

**Interfaces:**
- Consumes: everything above. Produces the model-facing contract:
  - scroll schema gains optional `target`: `anyOf` `{ role, name, nth? }` and `{ x: number, y: number }` (screenshot pixels), `additionalProperties: false`.
  - new step schema `{ action: "click_at", x: number >= 0, y: number >= 0, describe: string minLength 3 }`, all required.
  - `look` description adds: "Open pop-ups are listed first. A screenshot is added automatically when the page shows something its text cannot (a pop-up, a canvas, an embedded frame, or a covered click)."
  - System prompt rule 9 (exact): `9. When a look shows a pop-up, read it first; close it with its close button to get back to the page. When the screenshot shows something the text does not (seat maps, canvases, embedded frames), trust the screenshot: use \`scroll\` with a \`target\` to scroll the area you see, and \`click_at\` with the screenshot's pixel coordinates and a short \`describe\` only when there is no named element to click. click_at works only against the newest screenshot; after any action, look again first.`

- [ ] **Step 1: Write the failing tests**

```ts
it("act offers click_at and a scroll target", () => {
  const act = RUNNER_TOOLS.find((t) => t.name === "act")!;
  const steps = (act.inputSchema as any).properties.steps.items.anyOf as any[];
  const clickAt = steps.find((s) => s.properties.action.const === "click_at");
  expect(clickAt.required).toEqual(["action", "x", "y", "describe"]);
  expect(steps.find((s) => s.properties.action.const === "scroll").properties.target.anyOf).toHaveLength(2);
  expect(DEFAULT_SYSTEM_PROMPT).toContain("click_at works only against the newest screenshot");
});
```

In `visualRunner.test.ts`: "a scroll at a screenshot point is converted to page pixels" (screenshot 2560×1600, viewport 1280×800, `act [scroll down target {x: 690, y: 431}]` reaches the engine as `target: { x: 640, y: 400 }`); "a scroll at a point with no fresh screenshot is refused" with the Task 8 stale/no-stamp error.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/contextBuilder.test.ts test/visualRunner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the schema, descriptions and rule 9; convert point-target scrolls in `executeStepSequence` with `resolveClickPoint`**

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run test/contextBuilder.test.ts test/visualRunner.test.ts test/llm.test.ts`; then `npx tsc --noEmit`
Expected: PASS; tsc clean.

- [ ] **Step 5: Commit**

```bash
git add app/src/runner/tools.ts app/src/runner/taskRunner.ts app/test/contextBuilder.test.ts app/test/visualRunner.test.ts
git commit -m "feat(tools): offer click_at, scroll targets and the pop-up-first look to the agent"
```

---

### Task 10: Whole-suite check and the live Fandango re-run

**Files:** none changed unless a check fails.

- [ ] **Step 1: Type check and full suite**

Run: `npx tsc --noEmit`; then `npx vitest run`
Expected: tsc clean; all pass except the known pre-existing failures (`test/phone.test.ts` "retries unanswered outbound callback once…", and the `store.test` migration timeout under load). Any other failure is a regression to fix in the owning task.

- [ ] **Step 2: Live fixture suites**

Run: `$env:RUN_LIVE_BROWSER_TESTS='1'; npx vitest run test/visualView.live.test.ts test/engineProbes.live.test.ts`
Expected: PASS.

- [ ] **Step 3: Live Fandango re-run (only with the owner's OK: it spends credit and restarts the app)**

Check no task is active, restart the app (`npm start` in `app/`), then `POST http://127.0.0.1:4200/api/task` with `{"goal": "Check seats for Avengers: Doomsday at AMC Metreon 16, 4:45p showing"}`.
Expected in the task's tool calls: the look after "Check Seats" starts with `Pop-up open: "AMC Metreon 16"` and has a screenshot with reason "pop-up open"; a `scroll` step's result says "scrolled the pop-up"; the task finishes `done` with a seat answer for 4:45p citing a look; every gate decision recorded for a click carries `matchedName`. Report the task id, turns and seconds to the owner next to `3a9cddf5` (20 turns, 330 s, cancelled).

No commit in this task unless a fix was needed; such a fix is committed in the owning task's style with its test.
