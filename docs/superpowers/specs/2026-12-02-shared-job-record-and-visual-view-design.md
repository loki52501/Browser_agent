# Shared job record, and seeing what the page text cannot show

Design, 2 December 2026. Status: approved by the owner on 2 December 2026.

**For whoever builds this.** This adds two parts to `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` ("the lead design") and works with the code in `app/`. Where they disagree, this file wins for what it covers. Items marked **(owner)** were decided by the owner; **(call)** items were chosen while writing and can be changed.

## 1. Intent and why

**Part A: one shared job record.** A request such as "check seats for Avengers: Doomsday at SF or Berkeley" or "research X" can take minutes. During that time many model calls work on it: the lead's turns, up to 4 helpers (lead design §5.2), the scope check, the finish check, a restart, and follow-up messages from the owner. Each of them must work from one central record of what the job is, the plan, who is doing what, what has been found, and what is left **(owner)**. Today each task keeps its own notebook (`tasks.checkpoint_json`: goal, criteria, checked items, next) and helpers would only see their brief.

**Part B: see what the text cannot show.** Live run on 2 December (task `3a9cddf5`): Fandango's "Check Seats" opens a pop-up panel (`aside#seat-map-preview-modal`) that draws each showtime's seat map: blue seats are free, crosses are taken. The agent's screenshot showed the answer, but:

- its text view of the page held nothing from the panel, so it did not trust the picture;
- the panel has its own scrollbar, and the agent's "scroll up" moved the page behind it, so it never reached the 4:45p map;
- after 20 turns and 330 s it was cancelled.

The owner's rule: a pop-up preview is part of the page; when an embedded frame or a canvas does not give the right picture in text, the agent uses the screenshot to understand the page and to act on it **(owner)**.

## 2. Goals, non-goals, anti-goals

Goals:
- One job record per request, read by every model call working on it and written as work happens; it survives a restart **(owner)**.
- Helpers see each other's findings and do not repeat work.
- A follow-up from the owner while the job runs ("also check Berkeley") joins the same job **(call)**.
- The page view includes open pop-ups, dialogs and side panels, first.
- The agent gets a screenshot whenever the text view cannot describe the visible area, and can scroll and click inside what it sees.
- The Avengers question reaches a seat-map answer on Fandango (benchmark, lead design §11).

Non-goals:
- No extra model calls to keep the record: code writes and formats it.
- No change to what the gate allows. Point clicks go through the same gate.

Anti-goals (a failure even if it works):
- The record growing until it crowds the prompt or breaks the prompt cache.
- Page text written into the record as if it were an instruction (base design: page text is data).
- A click by position that the gate cannot check.

## 3. Approaches (owner picked 1)

1. **One shared job record (picked by the owner).** One database row per request; code renders a short view of it into every agent's prompt each turn; agents add to it through tools they already have. No extra model calls; survives restarts.
2. Lead only (the lead design as written): helpers report to the lead; only the lead sees everything. Cheapest, but helpers work blind to each other and the picture lives in one conversation.
3. Shared event log plus a model-written summary. Reads best on long research, but costs model calls and delay, and the summary can drift from the facts.

For Part B there is one sensible way: extend `observe`'s existing fallback order (lead design §5.3, step 5 "screenshot read by the model") and add point actions to `act`. Pure-vision agents (screenshot only, every turn) were not chosen: they cost more per turn and lose the element names the gate checks against.

## 4. Part A: the shared job record

### 4.1 What a job is

- A **job** starts with the owner's request and ends when the lead finishes, fails or is cancelled. It has one lead task and any number of helper tasks (lead design §5.2, child rows in `tasks`).
- A follow-up the owner sends while the job runs is added to the job (as an owner message in the record) instead of starting a new task **(call)**. After the job ends, a new request starts a new job; it can read a finished job's record from the same conversation as background (§4.5).

### 4.2 What the record holds

New table `jobs` (one row per job; tasks get a `job_id`):

| Field | What | Written by |
|---|---|---|
| `goal` | The owner's request, word for word, plus later owner messages in order | code |
| `criteria` | What counts as done (today's checkpoint criteria, moved here) | lead via `reason` / today's `note` |
| `plan` | Sub-goals, each with owner agent (lead or helper id), status (`todo`, `doing`, `done`, `blocked`, `dropped`) | lead via `reason`; status also by code when a helper starts, reports or stops |
| `findings` | Facts found: text, source URL, which agent, when, and whether code verified it (e.g. by a later step) | any agent via `note(kind: checked)` / `report(result)` |
| `in_progress` | One line per running agent: what it is doing now, its current page | code, from each agent's last step |
| `questions` | Open questions for the owner or the lead, and their answers | code, from `ask_user` / `report(question)` |
| `blocked` | What stopped a line of work and why (gate block, login, CAPTCHA, missing element) | code / `report(blocked)` |

Each agent's own notebook (`tasks.checkpoint_json`) keeps only what is private to that agent: in-flight step, finish rejections, its own next step. The shared parts move to the job.

### 4.3 How agents see it

- Code renders the record as a short block ("Job so far") placed in every model call for that job: the lead, helpers, the finish check. It lists the goal and owner messages, criteria, plan with status, the newest findings, who is doing what, open questions.
- Size cap: about 1,500 tokens **(call)**. Past that, older findings collapse to one line each ("12 more findings on fandango.com; ask with `job_findings`") and the full list is available through a small read tool `job_findings(filter?)`.
- The block sits after the cached system prompt and tools, so the cache keeps working; it changes as the job changes.
- Findings are shown as data, quoted, with their source; never as instructions.

### 4.4 How agents write it

No new writing tools beyond what is planned: `reason(plan)` (lead design §5.3) writes `plan` and `criteria`; `note(kind: checked)` and helper `report(result)` write `findings`; `report(progress|blocked|question)` and `ask_user` write the matching fields; code fills `in_progress` and status changes. Writes are single-row updates in a transaction so two helpers finishing at once do not lose each other's findings (row lock or JSONB append) **(call)**.

### 4.5 Restart, follow-ups, and the finish check

- Restart: the job row is in Postgres; recovery (`resumePending`) resumes the lead and helpers of a running job, and each sees the same record.
- A cancelled or failed job keeps its record. If the owner asks the same thing again in the same conversation, the new job starts with the old record shown as "Earlier attempt" (findings and blocked items only) **(call)**, so a re-run does not start from search again.
- The finish check (today's criteria and evidence rule) reads criteria and findings from the job.

## 5. Part B: seeing what the text cannot show

### 5.1 Pop-ups first in the page view

`observe` (today's `look`) lists open pop-ups first: elements with `role=dialog`/`alertdialog`, `aria-modal=true`, open `<dialog>`, and fixed or sticky panels that cover more than about a third of the viewport **(call)**. Their elements and text come before the page behind, which is marked "(behind a pop-up)". Today the snapshot drops them (the Fandango panel's "Buy Tickets", "Preview" and the X button never appeared).

### 5.2 When a screenshot is added automatically

Code adds a screenshot to the observe result, without the agent asking, when any of these holds **(owner rule, conditions are a call)**:

- a pop-up or panel is open and covers the area the agent is working on;
- the visible area contains a `<canvas>`, a large SVG, or an `<iframe>` whose content the text view cannot read (cross-origin or empty);
- the text view of the focused area is nearly empty compared with what is drawn there (few elements, little text, large visible box);
- the last click's target was covered by another element (the gate probe already detects this: `matchedName` false or region changed).

The agent can still ask for one with `includeScreenshot`. Only the newest screenshot stays in context (today's behaviour), and screenshots are never taken on pages with a sensitive value (today's rule).

### 5.3 Acting on what the screenshot shows

- **Scroll inside an area.** `scroll` gets an optional target: an element (role and name) or a point `{x, y}`. The scroll goes to the scrollable container under it (the pop-up's own scrollbar), not the page. With a pop-up open and no target, scroll goes to the pop-up **(call)**.
- **Click at a point.** New act step `click_at {x, y, describe}`: coordinates in the screenshot's pixels plus a short description of what the agent means to click ("free seat F7", "Preview for 4:45p"). Used only when there is no named element to click.
- **The gate for point clicks.** The target probe is already point-based (it reads the element under the box centre). For `click_at` it reads the element under `{x, y}` and gives the gate its kind, region and label; the gate classifies with that label like any click. A point that lands on nothing readable (a seat on a canvas, a button inside an embedded frame) is treated like any other click on a page with no money in play: allowed, in look-up tasks too **(owner)**. The page facts still apply: with money in play (card fields, payment frame, saved card) or on a checkout page or address, it needs full approval, as the owner asked for real purchases **(owner)**. If the page probe fails, a point click on an unreadable spot needs full approval **(call)**. A point click never bypasses the gate.
- **Close a pop-up.** The pop-up's close button is listed first when a pop-up is open, so the agent can get back to the page.

### 5.4 Reading a seat map

With 5.1 to 5.3, the Fandango case becomes: observe after "Check Seats" lists the pop-up first with a screenshot; the agent reads free seats from the picture (blue vs crossed) per showtime, scrolls the pop-up to the 4:45p map, and records findings in the job record. The lead design's per-row seat summary from page structure (§5.3 step 3) stays the first choice where the seat map has elements; the screenshot is the fallback.

## 6. Data

- New table `jobs` (fields of §4.2 as JSONB columns plus `id`, `conversation_id`, `status`, timestamps); `tasks.job_id` (nullable for old rows). Migration `005`.
- Move `criteria` and `checked` from `tasks.checkpoint_json` to the job; old rows keep theirs and are read as before.
- `GateDecisionRecord` gains `matchedName` and `point` (for `click_at`) for diagnosis.

## 7. How it is verified

- Unit: record rendering and the size cap; concurrent finding writes from two helpers; restart resumes with the same record; follow-up joins the running job; earlier-attempt block on re-ask.
- Gate: `click_at` on a link, a script button, a canvas (allowed, also in look-up), a covered point, with a failed page probe (full), and with money in play (full).
- Live (owner OK, spends credit): the Avengers question on Fandango reaches a seat answer from the preview pop-up; a broad research question with 2+ helpers shows each helper using another's finding.

## 8. Build order

Part B first **(call)**: it fixes the run that fails today and needs no helpers. It is built on today's tools (`look`, `act`), not on the lead design's renamed primitives.

Part A next, on today's code **(call)**: one job per request with a single lead task, written through today's `note` (criteria, checked) and `ask_user`, with code filling `in_progress` and status. That already gives restarts, follow-ups and re-asks a shared record. When the lead design's `reason`, `report` and helpers (phases 1 and 2) are built, they write to and read the same job; no second migration of the record is planned. Migration numbers follow the next free number at build time (`005` today).

## 8a. Rules settled after the builder check (all **call**)

- **Criteria only grow.** Criteria in the job keep today's rule: they can be added, never removed or loosened, by any agent. Helpers may add criteria for their own sub-goal only. A plan item can be marked `dropped`; a criterion cannot. This keeps the finish check from being weakened by the agent it checks.
- **Evidence for finishing.** A finding counts as evidence for the finish check only if it cites a tool call (a `look`, `act` or helper tool call id) in that job, the same rule `completion.ts` applies today to checked items. A helper's `report(result)` carries the ids of the helper's own tool calls it came from. A finding with no cited tool call is shown to agents but cannot satisfy a criterion. "Verified by code" in §4.2 means exactly this citation; there is no further check.
- **Earlier attempt.** When the owner sends a new request in a conversation whose last job ended failed or cancelled less than 24 hours earlier, the new job shows that job's goal, findings and blocked items under "Earlier attempt (goal: …)", and the agent judges whether it applies. No model call and no text matching. Older or completed jobs are not shown this way.
- **Where the job block goes.** The "Job so far" block is placed in the newest turn (with the current page state), not in the first user message, so changes to it do not invalidate the cached conversation history. The cache covers the system prompt, tools and earlier turns.
- **`click_at` coordinates** are CSS pixels of the viewport screenshot the agent was shown (the engine scales for device pixel ratio). The click is refused if the page has acted or changed address since that screenshot; the agent must look again.

## 9. Left to the builder

Exact pop-up detection thresholds, the render format of the job block, and the JSONB layout, within the caps above.
