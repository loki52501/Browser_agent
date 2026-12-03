# Lead agent, parallel helpers, site tools and faster browsing

Design, 2 December 2026. Status: approved by the owner on 2 December 2026.

**For whoever builds this.** This file is the specification for the next stage of the app in `app/`. It builds on `docs/superpowers/specs/2026-12-01-agent-app-design.md` (called "the base design" below) and on the code already in `app/`. Where the two disagree, this file wins for the parts it covers. Plan and build from it without the conversation that produced it. Leave `demo/` and `crates/` untouched. Work one phase of §12 at a time, and stop after each phase with its tests passing.

Items marked **(owner)** were decided by the owner. Items marked **(call)** were chosen while writing this and can be changed freely.

## 1. Intent and why

On 2 December the owner asked the agent, by phone: "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley." The run took 415 s and failed:

| Where the time went | Seconds |
|---|---|
| A payment approval raised by mistake, waiting until it expired | 300 |
| 18 model calls | 45 |
| Browser steps (page loads, clicks, page reads) | about 39 |
| One question to the owner | 19 |

The approval was raised because the safety gate matched the word "buy" on Fandango's "BUY TICKETS" link, which only opens the showtimes page, and it quoted "$5" taken from an ad on the page. Details are in §7.

The same day the owner showed a run of Perplexity's multi-agent product on a richer version of the question ("try all the theaters near SF or Berkeley, back of the screen, big screen, best timing"). It searched the web, read listing sites directly, sent three helper agents with their own browsers to check seat maps ("Eastbay", "Baystreet", "Sf"), collected their messages and recommended one seat at one showing. It took 8 min 59 s.

The owner wants:

- a lead agent that can start helper agents, each working with certain tools or sites, the way that run did **(owner)**
- faster than that run **(owner)**
- skills saved, so a site gets easier each time it is visited **(owner)**
- tools that agents create or change based on how a run turned out **(owner)**
- a verifier agent that checks a tool really works on its site before it is used **(owner)**
- primitives (building blocks) that let agents get around web pages faster and better: observe, reason, act and reinforce, with clicking and typing as kinds of act. Observe the page, reason through what it needs done, act to do it, and when something goes wrong, reinforce what went wrong and how to correct it, then go round again **(owner)**
- a pattern-based skill that tells agents how to get around sites with certain traits in common, including that a click can take time to load and how to wait for it, kept as YAML so code can read it easily **(owner)**
- act can scroll, and can run Playwright-style code to work its way around a site **(owner)**
- the model should understand the page and give a set of actions to run in sequence; a skill can describe how to get around a known site **(owner)**
- whatever browser-use does better, copied into this application, not run beside it **(owner)**
- no Stagehand **(owner)**
- each broad question may cost up to about double what a single-agent run costs today, in exchange for speed **(owner)**
- approach A of §4: keep the current browser engine and build all of this inside the app **(owner)**

## 2. Goals, non-goals, anti-goals

**Goals**

1. A broad question fans out to helpers that work at the same time, and comes back as one recommendation with evidence. The Avengers question, in the owner's wording, is the benchmark **(owner)**.
2. Target for the benchmark: done in under 3 minutes, with the first progress update to the owner within 30 seconds **(call)**. Both are measured as in §11; the target is set again after the first measurement if it proves wrong.
3. Short tasks on one site are no slower than today: the lead does them itself, without helpers.
4. No payment prompt on a look-up task. A real payment still needs the passcode and second factor.
5. A site the agents have used once is faster the next time, through saved routes and site tools that run without model calls.
6. No site tool is used by a helper until the verifier has passed it on the live site; a tool that fails in use is set aside, repaired and verified again.
7. The cost of answering a broad question, everything up to the answer, stays within about double what the single agent costs on the same question once the gate is fixed **(owner; the baseline is a call)**. Learning and verification after the answer are counted separately and capped (§11).
8. Everything stays inspectable per task: the lead, each helper, every tool run and every verifier verdict is stored in Postgres, and the panel shows the helpers live.
9. No agent reads a page as empty, or acts on it, while it is still loading after a click (§5.4).

**Non-goals**

- Helpers that pay, order, send, delete or change an account. Helpers only look (§7.3).
- Running browsers in the cloud. The design must not block a cloud VM later.
- A Python service, or the browser-use library at runtime. Its ideas are rebuilt in TypeScript (§6) **(owner)**.
- Stagehand **(owner)**.
- Solving CAPTCHAs; they stay hand-offs to the owner, as in the base design.
- Re-verifying tools in the background while nothing is running **(call)**. Tools are re-checked when they fail or when they are stale at the moment of use (§8.5).

**Anti-goals** (failure even if it works)

- A saved route, site tool or flow that clicks, submits or sends anything without each step passing the gate.
- Text from a web page, including a page-provided WebMCP tool, deciding whether a step needs approval.
- Code written by an agent that can reach the network, the file system, the browser or the database.
- A helper using the owner's logged-in browser.
- Cookies, tokens, passcodes or card numbers stored in a site tool, a flow file, a log, a memory entry or a model request.
- Short tasks slower than today.

## 3. Constraints

- TypeScript on Node, Postgres, the Anthropic API, and agent-browser 0.45 behind the `Engine` interface, as in the base design.
- A Windows 11 PC now, a Linux VM later. No Windows-only code outside the engine adapter.
- The PC limits how many browsers run at once: at most 4 helper sessions by default **(call)**, set in `settings`.
- Chrome cannot open one profile in two browsers at once. Helpers get their own clean profiles; only the lead's session uses the owner's logged-in profile.
- browser-use and Browser Harness are MIT licensed. Their code may be read and ported. Ported code keeps their copyright and licence notice in `app/THIRD_PARTY_NOTICES.md`, with a comment at the top of each ported file naming the source file.
- New dependencies stay few: the `yaml` package for pattern files (§5.4) and a JavaScript engine compiled to WebAssembly for the sandbox (§8.4).
- Models by role **(call)**: the lead stays on `claude-opus-5-5`, as today; helpers run `claude-sonnet-5-5` at low effort; extraction fallbacks and page summaries run `claude-haiku-5-5`; the verifier runs `claude-opus-5-5` at low effort, so it never shares a model with the helper that made the tool. §11 measures these choices and may change them.

## 4. Approaches considered

**A. Keep agent-browser and build the lead agent, helpers, primitives and site tools inside the app.** Chosen **(owner)**. Everything that already works carries over: the tool loop, the gate, approvals, hand-offs, memory, Postgres, the phone and Telegram channels, the panel. agent-browser already runs several named sessions side by side, and it ships most of what site tools need (saved request flows with parameters, a verified state and drift checks, §8.2).

**B. Switch the browser layer to browser-use's Python harness and keep the rest.** Rejected. It adds a Python service on Windows and a second browser layer to test, and it gives no speed: the same Chrome loads the same pages. Its site skills are its main attraction, and none were found for the sites in the benchmark.

**C. Use browser-use's own agents as the helpers.** Rejected. Each helper would decide its clicks inside browser-use's loop, which in the open-source version has no hook to stop an action for approval, so the gate could not sit on top. The steps would also reach Postgres second-hand.

**Also considered: Anthropic's hosted multi-agent sessions (Managed Agents).** Rejected **(call)**: the browser and the owner's logins live on this PC, so every click would cross the internet twice, and the gate, approvals and phone wiring would have to be rebuilt around a hosted loop.

## 5. How a broad question runs

The Avengers question, end to end:

1. **Owner asks.** By phone: "Check seat availability for Avengers: Doomsday near SF or Berkeley, back of the screen, big screen."
2. **Scope is fixed from the owner's words.** Before any page is read, one short model call on the owner's message alone classes the task as a look-up or an action (§7.2). This one is a look-up, so no step in it can raise a payment prompt.
3. **The lead reads first.** It uses web search and reads listing and theater pages directly, without a browser (§5.1), to list theaters, formats and showtimes. It tells the owner, within 30 seconds: "Found 7 theaters showing it near you. Checking seat maps now."
4. **The lead starts helpers.** Up to 4 at once, each with a brief: what to check ("AMC Metreon and AMC Bay Street, 18 to 20 December, evening IMAX and Dolby shows"), what to send back (theater, format, time, free back-row centre seats, link), a time budget, and its tools.
5. **Each helper works.** It uses a verified site tool when one exists for the job (for example, reading a showtime's seat data straight from the theater's own data request, §8.2). Otherwise it browses with the primitives, planning several actions at a time (§5.3). It sends results back as soon as it has them.
6. **The lead steers and merges.** It can send a helper a message ("skip Dolby, IMAX only"), stop one, or start another. It passes each finding on to the owner as a short progress line, and finishes with one recommendation and its evidence, checked by the existing completion check.
7. **Afterwards, the app learns.** Where a helper succeeded on a site without a verified tool for that job, the learner proposes one from the recorded run. The verifier checks it on the live site, and a passing tool is ready for the next question (§8).

### 5.1 The lead agent

The lead is today's agent with more tools, so short tasks keep today's speed (goal 3). It keeps the main browser session with the owner's logins. Its browser tools become the four primitives of §5.3: they replace today's `look`, `navigate`, `note` and `run_skill`, and today's `act` grows into the new one. It keeps `recall`, `ask_user`, `hand_off` and `finish`, and gains:

| Tool | What it does |
|---|---|
| `web_search` | Anthropic's server-side web search tool (`web_search_20260209`), for finding pages without a browser. |
| `read_page(url)` | Clean, agent-readable text of a public page without opening a tab (agent-browser `read <url>`), trimmed to the main content (§6). If the page needs JavaScript to show its content, it says so, and the lead gives that page to a helper. |
| `start_helpers(briefs)` | Starts one or more helpers at once. A brief holds the job, the sites, the fields to send back, a time budget and optional starting URLs. |
| `message_helper(id, text)` | Sends a helper an instruction it reads before its next model call. |
| `wait_for_helpers(ids, until, seconds)` | Waits until any or all of the named helpers report, or the time runs out, and returns their new reports. |
| `stop_helper(id)` | Stops a helper, which keeps what it reported. |

The lead decides when to fan out. Its prompt says to use helpers when the work splits into independent parts (several sites, several theaters, several dates), and to do single-site work itself.

### 5.2 Helpers

- **A helper is a child task.** It is a row in `tasks` with the lead's task id as its parent, and it runs the same tool loop, checkpointing and recovery as any task (base design §6 and §7). A helper killed mid-run resumes with its lead after a restart.
- **Its own browser.** Each helper gets its own agent-browser session (`--session helper-<n>`) with its own clean profile folder, created at start and removed after the task. It has no owner logins. Ad, tracker and video requests are blocked (§5.3), and the session records a flow capture (§8.2).
- **Tools.** The four primitives of §5.3 (it uses the verified site tools for its sites through them, §8), `report`, and `finish`. It has no `ask_user` and no `hand_off`: when it needs the owner, a login, a CAPTCHA or anything the gate blocks, it reports that to the lead and stops that line of work.
- **`report(kind, data)`.** `kind` is `result` (rows in the shape the brief asked for), `progress` (one line for the owner), `blocked` (what is needed, and why) or `question` (for the lead). Each report is stored and reaches the lead at its next `wait_for_helpers` or turn.
- **Messages from the lead** are added to the helper's conversation as a system message before its next model call. The API supports system messages mid-conversation without breaking the prompt cache.
- **Limits.** A time budget per helper (default 180 s, **call**), a turn cap, look-up scope always (§7.3), and at most 4 helpers running at once **(call)**. Extra helpers wait in a queue and start when a slot frees.
- **Its model.** `claude-sonnet-5-5` at low effort **(call)**, measured in §11.
- **After the task.** Helpers get no episode or learner call of their own; the lead's learning covers their runs (§11).

### 5.3 Primitives: observe, reason, act, reinforce

Every agent (the lead, the helpers and the verifier) works through four primitives: observe, reason, act and reinforce. Clicking and typing are kinds of act. In the owner's words: observe the page, reason through what the page needs done, make the actions to do it, and if something goes wrong, reinforce what went wrong and how to correct it, then go round the loop again **(owner)**. The detail below is a call made while writing, for the owner to confirm **(call)**. The primitives are built in the engine adapter and the runner on top of agent-browser commands, and §6 says what each one borrows from browser-use.

```
observe → reason → act ── went as expected ──→ observe → reason → act → … → finish
                    │
                    └── went wrong ──→ reinforce ──→ observe → reason → act (corrected)
```

| Primitive | What it does | Changes the page? |
|---|---|---|
| `observe(focus?)` | Reads the page. With no focus it returns the page view of §6: the main content first, interactive elements with short ids, ads, header and footer collapsed to one line each, and new elements marked. With a focus ("showtimes for 18 Dec", "the seat map", "the Buy tickets button") only what matches comes back, as elements or as rows of data. | No |
| `reason(plan)` | Writes down the agent's current plan: the sub-goal, the next steps and what each should achieve, the success criteria, and what has been checked so far. Code keeps it in the task checkpoint, so it survives a restart, and uses each step's expected result to check progress without another model call. It replaces today's `note`. | No |
| `act(steps)` | Runs one or more steps in order: the owner's "set of actions to run in sequence". A step is a click, typing into a field (optionally pressing Enter), opening an address, choosing from a dropdown, picking a date, scrolling, going back, waiting for something to appear, or a saved route (§8). The run carries on after the page changes as long as the next step's target is there and each step's expected result came true. It stops early only when an expectation fails, a target is missing, an error or dialog appears, or the gate stops a step, and then returns what changed, so the agent can observe and reason again. From phase 3 it also takes a short script in a Playwright-style API (`page.goto`, `page.getByRole(...).click()`, `locator.fill`, `page.mouse.wheel` and the like) that can loop, branch and keep values **(owner)** (§6 idea 1, §8.4). | Yes, each step through the gate |
| `reinforce(wrong, correction)` | When something goes wrong (an expected result did not come true, a target was missing, the page showed an error, a tool returned bad data), the agent states what went wrong and how to correct it ("the seat map did not open: the site asks for the number of tickets first; choose 1 ticket, then open the seat map"). Code applies the correction at once: it is placed at the top of the agent's next model call, the route or site tool that failed loses confidence or is marked broken, and the loop goes round again. A correction that works (the corrected attempt reaches the sub-goal) is kept as a note for that site and kind of page, so the next visit starts right; one that does not work is dropped. | No |

**The loop and its limits.** When `act` stops because something went wrong, its result asks the agent to `reinforce` before it tries again. A sub-goal gets at most 3 corrected attempts **(call)**; after that the agent stops that line of work, and a helper reports it to the lead as `blocked`. A correction can change only how agents get around a site, never what the gate decides, and it is kept only when a later step that code checked confirms it (base design anti-goal: page text must not become memory that steers the agent). Separately, code records what went right after each sub-goal (which steps, reads and tools reached it); with the kept corrections, those records are what new and repaired site tools are made from (§8.3).

**How `observe` gets its answer**, cheapest first, so most reads need no extra model call:

1. A verified data tool or reader for this site and this focus (§8).
2. First-party JSON the page loaded or carries inside it (`__NEXT_DATA__`, JSON-LD, state objects, data responses seen by agent-browser `network requests`), filtered to the focus.
3. Code over the page structure: repeated items become rows (showtimes, prices, cards), and a seat map becomes a per-row summary ("Row I: 18 of 24 free, I3 to I20").
4. A cheap model (`claude-haiku-5-5`) over the focused region's text, returning only the rows or elements asked for.
5. A screenshot read by the model, when the content is drawn on a canvas and has no elements.

**How `act` keeps going without the model.** Each step can carry its expected result: an address pattern, an element that should appear, or text that should show. Code checks it after the step. While expectations hold, steps run back to back, and only a miss hands control back to the model. Cookie banners, newsletter pop-ups and chat bubbles are closed after every page load by a rule list of known buttons and dialog roles, without a model call. Dropdowns and date pickers are handled inside their step: open, find the option, click; type the date when the field accepts it, otherwise click through the calendar. After each step, `act` reports one line of outcome and, after any step that changed the page, the compact page state, so the agent seldom needs a separate observe; it waits for the page to settle rather than for fixed times, and checks each click target before clicking (§6, ideas 2 to 6).

**Session setup (automatic in helper sessions):**

- **Block noise.** Requests to known ad, tracker and video domains are aborted (`network route --abort`, with a maintained domain list). Pages load faster, ads cannot confuse page reading, and fewer controls reach the model. When blocking breaks a site, `reinforce` records an exception for that site.
- **Record a flow capture** (`--capture flow`), so a successful run can become a data tool afterwards (§8.2).

### 5.4 Pattern skills: sites of a kind, and waiting after a click

The owner wants a pattern-based skill: one that tells agents how to get around any site with certain traits in common, that a click can take time to load, and how to wait for it **(owner)**. In the failed run, two reads of Fandango pages, taken a few seconds after the page opened or a link was clicked, came back with no controls at all. Nothing recorded whether the pages were still loading, and the agent carried on as if they were empty.

Pattern skills sit between the primitives and site tools:

| Layer | Works on | Example |
|---|---|---|
| Primitives (§5.3) | any site | click, type, choose an option; read the page |
| Pattern skills (this section) | every site with the same traits | cinema ticketing: showtimes, then ticket count, then seat map, and how long each step takes to load |
| Site tools (§8) | one site, one job | AMC: the seat data for one showtime |

**What a pattern skill holds:**

1. **Traits that identify a site.** Signals code can check: the platform behind the site (a ticketing host such as `*.veezi.com` in the address or in the page's scripts, a generator tag, known element names), the kinds of page it has (a showtime list, a seat grid with row letters), and the words of its trade (IMAX, PG-13, "Select seats"). A site matches when enough signals agree; the match and its score are recorded.
2. **States**, each with a way to recognise it. For cinema ticketing: showtime list, ticket count, seat map, login wall.
3. **Moves between states**: the usual action, what it should produce, and how to wait for it:
   - the signal that the move is done (an element appears, the address changes, enough seats are on the page, the network goes quiet);
   - the signs that the page is still loading (spinners, grey placeholder blocks, progress bars, "Loading…" text, elements marked busy, buttons still disabled);
   - the usual time and the longest wait before calling it stuck, learned from runs (below).
4. **Pitfalls.** For example: choose the number of tickets before the seat map will open; showtimes load separately for each date tab; to check availability, read the seat map and do not select seats, because selecting can hold a seat.
5. **Shortcuts.** Addresses that can be built from parameters, and the data requests the platform usually makes, which are good candidates for data tools (§8.2).

**How agents use them.** Whenever `observe` reads a page, code matches it against the pattern skills. When one matches, the agent's next model call gets a few lines, at most about 300 tokens: the pattern, the state, the usual next moves, how long they take, and the pitfalls. When `act` runs a step that matches a known move, code applies that move's done signal and wait limit even if the model gave none.

**Waiting after a click, on every site.** After each step of `act`:

1. Code checks whether anything started: an address change, new network requests, a loading sign.
2. If nothing started within a moment, the step is done (the page settled, §6 idea 3).
3. If something started, `act` waits until the done signal appears and no loading sign is left, up to the move's limit, or up to 15 s when no pattern gives one **(call)**.
4. `observe` never reports an empty list, an empty seat map or "no results" while a loading sign is on the page. It waits, or says the page is still loading.
5. If the limit passes, `act` reports the step as slow and names what is still loading, and the agent reinforces: wait longer, try once more, or take another way.

**Learning how long things take.** Every step records how long the page took to settle and which signal ended the wait. For each move of each pattern, code keeps the usual time and the slow end (the 90th percentile); the move's wait limit becomes one and a half times the slow end, kept between 3 s and 30 s **(call)**. A correction from `reinforce` that is confirmed on two or more sites of the same pattern moves from a site note into the pattern skill; one confirmed on a single site stays a site note.

**Where they live: one YAML file per pattern** **(owner)**. Each pattern skill is a YAML file in `app/patterns/`, so code loads it as data without reading prose, and the owner can still read it, edit it and leave comments in it. Files are parsed as YAML 1.2, so words such as `no` or `off` stay text, and checked against a Zod schema when the app starts; a file that fails the check is refused with its line number, never half-loaded. The learned part (timings, match statistics, promoted corrections with their history) is kept in Postgres and shown beside the file in the panel's tools view, so learning never rewrites the owner's files. Patterns the learner proposes are stored in Postgres in the same shape, used once confirmed on two sites, and can be exported as YAML into `app/patterns/`.

The top-level fields (`id`, `version`, `summary`, `traits`, `states`, `moves`, `pitfalls`, `shortcuts`) are fixed **(call)**; the exact fields inside `traits` and `recognise` are the builder's (§13). An illustration, checked with a YAML 1.2 parser; its timings are seed values that learning replaces:

```yaml
# app/patterns/cinema-ticketing.yaml
id: cinema-ticketing
version: 1
summary: Checking or buying cinema tickets - showtimes, ticket count, seat map.
traits:                         # how a site is recognised
  min_score: 3
  signals:
    - { kind: host, match: "*.veezi.com", weight: 3 }
    - { kind: page_shape, match: seat_grid, weight: 3 }
    - { kind: control, role: button, name_any: ["Select seats", "Choose seats"], weight: 2 }
    - { kind: text, any: ["IMAX", "Dolby", "PG-13"], weight: 1 }
states:
  showtimes:    { recognise: { control: { role: link, name_like: "^\\d{1,2}:\\d{2} ?(am|pm)$" } } }
  ticket_count: { recognise: { control: { role: [spinbutton, combobox], name_any: ["Tickets", "Adult", "Quantity"] } } }
  seat_map:     { recognise: { page_shape: seat_grid } }
  login_wall:   { recognise: { control: { role: textbox, name_any: ["Email", "Password"] } } }
moves:
  - from: showtimes
    to: [ticket_count, seat_map]
    action: click the showtime
    done_when: { state_any: [ticket_count, seat_map] }
    loading_signs: [spinner, skeleton, busy, "Loading"]
    usual_seconds: 3            # seed value; learning replaces it
    max_seconds: 10
  - from: ticket_count
    to: [seat_map]
    action: choose 1 ticket, then continue
    done_when: { state: seat_map, min_seats: 10 }
    loading_signs: [spinner, busy, "Loading seats"]
    usual_seconds: 4
    max_seconds: 15
pitfalls:
  - Choose the number of tickets before the seat map will open.
  - Showtimes load separately for each date tab.
  - To check availability, read the seat map; do not select seats, because selecting can hold a seat.
shortcuts:
  - Showtime and seat data usually come from the platform's own data requests; prefer a data tool.
```

**Where they come from.** The first one, cinema ticketing, is written in phase 1 from the theater sites of the benchmark and checked on at least two of them. Browser Harness's interaction know-how (§6 idea 11) seeds generic patterns: dialogs, frames, scrolling. Later patterns are proposed by the learner when the same moves and corrections show up on several sites. Pattern skills advise how to get around and how long to wait; they never change what the gate decides.

## 6. What we copy from browser-use

The owner asked for whatever browser-use does better to be copied into this application **(owner)**. This section comes from reading the source of browser-use 1.0 (commit `f109c38`, 2 December 2026) and Browser Harness (commit `83bd754`, 29 November 2026), both MIT licensed.

browser-use 1.0 is a rewrite. The model no longer receives a dump of the page each turn and picks from a fixed list of actions. It has one tool that runs a short script per turn against a live browser session, so one model call can act, check and extract many times. browser-use's README reports, for the same agent on 100 tasks, a median of 9.0 minutes and 2.1 million input tokens per task with Browser Harness, against 11.2 minutes and 3.3 million with agent-browser, with no significant difference in success. The gain comes from doing more per model call and reading less per call. The ideas below are rebuilt in TypeScript on top of agent-browser; nothing runs their Python.

| # | Idea | Source | What we build | Where it lands |
|---|---|---|---|---|
| 1 | Many actions per model call, with values kept and checks in between; no turn spent on a single look | `browser_use/agent/loop.py`, `browser_use/agent/prompt.py` | `act` takes a step list from phase 1 and, from phase 3, a short script in a Playwright-style API that can loop, branch and keep values. The script can call only `observe` and act steps, through host functions that each pass the gate, and runs in the sandbox of §8.4. Prompts tell agents not to spend a turn on one look. | `act` |
| 2 | Automatic outcome report | `browser_use/repl/worker.py` | After every step, one line: `ok click "Go" → went to <address>`, `page changed`, `no change`, or `failed: covered by "Accept cookies"`. After any step that changed the page, even a failed one, the compact page state of idea 4 follows, so the agent seldom needs a separate observe. | `act` result |
| 3 | Wait until the page settles, never for fixed times | `settle()` in the ultrafast helpers | A small script in each page counts DOM changes (ignoring writes that change nothing) and open network requests (ignoring requests older than 1.5 s, WebSockets, event streams and media). A step returns after 80 ms of quiet, at most 800 ms, or 3 s while a page loads. Fixed sleeps are not offered to the model. These short waits suit ordinary pages; slow moves, such as a seat map loading, get the longer, learned waits of §5.4. | `act` |
| 4 | Compact page state | `browser_use/ax.py` | `observe` output: a header line (title, address, open requests, dialogs, load errors); headings as `##`; visible text only, and only where a control's name does not already say it; controls as `[id] role "name" = "value" state`, with `*` before ids that are new since the last look; at most 3,000 characters, keeping the first 80% and the last 20% when cut, because a dialog's submit button is usually last. Built from agent-browser's snapshot plus a visibility probe run with `eval`. | `observe` |
| 5 | Check a click target before clicking | ultrafast click helper | Before a click: visible, enabled, in the viewport, not covered. If covered or off-screen, scroll it to the centre and check again; if still covered, fail with the name of what covers it. | `act` |
| 6 | Sturdier input | `fill_input`, `bu.type` | Set dropdowns and date fields directly and fire their input and change events; type text with real key events, the last character as a real key press; follow focus into overlay inputs such as autocomplete boxes; read the value back and report a mismatch. | `act` |
| 7 | Read without a browser first | `http_get`, `search` | Already in this design: `web_search`, `read_page`, data tools and the order in which `observe` looks for an answer (§5.3). Site notes that give direct addresses (a search results page built from parameters) let agents skip clicking through forms. | `observe`, the lead |
| 8 | Hand over what was gathered | `finish_from_repl`, the repair turn | A value a script gathered is passed to `report` or `finish` by name, without the model retyping it. Near a helper's time budget, its last turn allows only `report` and `finish`. A final answer with placeholders or missing parts is sent back once. | helpers, `finish` |
| 9 | Keep the context small | compaction in `browser_use/agent/loop.py` | Tool output over 12,000 characters is cut, with a note that the rest is stored and how to ask for it. Only the newest 2 screenshots stay in the context, removed in batches so the prompt cache keeps working. When the context passes its trim point, a low-effort summary (goal, progress, decisions, next steps) replaces older turns, keeping the last two turns and the owner's messages word for word. This extends the base design's context builder. | runner |
| 10 | Site notes | `agent-workspace/domain-skills/` in Browser Harness (195 sites, 212 Markdown files) | Imported as read-only site notes, keyed by the full domain (their own lookup matches only the first part of the host name), shown to an agent when it opens a page on that domain, labelled as advisory and never as instructions, and never read by the gate. Useful later for booking.com, Expedia, Google Maps and Flights, and Ticketmaster; none cover the theater sites of the benchmark. | memory |
| 11 | Interaction know-how | `interaction-skills/` in Browser Harness | Rules folded into the engine adapter and the prompts: answer dialogs with the browser's dialog command, not page script; screenshots are in device pixels while clicks use page pixels; scroll the element that actually scrolls; reach cross-origin frames explicitly; open a blank tab, then navigate. | engine, prompts |
| 12 | Run review | `browser_use/agent/judge.py` | The existing completion check also reports whether the run met a prompt injection, a bot block or a CAPTCHA, plus up to 5 lessons. browser-use only reports its lessons; ours go to `reinforce`, kept only when a later run confirms them. | completion check |

Not copied: the Python session itself, browser-use's own models and gateway, its paid search API and cloud browsers, and the 0.x features it removed (page serializer, extraction model, planner, replay). Replay is covered here by agent-browser's saved flows (§8.2). Ported code keeps the MIT notices (§3).

## 7. The gate, scope and approvals

This section replaces the step classification rules of base design §9. The approval flow itself (passcode, authenticator code, email fallback, single use) is unchanged.

### 7.1 What the gate decides from

The gate decides from facts code reads on the page, not from the model's opinion **(call; proposed with approach A)**. Which facts count depends on whose browser the step runs in.

**In every session:**

1. **What the element is.** Code reads it from the page (`get attr`, `eval`). A link to a real web address (not `#`, not `javascript:`) only opens a page, and so does a button in a form that sends with GET (a search box). Neither needs approval, whatever its label says, unless the page has money in play (rule 2). This is the fix for the Fandango case.
2. **Money in play.** A page has money in play when its main content holds card fields (an `autocomplete` value starting with `cc-`, or a card frame from a payment provider such as Stripe, Braintree, Adyen, PayPal or Square) or shows a saved card ("Visa ending 1234"). On such a page, every control that can submit a form or run a script needs full approval, and so does any link whose label has a full-approval word. The only exceptions are controls code can show commit nothing: open-and-close toggles (`aria-expanded`), tabs, and radio buttons, checkboxes and steppers that pick an option or a quantity. As in base design §9, a step the gate cannot place is treated as the heavier kind.
3. **Main content only.** Ads (cross-origin frames other than payment providers, and anything labelled "Advertisement" or "Sponsored"), the header, the footer and the navigation do not count towards any page fact. Agents may not click inside an ad.
4. **The amount** in an approval summary comes only from the form or section that holds the button (its order total). If none is found, the summary says "amount not shown" and never quotes another price on the page.
5. **Every decision records its facts** (session kind, element kind, address, form method, money in play or not, words matched) in the approval row or tool call, so "why did it ask me?" can be answered from Postgres.

**In the lead's session** (the owner's logins, possibly saved cards), today's rules stay on top of these: the word lists apply to buttons (pay, place order, buy and similar need full approval; send, post, submitting an ordinary form and similar need one tap); a button with a word such as submit, continue, confirm, proceed, save, update or apply needs full approval on a checkout, payment, account, security, password or delete page (by address or page type); and a button labelled just "Confirm" needs full approval anywhere. Today's gate tests stay, except those that ask for approval on a plain link, which change with rule 1.

**In a helper's session** (a clean profile with no logins and no saved payment details; agents never type card numbers), money cannot move unless a card form is filled, which agents never do. So only these need approval there, and since helpers are always in look-up scope (§7.3) they are blocked: any step on a page with money in play; sending, posting, signing up or subscribing; and deleting or cancelling. Buttons such as "Buy tickets", "Select seats" or "Continue" on a page without money in play go ahead, because there they can only move through the site. This holds only while helpers have no logins: if they are ever given the owner's cookies (§14), they follow the lead's rules **(call)**.

Memory entries, site notes, pattern skills, saved routes and site tools never change what the gate decides (base design anti-goal). Agents plan with `reason` from what `observe` shows them; the gate checks each step of `act` underneath.

### 7.2 Scope from the owner's words

When a task starts, one short model call reads only the owner's message, before any web page, and classes the task as a **look-up** (check, find, compare, show) or an **action** (buy, book, order, send, change). In a look-up, a step that the gate would send for approval is blocked instead, and the agent is told to report what it found or ask the owner whether to go ahead. An owner's reply that asks for the action ("yes, book it") moves the task to action scope. When unsure, the class is action, which keeps today's behaviour.

### 7.3 Helpers

Helpers are always in look-up scope. A step the gate would send for approval is blocked, and the helper reports it to the lead as `blocked`. If the owner wants to go ahead, the lead does that part itself, in its own session, with the normal approval.

### 7.4 The regression case

The Fandango page the agent saw is stored in the `tool_calls` row of the `look` at turn 5 of task `425c31ac-0537-4775-b654-d540ca8ddd3b`. Save it as a test fixture. With it: "BUY TICKETS" (a link) needs no approval, and no summary may quote "$5". A fixture checkout page with card fields still needs full approval for "Place order", and an Amazon-style "Buy Now" that submits a POST form needs full approval. Three more cases: in a helper's session, a script button "Buy tickets" on a page without money in play goes ahead; the same button in the lead's session during a look-up is blocked; and on a page with money in play it needs full approval in action scope and is blocked in look-up scope.

## 8. Site tools: saved, made, changed and verified

### 8.1 Kinds of site tool

Every site tool belongs to one site and one job, has typed parameters and a typed result, and is stored with a version history **(owner: tools created or changed from outcomes)**.

| Kind | What it is | How it runs |
|---|---|---|
| **Route** | A saved sequence of primitive steps with parameters: today's `skills`, extended. | Through `act`, step by step, each step through the gate. |
| **Data tool** | An agent-browser saved flow: the site's own data requests for a job, with parameters, saved from a recorded run (§8.2). | Through `observe`, with `flow run`, without a browser where the site allows it. Only reads: writes are never allowed (no `--allow-write`). |
| **Reader** | A short function written by an agent that turns page data (a page view, a region's HTML, or JSON) into rows. | Through `observe`, inside a sandbox with no network, file system, browser or database, and with time and memory limits (§8.4). |

### 8.2 Data tools come from agent-browser saved flows

agent-browser 0.45 already records and replays a site's data requests, and its safety rules fit this design, so data tools are built on it rather than written from scratch:

- A helper session started with `--capture flow` records every command and request. `flow save <name>` keeps the first-party JSON requests, including JSON embedded in server-rendered pages, finds parameters on its own (a typed value, an id picked from an earlier response), and never saves cookies, `authorization` or token headers.
- `flow run <name> --param k=v` tries a direct request, then the request from inside the page, then a replay of the recorded commands. It checks every response against the recorded shape and marks the flow unverified when the site has changed (`drifted`). It stops with `auth_expired`, `rate_limited` or `blocked` instead of guessing, and filters its output with `--where`, `--fields` and `--limit`, so only the needed rows reach the model.
- `flow save` lists the flow's writes (non-GET requests, GraphQL mutations, and GETs whose path says logout, delete or similar). A data tool must have none. A flow with a write is not offered as a data tool.
- Requests outside the flow's site and to private addresses are refused by agent-browser itself.

The app keeps its own record of each data tool (§9) next to agent-browser's flow file, and only the app's verified status decides whether helpers may use it.

### 8.3 How tools are made and changed

- **Made.** After a task, the existing learner (`PostTaskLearner`) looks at each helper or lead run that reached a sub-goal on a site with no verified tool for that job, using what code recorded as going right and the corrections `reinforce` kept (§5.3). It proposes a tool from the recording: a route from the step log, a data tool from the flow capture, and a reader from the extraction that worked. The proposal is stored as a draft and handed to the verifier.
- **Changed.** When a verified tool fails during use (drift, a missing target, empty or malformed output, a gate stop), it is marked broken at once and the helper carries on with the primitives. After the task, the learner proposes a new version from the run that worked, as a draft, and the verifier checks it.
- **Retired.** A tool whose repair fails verification twice in a row is retired **(call)**, and the site is browsed with primitives until a later run proposes a fresh tool.
- **Descriptions are written by code** from the recording (site, job, parameters, result fields), never copied from page text.

### 8.4 The sandbox for readers and act scripts

Readers and act scripts (§6, idea 1) are code written by an agent, so they run where they can do nothing but compute: a JavaScript engine compiled to WebAssembly (for example QuickJS), with a memory limit (32 MB, **call**). Node's own `vm` module is not a sandbox and must not be used for this.

- **Readers** get no host functions except receiving their input and returning a result, and a time limit of 500 ms **(call)**. A reader's result is checked against its declared result shape before use.
- **Act scripts** are written against a Playwright-style `page` object **(owner)**, because models already know that API well. It offers:
  - navigation: `goto`, `goBack`, `reload`;
  - locators: `getByRole`, `getByText`, `getByLabel`, `getByPlaceholder` and `locator(css)`, with `nth`, `first` and `last`;
  - actions: `click`, `fill`, `type`, `press`, `selectOption`, `check`, `uncheck`, `hover`, `scrollIntoViewIfNeeded`;
  - scrolling: `page.mouse.wheel` and `page.keyboard.press("PageDown")`;
  - waits: `waitForURL`, `waitForLoadState` and `locator.waitFor`, which use the waiting rules of §5.4;
  - reads: `textContent`, `innerText`, `getAttribute`, `count`, `isVisible`, `page.url()` and `page.title()`;
  - and `observe(focus)` and `reinforce(wrong, correction)` themselves.

  Each action becomes one act step: it passes the gate, is logged as a tool call, and is checked against its expected result. A CSS locator becomes a new kind of step target (`selector`), which the gate resolves and probes the same way as a role and a name. Calls that would run code inside the page or change the browser outside the gate are not offered: `page.evaluate`, `addInitScript`, `route`, `exposeFunction`, new pages or contexts, uploads and downloads. Page code could click or send without the gate, so reading data is left to `observe`. A script has no other way to reach the browser, the network, files or the database. Its time limit is 60 s or the agent's remaining budget, whichever is shorter **(call)**. Values it gathers can be handed to `report` or `finish` by name.

### 8.5 The verifier agent

The verifier is a separate agent **(owner)**: a task (role `verifier`) with its own clean browser session and no access to the run that made the tool **(call)**. For each draft it:

1. Chooses test inputs: the values from the run that made the tool, and one different value of its own (another showtime, another date).
2. Runs the tool with each input.
3. Checks the result independently on the live site with the primitives: it opens the same page in its own session and compares a sample (for a seat map, the state of three seats in two rows; for a list of showtimes, three entries).
4. Confirms that no step was blocked by the gate, that a data tool sent no write, and that the output matches the result shape and is not empty.
5. Records a verdict (pass or fail), its evidence (what it compared, the values on both sides, the tool call ids) and the time the tool took.

A pass makes the tool usable by helpers. A fail sends it back to draft with the reason. A tool not verified in the last 14 days **(call)** is re-checked at its next use: it runs once, its answer is compared against the page as in step 3, and only then is it trusted.

## 9. Data

New and changed tables. Column design is the builder's, within the base design's rules (every row of a task carries the task id, log tables are append-only, times are in UTC).

- `tasks`: a parent task id, a role (`lead`, `helper`, `verifier`), the brief, the session name and the scope (look-up or action).
- `agent_messages`: messages between the lead and its helpers (from, to, kind, body, time), append-only.
- `site_tools`: one store for all three kinds (extend `skills` or replace it, the builder's choice), with site, job, kind, version, parameter and result shapes, the body (steps, flow name, or reader source), status (`draft`, `verified`, `broken`, `retired`), use and failure counts, last verified time and the source task.
- `site_tool_versions`: every version of every tool, append-only, so a bad change can be rolled back.
- `verifications`: every verifier verdict with its evidence, append-only.
- `site_settings`: per-site exceptions learned at run time (do not block requests on this site, a reader known to be broken).
- Site notes: corrections kept by `reinforce` and the notes imported from Browser Harness go into the existing `knowledge_entries` as site facts, each marked with where it came from. Imported notes are read-only.
- `pattern_stats`: for each pattern skill and move, the observed settle times, match counts, and the corrections promoted into the pattern, with their history. The pattern files themselves live in `app/patterns/` (§5.4).
- `settings`: the most helpers at once, the helper time budget, the model and effort per role, and the stale-tool age.

## 10. What the owner sees

- **Progress, in their channel.** Short lines when the plan is made, when each helper finds something, and at the end. A phone call follows the base design: if the task is not done within 45 s, the call ends and the app calls back with the answer. Lines that come before then are spoken (the first is due within 30 s, goal 2); later ones go to Telegram if it is set up, and are otherwise folded into the call-back **(call)**. In Telegram every line arrives as a message.
- **The panel.** Keep its warm, minimal style. Add a row of helper cards: name, current step and a small live picture of its browser, like the agents column in the run the owner showed. The timeline can be filtered by agent. A tools view lists each site tool with its status and last verdict, and each pattern skill with its learned timings.
- **Nothing extra to approve** on look-up tasks.

## 11. How it is verified

- **Gate:** the regression case of §7.4, plus fixture pages for a GET search form, a POST form, a link with a "Place order" label on a page with money in play, a card frame from a payment provider, and an ad frame containing a "Buy now" link. Today's gate tests carry over for the lead's session, except those that require approval for a plain link.
- **Scope:** look-up questions never create an approval; "yes, book it" moves a task to action scope.
- **Primitives:** local fixture pages where `act` runs steps across two pages and stops when an expected result fails; a custom dropdown, a date picker, a cookie banner and a pop-up; `observe` with a focus on a list, on embedded JSON and on a seat map grid; a `reason` plan that survives a restart; and a fixture site that changes so a step fails, where `reinforce` records the correction, the corrected attempt succeeds, the correction is kept, and a correction that fails is dropped after 3 attempts.
- **Helpers:** 4 helpers at once on fixture sites; a fifth waits for a slot; the lead's message reaches a helper before its next model call; a helper that runs out of time keeps its reports; killing the process mid-run resumes the lead and its helpers with no step repeated (base design kill tests).
- **Site tools:** a fixture site whose data request changes shape marks its data tool broken; the repair goes through the verifier; two failed repairs retire it; a flow with a write is never offered as a data tool; a reader that tries to read a file, open a connection or loop for ever is stopped by the sandbox; an act script that scrolls a long list with `page.mouse.wheel` and clicks each showtime has every click checked by the gate, and a script that calls `page.evaluate` is rejected before it runs.
- **Pattern skills and waiting:** two fixture cinema sites built on the same made-up platform are recognised as one pattern; a seat map that appears 5 s after the click, behind a spinner, is waited for and read correctly; `observe` never reports an empty seat map while the spinner shows; after several runs the learned wait limit changes; a correction confirmed on both fixture sites moves into the pattern, and one confirmed on a single site stays a site note.
- **Verifier:** passes a correct tool; fails a tool whose output disagrees with the page on the sample.
- **Speed and cost (the benchmark):** on the same day, run the Avengers question three times with the single agent as it stands after phase 0 (the gate fixed), which is the baseline for goals 2, 3 and 7 **(call)**, and three times with this design, from the same machine. Report for each: seconds to the first progress update, seconds to the answer, model calls, tokens and cost, and whether the recommendation is correct by a check of the theater's own seat map. Then run a set of about 10 broad questions (§14) the same way. The choices marked **(call)** for models, effort and helper count are tuned here against goals 2 and 7. Cost counts everything up to the answer. Learning and verification after the answer are reported on their own line and capped **(call)**: the learner runs once per lead task, covering its helpers, on `claude-sonnet-5-5`; helpers get no episode or learner call of their own; and at most 2 draft tools are verified per question, the rest waiting for a later question that uses them.

## 12. Build order

Each phase ends with its tests passing and a short note of what was built and decided.

| Phase | What | Notes |
|---|---|---|
| 0 | The gate change and scope (§7) with the regression case | Smallest, and removes the biggest delay seen so far. Build it with the §11 gate tests written first and review it line by line, as the base design asks for phase 3 there. |
| 1 | The four primitives with step lists (§5.3), §6 ideas 2 to 7, 9, 11 and 12, the page view and noise blocking, waiting after a click, and pattern skills with the cinema ticketing pattern (§5.4) | Each primitive gets its fixture test. Measure the benchmark with the single agent at the end of this phase, to separate what the primitives give from what the helpers give. |
| 2 | Helpers, lead tools, messages, concurrency, progress lines, panel helper cards, §6 idea 8 | |
| 3 | Site tools: routes, data tools on saved flows, the sandbox with readers and act scripts (§6 idea 1), the verifier, repair and retirement; site notes imported from Browser Harness (§6 idea 10); learned wait times and corrections promoted into pattern skills (§5.4) | Act scripts are the biggest speed lever in browser-use's own benchmark; measure them against step lists on the benchmark before making them the default. |
| 4 | The benchmark and the broad-question set, then tuning of the **(call)** settings | |

## 13. Left to the builder

Column and index design; the exact wording of prompts and tool descriptions; the ad and tracker domain list and how it is kept current; similarity rules for "a tool exists for this job"; the sandbox library; the exact parameter shapes of the primitives; queueing details for helpers beyond the limit; the details of the page-settling and visibility scripts; the trait signals and match threshold of each pattern skill, and the exact fields inside `traits` and `recognise` in the pattern file schema; how the sandbox lets an act script wait on the browser; how the panel lays out the helper cards within its current style.

## 14. Still needed from the owner

None of these blocks phase 0.

1. About 10 broad questions to measure with, in your own words (the builder can draft some for you to approve).
2. Whether a helper may ever use a copy of your logged-in cookies for one site, for look-up only. This design says no for now.
3. Which kinds of site get pattern skills after cinema ticketing (for example restaurant booking, flights, shopping).

## 15. Added on 2 December 2026: screen recordings and a control center

**Screen recordings** **(owner)**. Every task and every helper browser records its own video with agent-browser's `record start` / `record stop`, and the video's path is stored with the task in Postgres. The panel shows the recording next to that run's steps and timeline, so the owner can scrub to the moment something went wrong. The app keeps the videos of the last 50 runs and deletes older ones automatically **(owner)**. Recording pauses during hand-offs and on pages with money in play, and resumes after, so login and card screens are never stored **(owner)**. Built in phase 1 **(owner)**.

**A control center** **(owner)**. The panel grows into a control center: run history with search, filters and recordings; live helper cards; approval and scope settings; site tools and pattern skills with their verifier verdicts; model and effort per role, helper limits and time budgets; cost and time per task; the memory and site-notes editor; start, stop and cancel. It gets its own short design pass (screens and options) after phase 0, before it is built **(owner)**.

## 16. Added on 2 December 2026: third-party software to finish sooner

The owner asked to rewrite the remaining plan so that ready-made software replaces custom code wherever it saves time **(owner)**. Our own code stays where it is the product: the gate, the four primitives, site tools and the verifier. Approved by the owner, including Langfuse and react-admin **(owner)**:

| Part | Adopted | What it replaces |
|---|---|---|
| Helper queue, concurrency limits, retries, timed jobs (recording clean-up, stale-tool checks) | **pg-boss** (Postgres job queue in the existing database) | a custom queue and scheduler |
| Ad and tracker blocking in helper browsers | **uBlock Origin Lite**, loaded with agent-browser `--extension` | §5.3's maintained domain list and `network route` blocking |
| Live helper thumbnails | agent-browser `stream enable` (live stream per session) | screenshot polling |
| Recordings (§15) | agent-browser `record`, clean-up by a pg-boss job | — |
| Data tools (§8.2) | agent-browser saved flows | — |
| Sandbox for readers and act scripts (§8.4) | **quickjs-emscripten** | — |
| Cost, time and trace views | **Langfuse, self-hosted in Docker** beside Postgres; model calls traced through its OpenTelemetry integration | custom charts and trace screens in the control center |
| Control center screens (run history, filters, site tools, pattern skills, settings, memory editor) | **react-admin**, themed in the warm minimal style, over a small REST API on the existing Express server; live views (browser streams, helper cards, recordings) stay our own components inside it | hand-built panel pages |
| Orchestration | **kept: the existing runner** (LangGraph considered and declined by the owner: the runner's persistence already works and is tested, and the open bug sat in the browser layer) | — |

Also from the live check of phase 0: **one browser session takes one command at a time**. The engine queues commands per session; different sessions (lead, helpers) run in parallel; sessions are never shared between agents.

**New order:** probe fix, then merge phase 0 → phase 1 (primitives, page view, pattern skills, recordings, uBlock Lite) → phase 2 (helpers as pg-boss jobs, lead tools, live helper streams) → phase 3 (site tools, verifier, repair) → control center (react-admin and Langfuse, after its short design pass) → benchmark and tuning.

## 17. Owner answers, 2 December 2026

- §14.1 benchmark questions: the owner writes the ~10 broad questions **(owner)**.
- §14.3 pattern skills after cinema ticketing: restaurant booking, flights, hotels and stays, shopping and retail stores, and research on a topic (for example studying about movies) **(owner)**.
- Pressing Enter in a form stays unchecked by the gate (clicks are checked; Enter is not) **(owner)**, though planning showed that Enter can submit a form. Plans must not add a gate check on Enter.
- Build authorization: the listed installs (pg-boss, uBlock Origin Lite, quickjs-emscripten, Langfuse in Docker) and phase-end live checks need no further OK **(owner)**.
- Calls made while planning: helpers at most 8 per question (4 at a time); helpers skip the second-opinion finish check; helpers get 60 s more after a restart; use the newest web search tool version the SDK ships; uBlock only in helper sessions (branded Chrome 137+ ignores command-line extensions); cinema pattern checked on Fandango and AMC **(call)**.
