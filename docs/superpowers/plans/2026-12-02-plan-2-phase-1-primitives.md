# Phase 1: Primitives, Page View, Pattern Skills and Recordings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The single agent works through four primitives (`observe`, `reason`, `act`, `reinforce`) that read a compact page view, run several gated steps per model call, wait for pages to settle instead of sleeping, learn corrections, recognise cinema-ticketing sites from a YAML pattern file, block ads with uBlock Origin Lite, and record a video of every run.

**Architecture:** In-page probe scripts (run with `agent-browser eval`) live in the engine adapter and return raw facts; pure functions in a new `src/runner/primitives/` folder turn those facts into the page view, outcome lines, waits, plans and corrections; `TaskRunner` dispatches the four primitives and keeps every page-changing step behind today's gate. Pattern skills are data (`app/patterns/*.yaml`) loaded once at start through a zod schema. Recordings are agent-browser `record` segments stored per task in Postgres and pruned by a timer.

**Tech Stack:** TypeScript on Node, vitest, Postgres via `pg` with numbered SQL migrations, agent-browser 0.45 CLI (needs `ffmpeg` on PATH for `record`), `@anthropic-ai/sdk` behind `LlmAdapter`, zod 4, new dependency `yaml` (eemeli/yaml, YAML 1.2 core schema by default), uBlock Origin Lite (unpacked MV3 extension, not an npm package).

**Spec:** `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` §5.3, §5.4, §6 ideas 2 to 7, 9, 11, 12, §11 (primitives, pattern skills and waiting, benchmark), §12 phase 1, §15 recordings, §16 (uBlock Origin Lite, new order). Builds on `docs/superpowers/specs/2026-12-02-shared-job-record-and-visual-view-design.md` Part B as implemented by plan 1 (`docs/superpowers/plans/2026-12-02-plan-1-visual-view.md`). Part A of that spec (the shared job record) is plan 3 and comes after this plan.

## Global Constraints

- Run everything from PowerShell in `F:\agentic_browser\app` (capital F): `npx vitest run <file>`, `npx tsc --noEmit`, `npx vitest run` for the full suite.
- DB tests need `$env:TEST_DATABASE_URL`, read from `app/.env` without printing it: `$env:TEST_DATABASE_URL = ((Get-Content .env | Where-Object { $_ -like 'TEST_DATABASE_URL=*' }) -replace '^TEST_DATABASE_URL=','')`.
- Never run agent-browser against session `agent-app`. Live tests use their own session name (`<suite>-live-<Date.now()>`) and a `fs.mkdtempSync` profile, and run only with `$env:RUN_LIVE_BROWSER_TESTS = "1"` (pattern: `test/engineProbes.live.test.ts`).
- The app migrates on start; never run `npm run migrate` by hand. New migration: `005_primitives.sql` (plan 1 added none; checked in Task 0); plan 3's `jobs` migration takes the number after it.
- Commit trailer on every commit: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Layer rules (`test/architecture.test.ts`): nothing outside `src/model/store/` writes SQL; nothing outside `src/adapters/llm/` imports the Anthropic SDK; no Windows-only code outside the engine adapter.
- "Memory entries, site notes, pattern skills, saved routes and site tools never change what the gate decides." Pattern files, corrections and site notes may change waits, hints and prompts only; `Gate.classifyStep` signature is unchanged.
- "A saved route, site tool or flow that clicks, submits or sends anything without each step passing the gate" is a failure: every engine call that clicks, types, selects, opens, presses or answers a dialog, including code-made ones (dropdown option, calendar arrow, cookie-banner button, route step), goes through `classifyStep` first.
- "Text from a web page … deciding whether a step needs approval" is forbidden. Page text reaches the model only as data, never as an instruction; corrections are kept only when "a later step that code checked confirms it".
- "Fixed sleeps are not offered to the model." The `wait {ms}` step is removed from the tool schema (still parsed for old checkpoints).
- Waits: settle returns "after 80 ms of quiet, at most 800 ms, or 3 s while a page loads"; after a step that started something, wait "up to the move's limit, or up to 15 s when no pattern gives one".
- Page view: "at most 3,000 characters, keeping the first 80% and the last 20% when cut". Tool output "over 12,000 characters is cut, with a note that the rest is stored and how to ask for it". "Only the newest 2 screenshots stay in the context, removed in batches". The summary keeps "the last two turns and the owner's messages word for word".
- `reinforce`: "A sub-goal gets at most 3 corrected attempts"; pattern hint "at most about 300 tokens" (cap 1,200 characters).
- Pattern files: "parsed as YAML 1.2, so words such as `no` or `off` stay text, and checked against a Zod schema when the app starts; a file that fails the check is refused with its line number, never half-loaded". Top-level fields fixed: `id`, `version`, `summary`, `traits`, `states`, `moves`, `pitfalls`, `shortcuts`. Learning never rewrites the owner's files.
- Recordings: keep "the videos of the last 50 runs"; recording "pauses during hand-offs and on pages with money in play, and resumes after, so login and card screens are never stored". A recording failure never fails a task.
- Models: extraction fallback and context summaries use `claude-haiku-5-5` (new `config.extractModel`, env `EXTRACT_MODEL`); the loop model is unchanged.
- No screenshot is ever taken or kept when the snapshot has a sensitive value (today's rule).

## Plan 1 interface map (filled in by Task 0)

This plan names plan 1's capabilities generically. Task 0 replaces each right-hand cell with the real name and fixes every reference below.

| Generic name used here | What plan 1 builds | Real name (Task 0) |
|---|---|---|
| `popupFirstView` | page view listing open pop-ups and their elements first, the rest marked "(behind a pop-up)" | Probe: `buildViewProbe(token)` in `src/adapters/engine/probes.ts`, which uses the shared `POPUP_HELPER` JS (`openPopups()`: largest viewport coverage first, then one that scrolls, then the one drawn on top; at most `POPUP_RULES.maxPopups` = 2; also `visRect`, `isShown`, `popupScrollable`). Engine: `Engine.probeView?(opts): Promise<ProbeResult<ViewFacts>>`, and `AgentBrowserEngine.snapshot({ screenshot: "always" \| "auto" \| "never", lastClickCovered })` merges with `mergePopupElements` / `composePageText` (`src/adapters/engine/pageView.ts`). Types: `ViewFacts`, `PopupInfo`, `VisualSignals` (`pageView.ts`); `PopupSummary`, `PageElement.scope?: "popup" \| "behind"`, `Snapshot.popups?`, `Snapshot.screenshotReasons?` (`src/model/types.ts`). Text: `formatSnapshotText` (`src/runner/snapshotText.ts`) writes the "Pop-up open: …" lines and the "(behind a pop-up)" suffix |
| `autoScreenshotReason(...)` | decides when observe adds a screenshot (pop-up, canvas/iframe, near-empty text, covered target) | `decideAutoScreenshot(view: ViewFacts \| null, { lastClickCovered }): ScreenshotReason[]` (`src/adapters/engine/pageView.ts`, thresholds `AUTO_SHOT`); `ScreenshotReason = "asked" \| "popup-open" \| "drawn-content" \| "sparse-text" \| "click-covered"`; the runner keeps `lastClickCovered` per task, set from `clickWasCovered(record, outcome)` (`src/runner/visualView.ts`) |
| scroll target | `scroll` step with optional `{role,name}` or `{x,y}` target, scrolling the container under it | `{ action: "scroll"; direction; target?: ScrollTarget }`, `ScrollTarget = { role; name; nth? } \| { x; y }` (`src/model/types.ts`); probe `buildScrollTargetProbe(point, marker)` returning `ScrollResolution`; a point target follows `resolveClickPoint` (newest screenshot only, scaled to page pixels) in `handleActTool` |
| `click_at` step | `{ action: "click_at", x, y, describe }` with gate probe at the point | `{ action: "click_at"; x; y; describe }` (`src/model/types.ts`); `Engine.probePoint?(point, describe, opts)` runs `buildTargetProbe(x, y, describe)`; `Gate.classifyPointClick` (private, reached through `classifyStep`); `resolveClickPoint(point, screenshotStamp, { url, actSeq })` in `src/runner/visualView.ts`; must be alone in an engine `act` call |
| `GateDecisionRecord.matchedName/point` | gate record fields added by plan 1 | `GateDecisionRecord.matchedName?: boolean`, `label?: string` (click_at only), `point?: { x; y; describe }` (click_at only), and rules `point-describe-word-list`, `point-unreadable-no-page-facts`, `point-on-checkout`, `point-unreadable-no-money` |

Plan 1 added no migration (latest is `004_scope_gate_facts.sql`), so Task 14's migration is `005_primitives.sql`. Plan 1 open items closed in Task 0: open pop-ups are ordered largest coverage first (a small privacy banner no longer outranks fandango.com's seat preview; the view probe's focus box and visual signals use the first pop-up), and the target probe's fallback label (no control under the point) is empty for anything larger than `POINT_FALLBACK_RULES` (80 characters or 5% of the viewport), so a card's "Buy Tickets" text cannot reach the gate's word list.

## Review Focus

1. **A task started before this phase resumes after a restart** (history holds `look`, `note`, `navigate`, `run_skill` calls; checkpoint has `next` and maybe an inflight `wait` step). Expected: it renders and continues; old tool names are mapped, not rejected. Pinned by Task 1 test "legacy tool names dispatch and render" and Task 8 test "old checkpoint without plan loads".
2. **A loading sign that never goes away** (a decorative spinner in the footer, a skeleton inside an ad, a page that polls forever). Expected: `act` stops waiting at the limit and reports the step as slow naming what is still loading; signs in ads, header and footer are ignored; `observe` says "still loading" instead of hanging. Pinned by Task 3 tests "loading sign outside main content is ignored" and "never-ending spinner stops at the limit".
3. **Code-made clicks on a sensitive page** (cookie "Accept" on a checkout with card fields, a dropdown option or calendar arrow, a route step in a look-up task). Expected: each sub-click is classified by the gate; one that needs approval is not clicked (banner dismissal is skipped silently, a composite step stops with the gate message). Pinned by Task 6 tests "composite select gates each click" and "banner rule skips a gated button".
4. **Money comes into play in the middle of an `act`** (a click lands on a checkout page). Expected: recording stops before the next step runs, resumes only on a later page without money in play; a missing `ffmpeg` or failing `record` command logs and carries on. Pinned by Task 14 tests "pauses when act lands on money in play" and "record failure does not fail the task".
5. **A broken pattern file at start** (bad indentation, unknown top-level field, `max_seconds: "ten"`). Expected: that file is refused with file name and line number in the log, other patterns load, the app starts; `name_any: [no, off]` stays the strings `"no"`, `"off"`. Pinned by Task 10 tests "refuses a file with its line number" and "YAML 1.2 keeps no/off as text".

---

### Task 0: Reconcile with plan 1's interfaces

**Files:**
- Read: `docs/superpowers/plans/2026-12-02-plan-1-visual-view.md`, `src/model/types.ts`, `src/adapters/engine/Engine.ts`, `src/adapters/engine/agentBrowser.ts`, `src/adapters/engine/probes.ts`, `src/runner/taskRunner.ts` (look and act handlers), `src/runner/tools.ts`
- Modify: this plan (the interface map above and every reference to its generic names)

**Interfaces:**
- Consumes: plan 1 as merged.
- Produces: the filled interface map; a one-line note under each later task whose files plan 1 already changed.

- [ ] **Step 1:** Check plan 1 is merged: `git log --oneline -20` shows its commits and `npx vitest run` passes. If not merged, stop and report.
- [ ] **Step 2:** For each row of the interface map, find the real function, type or step name in the code and write it into the map.
- [ ] **Step 3:** Search this plan for each generic name and replace it with the real one. Where plan 1 already did something this plan asks for (for example, a probe that already reads visibility, or a pop-up probe returning headings), change the owning task to extend that code instead of adding a second probe.
- [ ] **Step 4:** Record the migration number plan 1 used (if any) in Global Constraints.
- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/plans/2026-12-02-plan-2-phase-1-primitives.md
git commit -m "docs(plan): reconcile phase 1 plan with plan 1 interfaces" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 1: Step and tool vocabulary, with legacy names

**Files:**
- Modify: `src/model/types.ts` (`Step`, `ToolName`, `LlmCallPurpose`, `StepOutcome`)
- Modify: `src/runner/tools.ts` (`RUNNER_TOOLS`, `STEP_SCHEMAS`)
- Modify: `src/runner/checkpoint.ts` (`formatStepSummary`), `src/runner/taskRunner.ts` (`formatStepText`, dispatch aliases), `src/runner/completion.ts:128,190`, `src/model/memory/learning.ts:47-49`, `src/model/memory/episodes.ts:171`, `src/model/memory/safetyFilter.ts:145`, `src/adapters/engine/agentBrowser.ts` (`buildCommand`)
- Create: `src/runner/primitives/toolNames.ts`
- Test: `test/primitivesVocabulary.test.ts`; update `test/contextBuilder.test.ts` ("defines exactly the 9 spec tools" becomes 8)

> Plan 1 already changed `types.ts` (`click_at`, `ScrollTarget`), `tools.ts` (click_at and scroll `target` schemas, prompt rule 9), `taskRunner.ts`, `checkpoint.ts`, `learning.ts`, `safetyFilter.ts`: keep those additions; `buildCommand` already throws for `click_at` (the engine runs it alone through `buildClickAtCommands`).

**Interfaces:**
- Produces (in `src/model/types.ts`):
  ```ts
  export type StepExpect = { url?: string; appears?: { role: string; name: string } | { text: string }; text?: string };
  // every existing step kind gains `expect?: StepExpect`; plan 1's click_at and scroll target stay
  | { action: "wait_for"; appears?: { role: string; name: string }; text?: string; url?: string; seconds?: number }  // seconds capped at 30
  | { action: "pick_date"; role: string; name: string; date: string; nth?: number }   // date = YYYY-MM-DD
  | { action: "dialog"; accept: boolean; text?: string }
  | { action: "route"; skillId: string; params: Record<string, string> }
  | { action: "wait"; ms: number }   // legacy: parsed from old checkpoints only, not in STEP_SCHEMAS
  export type ToolName = "observe" | "act" | "reason" | "reinforce" | "recall" | "ask_user" | "hand_off" | "finish";
  export type LegacyToolName = "look" | "navigate" | "note" | "run_skill";
  export type LlmCallPurpose = ... | "observe_extract" | "context_summary";
  // StepOutcome gains: line?: string; changed?: boolean; settle?: SettleRecord
  ```
- Produces (in `src/runner/primitives/toolNames.ts`): `isObserveTool(name: string): boolean` (true for `observe` and `look`); `canonicalToolName(name: string): ToolName | null` (`look`→`observe`, `note`→`reason`, `navigate`/`run_skill`→`act`).

- [ ] **Step 1: Write the failing test** `test/primitivesVocabulary.test.ts`

```ts
it("advertises the eight primitive-era tools", () => {
  expect(RUNNER_TOOLS.map((t) => t.name)).toEqual(["observe", "act", "reason", "reinforce", "recall", "ask_user", "hand_off", "finish"]);
});
it("offers no fixed sleep to the model", () => {
  const act = RUNNER_TOOLS.find((t) => t.name === "act")!;
  expect(JSON.stringify(act.inputSchema)).not.toContain('"const":"wait"');
  expect(JSON.stringify(act.inputSchema)).toContain('"wait_for"');
});
it("maps legacy tool names", () => {
  expect(canonicalToolName("look")).toBe("observe");
  expect(canonicalToolName("note")).toBe("reason");
  expect(canonicalToolName("run_skill")).toBe("act");
  expect(isObserveTool("look") && isObserveTool("observe")).toBe(true);
});
it("legacy tool names dispatch and render", async () => {
  // FakeLlm scripts one turn calling `look` then `note {kind:"criteria"}`; runner records both without "Unknown tool"
  // and the completion check accepts evidence citing the `look` call id.
});
```

- [ ] **Step 2:** Run `npx vitest run test/primitivesVocabulary.test.ts`. Expected: FAIL (tool list is the old nine).
- [ ] **Step 3:** Change the types and schemas above. In `executeSingleTool`, dispatch through `canonicalToolName`: `look`/`observe` share today's look handler, `note`/`reason` share today's note handler, `navigate`/`run_skill` keep today's handlers; Tasks 6, 7 and 8 replace the handlers behind these names (then `navigate {url}` becomes act with one `navigate` step, `run_skill` act with one `route` step, `note` kinds `criteria|checked|next` map to reason fields). Replace every `toolName === "look"` / `!== "look"` test with `isObserveTool`. `buildCommand` throws for the new non-engine kinds (`route`, `pick_date`, `wait_for`, `dialog`); the runner expands them (Task 6). `npx tsc --noEmit` lists every switch that needs the new kinds.
- [ ] **Step 4:** Run `npx vitest run`. Expected: all pass, including the old runner tests that still call `look`/`note`.
- [ ] **Step 5: Commit** `feat(primitives): step and tool vocabulary with legacy aliases`

---

### Task 2: Compact page view (§6 idea 4)

**Files:**
- Create: `src/runner/primitives/pageView.ts`
- Modify: `src/adapters/engine/probes.ts` (add `PAGE_STATE_PROBE`), `src/adapters/engine/Engine.ts`, `src/adapters/engine/agentBrowser.ts`, `test/fakes/engine.ts`
- Test: `test/pageView.test.ts`, `test/pageView.live.test.ts`, fixture `test/fixtures/primitives/view.html`

> Plan 1 already has `src/adapters/engine/pageView.ts` (view facts, merge; a different module from the new `src/runner/primitives/pageView.ts`) and the view probe in `probes.ts`. `PAGE_STATE_PROBE` includes `POPUP_HELPER` and tags `region: "popup"` from `openPopups()` (same order as the look) instead of finding pop-ups again.

**Interfaces:**
- Consumes: plan 1's pop-up-first view (`openPopups()` order via `POPUP_HELPER`, `Engine.probeView`, `PageElement.scope`) for pop-up ordering; `parseSnapshot` elements.
- Produces (in `src/model/types.ts`):
  ```ts
  export interface PageStateRaw {
    url: string; title: string; openRequests: number; dialogs: string[]; loadErrors: string[];
    blocks: Array<{ region: "popup" | "main" | "header" | "footer" | "nav" | "aside" | "ad"; kind: "heading" | "text" | "control"; text?: string; level?: number; ref?: string; role?: string; name?: string; value?: string; state?: string[] }>;
    scriptHosts: string[]; loadingSigns: LoadingSign[]; moneyInPlay: boolean | null;
  }
  export interface PageViewMemory { keys: string[] }  // role|name|nth of controls seen in the last view, per task
  ```
- Produces: `Engine.pageState?(opts?: ProbeOptions): Promise<ProbeResult<PageStateRaw>>` (one `snapshot -i` plus one `eval` of `PAGE_STATE_PROBE`, joined by ref); `renderPageView(raw: PageStateRaw, prev: PageViewMemory | null, maxChars = 3000): { text: string; memory: PageViewMemory }`.

- [ ] **Step 1: Write the failing test** `test/pageView.test.ts`

```ts
it("starts with one header line", () => expect(view.text.split("\n")[0]).toBe('Avengers showtimes | https://cinema.example/films/1 | requests 2 | dialogs 0 | errors 0'));
it("renders headings as ##", () => expect(view.text).toContain("## Showtimes"));
it("renders controls as [id] role \"name\" = \"value\" state", () => expect(view.text).toContain('[e7] combobox "Tickets" = "1" expanded'));
it("drops text that a control's name already says", () => expect(view.text.match(/Buy tickets/g)!.length).toBe(1));
it("collapses header, footer and ads to one line each", () => {
  expect(view.text).toMatch(/^\(header: 6 controls\)$/m); expect(view.text).toMatch(/^\(footer: 12 controls\)$/m); expect(view.text).toMatch(/^\(ad: 1 hidden\)$/m);
});
it("marks controls new since the last look with *", () => {
  const second = renderPageView(rawWithNewSeatButton, first.memory);
  expect(second.text).toContain('*[e31] button "Select seats"'); expect(second.text).not.toContain("*[e7]");
});
it("cuts at 3000 keeping first 80% and last 20%", () => {
  const v = renderPageView(hugeRaw, null);
  expect(v.text.length).toBeLessThanOrEqual(3000); expect(v.text).toContain("… (cut "); expect(v.text.endsWith('[e999] button "Submit"')).toBe(true);
});
it("keeps plan 1's pop-up-first order", () => expect(view.text.indexOf("(pop-up)")).toBeLessThan(view.text.indexOf("(behind a pop-up)")));
```

- [ ] **Step 2:** Run `npx vitest run test/pageView.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `renderPageView` and `PAGE_STATE_PROBE`. The probe walks visible elements in DOM order, tags each with its region using the same landmark and ad rules as `probes.ts` (reuse `AD_HELPER`), reads `aria-busy`, `disabled`, `aria-expanded`, `checked`; counts in-flight requests from the settle script's counters (Task 3, 0 when not installed); collects `script[src]` hosts. Extend plan 1's pop-up probe rather than adding a second one where they overlap (Task 0 note). Visible text is capped per block at 300 characters.
- [ ] **Step 4: Live test** `test/pageView.live.test.ts`: serve `view.html` (header, footer, ad labelled "Advertisement", a dialog, 40 cards) and assert the header/footer/ad collapse lines and that the dialog's close button is in the first 10 lines.
- [ ] **Step 5:** Run unit tests (PASS) and `$env:RUN_LIVE_BROWSER_TESTS="1"; npx vitest run test/pageView.live.test.ts` (PASS).
- [ ] **Step 6: Commit** `feat(observe): compact page view`

---

### Task 3: Settling and waiting after a step (§6 idea 3, §5.4 waiting)

**Files:**
- Create: `src/runner/primitives/waitAfterStep.ts`
- Modify: `src/adapters/engine/probes.ts` (`SETTLE_SCRIPT`, `LOADING_SIGNS_PROBE`), `Engine.ts`, `agentBrowser.ts`, `test/fakes/engine.ts`
- Test: `test/waitAfterStep.test.ts`, `test/settle.live.test.ts`, fixtures `test/fixtures/primitives/spinner.html`, `forever-spinner.html`

> Plan 1 changed `probes.ts`, `Engine.ts`, `agentBrowser.ts` and `test/fakes/engine.ts`: `LOADING_SIGNS_PROBE` finds pop-ups with `POPUP_HELPER`'s `openPopups()` and reuses `isShown`/`visRect` rather than its own copies.

**Interfaces:**
- Produces (in `src/model/types.ts`):
  ```ts
  export type LoadingSign = { kind: "spinner" | "skeleton" | "progressbar" | "busy" | "text" | "disabled_buttons"; detail: string };
  export interface SettleResult { quietMs: number; tookMs: number; started: { urlChanged: boolean; requests: number; loading: boolean }; mutations: number }
  export interface SettleRecord { ms: number; endedBy: "quiet" | "done_signal" | "limit" | "nothing_started"; limitMs: number; stillLoading: LoadingSign[]; patternId?: string; move?: number }
  ```
- Produces: `Engine.settle?(opts: { quietMs: 80; maxMs: 800; loadingMaxMs: 3000 }): Promise<SettleResult>` (one `eval` of a promise-returning script; installs a `MutationObserver` ignoring no-op attribute writes and a fetch/XHR in-flight counter that ignores requests older than 1.5 s, WebSockets, event streams and media); `Engine.loadingSigns?(): Promise<LoadingSign[]>` (main content and pop-ups only);
  `waitAfterStep(deps: { settle: () => Promise<SettleResult>; loadingSigns: () => Promise<LoadingSign[]>; doneSignal?: () => Promise<boolean>; now: () => number; sleep: (ms: number) => Promise<void> }, limitMs = 15_000): Promise<SettleRecord>`.

- [ ] **Step 1: Write the failing test** `test/waitAfterStep.test.ts` (fake clock)

```ts
it("returns at once when nothing started", async () => expect((await waitAfterStep(quietDeps)).endedBy).toBe("nothing_started"));
it("waits for the done signal and no loading sign", async () => {
  const r = await waitAfterStep(depsWhereSpinnerClearsAt(5000)); expect(r.endedBy).toBe("done_signal"); expect(r.ms).toBeGreaterThanOrEqual(5000);
});
it("never-ending spinner stops at the limit", async () => {
  const r = await waitAfterStep(foreverSpinnerDeps, 15_000);
  expect(r.endedBy).toBe("limit"); expect(r.ms).toBe(15_000); expect(r.stillLoading[0].kind).toBe("spinner");
});
it("uses 15 s when no pattern gives a limit", async () => expect((await waitAfterStep(foreverSpinnerDeps)).limitMs).toBe(15_000));
```

- [ ] **Step 2:** Run `npx vitest run test/waitAfterStep.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Algorithm: one `settle()`; if nothing started (no URL change, no requests, no loading sign) → `nothing_started`; else poll every 250 ms: done when `doneSignal()` (or, without one, a settle with no loading signs) holds and `loadingSigns()` is empty; stop at `limitMs` with `limit`.
- [ ] **Step 4: Live test** `test/settle.live.test.ts`: `spinner.html` shows a spinner and inserts a seat grid after 5 s; assert `endedBy === "done_signal"` and the grid present; `forever-spinner.html` has a spinner inside `<footer>` and one inside an ad: "loading sign outside main content is ignored" asserts `loadingSigns()` is `[]`.
- [ ] **Step 5:** Run both (PASS).
- [ ] **Step 6: Commit** `feat(act): settle and wait after a step`

---

### Task 4: Click target check, sturdier input, dialogs (§6 ideas 5, 6, 11)

**Files:**
- Modify: `src/adapters/engine/probes.ts` (`buildClickableProbe(ref box)`, `INPUT_STATE_PROBE`), `Engine.ts`, `agentBrowser.ts`, `test/fakes/engine.ts`
- Test: `test/engineInput.test.ts` (scripted `Exec`), `test/engineInput.live.test.ts`, fixtures `test/fixtures/primitives/covered.html`, `autocomplete.html`, `native-date.html`, `js-dialog.html`

> Plan 1 already scrolls the target into view and reads the element at its box centre in `probeTarget` (`buildTargetProbe`), and the runner marks a covered click with `clickWasCovered` (`src/runner/visualView.ts`, feeding `lastClickCovered` and the `click-covered` screenshot reason). `checkClickable` extends that path (reuse the box-centre hit test, report the cover's name) and its `covered` result also sets `lastClickCovered`. `click_at` is not checked by `checkClickable`: its point is the target.

**Interfaces:**
- Produces:
  ```ts
  export type Clickability = { ok: true } | { ok: false; reason: "covered"; coveredBy: string } | { ok: false; reason: "disabled" | "hidden" | "offscreen" };
  Engine.checkClickable?(step: Step): Promise<Clickability>;   // scrolls to centre and re-checks once when off-screen or covered
  Engine.typeText?(step: Step, value: string): Promise<{ ok: boolean; readBack: string | null; focusMovedTo?: string }>;
  Engine.setValueDirect?(step: Step, value: string): Promise<boolean>;  // native select / input[type=date|time]: sets value, fires input and change
  Engine.inputKind?(step: Step): Promise<"native_select" | "native_date" | "text" | "combobox" | "other">;
  Engine.dialog?(answer: { accept: boolean; text?: string }): Promise<void>;   // agent-browser `dialog accept|dismiss`
  // StepOutcome.dialog?: { message: string } when a click/fill result says dialogOpened: true
  ```
- `Engine.act` runs `checkClickable` before every click and fails with `covered by "<name>"` when still covered.

- [ ] **Step 1: Write the failing tests** `test/engineInput.test.ts`

```ts
it("fails a covered click naming the cover", async () => {
  // exec returns clickable probe {covered:true, coveredBy:"Accept cookies"} twice
  expect((await engine.act([click("Go")]))[0]).toMatchObject({ ok: false, error: 'covered by "Accept cookies"' });
});
it("scrolls an off-screen target to centre and clicks", async () => expect(commandsSent).toContainEqual(expect.arrayContaining(["scrollintoview", "@e4"])));
it("types with key events and reports a read-back mismatch", async () => {
  expect(await engine.typeText!(fill("City", "Berkeley"), "Berkeley")).toEqual({ ok: false, readBack: "Berkele", focusMovedTo: undefined });
});
it("reports dialogOpened as a dialog outcome", async () => expect((await engine.act([click("Delete")]))[0].dialog).toEqual({ message: "Are you sure?" }));
```

- [ ] **Step 2:** Run `npx vitest run test/engineInput.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. `typeText`: `fill <ref> ""`, `type <ref> <all but last char>`, `press -- <last char>`, then `INPUT_STATE_PROBE` returns the focused element; if focus moved into an overlay input (autocomplete), report `focusMovedTo`; read back `get value`. Open a blank tab first, then navigate, on the first `open` of a session (idea 11). Dialogs are answered only by the `dialog` command, never page script.
- [ ] **Step 4: Live test** on the four fixtures: covered button fails with the cover's name; autocomplete overlay receives the text; native date set directly reads back `2026-12-18`; `js-dialog.html` click returns `dialog`.
- [ ] **Step 5:** Run both (PASS).
- [ ] **Step 6: Commit** `feat(engine): click checks, sturdier input, dialogs`

---

### Task 5: Outcome lines and expectations (§6 idea 2)

**Files:**
- Create: `src/runner/primitives/outcome.ts`, `src/runner/primitives/expectations.ts`
- Test: `test/outcome.test.ts`

**Interfaces:**
- Produces:
  ```ts
  describeOutcome(step: Step, before: { url: string }, after: { url: string; mutations: number }, outcome: StepOutcome): { line: string; changed: boolean };
  checkExpectation(expect: StepExpect, state: { url: string; elements: PageElement[]; text: string }): { met: true } | { met: false; missing: string };
  ```

- [ ] **Step 1: Write the failing test**

```ts
expect(describeOutcome(click("Go"), {url:A}, {url:B, mutations: 40}, ok).line).toBe(`ok click "Go" → went to ${B}`);
expect(describeOutcome(click("Tab 2"), {url:A}, {url:A, mutations: 12}, ok)).toEqual({ line: 'ok click "Tab 2" → page changed', changed: true });
expect(describeOutcome(click("Noop"), {url:A}, {url:A, mutations: 0}, ok)).toEqual({ line: 'ok click "Noop" → no change', changed: false });
expect(describeOutcome(click("Go"), {url:A}, {url:A, mutations: 0}, fail('covered by "Accept cookies"')).line).toBe('failed: covered by "Accept cookies"');
expect(checkExpectation({ url: "/seats" }, { url: "https://x/showtime/9/seats", elements: [], text: "" })).toEqual({ met: true });
expect(checkExpectation({ appears: { role: "button", name: "Select seats" } }, emptyState)).toEqual({ met: false, missing: 'button "Select seats" did not appear' });
```

- [ ] **Step 2:** Run `npx vitest run test/outcome.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. `url` matches as a substring, or as a regex when wrapped in `/…/`; `text` is a case-insensitive substring of visible text.
- [ ] **Step 4:** Run (PASS).
- [ ] **Step 5: Commit** `feat(act): outcome lines and expectations`

---

### Task 6: The `act` primitive

**Files:**
- Create: `src/runner/primitives/composite.ts`, `src/runner/primitives/noiseRules.ts`
- Modify: `src/runner/taskRunner.ts` (`executeStepSequence` → `runActSteps`, `runSingleStepWithInflight`, `handleActTool`; remove `handleNavigateTool` body in favour of the alias)
- Test: `test/actPrimitive.test.ts`; update `test/runner.test.ts` "stops act batch on first failure and on page URL change" (URL change no longer stops)

> Plan 1 changed `handleActTool`: `runActSteps` keeps its `resolveClickPoint` check for `click_at` and point `scroll` targets (newest screenshot only, then page pixels), keeps `click_at` alone per engine call, keeps the approved-`click_at` resume check from 59526b0, and calls `bumpActSeq` before anything is sent to the engine that may change the page, as today. That invalidates the screenshot, so a `click_at` after another page-changing step in the same act list fails with today's "look again first" error.

**Interfaces:**
- Consumes: Tasks 1-5; `Gate.classifyStep`; `SkillService` step instantiation (today `instantiateSkillStepsFallback`).
- Produces:
  ```ts
  expandComposite(step: Step, page: { inputKind: ..., elements: PageElement[] }): Step[] | "engine";  // custom select → [click combobox, click option]; pick_date (non-native) → [click field, click "Next month"…≤12, click day]; route → instantiated skill steps
  NOISE_RULES: Array<{ dialogText: RegExp; buttonNames: string[] }>;  // cookies, newsletter, chat bubble
  findNoiseDismissal(view: PageStateRaw): { role: string; name: string } | null;
  // act resultJson: { outcomes (with line, changed, settle), stoppedReason, needsReinforce: boolean, urlAfter, gateDecisions, approvalIds, snapshot?: Snapshot, pageView?: string }
  ```

- [ ] **Step 1: Write the failing tests** `test/actPrimitive.test.ts` (FakeEngine with two scripted pages)

```ts
it("runs steps across two pages while targets exist", async () => {
  // steps: click "Showtimes" (→ /showtimes), click "7:30pm" (on page 2)
  expect(result.outcomes.map((o) => o.ok)).toEqual([true, true]); expect(result.stoppedReason).toBeNull();
});
it("stops when an expected result fails and asks to reinforce", async () => {
  expect(result.outcomes).toHaveLength(1); expect(result.needsReinforce).toBe(true);
  expect(toolCall.resultText).toContain('button "Select seats" did not appear'); expect(toolCall.resultText).toContain("call reinforce");
});
it("stops when the next target is missing", ...);         // stoppedReason 'not found: link "9:00pm"'
it("stops on a dialog", ...);                              // outcome.dialog set, needsReinforce false, text tells the agent to answer with a dialog step
it("appends the compact page view after a page-changing step", async () => expect(toolCall.resultText).toContain("## Seat map"));
it("composite select gates each click", async () => {
  // gate spy: classifyStep called for click combobox "Tickets" and click option "1"
  expect(gateSpy.mock.calls.map((c) => c[0].name)).toEqual(["Tickets", "1"]);
});
it("route steps each pass the gate and stop in a look-up task when one needs approval", ...);
it("banner rule skips a gated button", async () => {
  // page with cookie dialog "Accept all" and pageFacts.moneyInPlay true → gate says full → not clicked, no approval row
  expect(store.approvals.length).toBe(0); expect(engine.clicked).not.toContain("Accept all");
});
it("dismisses a cookie banner after a page load without a model call", ...);
it("records settle timings per step", async () => expect(result.outcomes[0].settle).toMatchObject({ endedBy: expect.any(String), limitMs: 15_000 }));
```

- [ ] **Step 2:** Run `npx vitest run test/actPrimitive.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `runActSteps`. Per step: expand composites; for each engine step run today's gate path unchanged (origin check, ad refusal, look-up block, approval) then the engine with the inflight marker; then `waitAfterStep` (limit from the pattern move, Task 10b, else 15 s); then `describeOutcome`; then the step's `expect`. Continue across URL changes; stop on failed expectation, missing target, step error, dialog or gate stop. After any page load, run `findNoiseDismissal` and click its button through the same gate path (skip silently if the gate would not allow it outright). Gate for the new kinds: `wait_for` changes nothing and skips the gate; `pick_date` is classified as `fill`; `dialog {accept:false}` needs nothing; `dialog {accept:true}` is classified as a click on a button named by the dialog's message with no target facts (today's word-list rules, so "Confirm payment?" needs full approval). `wait_for` polls the condition with `waitAfterStep` semantics up to `seconds` (default 10, max 30). Result text: one outcome line per step, then the stop reason, then `renderPageView` if any step changed the page. Store `snapshot` in `resultJson` so the context builder treats this act as the newest page view.
- [ ] **Step 4:** Run `npx vitest run test/actPrimitive.test.ts test/runner.test.ts test/gateRunner.test.ts test/killResume.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(act): step lists with waits, expectations and gated composites`

---

### Task 7: The `observe` primitive with focus (§5.3 order, §6 idea 7)

**Files:**
- Create: `src/runner/primitives/observeFocus.ts`
- Modify: `src/adapters/engine/probes.ts` (`EMBEDDED_JSON_PROBE`, `REPEATED_ITEMS_PROBE`, `SEAT_GRID_PROBE`), `Engine.ts`, `agentBrowser.ts` (`networkJson(sameSiteOnly)` via `network requests` + `network request <id>`), `src/runner/taskRunner.ts` (`handleObserveTool`, replacing `handleLookTool`), `src/config.ts` (`extractModel`)
- Test: `test/observeFocus.test.ts`, `test/observe.live.test.ts`, fixtures `test/fixtures/primitives/next-data.html`, `showtime-list.html`, `seat-grid.html`

> Plan 1 changed `handleLookTool` (screenshot `"auto"`, `lastClickCovered`, `screenshotStamps` for the newest-screenshot rule) and `agentBrowser.ts` (`snapshot` runs `probeView`). `handleObserveTool` keeps all three; `SEAT_GRID_PROBE` reads the first pop-up (`openPopups()[0]`, the one the look measures) before the page.

**Interfaces:**
- Consumes: `renderPageView`, `loadingSigns`, `decideAutoScreenshot` (plan 1, through `snapshot({ screenshot: "auto", lastClickCovered })`).
- Produces:
  ```ts
  type FocusSources = { embeddedJson: () => Promise<unknown[]>; networkJson: () => Promise<unknown[]>; repeatedItems: () => Promise<string[][]>; seatGrid: () => Promise<SeatGrid | null>; regionText: (focus: string) => Promise<string>; extract: (focus: string, text: string) => Promise<string[]> };
  export interface SeatGrid { rows: Array<{ row: string; free: string[]; total: number }> }
  answerFocus(focus: string, src: FocusSources): Promise<{ source: "json" | "network" | "structure" | "seat_map" | "model" | "none"; rows: string[] }>;
  summariseSeatGrid(g: SeatGrid): string[];  // "Row I: 18 of 24 free, I3 to I20"
  // observe args: { focus?: string; includeScreenshot?: boolean; rest_of?: string /* toolCallId, Task 11 */ }
  ```

- [ ] **Step 1: Write the failing tests**

```ts
it("answers from embedded JSON first", async () => expect((await answerFocus("showtimes for 18 Dec", srcWithNextData)).source).toBe("json"));
it("turns repeated items into rows filtered to the focus", ...);   // source "structure", rows contain "7:30pm IMAX"
it("summarises a seat grid per row", () => expect(summariseSeatGrid(grid)).toContain("Row I: 18 of 24 free, I3 to I20"));
it("uses the cheap model only when code finds nothing", async () => {
  const r = await answerFocus("refund policy", srcEmpty); expect(r.source).toBe("model"); expect(extractSpy).toHaveBeenCalledTimes(1);
});
it("never reports an empty seat map while a loading sign shows", async () => {
  // runner test: FakeEngine loadingSigns [{kind:"spinner"}], seatGrid {rows:[]}
  expect(toolCall.resultText).toContain("Page still loading (spinner)"); expect(toolCall.resultText).not.toMatch(/0 of \d+ free|no seats/i);
});
it("observe with no focus returns the page view and records the pattern match", ...);  // resultJson.pattern set once Task 10b lands; here: resultJson.pageView present
```

- [ ] **Step 2:** Run `npx vitest run test/observeFocus.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Focus matching is code: lower-cased focus words against JSON keys/values and row text, keeping matching subtrees up to 4,000 characters. `extract` calls `llm.completeJson` with `config.extractModel`, effort `low`, input only the focus and the focused region's text (≤ 6,000 characters), logged as purpose `observe_extract`. Before reporting an empty answer, check `loadingSigns()`; if any, wait once with `waitAfterStep` (limit 15 s) and re-read; if still loading, say so. Keep the verification-gate hand-off from `handleLookTool`. Screenshots follow plan 1's `decideAutoScreenshot` (step 5 of the order).
- [ ] **Step 4: Live test** `test/observe.live.test.ts`: the three fixtures return `json`, `structure`, `seat_map` sources respectively.
- [ ] **Step 5:** Run both (PASS).
- [ ] **Step 6: Commit** `feat(observe): focus answers cheapest first`

---

### Task 8: The `reason` primitive

**Files:**
- Create: `src/runner/primitives/reasonPlan.ts`
- Modify: `src/model/types.ts` (`Checkpoint.plan?`), `src/runner/checkpoint.ts` (`renderCheckpointText`), `src/runner/taskRunner.ts` (`handleReasonTool`, replacing `handleNoteTool`), `src/runner/tools.ts`
- Test: `test/reasonPlan.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PlanStep { text: string; expect?: string }
  export interface SubGoal { id: string; text: string; status: "todo" | "doing" | "done" | "blocked" | "dropped"; steps: PlanStep[]; successCriteria: string[]; reachedBy?: string[] /* tool call ids */ }
  export interface AgentPlan { current: string | null; subgoals: SubGoal[]; updatedAt: string }
  // Checkpoint gains: plan?: AgentPlan (absent in old rows)
  // reason args: { subgoals?: Array<{ id: string; text: string; status?: SubGoal["status"]; steps?: PlanStep[]; successCriteria?: string[] }>; current?: string; criteria?: string[]; checked?: Array<{ item: string; result: string }> }
  applyReason(cp: Checkpoint, args: ReasonArgs, ctx: { toolCallIdsSinceLastDone: string[]; now: Date }): Checkpoint;
  ```
- **Plan 3 redirect:** `applyReason` writes `plan`, `criteria` and `checked` to the task checkpoint. Plan 3 moves `plan` to `jobs.plan`, `criteria` to `jobs.criteria` and `checked` to `jobs.findings`; keep `applyReason` the only writer so plan 3 changes one function.

- [ ] **Step 1: Write the failing test**

```ts
it("adds criteria additively and never removes them", () => expect(applyReason(cpWith(["A"]), { criteria: ["B"] }, ctx).criteria).toEqual(["A", "B"]));
it("records what reached a sub-goal when it is marked done", () => {
  expect(applyReason(cp, { subgoals: [{ id: "s1", text: "open seat map", status: "done" }] }, { ...ctx, toolCallIdsSinceLastDone: ["t4", "t5"] }).plan!.subgoals[0].reachedBy).toEqual(["t4", "t5"]);
});
it("survives a restart", async () => { /* FakeStore: reason, new TaskRunner on same store, resumePending, plan rendered in first user message */ });
it("old checkpoint without plan loads", () => expect(renderCheckpointText(legacyCp)).toContain("Plan: (none yet)"));
```

- [ ] **Step 2:** Run `npx vitest run test/reasonPlan.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Sub-goals are upserted by `id`; `done` is final; `checked` goes through `addCheckedItem`; `criteria` through `addCriterion`. The rendered plan lists at most 8 sub-goals (older `done` ones folded into a count).
- [ ] **Step 4:** Run `npx vitest run test/reasonPlan.test.ts test/completion.test.ts test/recovery.test.ts` (PASS).
- [ ] **Step 5: Commit** `feat(reason): plan with sub-goals in the checkpoint`

---

### Task 9: The `reinforce` primitive

**Files:**
- Create: `src/runner/primitives/reinforce.ts`
- Modify: `src/model/types.ts` (`Checkpoint.corrections?`), `src/runner/taskRunner.ts` (`handleReinforceTool`, keep/drop hooks in `runActSteps` and `applyReason`), `src/runner/contextBuilder.ts` (`activeCorrections` at the top of the newest user turn)
- Test: `test/reinforce.test.ts`, `test/reinforceRun.test.ts` (FakeEngine fixture site that changes)

**Interfaces:**
- Produces:
  ```ts
  export interface Correction { id: string; subgoalId: string | null; wrong: string; correction: string; site: string; pageType: PageType; attempt: number; status: "active" | "kept" | "dropped"; createdAt: string; failedToolCallId: string }
  recordCorrection(cp: Checkpoint, input: { wrong: string; correction: string; site: string; pageType: PageType; failedToolCallId: string }): { checkpoint: Checkpoint; exhausted: boolean };  // exhausted when this sub-goal already had 3
  settleCorrections(cp: Checkpoint, event: { kind: "act_all_expectations_met"; toolCallId: string } | { kind: "subgoal_done"; subgoalId: string } | { kind: "act_failed" }): { checkpoint: Checkpoint; toKeep: Correction[]; dropped: Correction[] };
  ```
- Keeping: `toKeep` → `store.knowledge.create({ type: "site_fact", text: correction, site, pageTypes: [pageType], proposedBy: "system", reason: "reinforce correction confirmed in task <id>", taskId, confidence: 0.5 })`.

- [ ] **Step 1: Write the failing tests**

```ts
it("places an active correction first in the next model call", () => expect(newestUserTurnText(ctx).startsWith("[Correction to apply]")).toBe(true));
it("keeps a correction once the corrected attempt reaches the sub-goal", ...);  // knowledge.create called once with site and pageType
it("drops a correction whose attempt fails", ...);
it("stops the line of work after 3 corrected attempts", async () => {
  // 4th reinforce on sub-goal s1 → s1 status "blocked", result text "Stop this line of work", nothing kept
});
it("lowers a failing route's confidence", ...);  // skills.recordOutcome(skillId, failed)
it("a correction never changes the gate", ...);   // same step classified identically before and after a kept correction
```

`test/reinforceRun.test.ts`: fixture site whose seat map needs a ticket count first; scripted LLM: act fails expectation → reinforce("seat map did not open", "choose 1 ticket first") → act succeeds → reason marks done → one kept site note; second scenario repeats a wrong correction 3 times → dropped and sub-goal blocked.

- [ ] **Step 2:** Run both. Expected: FAIL.
- [ ] **Step 3:** Implement. A correction is kept only on `act_all_expectations_met` followed by `subgoal_done` for its sub-goal (code-checked); an `act_failed` while active drops it.
- [ ] **Step 4:** Run (PASS), then `npx vitest run test/learning.test.ts test/retrieval.test.ts` (PASS).
- [ ] **Step 5: Commit** `feat(reinforce): corrections kept only when confirmed`

---

### Task 10a: Pattern skill schema, loader and matcher

**Files:**
- Create: `src/model/patterns/schema.ts`, `src/model/patterns/loader.ts`, `src/model/patterns/matcher.ts`
- Modify: `package.json` (add `yaml`)
- Test: `test/patterns.test.ts`, fixtures `test/fixtures/patterns/{good,bad-indent,bad-field,bad-type,no-off}.yaml`

**Interfaces:**
- Produces:
  ```ts
  export const PatternSchema: z.ZodType<Pattern>;   // .strict() at top level: id, version, summary, traits{min_score, signals[]}, states{}, moves[], pitfalls[], shortcuts[]
  // signal kinds: host (glob over page host and script hosts), page_shape ("seat_grid" | "showtime_list"), control {role|role[], name_any|name_like}, text {any[]}
  loadPatterns(dir: string, log: (line: string) => void): Pattern[];   // refused files are logged "pattern <file> refused at line <n>: <message>"
  matchPattern(patterns: Pattern[], page: PatternPage): { pattern: Pattern; score: number; state: string | null } | null;
  findMove(p: Pattern, state: string | null, step: Step): Move | null;   // from === state and step is click/select/fill/pick_date
  renderPatternHint(m: PatternMatch): string;   // ≤ 1200 chars: pattern, state, usual next moves with usual/max seconds, pitfalls
  export interface PatternPage { host: string; scriptHosts: string[]; elements: PageElement[]; text: string; pageShape: string[] }
  ```

- [ ] **Step 1: Write the failing tests**

```ts
it("loads the illustration from the spec", () => expect(loadPatterns(GOOD_DIR, log)[0].moves[1].max_seconds).toBe(15));
it("refuses a file with its line number", () => {
  loadPatterns(BAD_DIR, log); expect(lines).toContainEqual(expect.stringMatching(/pattern bad-type\.yaml refused at line 27: .*max_seconds/));
});
it("refuses an unknown top-level field and loads the others", () => expect(loadPatterns(MIXED_DIR, log).map((p) => p.id)).toEqual(["cinema-ticketing"]));
it("YAML 1.2 keeps no/off as text", () => expect(loadPatterns(NO_OFF_DIR, log)[0].traits.signals[2].name_any).toEqual(["no", "off"]));
it("matches when enough signals agree and records the score", () => expect(matchPattern([p], veeziPage)).toMatchObject({ score: 6, state: "showtimes" }));
it("does not match below min_score", () => expect(matchPattern([p], newsPage)).toBeNull());
it("keeps the hint under 1200 characters", () => expect(renderPatternHint(m).length).toBeLessThanOrEqual(1200));
```

- [ ] **Step 2:** Run `npx vitest run test/patterns.test.ts`. Expected: FAIL.
- [ ] **Step 3:** `npm install yaml`. Parse with `parseDocument(src, { version: "1.2", prettyErrors: true })` and a `LineCounter`; for zod issues, map `issue.path` to the node with `doc.getIn(path, true)` and its `range[0]` through `lineCounter.linePos`. A file is accepted whole or not at all.
- [ ] **Step 4:** Run (PASS).
- [ ] **Step 5: Commit** `feat(patterns): YAML 1.2 pattern skills with zod checks`

---

### Task 10b: Cinema-ticketing pattern, wired into observe and act

**Files:**
- Create: `app/patterns/cinema-ticketing.yaml`, fixtures `test/fixtures/cinemas/{platform.js, alpha/*.html, beta/*.html}`
- Modify: `src/main.ts` (load patterns at start into `TaskRunnerDeps.patterns`), `src/runner/taskRunner.ts` (match on every observe and after every page-changing act; hint into the next model call; move limits into `waitAfterStep`), `src/runner/contextBuilder.ts` (`patternHintText` in the newest user turn)
- Test: `test/patternRun.test.ts`, `test/cinemaPattern.live.test.ts`

**Interfaces:**
- Consumes: Task 10a; `waitAfterStep(deps, limitMs)`; `SettleRecord.patternId/move`.
- Produces: `TaskRunnerDeps.patterns?: Pattern[]`; observe/act `resultJson.pattern = { id, score, state }`.

- [ ] **Step 1: Write the failing tests**

```ts
it("recognises two sites on the same made-up platform as one pattern", ...);  // alpha and beta both → cinema-ticketing
it("puts the hint in the next model call", () => expect(newestUserTurnText(ctx)).toContain("[Site pattern: cinema-ticketing, state: showtimes]"));
it("applies the move's done signal and limit to a matching click", async () => expect(outcome.settle).toMatchObject({ patternId: "cinema-ticketing", move: 0, limitMs: 10_000 }));
it("waits for a seat map that appears 5 s after the click behind a spinner", ...);  // live: alpha seat map, endedBy done_signal, observe focus "seat map" gives rows
```

- [ ] **Step 2:** Run `npx vitest run test/patternRun.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Write `cinema-ticketing.yaml` from the spec's illustration. Then, with a live session (own session, temp profile), open the showtime and seat-map pages of two benchmark theater sites (proposed: Fandango and AMC; Task 0 confirms with the owner if the run shows another) and add the signals that actually identify them (hosts, script hosts, control names). Record which two sites were checked in a comment at the top of the file. Wire matching as in Interfaces.
- [ ] **Step 4:** Run unit tests (PASS) and `$env:RUN_LIVE_BROWSER_TESTS="1"; npx vitest run test/cinemaPattern.live.test.ts` (PASS on the fixtures; the real-site check is the manual step above).
- [ ] **Step 5: Commit** `feat(patterns): cinema ticketing pattern drives hints and waits`

---

### Task 11: Keep the context small (§6 idea 9)

**Files:**
- Modify: `src/runner/contextBuilder.ts`, `src/runner/taskRunner.ts` (`maybeSummarise` before the loop call; `observe {rest_of}`), `src/model/types.ts` (`Checkpoint.contextSummary?: { text: string; throughTurn: number }`)
- Test: `test/contextLimits.test.ts`

> Plan 1 changed `contextBuilder.ts` and keeps per-task `screenshotStamps` for `click_at`: dropping older screenshots from the context does not change which screenshot `click_at` points refer to (always the newest).

**Interfaces:**
- Produces: `MAX_TOOL_OUTPUT_CHARS = 12_000`; `cutToolOutput(text: string, toolCallId: string): string` (adds `[cut: N more characters stored; call observe {"rest_of":"<id>"} to read them]`); `selectScreenshotTurns(ids: string[]): Set<string>` (keep all while ≤ 3, drop to the newest 2 when a 4th arrives); `needsSummary(estimate: number, budget: number): boolean`; `summariseTurns(llm, model, turns, ownerMessages): Promise<string>` (purpose `context_summary`, effort low, headings Goal / Progress / Decisions / Next steps).

- [ ] **Step 1: Write the failing tests**

```ts
it("cuts tool output over 12,000 characters and says how to read the rest", ...);
it("returns the stored rest with observe rest_of", ...);
it("keeps the newest 2 screenshots, removing in batches", () => {
  expect([...selectScreenshotTurns(["a", "b", "c"])]).toEqual(["a", "b", "c"]);
  expect([...selectScreenshotTurns(["a", "b", "c", "d"])]).toEqual(["c", "d"]);
});
it("replaces older turns with a summary, keeping the last two turns and owner messages word for word", ...);
it("keeps system blocks and tools byte-identical across a summary", ...);
```

- [ ] **Step 2:** Run `npx vitest run test/contextLimits.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Summary trigger: estimated tokens over `settings.contextTokenBudget`; the summary covers turns up to `n - 2` and is stored in the checkpoint so restarts reuse it. Owner messages are listed verbatim under the summary.
- [ ] **Step 4:** Run `npx vitest run test/contextLimits.test.ts test/contextBuilder.test.ts` (PASS).
- [ ] **Step 5: Commit** `feat(context): output cuts, two screenshots, summaries`

---

### Task 12: Run review in the completion check (§6 idea 12)

**Files:**
- Modify: `src/runner/completion.ts` (`COMPLETION_VERDICT_SCHEMA`, `SECOND_OPINION_SYSTEM`), `src/model/types.ts` (`CompletionVerdict.review`), `src/runner/taskRunner.ts` (`handleFinishTool` stores lessons)
- Test: `test/runReview.test.ts`

**Interfaces:**
- Produces: `CompletionVerdict.review?: { promptInjection: boolean; botBlock: boolean; captcha: boolean; lessons: string[] /* max 5 */ }`. Lessons are stored as inactive knowledge entries (`active: false`, `proposedBy: "system"`, `reason: "run review lesson (unconfirmed)"`) so they never reach an agent until phase 3 confirms them.

- [ ] **Step 1: Write the failing test**

```ts
it("asks for and stores the run review", ...);              // FakeLlm returns review; tool_calls/llm_calls hold it
it("caps lessons at 5", ...);
it("stores lessons inactive so no agent sees them", ...);   // retrieval packs none of them
it("a review flag never changes the verdict", ...);          // promptInjection true with verdict met → accepted
```

- [ ] **Step 2:** Run `npx vitest run test/runReview.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement; the schema field is optional so the old fake responses still pass.
- [ ] **Step 4:** Run `npx vitest run test/runReview.test.ts test/completion.test.ts test/completionFixture.test.ts` (PASS).
- [ ] **Step 5: Commit** `feat(completion): run review with lessons held back`

---

### Task 13: Noise blocking with uBlock Origin Lite

**Files:**
- Modify: `src/adapters/engine/agentBrowser.ts` (`AgentBrowserEngineOptions.extensions?: string[]`, `baseArgs`), `src/config.ts` (`ubolPath`, env `UBOL_PATH`, default `vendor/ubol`), `src/main.ts`, `app/.gitignore` (`vendor/`), `RUNBOOK.md` (download step)
- Test: `test/engine.test.ts` (args), `test/noiseBlocking.live.test.ts`, fixture `test/fixtures/primitives/ads.html`

> Plan 1 changed `agentBrowser.ts` (view probe, click_at, scroll probe) but not `baseArgs`.

**Interfaces:**
- Produces: `baseArgs()` appends `--extension <abs path>` per entry when the folder holds a `manifest.json`; `main.ts` passes `[config.ubolPath]` when `config.noiseBlockingLead` is true (env `NOISE_BLOCKING_LEAD`, default `true`; it moves into `settings` with the control center) and logs one line when the folder is missing.

- [ ] **Step 1: Write the failing tests**

```ts
it("passes --extension when the folder has a manifest", () => expect(lastArgs).toEqual(expect.arrayContaining(["--extension", ubolDir])));
it("omits it and logs when the folder is missing", ...);
// live: ads.html loads https://securepubads.g.doubleclick.net/tag/js/gpt.js; with uBOL `network requests` shows it failed/blocked; without it, it loaded
```

- [ ] **Step 2:** Run `npx vitest run test/engine.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. RUNBOOK: download the Chromium zip of the pinned uBOL release from `github.com/uBlockOrigin/uBOL-home/releases`, unzip to `app/vendor/ubol`, check `manifest.json`. Note there that branded Chrome 137+ ignores command-line extensions: `chromePath` must be agent-browser's bundled Chromium or Chrome for Testing for blocking to work; the live test asserts the extension actually loaded (`chrome-extension://` page reachable or the ad request blocked) and fails loudly otherwise.
- [ ] **Step 4:** Run unit (PASS) and live (PASS, needs internet).
- [ ] **Step 5: Commit** `feat(engine): block ads with uBlock Origin Lite`

---

### Task 14: Screen recordings (§15)

**Files:**
- Create: `migrations/005_primitives.sql` (Task 0: plan 1 added no migration), `src/runner/recorder.ts`, `src/runner/recordingJanitor.ts`
- Modify: `src/model/store/Store.ts`, `src/model/store/pgStore.ts`, `test/fakes/store.ts`, `src/model/types.ts`, `src/adapters/engine/Engine.ts` + `agentBrowser.ts` + `test/fakes/engine.ts` (`recordStart(path)`, `recordStop()`), `src/runner/taskRunner.ts` (start at task start, pause in `performHandoffPause` and when page facts show money in play, resume after, stop in `finishTask`/`finalizeCancelledTask`), `src/main.ts` (start the janitor), `src/config.ts` (`recordingDir`, default `recordings`)
- Test: `test/recorder.test.ts`, `test/store.test.ts` (recordings), `test/migrations.test.ts`

**Interfaces:**
- Migration: `task_recordings(id uuid pk, task_id uuid not null references tasks(id), segment int not null, path text not null, started_at timestamptz not null, stopped_at timestamptz, stop_reason text check (stop_reason in ('finished','handoff','money_in_play','cancelled','error')), deleted_at timestamptz, unique(task_id, segment))`; `settings.recordings_keep_runs int not null default 50` (and `AppSettings.recordingsKeepRuns`).
- Store: `recordings.start(taskId, segment, path)`, `recordings.stop(id, reason)`, `recordings.listByTask(taskId)`, `recordings.listTaskIdsBeyondNewest(n: number): Promise<string[]>`, `recordings.markDeleted(taskId)`.
- `class TaskRecorder { constructor(engine: Engine, store: Store, dir: string, log: (l: string) => void); start(taskId: string): Promise<void>; pause(reason: "handoff" | "money_in_play"): Promise<void>; resume(): Promise<void>; stop(reason: "finished" | "cancelled" | "error"): Promise<void> }` (segment files `<dir>/<taskId>-<n>.webm`; every engine failure is logged and swallowed).
- `startRecordingJanitor(store, dir, keepRuns: () => Promise<number>, everyMs = 3_600_000): { stop(): void }` deletes files of tasks beyond the newest 50 recorded tasks, then marks them deleted. **Call:** a plain `setInterval` (plus one run at start) for now; phase 2 replaces it with a pg-boss scheduled job.

- [ ] **Step 1: Write the failing tests**

```ts
it("starts a segment when the task starts and stops it on finish", ...);
it("pauses on a hand-off and resumes after with a new segment", () => expect(rows.map((r) => r.stop_reason)).toEqual(["handoff", "finished"]));
it("pauses when act lands on money in play", ...);   // page facts flip after step 1; stop before step 2 runs; resume after a later page without money in play
it("does not resume while money is still in play", ...);
it("record failure does not fail the task", ...);    // engine.recordStart throws → task finishes done, log line written
it("janitor keeps the newest 50 runs", ...);         // 52 tasks → 2 tasks' files removed and rows marked deleted
// store.test.ts (DB): recordings round-trip and listTaskIdsBeyondNewest ordering
```

- [ ] **Step 2:** Run `npx vitest run test/recorder.test.ts`; with the DB env var, `npx vitest run test/store.test.ts test/migrations.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Money-in-play is read from the page facts already probed for the gate and from `PageStateRaw.moneyInPlay` on observe, so recording adds no extra probe. Pause also on the approval wait when the step's page has money in play.
- [ ] **Step 4:** Run the same commands (PASS).
- [ ] **Step 5: Commit** `feat(recordings): per-task video with pauses and a 50-run limit`

---

### Task 15: Prompts and an end-to-end fixture run

**Files:**
- Modify: `src/runner/tools.ts` (`DEFAULT_SYSTEM_PROMPT`, tool descriptions)
- Test: `test/primitivesRun.test.ts`

> Plan 1 added prompt rule 9 (pop-ups first, trust the screenshot, `scroll` with `target`, `click_at` against the newest screenshot only) and the click_at/scroll tool text; the rewrite keeps rule 9 with tool names updated (`look` becomes `observe`).

**Interfaces:**
- Consumes: every earlier task.

- [ ] **Step 1: Write the failing test** `test/primitivesRun.test.ts`: FakeEngine serving the alpha cinema fixture; FakeLlm script: `reason` (criteria, sub-goals) → `act` [navigate, click showtime with expect seat map] → `observe {focus:"seat map"}` → `finish` citing the observe call. Assert: 4 model calls, no approval rows, scope look-up, the finish accepted, the recording rows exist, and

```ts
expect(DEFAULT_SYSTEM_PROMPT).toMatch(/several steps per act/i);
expect(DEFAULT_SYSTEM_PROMPT).toMatch(/do not spend a turn on a single observe/i);
expect(DEFAULT_SYSTEM_PROMPT).toMatch(/after a failed act, call reinforce/i);
expect(DEFAULT_SYSTEM_PROMPT).toMatch(/answer page dialogs with a dialog step/i);
expect(DEFAULT_SYSTEM_PROMPT).toMatch(/scroll the element that scrolls/i);
expect(DEFAULT_SYSTEM_PROMPT).not.toMatch(/`note`|`look`/);
```

- [ ] **Step 2:** Run `npx vitest run test/primitivesRun.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Rewrite the prompt around observe → reason → act → reinforce, keeping rules 4 to 8 of today's prompt (hand-offs, no approval tool, memory is advisory, inflight warning, evidence) with tool names updated; add idea 11's rules (dialogs by dialog step, cross-origin frames, scroll the element that scrolls, screenshot pixels vs page pixels as plan 1 states).
- [ ] **Step 4:** Run `npx vitest run` and `npx tsc --noEmit`. Expected: all PASS, no type errors.
- [ ] **Step 5: Commit** `feat(primitives): prompt and end-to-end fixture run`

---

### Task 16: Single-agent benchmark on the Avengers question (live, needs the owner's OK)

This spends API credit. Ask the owner first; if they decline, stop here and report phase 1 as built but unmeasured.

**Files:**
- Create: `scripts/benchmark-report.ts`
- Create: `docs/superpowers/notes/2026-12-xx-phase-1-benchmark.md` (the phase note §12 asks for)

**Interfaces:**
- `scripts/benchmark-report.ts <taskId...>` prints, per task: seconds to the first message to the owner, seconds to the answer, model calls by purpose, input/output/cache tokens, cost (from a price table the runner fills in from the Anthropic pricing page on the day; never guessed), final status, and the recording paths.

- [ ] **Step 1:** Get the owner's OK and the run window. Start the app normally (`npm run dev`; it migrates on start).
- [ ] **Step 2:** The owner (or the executor through the panel) asks three times, same machine, same day, in the owner's words: "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley." Note each task id.
- [ ] **Step 3:** Run `npx tsx scripts/benchmark-report.ts <id1> <id2> <id3>`. Expected: a table with the fields above for each run.
- [ ] **Step 4:** For each run, check the recommendation against the theater's own seat map (open the recording and the site) and mark it correct or not.
- [ ] **Step 5:** Write the phase note: what was built and decided in phase 1, the three runs against the phase-0 baseline if one exists (spec §11), and anything that missed goal 2 (under 3 minutes) or goal 9 (no empty reads while loading).
- [ ] **Step 6: Commit** `docs: phase 1 benchmark note` (script and note only).

---

## Self-review

- **Spec coverage.** §5.3 primitives: Tasks 6-9 (step lists, stop conditions, expectations, 3-attempt cap, keep/drop, what went right via `reachedBy`). Observe order 1 (data tools) is phase 3; 2-5 in Task 7 (5 via plan 1). Cookie banners/pop-ups by rule list: Task 6. Dropdowns and date pickers: Tasks 4 and 6. §5.4 pattern skills and waiting steps 1-5: Tasks 3, 7, 10a, 10b; learned timings are only recorded (`SettleRecord` in act results); turning them into limits and promoting corrections is phase 3 per §12. §6 ideas 2 (Task 5/6), 3 (Task 3), 4 (Task 2), 5-6 (Task 4), 7 observe part (Task 7), 9 (Task 11), 11 (Tasks 4, 15), 12 (Task 12). §16 uBlock Lite: Task 13. §15 recordings: Task 14. Benchmark: Task 16. Session flow capture (`--capture flow`) is for helpers and data tools (phases 2-3), not here.
- **Type consistency.** `SettleRecord`, `LoadingSign`, `PageStateRaw`, `StepExpect`, `AgentPlan`, `Correction`, `Pattern`, `TaskRecorder` are defined once (Tasks 1-3, 8-10a, 14) and used by those names later.
- **Review focus.** Each of the five lines has a named test in its owning task.
- **Proportion.** Signatures, test names and assertions only; no bodies except the algorithm notes in Tasks 3, 6 and 10a.
