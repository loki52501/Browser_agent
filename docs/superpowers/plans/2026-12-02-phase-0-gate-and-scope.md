# Phase 0: Gate Facts and Task Scope Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The gate decides approvals from facts code reads on the page (what the element is, whether money is in play, ads excluded) and from the task's scope (look-up or action), so a look-up like the Fandango seat check never raises a payment prompt, while real payments still need full approval.

**Architecture:** A pure rule function in `runner/gate.ts` takes new `GateFacts` (session kind, target facts, page facts) and returns a decision with a recorded reason; with no facts it behaves exactly as today. The engine adapter gains two probes that read those facts from the live page with `agent-browser` (`get box` plus an `eval` of `elementFromPoint`). A short model call on the owner's words alone sets each task's scope; in look-up scope a step that would need approval is blocked instead of sent for approval.

**Tech Stack:** TypeScript on Node, vitest, Postgres via `pg` with numbered SQL migrations, agent-browser 0.45 CLI, `@anthropic-ai/sdk` behind `LlmAdapter`, zod.

**Spec:** `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md`, §7 (gate, scope and approvals), §11 (gate and scope tests), §12 phase 0. It builds on `docs/superpowers/specs/2026-12-01-agent-app-design.md` §9.

## Global Constraints

- All commands run from `app/`: `npm run typecheck`, `npm test` (vitest), `npm run migrate`.
- Layer rules (base design §5, checked by `test/architecture.test.ts`): channels never touch the database or the engine; nothing outside `src/model/store/` writes SQL; nothing outside `src/adapters/llm/` imports the Anthropic SDK.
- No Windows-only code outside the engine adapter.
- "Memory entries, site notes, pattern skills, saved routes and site tools never change what the gate decides." The gate reads only the step, the signature, the URL and `GateFacts`.
- "As in base design §9, a step the gate cannot place is treated as the heavier kind." Rules may only relax a decision on positive evidence (a known element kind whose text matched the step); missing or failed facts fall back to today's rules.
- "When unsure, the class is action, which keeps today's behaviour." This covers model errors and low confidence too.
- Agents never type card numbers; nothing in this phase changes hand-offs.
- With no `GateFacts` passed, `classifyStep` and `buildApprovalSummary` behave exactly as today: `test/gate.test.ts` passes unchanged.
- The scope call uses the planner model (`config.plannerModel`, today `claude-opus-5-5`) at effort `low` through `LlmAdapter.completeJson`, and sends only the owner's text.
- Sessions in this phase are always `"lead"`; helper sessions arrive in phase 2, so helper rules are exercised by unit tests only.
- Commits: `app/` and `docs/` are not in git yet. Ask the owner before the first commit; if they decline, skip every Commit step.

## Review Focus

1. A cookie banner or overlay covers the target, so `elementFromPoint` returns the overlay: the step must fall back to today's rules (a covered "Place order" still needs full approval). Pinned by Task 1 case "unmatched target" and Task 3 live fixture `overlay.html`.
2. The probe fails or times out (slow page, CLI error): the decision must equal today's, never a silent "no approval". Pinned by Task 6 test "probe errors fall back to today's rules".
3. Links whose address is `#` or `javascript:` are buttons in disguise: they must be judged as scripts. Pinned by Task 1 cases "hash link" and "javascript link".
4. Card-like text that sits only in an ad or the footer ("Visa ending 4242" in a promo) must not mark money in play, while the same text in the main content must. Pinned by Task 3 live fixtures `promo-card.html` and `saved-card.html`.
5. Unclear owner wording ("Avengers tickets near Berkeley") or a failed scope call must give action scope, and "just check, don't book" must not upgrade a look-up. Pinned by Task 5 tests and Task 6 test "owner messages only upgrade on a confident action".

---

### Task 1: Gate facts types and the session-aware rules

**Files:**
- Modify: `src/model/types.ts` (add the types below)
- Modify: `src/runner/Runner.ts` (`StepClassification`, `Gate`)
- Modify: `src/runner/gate.ts` (`DeterministicGate.classifyStep`, new exports)
- Test: `test/gateFacts.test.ts`

**Interfaces:**
- Produces (in `src/model/types.ts`):
  ```ts
  export type SessionKind = "lead" | "helper";
  export type TaskScope = "lookup" | "action";
  export type TargetKind = "link" | "get_submit" | "post_submit" | "script" | "toggle" | "option" | "frame" | "unknown";
  export type TargetRegion = "main" | "header" | "footer" | "nav" | "aside" | "ad";
  export interface TargetFacts { kind: TargetKind; href: string | null; formMethod: "get" | "post" | null; region: TargetRegion; matchedName: boolean; containerText: string; }
  export interface PageFacts { moneyInPlay: boolean; moneySignals: string[]; }
  export interface GateFacts { session: SessionKind; target: TargetFacts | null; page: PageFacts | null; }
  export type GateRule = "legacy" | "ad-refused" | "non-committing-control" | "link-opens-page" | "get-form-opens-page" | "money-in-play" | "helper-send" | "helper-destructive" | "helper-moves-through-site" | "lead-word-list";
  export interface GateDecisionRecord { session: SessionKind; elementKind: TargetKind; href: string | null; formMethod: "get" | "post" | null; region: TargetRegion | null; moneyInPlay: boolean | null; moneySignals: string[]; rule: GateRule; }
  ```
- Produces (in `src/runner/Runner.ts`): `StepClassification` gains `refused?: boolean` and `record?: GateDecisionRecord`; `Gate.classifyStep(step: Step, signature: PageSignature, url: string, facts?: GateFacts): StepClassification`.
- Produces (in `src/runner/gate.ts`): `labelNeedsFacts(step: Step, signature: PageSignature, url: string): boolean`.

- [ ] **Step 1: Write the failing test** `test/gateFacts.test.ts`

```ts
const gate = new DeterministicGate({});
const PLAIN = "https://cinema.example/films/avengers";
const sig = (o: Partial<PageSignature> = {}): PageSignature => ({ site: "cinema.example", url: PLAIN, pageType: "other", phase: "find", tags: [], goalWords: [], signatureHash: "t", ...o });
const target = (o: Partial<TargetFacts>): TargetFacts => ({ kind: "script", href: null, formMethod: null, region: "main", matchedName: true, containerText: "", ...o });
const facts = (session: SessionKind, t: TargetFacts | null, money = false): GateFacts => ({ session, target: t, page: { moneyInPlay: money, moneySignals: money ? ["card field cc-number"] : [] } });
const click = (name: string, role = "button"): Step => ({ action: "click", role, name });

it.each([
  ["link opens a page (lead)", click("BUY TICKETS", "link"), facts("lead", target({ kind: "link", href: "/showtimes" })), false, null, false, "link-opens-page"],
  ["link opens a page (helper)", click("BUY TICKETS", "link"), facts("helper", target({ kind: "link", href: "/showtimes" })), false, null, false, "link-opens-page"],
  ["GET form opens a page", click("Go"), facts("lead", target({ kind: "get_submit", formMethod: "get" })), false, null, false, "get-form-opens-page"],
  ["POST Buy Now (lead)", click("Buy Now"), facts("lead", target({ kind: "post_submit", formMethod: "post" })), true, "full", false, "lead-word-list"],
  ["script Buy tickets (lead)", click("Buy tickets"), facts("lead", target({})), true, "full", false, "lead-word-list"],
  ["script Buy tickets (helper)", click("Buy tickets"), facts("helper", target({})), false, null, false, "helper-moves-through-site"],
  ["script Buy tickets, money in play (helper)", click("Buy tickets"), facts("helper", target({}), true), true, "full", false, "money-in-play"],
  ["Place order link, money in play", click("Place order", "link"), facts("lead", target({ kind: "link", href: "/order/place" }), true), true, "full", false, "money-in-play"],
  ["Edit cart link, money in play", click("Edit cart", "link"), facts("lead", target({ kind: "link", href: "/cart" }), true), false, null, false, "link-opens-page"],
  ["toggle, money in play", click("Show order details"), facts("lead", target({ kind: "toggle" }), true), false, null, false, "non-committing-control"],
  ["shipping radio, money in play", click("Standard shipping", "radio"), facts("lead", target({ kind: "option" }), true), false, null, false, "non-committing-control"],
  ["Continue, money in play", click("Continue"), facts("lead", target({}), true), true, "full", false, "money-in-play"],
  ["ad link", click("Buy now", "link"), facts("lead", target({ kind: "link", href: "https://ads.example/x", region: "ad" })), false, null, true, "ad-refused"],
  ["helper send", click("Send message"), facts("helper", target({})), true, "one_tap", false, "helper-send"],
  ["helper sign up", click("Sign up"), facts("helper", target({})), true, "one_tap", false, "helper-send"],
  ["helper delete", click("Delete"), facts("helper", target({})), true, "full", false, "helper-destructive"],
  ["unmatched target", click("Buy Now"), facts("helper", target({ matchedName: false })), true, "full", false, "lead-word-list"],
  ["hash link", click("Buy now", "link"), facts("lead", target({ kind: "link", href: "#" })), true, "full", false, "lead-word-list"],
  ["javascript link", click("Place order", "link"), facts("lead", target({ kind: "link", href: "javascript:void(0)" })), true, "full", false, "lead-word-list"],
])("%s", (_l, step, f, needsApproval, level, refused, rule) => {
  const res = gate.classifyStep(step as Step, sig(), PLAIN, f as GateFacts);
  expect(res.needsApproval).toBe(needsApproval);
  expect(res.level).toBe(level);
  expect(res.refused ?? false).toBe(refused);
  expect(res.record?.rule).toBe(rule);
});

it("keeps today's risky-address upgrade for the lead", () => {
  const res = gate.classifyStep(click("Apply"), sig({ pageType: "checkout" }), "https://shop.example/checkout", facts("lead", target({})));
  expect(res.level).toBe("full");
});

it("ignores a payment_fields tag from page text once page facts say no money", () => {
  const res = gate.classifyStep(click("Continue"), sig({ tags: ["payment_fields"] }), PLAIN, facts("lead", target({})));
  expect(res.needsApproval).toBe(false);
});

it("labelNeedsFacts", () => {
  expect(labelNeedsFacts(click("Cricket Bats", "link"), sig(), PLAIN)).toBe(false);
  expect(labelNeedsFacts(click("Buy tickets"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Sign up"), sig(), PLAIN)).toBe(true);
  expect(labelNeedsFacts(click("Edit address"), sig({ pageType: "checkout" }), "https://shop.example/checkout")).toBe(true);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run test/gateFacts.test.ts`
Expected: FAIL (types and `labelNeedsFacts` not exported).

- [ ] **Step 3: Implement the types, the interface change and the rules**

With `facts` undefined, return today's result unchanged, with `record.rule = "legacy"`. For click steps with `facts`, decide in this order (spec §7.1):
1. `target?.region === "ad"`: `refused: true`, no approval, rule `ad-refused`, reason "Clicking inside an ad is not allowed".
2. `known = target !== null && target.matchedName && target.kind !== "unknown" && target.kind !== "frame"`.
3. `opensPage = known && ((kind === "link" && realHref(href)) || kind === "get_submit")`, where `realHref` is non-empty and does not start with `#` or `javascript:` (case-insensitive).
4. If `facts.page?.moneyInPlay`: `known` toggle or option gives none (`non-committing-control`); an `opensPage` link whose name does not match `FULL_LABEL_PATTERN` gives none (`link-opens-page`); everything else gives full (`money-in-play`).
5. Else if `opensPage`: none (`link-opens-page` or `get-form-opens-page`).
6. Else if `!known`: today's rules (`lead-word-list`), in any session.
7. Else if `session === "helper"`: `HELPER_SEND_PATTERN` (today's one-tap words plus `sign\s*up|subscribe|register|create\s+account`) gives one tap (`helper-send`); `HELPER_DESTRUCTIVE_PATTERN` (`delete|remove|cancel`) gives full (`helper-destructive`); anything else gives none (`helper-moves-through-site`).
8. Else (lead): today's rules (`lead-word-list`), with `payment_fields` removed from `signature.tags` when `facts.page` is not null.

Every decision with facts carries a `GateDecisionRecord`. `labelNeedsFacts` is true when the label matches any of the full, one-tap, ambiguous-commit, standalone-confirm, helper-send or helper-destructive patterns, or the URL matches `RISKY_URL_PATTERN`, or `signature.pageType === "checkout"`.

- [ ] **Step 4: Run to verify it passes, and that today's tests still pass**

Run: `npx vitest run test/gateFacts.test.ts test/gate.test.ts`
Expected: PASS, both files.

- [ ] **Step 5: Commit**

```bash
git add src/model/types.ts src/runner/Runner.ts src/runner/gate.ts test/gateFacts.test.ts
git commit -m "feat(gate): decide approvals from page facts by session kind"
```

### Task 2: Approval amount from the button's own form, and the Fandango regression case

**Files:**
- Modify: `src/runner/gate.ts` (`buildApprovalSummary`, new `extractAmountFromText`)
- Create: `test/fixtures/gate/fandango-search-2026-12-02.json`
- Test: `test/gateRegression.test.ts`

**Interfaces:**
- Consumes: `GateFacts`, `TargetFacts` (Task 1).
- Produces: `Gate.buildApprovalSummary(step: Step, snapshot: Snapshot, facts?: GateFacts): string`; `extractAmountFromText(text: string): string | null` (the existing `extractReadableAmount(snapshot)` keeps working and uses it).

- [ ] **Step 1: Create the fixture from Postgres**

Run (the `look` at turn 5 is the search page with "BUY TICKETS" and the "$5" ad):
```bash
docker exec agent-app-pg psql -U postgres -d agent_app -At -c "SELECT result_json->'resultJson'->'snapshot' FROM tool_calls WHERE task_id='425c31ac-0537-4775-b654-d540ca8ddd3b' AND tool_name='look' AND turn=5;"
```
Save as `test/fixtures/gate/fandango-search-2026-12-02.json` with this shape: `{ "_source": "task 425c31ac look turn 5, 2026-12-02", "snapshot": <query output>, "buyTicketsTarget": { "kind": "link", "href": "/avengers-doomsday-2026-237176/movie-overview", "formMethod": null, "region": "main", "matchedName": true, "containerText": "AVENGERS: DOOMSDAY (2026)\nFriday, Dec 18, 2026\nPG-13\nAction/Adventure, Sci-Fi/Fantasy\nBUY TICKETS" } }`. The `href` is the page the agent later reached; the snapshot itself carries no addresses.

- [ ] **Step 2: Write the failing test** `test/gateRegression.test.ts`

```ts
const fx = JSON.parse(readFileSync(new URL("./fixtures/gate/fandango-search-2026-12-02.json", import.meta.url), "utf8")) as { snapshot: Snapshot; buyTicketsTarget: TargetFacts };
const step: Step = { action: "click", role: "link", name: "BUY TICKETS", nth: 0 };
const goal = "Check if there is availability of seeds for the movie Avengers: Doomsday.";

it("documents the old behaviour: without facts the link needs full approval", async () => {
  const signature = await new DefaultSignatureBuilder().build({ snapshot: fx.snapshot, goal } as never);
  expect(gate.classifyStep(step, signature, fx.snapshot.url).level).toBe("full");
});

it("with facts, the BUY TICKETS link needs no approval in either session", async () => {
  const signature = await new DefaultSignatureBuilder().build({ snapshot: fx.snapshot, goal } as never);
  for (const session of ["lead", "helper"] as const) {
    const res = gate.classifyStep(step, signature, fx.snapshot.url, { session, target: fx.buyTicketsTarget, page: { moneyInPlay: false, moneySignals: [] } });
    expect(res.needsApproval).toBe(false);
    expect(res.record?.rule).toBe("link-opens-page");
  }
});

it("never quotes the ad's $5", () => {
  const summary = gate.buildApprovalSummary(step, fx.snapshot, { session: "lead", target: fx.buyTicketsTarget, page: null });
  expect(summary).not.toContain("$5");
  expect(summary).toBe('About to "BUY TICKETS" on www.fandango.com (amount not shown)');
});

it("takes the amount from the button's own form", () => {
  const t = { ...fx.buyTicketsTarget, kind: "post_submit" as const, containerText: "Order total: $34.50\nPlace order" };
  expect(gate.buildApprovalSummary({ action: "click", role: "button", name: "Place order" }, fx.snapshot, { session: "lead", target: t, page: null }))
    .toBe('About to "Place order" on www.fandango.com for $34.50');
});
```

- [ ] **Step 3: Run to verify it fails**

Run: `npx vitest run test/gateRegression.test.ts`
Expected: FAIL on the summary assertions (today's summary says "for $5").

- [ ] **Step 4: Implement**

When `facts` is passed, read the amount only from `facts.target?.containerText` through `extractAmountFromText`, keeping today's preference for total-line amounts. With none found, end the summary with ` (amount not shown)`. Without `facts`, keep today's page-wide behaviour.

- [ ] **Step 5: Run to verify it passes**

Run: `npx vitest run test/gateRegression.test.ts test/gate.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/runner/gate.ts test/gateRegression.test.ts test/fixtures/gate/fandango-search-2026-12-02.json
git commit -m "test(gate): Fandango regression case; amount from the button's form"
```

### Task 3: Engine probes for target and page facts

**Files:**
- Create: `src/adapters/engine/probes.ts`
- Modify: `src/adapters/engine/Engine.ts`, `src/adapters/engine/agentBrowser.ts`, `test/fakes/engine.ts`
- Create: `test/fixtures/gate/kinds.html`, `overlay.html`, `checkout.html`, `promo-card.html`, `saved-card.html`, `stripe-frame.html`
- Test: `test/engineProbes.test.ts` (fake exec), `test/engineProbes.live.test.ts` (real agent-browser, opt-in)

**Interfaces:**
- Consumes: `TargetFacts`, `PageFacts` (Task 1); `resolveStep` and `parseSnapshot` from `src/adapters/engine/snapshotParser.ts`.
- Produces:
  - `Engine.describeTarget?(step: Step): Promise<TargetFacts | null>` and `Engine.pageFacts?(): Promise<PageFacts | null>`.
  - In `probes.ts`: `buildTargetProbe(x: number, y: number, name: string): string`, `PAGE_FACTS_PROBE: string`, `PAYMENT_FRAME_HOSTS = ["stripe.com", "braintreegateway.com", "braintree-api.com", "adyen.com", "paypal.com", "squareup.com", "squarecdn.com"] as const`, `SAVED_CARD_PATTERN = /\b(visa|master ?card|amex|american express|discover)\b[^\n]{0,40}?(?:\bending(?: in)?|•{2,}|\*{2,}|\bx{2,})\s*\d{4}\b/i` (matches "Pay with Visa ending 4242", "Visa •••• 4242", "Mastercard **** 1234"; not "Get the Visa card today" or "Visa, Mastercard and Amex accepted"; add these five strings as a unit test of the pattern).
  - `FakeEngineOptions` gains `targetFacts?: Record<string, TargetFacts | Error>` (keyed by step name) and `pageFacts?: PageFacts | null | Error`. `FakeEngine` gains `describeTargetCalls: Step[]` and `pageFactsCalls: number`.

- [ ] **Step 1: Write the fixture pages**

- `kinds.html`: a header link "Home"; a main link "BUY TICKETS" to `/showtimes`; a GET form with a "Go" button; a POST form with a "Buy Now" button; a `div role="button"` "Continue"; an `<aside aria-label="Advertisement">` holding a link "Buy now".
- `overlay.html`: a "Place order" button fully covered by a fixed `div` with an "Accept cookies" button.
- `checkout.html`: an `<input autocomplete="cc-number">` in `main`.
- `promo-card.html`: "Visa ending 4242" only inside the ad aside and the footer.
- `saved-card.html`: "Pay with Visa ending 4242" in `main`.
- `stripe-frame.html`: `<iframe src="https://js.stripe.com/v3/elements-inner.html">` in `main`.

- [ ] **Step 2: Write the failing tests**

`test/engineProbes.test.ts`, using the existing fake `exec` pattern from `test/engine.test.ts`:
```ts
it("describeTarget resolves the ref, boxes it and parses the probe", async () => {
  // fake exec answers: snapshot -i -> '- link "BUY TICKETS" [ref=e2]'; get box @e2 -> "x: 8\ny: 26\nwidth: 100\nheight: 18";
  // eval -b ... -> JSON string of { kind: "link", href: "/showtimes", formMethod: null, region: "main", matchedName: true, containerText: "BUY TICKETS" }
  expect(await engine.describeTarget({ action: "click", role: "link", name: "BUY TICKETS" })).toEqual({ kind: "link", href: "/showtimes", formMethod: null, region: "main", matchedName: true, containerText: "BUY TICKETS" });
});
it("describeTarget returns null when the step cannot be resolved or the probe output is not valid", async () => { /* two cases */ });
it("act after describeTarget for the same page reuses the snapshot", async () => {
  // describeTarget(step) then act([step]): exactly one "snapshot -i" in the recorded exec calls
});
it("pageFacts parses the page probe", async () => { /* eval -> { moneyInPlay: true, moneySignals: ["card field cc-number"] } */ });
```
`test/engineProbes.live.test.ts`, wrapped in `describe.skipIf(!process.env.RUN_LIVE_BROWSER_TESTS)`, using a real `AgentBrowserEngine` with a unique `session` and a temporary `profileDir`, opening each fixture as a `file:///` address:
```ts
expect(await kindOf("BUY TICKETS", "link")).toMatchObject({ kind: "link", href: "/showtimes", region: "main", matchedName: true });
expect(await kindOf("Go")).toMatchObject({ kind: "get_submit", formMethod: "get" });
expect(await kindOf("Buy Now")).toMatchObject({ kind: "post_submit", formMethod: "post" });
expect(await kindOf("Continue")).toMatchObject({ kind: "script" });
expect(await kindOf("Buy now", "link")).toMatchObject({ region: "ad" });
expect(await kindOf("Home", "link")).toMatchObject({ region: "header" });
expect(await overlayTarget("Place order")).toMatchObject({ matchedName: false });
expect((await pageFactsOf("checkout.html")).moneyInPlay).toBe(true);
expect((await pageFactsOf("promo-card.html")).moneyInPlay).toBe(false);
expect((await pageFactsOf("saved-card.html")).moneyInPlay).toBe(true);
expect((await pageFactsOf("stripe-frame.html")).moneyInPlay).toBe(true);
```

- [ ] **Step 3: Run to verify they fail**

Run: `npx vitest run test/engineProbes.test.ts` and `RUN_LIVE_BROWSER_TESTS=1 npx vitest run test/engineProbes.live.test.ts`
Expected: FAIL (`describeTarget` and `pageFacts` are undefined).

- [ ] **Step 4: Implement the probes and the engine methods**

`AgentBrowserEngine.describeTarget(step)`:
1. Take `snapshot -i` and `resolveStep`; on error return null. Keep the elements and the page URL in a one-shot cache that the next `act()` uses when the URL is unchanged, then clears.
2. Run `scrollintoview <ref>` and `get box <ref>`, and take the box centre.
3. Run `eval -b <base64 of buildTargetProbe(cx, cy, step.name)>`, parse the JSON and check it with a zod schema of `TargetFacts`. Any error returns null.

The target probe, evaluated in the page:
- `el = document.elementFromPoint(x, y)`. If it is null, `kind` is `"unknown"`. An `IFRAME` gives kind `"frame"`.
- `control = el.closest("a[href],button,input,select,textarea,summary,[role]") ?? el`.
- Kind:
  - an `a[href]` is `"link"`;
  - a submit button or input whose `formmethod` or form `method` is post is `"post_submit"`; otherwise, with a form, `"get_submit"`;
  - `role=tab`, `[aria-expanded]` or `summary` is `"toggle"`;
  - radio, checkbox, `role` radio, checkbox, switch, option or spinbutton, or `input[type=number]`, is `"option"`;
  - anything else is `"script"`.
- Region: the nearest ancestor labelled (`aria-label`, or a short visible label) "advertisement", "sponsored" or "ad" is `"ad"`; otherwise `header`, `footer`, `nav` or `aside`; otherwise `"main"`.
- `matchedName`: the control's `aria-label || innerText || value || title || alt`, lower-cased with whitespace collapsed, contains the step name or is contained by it.
- `containerText`: the `innerText` of `control.closest("form") ?? control.closest("section,article,[role=dialog],[role=region],main") ?? document.body`, cut to 2,000 characters.

`PAGE_FACTS_PROBE`, evaluated in the page:
- The root is `main,[role=main]` or `body`. Leave out `header`, `footer`, `nav`, `aside` and anything labelled as an ad.
- Signals:
  - `card field <autocomplete>` for each `input[autocomplete^="cc-"]`;
  - `payment frame <host>` for each `iframe` whose `src` host ends with one of `PAYMENT_FRAME_HOSTS`;
  - `saved card` when `SAVED_CARD_PATTERN` matches the remaining text (from `textContent` of a clone with the left-out parts removed).
- `moneyInPlay` is true when there is at least one signal.

`FakeEngine` serves the configured facts, throws configured errors, and records the calls.

- [ ] **Step 5: Run to verify they pass**

Run: `npx vitest run test/engineProbes.test.ts` and `RUN_LIVE_BROWSER_TESTS=1 npx vitest run test/engineProbes.live.test.ts`
Expected: PASS. The live test opens a browser window, because the engine always launches headed.

- [ ] **Step 6: Commit**

```bash
git add src/adapters/engine/probes.ts src/adapters/engine/Engine.ts src/adapters/engine/agentBrowser.ts test/fakes/engine.ts test/engineProbes.test.ts test/engineProbes.live.test.ts test/fixtures/gate/*.html
git commit -m "feat(engine): probe target and page facts for the gate"
```

### Task 4: Store scope and decision facts

**Files:**
- Create: `migrations/004_scope_gate_facts.sql`
- Modify: `src/model/types.ts` (`TaskRecord.scope`, `ApprovalRecord.facts`), `src/model/store/Store.ts`, `src/model/store/pgStore.ts`, `test/fakes/store.ts`, `src/auth/Auth.ts`, `src/auth/service.ts`
- Test: `test/store.test.ts` (real Postgres, existing setup), `test/migrations.test.ts` if it lists migration files

**Interfaces:**
- Consumes: `TaskScope`, `GateDecisionRecord` (Task 1).
- Produces:
  - `TaskRecord.scope: TaskScope`
  - `CreateTaskInput.scope?: TaskScope` (default `"action"`)
  - `Store["tasks"].updateScope(taskId: string, scope: TaskScope): Promise<TaskRecord | null>`
  - `ApprovalRecord.facts: GateDecisionRecord | null`
  - `CreateApprovalInput.facts?: GateDecisionRecord | null`
  - the input of `createApprovalRequest` in `src/auth/Auth.ts` gains `facts?: GateDecisionRecord | null`

- [ ] **Step 1: Write the migration**

```sql
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'action'
  CHECK (scope IN ('lookup', 'action'));
ALTER TABLE approvals ADD COLUMN IF NOT EXISTS facts_json JSONB;
```

- [ ] **Step 2: Write the failing tests** (in `test/store.test.ts`)

```ts
it("tasks default to action scope and can be set to lookup", async () => {
  const task = await store.tasks.create({ conversationId, channel: "panel", mode: "ai", goal: "g", status: "running", checkpoint });
  expect(task.scope).toBe("action");
  expect((await store.tasks.updateScope(task.id, "lookup"))?.scope).toBe("lookup");
});
it("approvals keep their gate decision facts", async () => {
  const record: GateDecisionRecord = { session: "lead", elementKind: "post_submit", href: null, formMethod: "post", region: "main", moneyInPlay: true, moneySignals: ["card field cc-number"], rule: "money-in-play" };
  const a = await store.approvals.create({ ...baseApproval, facts: record });
  expect((await store.approvals.get(a.id))?.facts).toEqual(record);
});
```

- [ ] **Step 3: Run to verify they fail**

Run: `npm run migrate && npx vitest run test/store.test.ts`
Expected: FAIL (`scope` and `facts` missing).

- [ ] **Step 4: Implement the store, fake store and auth plumbing**

- [ ] **Step 5: Run to verify they pass**

Run: `npx vitest run test/store.test.ts test/migrations.test.ts test/auth.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add migrations/004_scope_gate_facts.sql src/model src/auth test/fakes/store.ts test/store.test.ts test/migrations.test.ts
git commit -m "feat(store): task scope and approval decision facts"
```

### Task 5: Scope from the owner's words

**Files:**
- Create: `src/runner/scope.ts`
- Test: `test/scope.test.ts`

**Interfaces:**
- Consumes: `LlmAdapter.completeJson` (`src/adapters/llm/Llm.ts`), `TaskScope` (Task 1).
- Produces:
  - `export interface ScopeDecision { scope: TaskScope; confident: boolean }`
  - `export const SCOPE_SYSTEM_PROMPT: string`
  - `export async function classifyScope(llm: LlmAdapter, ownerText: string, opts?: { model?: string }): Promise<ScopeDecision>`

- [ ] **Step 1: Write the failing test**

```ts
it("sends only the owner's text and returns a confident lookup", async () => {
  const llm = new FakeLlm().queueJsonData({ scope: "lookup", confident: true });
  const text = "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley";
  expect(await classifyScope(llm, text, { model: "claude-opus-5-5" })).toEqual({ scope: "lookup", confident: true });
  expect(llm.jsonRequests[0]).toMatchObject({ system: SCOPE_SYSTEM_PROMPT, prompt: text, schemaName: "task_scope", effort: "low", model: "claude-opus-5-5" });
});
it("turns an unsure lookup into action", async () => {
  expect(await classifyScope(new FakeLlm().queueJsonData({ scope: "lookup", confident: false }), "Avengers tickets near Berkeley")).toEqual({ scope: "action", confident: false });
});
it("falls back to action when the call fails or the answer is malformed", async () => {
  expect((await classifyScope(new FakeLlm().queueJson({ error: new Error("overloaded") } as never), "x")).scope).toBe("action");
  expect((await classifyScope(new FakeLlm().queueJsonData({ scope: "maybe" }), "x")).scope).toBe("action");
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx vitest run test/scope.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `classifyScope`**

Schema: `{ type: "object", properties: { scope: { enum: ["lookup", "action"] }, confident: { type: "boolean" } }, required: ["scope", "confident"], additionalProperties: false }`, `maxTokens: 64`. Validate the answer with zod. Anything other than a confident `lookup` or a valid `action` gives `{ scope: "action", confident: false }`. The prompt, exact copy:

```ts
export const SCOPE_SYSTEM_PROMPT = [
  "You classify one message from the owner of a browser assistant.",
  "Answer lookup when the message only asks to check, find, compare, show, list or tell something.",
  "Answer action when it asks to buy, book, order, reserve, pay, send, post, sign up, delete, cancel or change anything, or when it approves going ahead with such a step.",
  "If you are not sure, answer action with confident set to false.",
].join("\n");
```

- [ ] **Step 4: Run to verify it passes**

Run: `npx vitest run test/scope.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/runner/scope.ts test/scope.test.ts
git commit -m "feat(runner): classify task scope from the owner's words"
```

### Task 6: Wire facts and scope into the runner

**Files:**
- Modify: `src/runner/taskRunner.ts` (`TaskRunnerDeps`, `createAndMaybeStartTask`, `answerQuestionInternal`, the steering branch of `submitMessage`, `executeStepSequence`, `createPendingApproval`)
- Modify: `src/main.ts` (pass `scopeModel: config.plannerModel`)
- Test: `test/gateRunner.test.ts` (set up like `test/runner.test.ts`: `FakeEngine`, `FakeLlm`, fake store)

**Interfaces:**
- Consumes: `classifyScope` (Task 5); `Engine.describeTarget` and `Engine.pageFacts` (Task 3); `labelNeedsFacts` and `classifyStep(..., facts)` (Task 1); `buildApprovalSummary(..., facts)` (Task 2); `tasks.updateScope` and approval `facts` (Task 4).
- Produces:
  - `TaskRunnerDeps.scopeModel?: string`
  - tool-call `resultJson.gateDecisions: GateDecisionRecord[]` for every gated decision in an `act`

- [ ] **Step 1: Write the failing tests**

```ts
it("a look-up task blocks a step that would need approval and creates no approval", async () => {
  // FakeLlm: completeJson -> { scope: "lookup", confident: true }; loop calls act click button "Buy Now", then finish.
  // FakeEngine: targetFacts["Buy Now"] = { kind: "post_submit", formMethod: "post", region: "main", matchedName: true, href: null, containerText: "Buy Now" }; pageFacts = { moneyInPlay: false, moneySignals: [] }
  expect(store.approvals rows for the task).toHaveLength(0);
  expect(act tool result text).toContain('Blocked in a look-up task: "click button "Buy Now"" would need the owner\'s approval');
});
it("an action task asks for approval and stores the decision facts", async () => {
  // scope action; same step -> one approval with facts.rule === "lead-word-list" and summary ending "(amount not shown)"
});
it("refuses a click inside an ad without asking", async () => {
  // targetFacts region "ad" -> no approval; step failed with "Clicking inside an ad is not allowed"
});
it("skips the target probe when no rule could care", async () => {
  // click link "Cricket Bats" on a plain page -> engine.describeTargetCalls is empty, engine.pageFactsCalls === 1
});
it("probe errors fall back to today's rules", async () => {
  // targetFacts["Pay now"] = new Error("probe timeout"), action scope -> approval with level "full"
});
it("owner messages only upgrade on a confident action", async () => {
  // look-up task waiting on ask_user; answer "yes, book it" with FakeLlm -> { scope: "action", confident: true } -> task.scope === "action"
  // a second task: answer "just check, don't book" with FakeLlm -> { scope: "lookup", confident: true } -> task.scope stays "lookup"
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run test/gateRunner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the runner changes**

- **Scope at start.** `createAndMaybeStartTask` creates the task as today (default scope `action`) and calls `startScopeClassification(task)`. That method runs `classifyScope(llm, task.goal, { model: scopeModel })` without blocking the first model turn, stores the promise in a `Map<taskId, Promise<TaskScope>>`, and on success calls `tasks.updateScope`. `currentScope(taskId)` awaits that promise for at most 5 s, then falls back to the stored `task.scope`.
- **Gate facts.** `collectGateFacts(task, step, signature, url): Promise<GateFacts | undefined>` returns undefined for non-click steps. For a click it calls `engine.pageFacts?.()` (1,500 ms timeout), then calls `engine.describeTarget?.(step)` (2,000 ms timeout) only when the page has money in play or `labelNeedsFacts(step, signature, url)` is true. The session is `"lead"`. Errors and timeouts give `null` for that part.
- **In `executeStepSequence`, per click:**
  - classify with facts;
  - if `refused`: fail the step with `Refused: "<step>" is inside an ad. Clicking inside an ad is not allowed.`;
  - if `needsApproval` and `currentScope` is `lookup`: fail the step with `Blocked in a look-up task: "<step>" would need the owner's approval (<reason>). Report what you found, or ask the owner whether to go ahead.`, creating no approval;
  - otherwise, create the approval with `facts: classification.record`, using `buildApprovalSummary(step, snapForGate, facts)` for the summary;
  - collect every record into `resultJson.gateDecisions`.
- **Owner messages.** In `answerQuestionInternal` and the steering branch of `submitMessage`, when the task's scope is `lookup`, classify the owner's text. Only a confident `action` calls `tasks.updateScope(task.id, "action")`.

- [ ] **Step 4: Run to verify they pass, then run everything**

Run: `npx vitest run test/gateRunner.test.ts`, then `npm run typecheck && npm test`
Expected: PASS, with no other test changed.

- [ ] **Step 5: Commit**

```bash
git add src/runner/taskRunner.ts src/main.ts test/gateRunner.test.ts
git commit -m "feat(runner): gate with page facts and block approvals in look-up tasks"
```

### Task 7: Live check on the owner's question (needs the owner's yes)

The live check restarts the running app and spends API credit, so ask the owner first.

- [ ] **Step 1:** Run `npm run typecheck && npm test` and, with the owner's yes, `RUN_LIVE_BROWSER_TESTS=1 npx vitest run test/engineProbes.live.test.ts`.
- [ ] **Step 2:** Restart the app (`powershell -ExecutionPolicy Bypass -File .\scripts\supervise.ps1`) and ask, from the panel: "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley".
- [ ] **Step 3:** Expected: the task's `scope` is `lookup`, `approvals` has no row for it, and the `act` that clicks "BUY TICKETS" records `gateDecisions[0].rule === "link-opens-page"`. Record the total seconds, model calls and tokens from `tasks`, `llm_calls` and `tool_calls`: this is the single-agent baseline of spec §11.
