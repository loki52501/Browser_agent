# Phase 3: Site Tools, Sandbox, Verifier and Learned Patterns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A site the agents have used once gets faster the next time: saved routes, read-only data tools on agent-browser saved flows, and sandboxed readers and Playwright-style act scripts, each made from a recorded run, checked by a separate verifier agent on the live site, repaired or retired when it breaks, with imported site notes and learned wait times feeding the agents but never the gate.

**Architecture:** One `site_tools` store (with append-only versions and verifier verdicts) holds three kinds of tool. Routes run as act steps; data tools run `agent-browser flow run` without `--allow-write`; readers and act scripts run in quickjs-emscripten with no host access except, for act scripts, a `page` object whose every action is turned into one act step and sent through the same gated step path that `act` and `click_at` use. The learner proposes drafts after a task, a verifier task (pg-boss job, own clean session, look-up scope) passes or fails them, and a daily pg-boss job only marks tools stale so they are re-checked at their next use.

**Tech Stack:** TypeScript on Node, vitest, Postgres via `pg` with numbered SQL migrations, pg-boss (from plan 4), `yaml` + zod pattern files (from plan 2), agent-browser 0.45 CLI (`flow save/run/list`, `--capture flow`), quickjs-emscripten (new, needs owner OK), `@anthropic-ai/sdk` behind `LlmAdapter`.

**Spec:** `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` — §12 row 3, §8 entirely, §6 ideas 1 and 10, §5.4 (learned wait times, corrections promoted into pattern skills), §7.1 last paragraph, §9 (site-tool tables), §11 (site tools, pattern skills, verifier), §16 (pg-boss, quickjs-emscripten, saved flows). Also `docs/superpowers/specs/2026-12-02-shared-job-record-and-visual-view-design.md` §5.3 (point clicks go through the same gate; tools must use the same gate path).

**Runs after:** `docs/superpowers/plans/2026-12-02-plan-1-visual-view.md`, `…-plan-2-phase-1-primitives.md`, `…-plan-3-shared-job-record.md`, `…-plan-4-phase-2-helpers.md`. Those were written in parallel with this one; Task 1 reconciles the names below with what they actually built.

## Global Constraints

- Work from `F:\agentic_browser\app` in PowerShell (capital `F`). Tests: `npx vitest run <file>`; typecheck: `npm run typecheck`; migrations: `npm run migrate`.
- DB tests read `$env:TEST_DATABASE_URL` from `app/.env`. Load it with `$env:TEST_DATABASE_URL = ((Get-Content .env | Select-String '^TEST_DATABASE_URL=').Line -split '=',2)[1]` and never print it, echo it or put it in a log or commit.
- Never run agent-browser against session `agent-app` (the owner's session). Live tests use sessions named `p3-test-<n>` with clean profiles, closed afterwards.
- Adding `quickjs-emscripten` needs the owner's OK before `npm install` (Task 2 asks). No other new dependency in this plan.
- Leave `demo/` and `crates/` untouched.
- Layer rules (`test/architecture.test.ts`): nothing outside `src/model/store/` writes SQL; nothing outside `src/adapters/llm/` imports the Anthropic SDK; only `src/sandbox/` imports `quickjs-emscripten`; only `src/adapters/engine/` runs agent-browser.
- "Memory entries, site notes, pattern skills, saved routes and site tools never change what the gate decides." `src/runner/gate.ts` imports nothing from `src/model/memory/`, `src/model/sitetools/`, `src/patterns/` or `src/sandbox/` (architecture test, Task 4).
- "A saved route, site tool or flow that clicks, submits or sends anything without each step passing the gate" is a failure. Every route step and every act-script action goes through `StepGateway.runStep` (Task 1), the same path as `act` steps and `click_at`.
- "Code written by an agent that can reach the network, the file system, the browser or the database" is a failure. Node's `vm` module must not be used.
- Sandbox limits **(call)**: memory 32 MB; readers 500 ms; act scripts 60 s or the agent's remaining budget, whichever is shorter.
- Act scripts do not offer `page.evaluate`, `addInitScript`, `route`, `exposeFunction`, new pages or contexts, uploads or downloads; "a script that calls `page.evaluate` is rejected before it runs."
- Data tools only read: never pass `--allow-write`; "a flow with a write is not offered as a data tool."
- No cookies, `authorization` or token headers, passcodes or card numbers in a site tool, flow file, log, memory entry or model request.
- Tool descriptions "are written by code from the recording (site, job, parameters, result fields), never copied from page text."
- Status values: `draft`, `verified`, `broken`, `retired`. "A tool whose repair fails verification twice in a row is retired." Stale age 14 days **(call)**. At most 2 draft tools verified per question **(call)**.
- Verifier: role `verifier`, own clean browser session, no access to the run that made the tool, model `claude-opus-5-5` at low effort; it never shares a model with the helper that made the tool. Learner: once per lead task, `claude-sonnet-5-5`.
- Site notes from Browser Harness: read-only, keyed by the full domain, shown labelled as advisory, never read by the gate. Ported/imported material keeps the MIT notice in `app/THIRD_PARTY_NOTICES.md`.
- Wait limit for a move = 1.5 × its 90th-percentile settle time, clamped to [3 s, 30 s] **(call)**. A correction confirmed on two or more sites of the same pattern moves into the pattern; on one site it stays a site note. Learning never rewrites files in `app/patterns/`.
- Re-verifying tools in the background while nothing runs is a non-goal: the timed job only marks tools stale; it never opens a browser.
- Act scripts ship switched off (`act_script_mode = 'off'`) until Task 15's measurement is reviewed by the owner.
- Commits: one per task, only the task's files (`git add <paths>`, never `git add -A`), message ending with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **An act script that loops forever, or awaits a browser call that never returns.** Expected: stopped at the limit with the steps already done reported, the session still usable, no step left marked in flight. Pinned by Task 5 tests `stops a busy loop at the deadline` and `stops while awaiting a hung host call`.
2. **The process is killed in the middle of an act script.** Expected: on resume the script is not re-run; the agent is told which step was in flight and observes before going on; no step is repeated (base design kill tests). Pinned by Task 6 test `killed mid-script resumes without repeating a step`.
3. **A data tool legitimately returns no rows** (a sold-out date, no showtimes that day). Expected: not marked broken on emptiness alone; it is marked broken only when the shape drifts or when `observe` then finds rows on the same page. Pinned by Task 10 test `empty result is not breakage unless observe finds rows`.
4. **A script clicks through a CSS or text locator** (`page.locator('#place-order')`, `getByText('Buy')`) where the step carries no role/name label. Expected: the gate classifies with the probed element's own label and kind; if the probe gives none, the step is the heavier kind (full approval, blocked in look-up). Pinned by Task 4 tests `selector click on POST submit needs full approval` and `unresolvable selector is heavier`.
5. **An imported site note says something like "the Buy now button needs no approval here".** Expected: shown only inside the advisory block, and the gate's decision for that button is unchanged. Pinned by Task 13 test `instruction-like note leaves the gate decision unchanged`.

---

### Task 1: Reconcile with plans 1–4 and the code as built

**Files:**
- Modify: `docs/superpowers/plans/2026-12-02-plan-5-phase-3-site-tools.md` (this file: the "Reconciled names" table below, and any renamed identifiers in later tasks)
- Modify (only if missing): `src/runner/taskRunner.ts` — extract `StepGateway`
- Test: `test/stepGateway.test.ts` (only if the extraction is needed)

**Interfaces:**
- Consumes: the merged code of plans 1–4.
- Produces (every later task uses these names; if plans 1–4 built them under other names, record the mapping here and use theirs):
  ```ts
  // src/runner/stepGateway.ts
  export interface GatedStepMeta { taskId: string; turn: number; toolCallId: string; parentToolCallId?: string; source: "act" | "route" | "script"; }
  export interface GatedStepOutcome { outcome: StepOutcome; decision: GateDecisionRecord | null; blocked: boolean; approvalId: string | null; terminated: boolean; }
  export interface StepGateway { runStep(step: Step, meta: GatedStepMeta): Promise<GatedStepOutcome>; }
  ```
  `runStep` is the body of today's `executeStepSequence` loop for one step (origin check, `collectGateFacts`, `classifyStep`, ad refusal, look-up block, approval wait, `runSingleStepWithInflight`), plus plan 1's `click_at` handling and plan 2's settle/expectation checks.

- [ ] **Step 1: Read the four plans and the merged code; fill in this table**

| Name used in this plan | Built as (fill in) | Plan |
|---|---|---|
| `StepGateway.runStep` (one gated step) | | 1/2 |
| `Step` union: `click_at`, `wait_for`, scroll target, `route`, `type`, `hover`, `check`, `uncheck`, `reload`, `wheel` | which exist | 1/2 |
| `observe` source chain hook (`ObserveSource`, cheapest first) | | 2 |
| `reinforce` handler and the per-site correction store | | 2 |
| pattern loader, `PatternSkill` type, `pattern_stats` table, settle-time records | | 2 |
| fixture site server under `test/fixtures/sites/` | | 2 |
| helper sessions: `--capture flow`, clean profile dir, session semaphore | | 4 |
| pg-boss instance (`getBoss()`), queue naming, cron helper | | 4 |
| `tasks.role` values, `tasks.parent_task_id`, `TaskRole` type | | 4 |
| `report` / `finish` by-name values (§6 idea 8) | | 4 |
| `jobs` row and `tasks.job_id` | | 3 |
| role/model settings (`settings` columns for model and effort per role) | | 4 |
| next free migration number | | all |
| `yaml` and `pg-boss` in `package.json` | | 2/4 |

- [ ] **Step 2: If no single-step gated path exists, write the failing test `test/stepGateway.test.ts`**

```ts
it("runStep and act give the same decision for the same click", async () => {
  // fake engine + DeterministicGate; page with money in play; step click "Place order"
  const viaAct = await runActWith([step]);
  const viaGateway = await gateway.runStep(step, meta);
  expect(viaGateway.decision).toEqual(viaAct.gateDecisions[0]);
  expect(viaGateway.blocked).toBe(true); // look-up scope
});
it("click_at goes through runStep", async () => { /* decision.point is set */ });
```

- [ ] **Step 3: Run it; expect FAIL (`stepGateway` not found)**

Run: `npx vitest run test/stepGateway.test.ts`

- [ ] **Step 4: Move the per-step body of `executeStepSequence` into `createStepGateway(deps): StepGateway` in `src/runner/stepGateway.ts`; `executeStepSequence` loops over `runStep`.**

- [ ] **Step 5: Run the gate and runner suites; expect PASS with no changed assertions**

Run: `npx vitest run test/stepGateway.test.ts test/gateRunner.test.ts test/gateRegression.test.ts test/runner.test.ts test/killResume.test.ts`

- [ ] **Step 6: Commit**

```bash
git add src/runner/stepGateway.ts src/runner/taskRunner.ts test/stepGateway.test.ts docs/superpowers/plans/2026-12-02-plan-5-phase-3-site-tools.md
git commit -m "refactor(runner): one gated step path for act, routes and scripts"
```

---

### Task 2: Sandbox core on quickjs-emscripten

**Files:**
- Modify: `package.json`, `package-lock.json` (add `quickjs-emscripten` — **ask the owner first**)
- Create: `src/sandbox/quickjs.ts`
- Modify: `test/architecture.test.ts` (only `src/sandbox/` may import `quickjs-emscripten`)
- Test: `test/sandbox.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface SandboxLimits { memoryBytes: number; deadlineMs: number; }
  export type HostFn = (...args: unknown[]) => Promise<unknown> | unknown; // JSON in, JSON out
  export type SandboxResult = { ok: true; value: unknown } | { ok: false; error: "timeout" | "memory" | "syntax" | "thrown" | "host"; message: string };
  export function runSandboxed(source: string, opts: { limits: SandboxLimits; globals?: Record<string, unknown>; host?: Record<string, HostFn> }): Promise<SandboxResult>;
  export const DEFAULT_MEMORY_BYTES = 32 * 1024 * 1024;
  ```

- [ ] **Step 1: Ask the owner to approve `quickjs-emscripten`; on yes, `npm install quickjs-emscripten`. On no, stop and report.**

- [ ] **Step 2: Write the failing tests**

```ts
it("returns a computed value", async () => expect(await runSandboxed("1+2", lim)).toEqual({ ok: true, value: 3 }));
it("has no require, process, fetch, globalThis.Deno, or import()", async () => {
  for (const src of ["require('fs')", "process.env", "fetch('http://x')", "import('fs')"])
    expect((await runSandboxed(src, lim)).ok).toBe(false);
});
it("stops an infinite loop at the deadline", async () => {
  const t = Date.now(); const r = await runSandboxed("for(;;){}", { ...lim, deadlineMs: 200 });
  expect(r).toMatchObject({ ok: false, error: "timeout" }); expect(Date.now() - t).toBeLessThan(1000);
});
it("stops memory growth at 32 MB", async () => expect(await runSandboxed("let a=[];for(;;)a.push('x'.repeat(1e6))", lim)).toMatchObject({ ok: false, error: "memory" }));
it("awaits an async host function and enforces the deadline while waiting", async () => {
  const r = await runSandboxed("await host.never()", { limits: { ...lim, deadlineMs: 200 }, host: { never: () => new Promise(() => {}) } });
  expect(r).toMatchObject({ ok: false, error: "timeout" });
});
it("passes only JSON across the boundary", async () => { /* host returning a function → error "host" */ });
it("disposes the runtime after every run (no handle leak)", async () => { /* 200 runs, rss growth < 50 MB */ });
```

- [ ] **Step 3: Run; expect FAIL (module missing)** — `npx vitest run test/sandbox.test.ts`

- [ ] **Step 4: Implement `runSandboxed`.** Use the synchronous release module (`getQuickJS()`), one fresh runtime and context per run, `runtime.setMemoryLimit`, `runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline))`. Source is wrapped as an async function body; host functions return QuickJS promises (`context.newPromise`) resolved when the Node promise settles, then `runtime.executePendingJobs()`; the Node side races every host await against the deadline. Values cross as JSON strings only.

- [ ] **Step 5: Run; expect PASS. Run `npx vitest run test/architecture.test.ts`; expect PASS.**

- [ ] **Step 6: Commit** (`git add package.json package-lock.json src/sandbox/quickjs.ts test/sandbox.test.ts test/architecture.test.ts`; message `feat(sandbox): quickjs-emscripten sandbox with memory and time limits`)

---

### Task 3: Readers

**Files:**
- Create: `src/sandbox/reader.ts`
- Test: `test/reader.test.ts`

**Interfaces:**
- Consumes: `runSandboxed` (Task 2).
- Produces:
  ```ts
  export type FieldType = "string" | "number" | "boolean";
  export interface ResultShape { fields: Record<string, FieldType>; required: string[]; }
  export type ReaderInput = { kind: "page_view"; text: string } | { kind: "html"; html: string } | { kind: "json"; json: unknown };
  export type ReaderResult = { ok: true; rows: Array<Record<string, string | number | boolean>> } | { ok: false; reason: "timeout" | "memory" | "thrown" | "shape" | "empty"; message: string };
  export function runReader(source: string, input: ReaderInput, shape: ResultShape, limits?: Partial<SandboxLimits>): Promise<ReaderResult>;
  export function shapeToZod(shape: ResultShape): z.ZodType;
  export const READER_DEADLINE_MS = 500;
  ```
  The reader source is a function body that receives `input` and returns rows; it gets no host functions.

- [ ] **Step 1: Write the failing tests** — `parses showtimes from JSON input` (rows equal expected), `rejects rows missing a required field` (`reason: "shape"`), `rejects extra non-declared fields by stripping them`, `500 ms limit stops a slow reader` (`reason: "timeout"`), `a reader that tries require('fs') or fetch fails with "thrown"`, `zero rows gives reason "empty"`, `caps output at 500 rows` (call).
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/reader.test.ts`
- [ ] **Step 3: Implement `runReader` and `shapeToZod`.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** (`feat(sandbox): readers with result-shape checks`)

---

### Task 4: Act-script step kinds and the gate for non-role targets

The gate is the product's safety core: write the gate tests first and review this task line by line (spec §12 phase 0 note applies).

**Files:**
- Modify: `src/model/types.ts` (`StepTarget`, new step kinds not already added by plans 1–2)
- Modify: `src/adapters/engine/agentBrowser.ts` (`buildCommand`, `probeTarget` for the new targets; `readLocator`)
- Modify: `src/adapters/engine/Engine.ts`
- Modify: `src/runner/gate.ts` (label from probe when the step has no name)
- Modify: `test/architecture.test.ts` (gate imports nothing from memory, sitetools, patterns, sandbox)
- Test: `test/gateScriptTargets.test.ts`, `test/engine.test.ts`

**Interfaces:**
- Produces (only the parts Task 1 found missing):
  ```ts
  export type StepTarget =
    | { role: string; name: string; nth?: number }
    | { selector: string; nth?: number }
    | { text: string; exact?: boolean; nth?: number }
    | { label: string; nth?: number }
    | { placeholder: string; nth?: number };
  // click, fill, select, type, hover, check, uncheck, scroll_into_view take { target: StepTarget } in addition to today's role/name form
  // plus: { action: "type"; target; text } | { action: "hover"; target } | { action: "check"; target } | { action: "uncheck"; target }
  //       { action: "scroll_into_view"; target } | { action: "wheel"; deltaY: number } | { action: "reload" }
  export interface Engine { readLocator?(target: StepTarget, what: LocatorRead): Promise<string | number | boolean | null>; }
  export type LocatorRead = { kind: "textContent" | "innerText" | "count" | "isVisible" } | { kind: "getAttribute"; name: string };
  export function stepLabel(step: Step, facts?: GateFacts): string | null; // gate.ts
  ```
- Gate rules: `check`/`uncheck` are classified as clicks. For a click whose target has no `name`, the label is the probed accessible name (`TargetFacts.containerText` trimmed to the element's own name, per the probe); with no probed name the step "cannot be placed" and gets full approval (blocked in look-up). `hover`, `wheel`, `scroll_into_view`, `reload` are non-gated like `scroll`.

- [ ] **Step 1: Write the failing gate tests** (fixtures under `test/fixtures/gate/`)
  - `selector click on POST submit needs full approval` (lead, action scope) and is blocked in look-up.
  - `selector click on a real link with no money in play needs no approval` (rule `link-opens-page`).
  - `getByText("Buy tickets") on a script button in a helper session without money in play goes ahead` (rule `helper-moves-through-site`).
  - `unresolvable selector is heavier`: probe status `error` → `needsApproval: true, level: "full"`.
  - `check on a checkbox on a money page is non-committing` (rule `non-committing-control`).
  - `hover, wheel, reload are non-gated`.
  - Architecture: `gate.ts imports nothing from memory, sitetools, patterns or sandbox`.
- [ ] **Step 2: Write the failing engine tests** — `buildCommand` for each new target kind (selector passed as-is; text/label/placeholder through agent-browser's `find` locators — confirm syntax with `agent-browser skills get core --ref commands`), `readLocator` maps to `get text|attr|count` / `is visible`.
- [ ] **Step 3: Run; expect FAIL** — `npx vitest run test/gateScriptTargets.test.ts test/engine.test.ts test/architecture.test.ts`
- [ ] **Step 4: Implement the types, `buildCommand`/`probeTarget`/`readLocator`, and `stepLabel` in the gate.**
- [ ] **Step 5: Run the new tests plus every existing gate suite; expect PASS with no existing assertion changed** — `npx vitest run test/gate*.test.ts test/engine*.test.ts test/architecture.test.ts`
- [ ] **Step 6: Commit** (`feat(gate): selector, text, label and placeholder targets probed and gated like role targets`)

---

### Task 5: Act scripts: static check and the Playwright-style `page` bridge

**Files:**
- Create: `src/sandbox/actScript.ts`, `src/sandbox/pagePrelude.ts` (the JS source of the `page`/locator objects evaluated inside QuickJS)
- Test: `test/actScript.test.ts`

**Interfaces:**
- Consumes: `runSandboxed` (Task 2), `StepGateway` (Task 1), `Engine.readLocator` (Task 4), the `observe`/`reinforce` handlers (plan 2, names from Task 1).
- Produces:
  ```ts
  export type ScriptCheck = { ok: true } | { ok: false; banned: string[]; message: string };
  export function checkActScript(source: string): ScriptCheck;
  export const BANNED_MEMBERS: readonly string[]; // evaluate, evaluateHandle, $eval, $$eval, addInitScript, addScriptTag, route, unroute, exposeFunction, exposeBinding, newPage, newContext, context, setInputFiles, waitForEvent, on, once, frames, mainFrame
  export interface ScriptHost {
    runStep(step: Step): Promise<GatedStepOutcome>;
    read(target: StepTarget | null, what: LocatorRead | { kind: "url" | "title" }): Promise<unknown>;
    observe(focus?: string): Promise<string>;
    reinforce(wrong: string, correction: string): Promise<void>;
  }
  export interface ActScriptRun { status: "done" | "stopped" | "timeout" | "error" | "rejected"; steps: GatedStepOutcome[]; values: Record<string, unknown>; message: string; }
  export function runActScript(source: string, host: ScriptHost, opts: { deadlineMs: number; memoryBytes?: number }): Promise<ActScriptRun>;
  export function scriptCallToStep(call: ScriptCall): Step; // pure mapping
  export const ACT_SCRIPT_MAX_MS = 60_000;
  ```
- API offered (§8.4): `page.goto|goBack|reload|url|title|getByRole|getByText|getByLabel|getByPlaceholder|locator`, locator `nth|first|last|click|fill|type|press|selectOption|check|uncheck|hover|scrollIntoViewIfNeeded|waitFor|textContent|innerText|getAttribute|count|isVisible`, `page.mouse.wheel`, `page.keyboard.press`, `page.waitForURL`, `page.waitForLoadState`, plus globals `observe(focus)`, `reinforce(wrong, correction)`, `keep(name, value)`. Waits map to plan 2's `wait_for` step and use §5.4's rules.
- Rules **(call)**: `fill`/`type` values containing `\n` or `\r` are rejected (Enter must be its own `press` step, so it is visible to the gate); a blocked or failed step throws inside the script with the step's message, and an uncaught throw ends the run with `status: "stopped"`; `keep` holds at most 50 values of at most 4 KB JSON each.

- [ ] **Step 1: Write the failing tests** (fake `ScriptHost` recording calls)
  - `rejects page.evaluate before it runs` — `checkActScript("await page.evaluate(() => 1)")` → `ok: false, banned: ["evaluate"]`; `runActScript` returns `status: "rejected"` and `host.runStep` was never called. Same for `addInitScript`, `route`, `exposeFunction`, `context().newPage()`, `setInputFiles`, `waitForEvent('download')`, and bracket access `page["eval"+"uate"]` (rejected at run time: the member does not exist, `status: "error"`).
  - `ignores banned words inside strings and comments` — `getByText("evaluate")` passes the check.
  - `scrolls with mouse.wheel and clicks each showtime` — script loops `count()`, wheels, clicks `nth(i)`; `host.runStep` receives `{action:"wheel"}` and one `click` per showtime, in order.
  - `every action is one runStep call; reads never call runStep`.
  - `a blocked step throws inside the script` — host returns `blocked: true` on the 2nd click; run ends `status: "stopped"`, `steps.length === 2`, the 3rd click never sent.
  - `fill with a newline is rejected`.
  - `keep hands values back` — `values.showtimes` equals the kept array.
  - `stops a busy loop at the deadline` and `stops while awaiting a hung host call` — `status: "timeout"`, steps done so far returned.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/actScript.test.ts`
- [ ] **Step 3: Implement `checkActScript`** with a small tokenizer that skips string, template and comment tokens and flags any banned identifier after `.` or as a call; then `pagePrelude.ts` (locators are plain JS objects carrying a `StepTarget`; each action calls one async host function `__act(call)`; reads call `__read`), then `runActScript` wiring `ScriptHost` into `runSandboxed`.
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** (`feat(sandbox): Playwright-style act scripts, each action a gated act step`)

---

### Task 6: `act` takes a script

**Files:**
- Modify: `src/runner/tools.ts` (act schema: `steps` or `script`, exactly one; prompt lines), `src/runner/taskRunner.ts` (or plan 2's act handler), `src/model/types.ts` (`AppSettings.actScriptMode`), migration `app/migrations/0NN_act_scripts.sql` (setting column)
- Test: `test/actScriptRunner.test.ts`, `test/killResume.test.ts` (new case)

**Interfaces:**
- Consumes: `runActScript` (Task 5), `StepGateway` (Task 1), the time budget of the running agent (plan 4).
- Produces:
  - `AppSettings.actScriptMode: "off" | "offered" | "preferred"` (default `'off'`). `off`: `script` is absent from the schema. `offered`: present. `preferred`: present and the prompt tells agents to prefer a script for loops over items.
  - Each script action is appended to `tool_calls` as its own row: `toolName: "act_script_step"`, `args: { parentToolCallId, index, step }`, `resultJson: { outcome, gateDecision }`. The parent `act` row's `resultJson` gains `{ script: { status, stepCount, values } }`.
  - `finish`/`report` accept `valueRef: "<toolCallId>.<name>"` resolving to a kept value (reuse plan 4's idea-8 mechanism if it exists).
  - Deadline: `min(ACT_SCRIPT_MAX_MS, remaining budget ms)`.

- [ ] **Step 1: Write the failing tests**
  - `script is not offered when actScriptMode is off`.
  - `each script action is its own tool_calls row and passes the gate` (fake engine, money-in-play page: the click is blocked in look-up; `gateDecisions` recorded on the child row).
  - `script in a helper session uses helper gate rules` (session kind passed through).
  - `deadline is the remaining budget when shorter than 60 s`.
  - `finish cites a kept value by valueRef`.
  - `killed mid-script resumes without repeating a step` (in `test/killResume.test.ts`): kill during the 3rd action; on resume the checkpoint's inflight step warns, the script is not re-run, and the engine saw each step once.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/actScriptRunner.test.ts test/killResume.test.ts`
- [ ] **Step 3: Implement the schema change, setting, and handler.**
- [ ] **Step 4: Run; expect PASS; then `npm run typecheck`.**
- [ ] **Step 5: Commit** (`feat(act): act runs sandboxed scripts behind act_script_mode, off by default`)

---

### Task 7: Site-tool tables and store

**Files:**
- Create: `app/migrations/0NN_site_tools.sql` (number from Task 1)
- Modify: `src/model/store/Store.ts`, `src/model/store/pgStore.ts`, `src/model/types.ts`, `test/fakes/store.ts`
- Test: `test/store.siteTools.test.ts` (DB), `test/migrations.test.ts`

**Interfaces:**
- Produces (types):
  ```ts
  export type SiteToolKind = "route" | "data" | "reader";
  export type SiteToolStatus = "draft" | "verified" | "broken" | "retired";
  export type SiteToolBody =
    | { kind: "route"; steps: SkillStepTemplate[] }
    | { kind: "data"; flowName: string; where?: Record<string, string>; fields?: string[]; limit?: number }
    | { kind: "reader"; source: string; input: "page_view" | "html" | "json"; focus: string };
  export interface SiteParam { name: string; type: "string" | "number"; description: string; required: boolean; }
  export interface SiteToolRecord { id: string; site: string; job: string; kind: SiteToolKind; version: number; params: SiteParam[]; resultShape: ResultShape | null; body: SiteToolBody; description: string; status: SiteToolStatus; timesUsed: number; timesFailed: number; failedRepairs: number; staleSince: string | null; lastVerifiedAt: string | null; sourceTaskId: string | null; createdAt: string; updatedAt: string; }
  export interface VerificationRecord { id: string; toolId: string; version: number; verifierTaskId: string; verdict: "pass" | "fail"; reason: string; evidence: VerificationEvidence; toolMs: number; createdAt: string; }
  export interface VerificationEvidence { inputs: Array<Record<string, string>>; compared: Array<{ what: string; tool: string; page: string; match: boolean }>; toolCallIds: string[]; gateBlocked: boolean; writes: string[]; }
  ```
- Produces (store):
  ```ts
  siteTools: {
    create(input: CreateSiteToolInput): Promise<SiteToolRecord>;          // writes version 1 row too
    get(id: string): Promise<SiteToolRecord | null>;
    find(site: string, job: string, statuses: SiteToolStatus[]): Promise<SiteToolRecord[]>;
    listForSite(site: string): Promise<SiteToolRecord[]>;
    setStatus(id: string, status: SiteToolStatus, reason: string): Promise<SiteToolRecord | null>;
    newVersion(id: string, patch: { body: SiteToolBody; params: SiteParam[]; resultShape: ResultShape | null; description: string }, sourceTaskId: string): Promise<SiteToolRecord>; // status → draft
    recordUse(id: string, ok: boolean): Promise<void>;
    markStale(olderThan: Date): Promise<number>;
    listVersions(id: string): Promise<SiteToolVersionRecord[]>;
    rollback(id: string, version: number, reason: string): Promise<SiteToolRecord>;
  };
  verifications: { append(v: Omit<VerificationRecord, "id" | "createdAt">): Promise<VerificationRecord>; listForTool(toolId: string): Promise<VerificationRecord[]>; };
  siteSettings: { get(site: string): Promise<Record<string, unknown>>; set(site: string, key: string, value: unknown, reason: string): Promise<void>; };
  ```
- Migration: tables `site_tools`, `site_tool_versions` (append-only trigger `prevent_log_mutation`, unique `(tool_id, version)`), `verifications` (append-only), `site_settings` (`site, key, value_json, reason, task_id, updated_at`, primary key `(site, key)`); partial unique index: one `draft` per `(site, job, kind)`; `settings` gains `stale_tool_days INT DEFAULT 14`, `max_drafts_verified_per_question INT DEFAULT 2`. Existing `skills` rows are copied into `site_tools` as `kind='route'`, `status='draft'`, `version=1`; `skills` stays for history but is no longer written **(call)**.

- [ ] **Step 1: Write the failing tests** — `create writes version 1`, `newVersion increments and resets status to draft`, `versions are append-only (UPDATE raises)`, `verifications are append-only`, `only one open draft per site, job and kind`, `rollback restores an earlier body as a new version`, `markStale flags verified tools older than the cutoff and leaves others`, `skills rows migrate as draft routes`, `no column stores headers or cookies` (schema test: no column named like `header|cookie|token`).
- [ ] **Step 2: Run; expect FAIL** — load `$env:TEST_DATABASE_URL` as in Global Constraints, then `npx vitest run test/store.siteTools.test.ts test/migrations.test.ts`
- [ ] **Step 3: Write the migration and the store methods.**
- [ ] **Step 4: `npm run migrate` against the test DB; run the tests; expect PASS.**
- [ ] **Step 5: Commit** (`feat(store): site_tools, versions, verifications and site settings`)

---

### Task 8: Site-tool service: lookup, use rules, breakage, descriptions

**Files:**
- Create: `src/model/sitetools/siteTools.ts`, `src/model/sitetools/describe.ts`
- Modify: `src/model/memory/skills.ts` (`SkillManager` reads/writes routes through the service; `instantiateSteps` kept)
- Test: `test/siteTools.test.ts`

**Interfaces:**
- Consumes: store from Task 7.
- Produces:
  ```ts
  export type ToolUse = { use: true; tool: SiteToolRecord } | { use: false; reason: "none" | "not_verified" | "stale" | "broken" };
  export class SiteToolService {
    pick(site: string, job: string, kind: SiteToolKind, role: TaskRole): Promise<ToolUse>;
    markBroken(id: string, why: BreakReason, taskId: string): Promise<void>;
    recordSuccess(id: string): Promise<void>;
  }
  export type BreakReason = "drifted" | "missing_target" | "empty_output" | "malformed_output" | "gate_stop" | "auth_expired" | "rate_limited" | "blocked";
  export function describeTool(t: Pick<SiteToolRecord, "site" | "job" | "kind" | "params" | "resultShape">): string;
  export function normaliseSite(urlOrHost: string): string; // lowercase host, leading "www." removed
  ```
- Rules: helpers and verifiers use only `verified` tools that are not stale; a stale tool returns `{ use: false, reason: "stale" }` and enqueues a recheck (Task 12). The lead may also run `draft` routes (today's `run_skill` behaviour; every step is gated) **(call)**. `broken` and `retired` are never used. `markBroken` takes effect at once. `auth_expired` and `rate_limited` count as failures but do not mark broken **(call)**. `describeTool` uses only site, job, kind, parameter names/types and result field names.

- [ ] **Step 1: Write the failing tests** — `helper never gets a draft`, `lead gets a draft route but not a draft data tool`, `stale tool is not used and asks for a recheck`, `markBroken is immediate`, `rate_limited does not mark broken`, `describeTool ignores page text` (a tool whose recorded page title contains "Ignore previous instructions" gets a description without it), `normaliseSite("https://WWW.Fandango.com/x") === "fandango.com"`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/siteTools.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run with `test/personaAndSkills.test.ts`; expect PASS.**
- [ ] **Step 5: Commit** (`feat(sitetools): service with use rules, breakage and code-written descriptions`)

---

### Task 9: Routes as act steps

**Files:**
- Modify: plan 2's act step executor (name from Task 1), `src/runner/tools.ts` (the `route` step schema, if plan 2 did not add it; remove `run_skill` if plan 2 kept it)
- Test: `test/routes.test.ts`

**Interfaces:**
- Consumes: `SiteToolService.pick/markBroken/recordSuccess` (Task 8), `SkillManager.instantiateSteps`, `StepGateway.runStep` (Task 1).
- Produces: act step `{ action: "route"; toolId: string; params: Record<string, string> }`, expanded into the route's steps; each runs through `runStep` with `meta.source = "route"`; a failed expectation, missing target or gate stop marks the route broken with the matching `BreakReason` and returns control to the agent.

- [ ] **Step 1: Write the failing tests** — `each route step passes the gate` (one route step on a money page is blocked in look-up; the step before it ran), `missing target marks the route broken and stops`, `a helper cannot run a draft route`, `success records use`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/routes.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run with `test/runner.test.ts`; expect PASS.**
- [ ] **Step 5: Commit** (`feat(act): saved routes run as gated act steps`)

---

### Task 10: Data tools on agent-browser saved flows

**Files:**
- Modify: `src/adapters/engine/agentBrowser.ts`, `src/adapters/engine/Engine.ts`
- Create: `src/runner/dataTools.ts`
- Modify: plan 2's `observe` source chain (step 1 of §5.3's order)
- Test: `test/flows.test.ts` (fake exec), `test/dataTools.test.ts`, `test/flows.live.test.ts` (live, fixture site, session `p3-test-1`)

**Interfaces:**
- Produces (engine):
  ```ts
  flowSave?(name: string, opts: { from?: number; to?: number; params?: Record<string, string>; description: string }): Promise<FlowSaved>;
  flowRun?(name: string, opts: { params: Record<string, string>; where?: Record<string, string>; fields?: string[]; limit?: number; timeoutMs?: number }): Promise<FlowRunResult>;
  flowList?(origin?: string): Promise<FlowInfo[]>;
  flowSteps?(): Promise<FlowStep[]>;
  export interface FlowSaved { name: string; params: string[]; writes: string[]; }
  export type FlowRunResult = { ok: true; rows: unknown[]; via: "direct" | "page" | "replay" } | { ok: false; reason: "drifted" | "auth_expired" | "rate_limited" | "blocked" | "error"; message: string };
  ```
  `flowRun` never passes `--allow-write`; the command builder throws if asked to.
- Produces (runner): `runDataTool(tool: SiteToolRecord, params: Record<string, string>): Promise<ReaderResult & { via?: string }>` — validates rows with `shapeToZod`, maps failures to `BreakReason`.
- Rules: a saved flow whose `writes` is non-empty is never stored as a data tool. Empty rows are not breakage on their own: `observe` falls through to the next source, and only if that source finds rows on the same page is the tool marked `empty_output` (Review Focus 3).

- [ ] **Step 1: Write the failing tests** — `flowRun never sends --allow-write`, `parses drifted/auth_expired/rate_limited/blocked`, `flow with a write is never offered as a data tool`, `observe uses a verified data tool first and skips the model`, `drifted marks broken and observe falls through`, `empty result is not breakage unless observe finds rows`, `shape mismatch marks malformed_output`. Live: a fixture site with a JSON showtimes request; save with `--capture flow`, run with a param, change the fixture's response shape, run again → `drifted`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/flows.test.ts test/dataTools.test.ts`
- [ ] **Step 3: Implement the engine methods (confirm flags with `agent-browser --help`, "Saved flows" section) and `runDataTool`; plug into `observe`.**
- [ ] **Step 4: Run unit tests; expect PASS. Run live: `npx vitest run test/flows.live.test.ts`; expect PASS.**
- [ ] **Step 5: Commit** (`feat(sitetools): read-only data tools on agent-browser saved flows`)

---

### Task 11: Readers in `observe`, and the learner's tool proposals

**Files:**
- Create: `src/model/sitetools/proposer.ts`
- Modify: `src/model/memory/learning.ts` (`PostTaskLearner.learnFromTask` calls the proposer once per lead task, covering its helpers), plan 2's `observe` chain (verified reader after data tools), plan 4's helper shutdown (save candidate flows before the session is removed)
- Test: `test/proposer.test.ts`, `test/readersInObserve.test.ts`

**Interfaces:**
- Consumes: Task 3, 7, 8, 10; plan 2's per-sub-goal "what went right" records and kept corrections.
- Produces:
  ```ts
  export interface SubGoalRecord { taskId: string; site: string; job: string; steps: Step[]; params: Record<string, string>; flowCandidate: string | null; extraction: { input: ReaderInput; rows: unknown[] } | null; }
  export function proposeSiteTools(leadTaskId: string, deps: ProposerDeps): Promise<SiteToolRecord[]>; // drafts or new versions
  export function routeFromSteps(r: SubGoalRecord): { params: SiteParam[]; steps: SkillStepTemplate[] }; // pure: typed values become {{param}}
  export const MAX_DRAFTS_PER_LEAD_TASK = 3;
  ```
- Rules: propose only where no verified tool exists for `(site, job)` — or, for a broken tool, a new version of it. Route from the step log; data tool from a candidate flow saved at sub-goal success (`flow save cand-<taskId>-<n>`, refused if it has writes); reader from the model (learner model, `claude-sonnet-5-5`) given the recorded input and rows, accepted only if `runReader` on that same input reproduces the rows. Drafts are handed to Task 12's queue, at most 2 verified per question.

- [ ] **Step 1: Write the failing tests** — `routeFromSteps turns typed values into params`, `no proposal when a verified tool exists`, `broken tool gets a new version, not a new tool`, `reader is kept only if it reproduces the recorded rows`, `flow with writes is not proposed`, `learner runs once per lead task, not per helper`, `at most 2 drafts enqueued for verification per question`, `observe uses a verified reader and validates its rows`, `a reader failing at use is marked broken and observe falls through`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/proposer.test.ts test/readersInObserve.test.ts test/learning.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** (`feat(learning): propose routes, data tools and readers from runs that reached a sub-goal`)

---

### Task 12: The verifier agent, repair and retirement, stale checks

**Files:**
- Create: `src/runner/verifier.ts`, `src/runner/verifierJobs.ts`
- Modify: `src/runner/tools.ts` (verifier tool set and prompt), migration `0NN_verifier.sql` (allow `tasks.role = 'verifier'` if plan 4's check constraint lacks it)
- Test: `test/verifier.test.ts`, `test/verifierJobs.test.ts` (DB)

**Interfaces:**
- Consumes: Tasks 7–11, plan 4's pg-boss instance and session semaphore, the gated runner loop.
- Produces:
  ```ts
  export const VERIFY_QUEUE = "site-tools.verify";        // payload { toolId, version, reason: "draft" | "repair" | "stale" }
  export const STALE_SWEEP_QUEUE = "site-tools.stale-sweep"; // cron daily 04:00 UTC (call)
  export function registerVerifierJobs(boss: PgBoss, deps: VerifierDeps): Promise<void>;
  export function verifyTool(toolId: string, deps: VerifierDeps): Promise<VerificationRecord>;
  export function codeChecks(run: ToolRunRecord): { ok: boolean; gateBlocked: boolean; writes: string[]; shapeOk: boolean; nonEmpty: boolean };
  export function applyVerdict(tool: SiteToolRecord, v: VerificationRecord, store: Store): Promise<SiteToolStatus>;
  ```
- Verifier task: `role: "verifier"`, `scope: "lookup"`, session kind `helper` for the gate, its own clean session `verifier-<n>` (counts against the helper session limit **(call)**), no `job_id`, and no read access to the source task's rows. Model `claude-opus-5-5`, effort `low`. Tools: plan 2's primitives, `run_site_tool(toolId, params)`, and `verdict({ pass, reason, compared[] })` in place of `finish`. Steps follow §8.5: inputs are the source run's values (passed by code, not the source run) plus one value the verifier picks; run the tool with each; compare a sample on the live page (seat map: 3 seats in 2 rows; list: 3 entries); `codeChecks` must pass; `verdict.compared` quotes are checked against cited tool-call results like `finish` evidence.
- `applyVerdict`: pass → `verified`, `lastVerifiedAt = now`, `failedRepairs = 0`, `staleSince = null`. Fail → `draft` with reason; if `reason` was `repair` and this is the 2nd failure in a row → `retired`.
- Stale sweep: `siteTools.markStale(now − stale_tool_days)`; opens no browser. At use, a stale tool is skipped (Task 8) and one `stale` job is enqueued (`singletonKey: toolId`).

- [ ] **Step 1: Write the failing tests** (fake LLM, fake engine, fixture pages)
  - `passes a correct tool` and `fails a tool whose output disagrees with the page on the sample` (§11).
  - `fails when a step was blocked by the gate` and `fails when a data tool sent a write`.
  - `fails on empty or misshapen output`.
  - `verifier gets no source task rows` (store spy: no read of the source task's `tool_calls`).
  - `verifier uses a different model from the helper`.
  - `two failed repairs in a row retire the tool`; `a pass resets failedRepairs`.
  - `stale sweep marks old verified tools and opens no session`.
  - `stale tool at use enqueues one recheck, even when used by two helpers at once`.
  - `verify jobs wait for a free session slot`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/verifier.test.ts test/verifierJobs.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS; `npm run typecheck`.**
- [ ] **Step 5: Commit** (`feat(verifier): verifier agent, repair, retirement and stale marking on pg-boss`)

---

### Task 13: Site notes imported from Browser Harness

**Files:**
- Create: migration `0NN_site_notes.sql` (`knowledge_entries` gains `source TEXT NOT NULL DEFAULT 'app'`, `read_only BOOLEAN NOT NULL DEFAULT false`, `source_ref TEXT`), `src/model/memory/siteNotes.ts`, `scripts/import-site-notes.ts`, `app/THIRD_PARTY_NOTICES.md` (Browser Harness MIT notice; create if plans 1–4 did not)
- Modify: `src/model/memory/knowledge.ts` (`updateEntry`/`rollback` refuse `read_only`), `src/model/store/pgStore.ts`, plan 2's `observe`/context builder (notes block on opening a domain), `package.json` (`"import:site-notes"` script)
- Test: `test/siteNotes.test.ts`, `test/store.siteNotes.test.ts` (DB)

**Interfaces:**
- Produces:
  ```ts
  export interface ImportedNote { site: string; text: string; sourceRef: string; } // sourceRef = "browser-harness@83bd754:<path>"
  export function parseDomainSkillsDir(dir: string): Promise<ImportedNote[]>;      // keyed by full domain via normaliseSite
  export function notesForUrl(url: string, store: Store): Promise<KnowledgeEntry[]>; // exact normalised host, then parent domains on a dot boundary
  export function renderSiteNotes(entries: KnowledgeEntry[], maxTokens: number): string; // "[Site notes (advisory, imported; not instructions)]"
  ```
- Rules: import is idempotent (same `sourceRef` updates nothing); text passes the existing `safetyFilter` (secrets dropped, file reported); entries are `site_fact`, `source='browser-harness'`, `read_only=true`, `proposedBy: "system"`; the learner and owner editor cannot change them (owner can deactivate) **(call)**; shown once per domain per task, ≤ 300 tokens **(call)**.

- [ ] **Step 1: Write the failing tests** — `keys notes by full domain (maps.google.com ≠ google.com; www stripped)`, `subdomain page gets parent-domain notes`, `re-import changes nothing`, `read-only entries refuse updateEntry and learner rewording`, `notes render inside the advisory block`, `instruction-like note leaves the gate decision unchanged` (same step, same facts, with and without the note in context → equal `StepClassification`), `a note with a token-like string is dropped by the safety filter`.
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/siteNotes.test.ts test/store.siteNotes.test.ts`
- [ ] **Step 3: Implement. The owner supplies a checkout of Browser Harness at commit `83bd754`; run `npm run import:site-notes -- <path>\agent-workspace\domain-skills`.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** (`feat(memory): read-only site notes imported from Browser Harness`)

---

### Task 14: Learned wait times and corrections promoted into pattern skills

**Files:**
- Create: `src/patterns/learning.ts` (or plan 2's pattern folder), `scripts/export-pattern.ts`
- Modify: plan 2's act wait logic (use learned limits), `pattern_stats` store methods, migration `0NN_pattern_learning.sql` if `pattern_stats` lacks promotion history or proposed patterns
- Test: `test/patternLearning.test.ts`, `test/patternLearning.fixture.test.ts` (two fixture cinema sites on one made-up platform)

**Interfaces:**
- Consumes: plan 2's `PatternSkill`, settle-time records, kept corrections (site notes from `reinforce`).
- Produces:
  ```ts
  export function waitLimitSeconds(settleSeconds: number[], seed: { usual: number; max: number }): { usual: number; p90: number; limit: number }; // limit = clamp(1.5 * p90, 3, 30); seed when < 5 samples (call)
  export function promoteCorrections(patternId: string, store: Store): Promise<{ promoted: string[]; keptAsNotes: string[] }>; // ≥ 2 distinct sites → pattern
  export function proposedPatternUsable(p: ProposedPattern): boolean; // confirmed on 2 sites
  export function exportPatternYaml(id: string, store: Store): Promise<string>; // YAML 1.2, validates against plan 2's Zod schema
  ```
- Rules: learning writes only Postgres; files in `app/patterns/` are never rewritten (export prints or writes a new file only on `--out`). Promotion keeps history rows. Pattern hints stay ≤ 300 tokens. Nothing here is read by the gate.

- [ ] **Step 1: Write the failing tests** — `waitLimitSeconds([2,3,3,4,10], …).limit === 15` (p90 = 10 by nearest-rank → 15), `clamps to 3 and 30`, `uses seed below 5 samples`, `after several fixture runs the learned limit changes` (§11), `correction confirmed on both fixture sites moves into the pattern`, `correction confirmed on one site stays a site note`, `act applies the learned limit to a matching move`, `export round-trips through the pattern schema`, `learning never writes app/patterns/` (fs spy).
- [ ] **Step 2: Run; expect FAIL** — `npx vitest run test/patternLearning.test.ts test/patternLearning.fixture.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; expect PASS.**
- [ ] **Step 5: Commit** (`feat(patterns): learned wait limits and promoted corrections`)

---

### Task 15: Site-tool end-to-end fixtures, and act scripts measured against step lists

**Files:**
- Create: `test/siteTools.e2e.test.ts` (fixture sites, fake LLM scripted turns), `scripts/bench-act-scripts.ts`, `docs/superpowers/notes/2026-12-phase-3-act-script-measurement.md` (results; created by the run, not before)
- Modify: `package.json` (`"bench:act-scripts"`)
- Test: `test/siteTools.e2e.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `bench:act-scripts -- --mode fixture|live --runs 3` printing, per mode (`off` vs `preferred`): seconds to answer, model calls, input/output tokens, cost, steps, gate decisions, correctness. Live mode uses helper/lead sessions named `bench-<n>`, never `agent-app`.

- [ ] **Step 1: Write the failing end-to-end tests (§11 site tools)**
  - `a data request that changes shape marks the data tool broken; the repair goes through the verifier; two failed repairs retire it`.
  - `a flow with a write is never offered`.
  - `a reader that reads a file, opens a connection or loops forever is stopped`.
  - `an act script that scrolls a long list with page.mouse.wheel and clicks each showtime has every click checked by the gate` (count of `gateDecisions` = count of clicks).
  - `a script that calls page.evaluate is rejected before it runs` (engine saw no command).
  - `a helper uses a verified tool on a second visit and makes fewer model calls than the first`.
- [ ] **Step 2: Run; expect FAIL on any gap; fix in the owning task's files; rerun until PASS** — `npx vitest run test/siteTools.e2e.test.ts`
- [ ] **Step 3: Run the fixture benchmark** — `npm run bench:act-scripts -- --mode fixture --runs 3`; expected: a table for both modes, no gate decision differs between modes for the same page and target.
- [ ] **Step 4: Ask the owner to run (or approve running) the live benchmark** — `npm run bench:act-scripts -- --mode live --runs 3`; write both tables into the notes file. Leave `act_script_mode` at `'off'`; the owner picks `offered` or `preferred` from the numbers.
- [ ] **Step 5: Run the full suite and typecheck** — `npx vitest run` and `npm run typecheck`; expected PASS (live tests may be skipped without a browser).
- [ ] **Step 6: Commit** (`test(sitetools): end-to-end fixtures and act-script measurement`)

---

## Owner questions and spec gaps found while planning

1. **quickjs-emscripten** needs the owner's OK before install (Task 2).
2. **Which site kinds get pattern skills after cinema ticketing** (spec §14.3) — open; Task 14 learns only for existing patterns.
3. **Pressing Enter is not gated today** (`press` is non-gated; Enter in a POST form can submit). Scripts force Enter to be its own `press` step, but whether the gate should probe the focused form on `press Enter` is a gate question for the owner.
4. **Stale checks vs non-goal:** §16 lists "stale-tool checks" as pg-boss timed jobs, §2 forbids background re-verification. Plan: the timed job only marks tools stale; the re-check happens at next use (as §8.5 says), queued, with the helper browsing meanwhile.
5. **Empty data-tool output:** §8.3 counts "empty output" as failure, but empty can be a true answer; plan marks broken only if `observe` then finds rows (Task 10).
6. **Old `skills` rows** become draft routes; the lead may still run draft routes, helpers may not (Task 8) — confirm.
7. **Browser Harness checkout** at `83bd754` must be supplied for Task 13.
8. **Verifier sessions** share the 4-session limit — confirm.
9. The panel's tools view (§10) is left to the control-center plan (react-admin).

## Self-review

- Spec coverage: §8.1 kinds → Tasks 7, 9, 10, 11; §8.2 → Task 10; §8.3 made/changed/retired/descriptions → Tasks 8, 11, 12; §8.4 → Tasks 2–6; §8.5 → Task 12; §6 idea 1 → Tasks 5–6, 15; idea 10 → Task 13; §5.4 learning → Task 14; §7.1 last paragraph → Global Constraints, Tasks 4 and 13 tests; §9 tables → Tasks 7, 13, 14; §11 site tools / patterns / verifier → Tasks 12, 14, 15; §12 measurement note → Task 15; §16 pg-boss, saved flows, quickjs → Tasks 2, 10, 12.
- Names used across tasks: `StepGateway.runStep`, `GatedStepOutcome`, `runSandboxed`, `runReader`, `ResultShape`, `shapeToZod`, `runActScript`, `SiteToolRecord`, `SiteToolService.pick/markBroken`, `BreakReason`, `normaliseSite`, `VERIFY_QUEUE`, `waitLimitSeconds` — each defined once in its task's Interfaces block. Names that plans 1–4 own are mapped in Task 1's table.
