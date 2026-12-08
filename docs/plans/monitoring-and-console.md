# CATS monitoring ("CATScan") and the new console

Plan and design, 8 December 2026. Status: **approved by the owner on 8 December 2026 with the answers in §11; building on branch `feat/monitoring`.**

**For whoever builds this.** This file covers a monitoring layer for the app in `app/` and a
rebuilt web panel. It builds on the code in `app/`, on
`docs/superpowers/specs/2026-12-01-agent-app-design.md` (the layer rules, §5) and on
`docs/handoff/next-projects-kickoff.md` (project 1, "traces"). Where this file disagrees with
`docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` §10, §15 and §16
(warm panel style, Langfuse, react-admin), this file wins once the owner approves §11 below.
Leave `demo/` untouched. Build one phase of §8 at a time and stop after each with its tests passing.

Items marked **(owner)** were said by the owner. Items marked **(call)** were chosen while
writing this and can be changed freely.

## 1. Intent and why

The owner asked on 8 December 2026 **(owner)**:

- "a monitoring layer on top of this, so I can monitor LLM calls, tool calls, channel passage
  ways, also code as action monitoring, on what kind of code it's executing for each query"
- "make the web panel more fantastic frontend design, should look like an enterprise product"
- "I need data to optimize my platform"
- "give our architecture a name, like channel -> ai model -> tools -> data model"

The reason is the third line. This is a tool for deciding what to change next (which model for
which role, where the seconds go, which sites block helpers, whether scripts save turns), so
every screen has to end in numbers that can be compared before and after a change, and every
number has to open the runs behind it.

### What is recorded today, and what is not

| Part | Recorded today | Missing |
|---|---|---|
| The lead's model calls (`loop`, `completion_check`) | `llm_calls`: tokens, time, stop reason, reply text | the prompt that was sent (`request_json` holds only turn, purpose, model); cost |
| Every other model call: helpers, `seek`, `compose` (3 calls), scope classifier, episodes (2), learner, safety filter | nothing | all of it. Token and cost totals per task are too low today |
| The lead's tool calls | `tool_calls`: input, result, time, screenshot path; gate decisions inside each `act` result | a view across runs; time per layer |
| Helper and `seek` steps | only the final report (`run_helpers` result) and a list of move names (`seek` result) | each step, its time and its result |
| `run_script` | the code (`args.code`), one child row per primitive (`parent_tool_call_id`), the outcome | any screen that shows them; outcome statistics |
| Channel traffic | `messages` (in and out), `outbox` (status, attempts, last error), `calls` | one view per request: where it came in, how it was routed, where and when the answer went out |
| Browser commands and Parallel API calls | nothing (their time is inside the tool's time) | time per command, per site |
| The panel | the last 500 events and 20 runs, in memory, from `runner.onEvent` | history. It forgets everything on restart and never reads the database |

Examples of questions the owner cannot answer today and should be able to after this:
what did the four helpers cost on Haiku compared with the lead on Opus; what share of a
2-minute answer was model time, browser time and waiting for an approval; how often does a
script stop for a gate block; how long does a queued task wait behind the previous task's
episode and learner calls (they run before the next task starts, `finishTask` in
`taskRunner.ts`); which sites show a bot check most often.

## 2. The name: CATS

**CATS = Channel → AI → Tools → Store** **(call; the owner asked for a name and gave the four parts)**.
It is the owner's own four layers in the order a request passes them, and it reads like LAMP or
MERN: one letter per layer.

```
            C                      A                         T                        S
        CHANNEL        →          AI           →           TOOLS          →         STORE
   how a request comes       every model call        what the AI can do       what the app knows
   in and the answer         (lead on Opus,          (web search, browser     (Postgres: tasks,
   goes out                  helpers and seek        through the gate,        messages, call logs,
                             on Haiku, compose,      helpers, seek,           memory, persona,
                             finish check, memory)   run_script, compose)     checkpoints)

   channels/                 runner/ loop +          runner/ tools, gate,     model/store/
   runner/outbox.ts          adapters/llm/           helpers, seek, script/   model/memory/
                                                     adapters/engine/, web/

   ───────────────────────────  CATScan: the monitoring layer, on top of all four  ───────────────
                                         monitor/  (new)
```

| Name | What it is |
|---|---|
| **CATS** | the architecture: the four layers above |
| **CATScan** | the monitoring layer and its site: it looks inside CATS the way a scan looks inside a body |
| **CATS Console** | the rebuilt operator panel (run a task, approve, watch the browser) |

Two kinds of time belong to none of the four and are always shown as their own bars so the
four add up honestly: **waiting for the owner** (approvals, hand-offs, questions) and **runner
glue** (the loop's own work between calls). The name is one constant in the web app and a few
lines of docs; changing it later is cheap.

## 3. Goals, non-goals, anti-goals

### Goals

1. **Every model call is recorded**, whoever made it: role, purpose, model, the four token
   counts, cost, time, stop reason, and the prompt and reply.
2. **Every tool call by every agent is recorded**: the lead, each helper, each `seek` move and
   each script primitive, with time, result, site and what started it.
3. **Every request can be followed end to end**: channel in → how it was routed → the task →
   every message out, with the time of each hop.
4. **Every script is shown** with its code, the owner's request that led to it, each call it
   made and how it ended.
5. **Time is split by layer**, per request and over any period.
6. **The benchmark numbers of the 2 December spec (§11) come out for every task without extra
   work**: seconds to the first progress update, seconds to the answer, model calls, tokens,
   cost, outcome.
7. **Before and after can be compared**: every trace carries the code version and the model
   settings it ran with.
8. **History survives restarts** and can be exported (CSV, NDJSON) or queried with SQL.
9. **The console does everything today's panel does**, in the new look.
10. **Monitoring is cheap and harmless**: under 1 % of a task's wall time **(call)**, and no
    failure in it can fail, slow or change a task.

### Non-goals

- Langfuse, an OpenTelemetry collector or any other new service (§5).
- Accounts, roles or a login: one owner, the same private port as today's panel (§7.6).
- Alerts and paging. The data to build them on is there afterwards.
- Judging whether an answer was correct. The task status and finish-check verdicts are shown;
  grading is later.
- Screen recordings (2 December spec §15), the credential vault, other model providers.

### Anti-goals

- Monitoring that blocks, slows or changes a run, or that the runner reads to make a decision.
- A passcode, a one-time approval or portal link, an API key or a screenshot of a sensitive
  page stored in telemetry.
- Screenshots stored as base64 in the database.
- The monitoring site reachable on the public port (4300).
- Dashboards that look good and cannot be traced back to the runs behind a number.
- Any change to the meaning or shape of `llm_calls` and `tool_calls`: the runner rebuilds its
  context and resumes from them.

## 4. Constraints

- **The server is small.** The README asks for 4 vCPU and 8 GB; each helper is a Chromium tab
  and a memory guard already stops helpers when free memory is low.
- **The layer rules are tested** (`app/test/architecture.test.ts`): SQL only in
  `model/store/`, the Anthropic SDK only in `adapters/llm/`, `channels/` may import only
  `runner/` and `model/types`, `adapters/` only `adapters/` and `model/types`, `model/`
  nothing outside itself, `runner/script/` only itself and `model/types`.
- **Owner rules that stay**: secrets never reach a model, a log or git; features are proven on
  real sites; the gate is never weakened; commit as you go on a feature branch with the
  `Co-Authored-By` trailer.
- **The panel port (4200) has no login** and is reachable only privately (tailnet or SSH tunnel).
- **Today there is no front-end build step**: the panel is one HTML file served by Express,
  and the app starts with `tsx src/main.ts`.
- **`taskRunner.ts` is 5,600 lines.** Changes there wrap existing code; they do not restructure it.
- Development is on Windows, the app runs on Debian; database tests need Postgres
  (`TEST_DATABASE_URL`).

## 5. Approaches considered

| | A. Built into the app (chosen, **call**, needs the owner's OK: §11 q1) | B. Self-hosted Langfuse + react-admin (2 December spec §16) | C. OpenTelemetry SDK + an outside backend |
|---|---|---|---|
| What it is | Spans written to the app's own Postgres by a small recorder; our own site reads them | Langfuse in Docker beside the app, traces sent to it; react-admin for the panel | Standard tracing library in the app, traces sent to Grafana Tempo, Langfuse Cloud or similar |
| Fits the server | Yes: no new process | No. Langfuse's own minimums are web 2 CPU / 4 GiB, worker 2 / 4, Postgres 2 / 4, Redis 1 / 1.5, ClickHouse 2 / 8, blob store 2 / 4 (langfuse.com/self-hosting/configuration/scaling): about 25 GiB on an 8 GB server | Needs a backend somewhere; a hosted one means prompts and screenshots leave the server |
| Covers the request | All four layers in one trace: channels, gate decisions, scripts with their calls, helpers | Model calls well; channels, the gate and scripts would be generic spans in someone else's screens | Same as B |
| Looks like the owner's product | Yes | Langfuse looks like Langfuse; react-admin looks like Material | No site of our own |
| Cost to build | Most code, all of it ours | Less tracing code, more operations, and the panel is still to build | Least code, least result |

**Chosen: A, shaped so C stays possible.** Span fields use OpenTelemetry's names where one
exists (trace id, span id, parent, `gen_ai.*` token counts), so an exporter to any
OpenTelemetry backend is a small addition later. react-admin is dropped as well: the screens
that matter here (trace timeline, layer map, script view) are custom in any framework, and a
CRUD framework's look is the opposite of what was asked for.

## 6. How it works

### 6.1 One trace per request, made of spans

A **trace** is one request from the owner; its id is the task's id. A **span** is one timed
piece of work inside it, with a parent, so a trace is a tree. A message that starts no task
(a duplicate, a rejected passcode, "stop" with nothing running) is a trace with one span.

| Layer | Span kind | One span per | Opened in |
|---|---|---|---|
| C | `channel.in` | inbound message: channel, routing result (`started_task`, `queued_task`, `injected_to_active`, `answered_question`, `cancelled`, `replayed_skill`, `rejected_secret`, `replied`) | `TaskRunner.submitMessage` and the other entry points (`startTask`, `replayLastSkill`, `answerQuestion`, `cancelActive`, approval and hand-off decisions) |
| C | `channel.out` | delivery attempt of an outbox row: channel, kind, attempt, wait in the queue, sent or failed, error | `OutboxWorker` |
| C | `channel.edge` | Telegram update or Vapi webhook as it arrives: type, not-the-owner, unauthorized, voice-assistant tool round trip | a tap function passed into `channels/` by `main.ts` |
| C | `call` | phone call: start, end, answered live or by call-back | `PhoneCallCoordinator` |
| – | `task`, `turn` | the task (root) and each turn of the lead; their own time is runner glue | `runTaskLoop` |
| A | `llm` | model call: purpose, agent, model, tokens, cost, stop reason, effort, prompt shape (characters of system, tools and messages; image count) | `TracedLlm`, a wrapper around the `LlmAdapter` |
| T | `tool` | tool call of the lead (`executeSingleTool`, which also runs every script primitive) or of a helper | `taskRunner.ts`, `helpers.ts` |
| T | `script` | `run_script`: purpose, lines and characters of code, primitives used, outcome, limits used; its primitives are child `tool` spans | `handleRunScriptTool` |
| T | `helper` | helper: brief, start URL, status, turns, URLs, wait for memory | `ParallelHelperRunner.runOne` |
| T | `seek.move` | move of the `seek` loop | `seek.ts` |
| T | `gate` | gate decision: rule, allowed / needs approval / refused, level, probe time | `gateAndRunActStep`, the helper check, the `seek` check |
| T | `engine` | browser command (`open`, `snapshot`, `act`, probes): site, time. Commands under 25 ms are counted, not stored **(call)** | a wrapper around `Engine` (lead and each helper) |
| T | `web` | Parallel `search` or `decide` | a wrapper around `WebTools` |
| owner | `wait` | approval, hand-off or question, from request to answer | the existing `TaskEvent` pairs |
| S | (counters) | not spans: store time and call count are added to the span they ran in, and kept per method per minute | a wrapper around `Store` |

Each span also has `self_ms`: its time minus the time its children cover. Layer totals are sums
of `self_ms`, so a tool that waited 50 s on four helpers counts as glue, and the helpers' model
and browser time counts under A and T. Two totals are kept per trace: **wall time** (what the
owner waited) and **work time** (the sum, which is larger when helpers run side by side).

### 6.2 Where the code goes

```
app/
  src/
    monitor/                     NEW layer
      Telemetry.ts               what the runner calls: trace(), span(), event(), count(); a no-op version
      context.ts                 AsyncLocalStorage: the current trace, span and agent
      tracer.ts                  builds spans and self time; hands finished spans to the recorder and the live hub
      recorder.ts                bounded queue, batched writes, drop and count on trouble
      scrub.ts                   size limits, images to references, tokens and secrets removed
      pricing.ts                 price per model, cost per call
      summary.ts, retention.ts   per-trace totals when a task ends; hourly clean-up
      liveHub.ts                 the last 2,000 span events in memory, sent to browsers over SSE
      taps/llm.ts  engine.ts  web.ts  store.ts  events.ts
      http/router.ts             the read API, mounted at /monitor/api
    model/store/pgTelemetry.ts   the only SQL for telemetry (writes, lists, aggregates)
    model/types.ts               + span, summary and tap types
  migrations/006_telemetry.sql
  web/                           NEW: the web app (Console + CATScan), built to web/dist
  scripts/monitor-report.ts      prints one trace as a tree with totals
  scripts/seed-monitor.ts        sample traces for building and reviewing the screens
```

Import rules, added to `architecture.test.ts` as `monitor-boundary` with a self-test **(call)**:

- `monitor/` may import `model/` (types and the `Store` interface), the adapter interfaces it
  wraps (`adapters/llm/Llm`, `adapters/engine/Engine`, `adapters/web/parallel`) and `config`.
  It never imports `channels/`, `runner/`, `auth/` or `main`.
- `runner/` may import `monitor/Telemetry` to open spans. `main.ts` wires the wrappers.
- `channels/`, `adapters/`, `model/` and `auth/` never import `monitor/`. Channels get a tap
  function whose type lives in `model/types`; adapters and the store are wrapped from outside.
- `runner/script/` stays as it is: the sandbox returns a few more numbers in its result.

The wrappers are put on in `main.ts`, the way `createVapiRunnerProxy` already wraps the
runner there. With `MONITOR=off` nothing is wrapped and the runner gets the no-op telemetry.

### 6.3 How a span knows its parent

Node's `AsyncLocalStorage` carries the current trace, span and agent through `await`s, so
call sites do not pass ids around:

```ts
// monitor/Telemetry.ts
interface Telemetry {
  trace<T>(root: TraceStart, fn: () => Promise<T>): Promise<T>;   // a new root; replaces what was there
  span<T>(start: SpanStart, fn: (s: ActiveSpan) => Promise<T>): Promise<T>;
  event(name: string, attrs?: Attrs): void;                      // a marker on the current span
  count(key: string, by: number): void;                          // e.g. store time
}
interface ActiveSpan {
  readonly id: string;
  set(attrs: Attrs): void;
  status(s: "ok" | "error" | "blocked" | "timeout" | "cancelled" | "unknown", error?: string): void;
  payload(p: { input?: unknown; output?: unknown }): void;        // scrubbed, capped, stored apart
}
```

- `span()` records the span when `fn` settles. If `fn` throws, the span is marked `error` and
  the same error is thrown on. Nothing else in `Telemetry` can throw.
- `runTaskLoop` is always entered through `trace()`, because a task is started from inside
  another context in two places: from `submitMessage` (a `channel.in` span) and from the
  previous task's `finishTask` (`startNextQueuedIfAny`).
- Each helper runs inside its own `helper` span with agent `helper-N`, so its model calls and
  steps land under it though all helpers share one `LlmAdapter`.
- Model calls say what they are for: `LlmCallRequest` and `LlmJsonRequest` gain an optional
  `purpose` string, which `AnthropicLlm` ignores and `TracedLlm` records. The twelve call sites
  set it: `loop`, `completion_check`, `helper.turn`, `seek.move`, `compose.entities`,
  `compose.write`, `compose.check`, `scope`, `episode.task`, `episode.conversation`,
  `learning`, `safety_check`. A JSON call without one uses its `schemaName`.
- Calls made after the answer went out (episode, learner) carry `phase: after_answer`, and
  their cost is reported on its own line, as the 2 December spec §11 asks.
- After a restart, a resumed task continues its trace with a `resumed` marker; the spans
  written before the stop are kept.

### 6.4 Storage (migration 006)

Four tables, none with a foreign key to the app's tables, so telemetry can never block a task
write and can be deleted on its own schedule **(call)**:

| Table | Holds | Kept **(call)** |
|---|---|---|
| `trace_spans` | one row per span: ids, layer, kind, name, agent, status, start, `duration_ms`, `self_ms`, model and token columns, `cost_usd`, `site`, a reference to the `llm_calls` / `tool_calls` / `messages` / `outbox` row it mirrors, and `attrs` JSONB for the rest | 180 days |
| `trace_payloads` | the large parts, one row per span that has them: prompt and reply of a model call, input and result of a helper's tool call. System prompts and tool definitions are stored once by hash | 14 days |
| `trace_summaries` | one row per trace: channel, goal, status, the times (queue, first progress, work, waiting for the owner, delivery, end to end), time per layer, calls, tokens, cost (answer and after-answer apart), tool errors, helpers, scripts, turns, gate blocks, approvals, hand-offs, code version, settings stamp | kept |
| `monitor_metrics` | small time series, one row per minute and name: store time per method, free memory against the guard's floor, queue lengths, dropped spans | 30 days |

- Spans are written when they end. What is running now comes from memory (the live hub), so
  nothing has to be updated in place.
- The lead's tool inputs and results are **not copied**: the span points at its `tool_calls`
  row. The same for inbound and outbound message text (`messages`, `outbox`).
- The settings stamp is the commit hash read at start, the model per role (`PLANNER_MODEL`,
  `HELPER_MODEL`, `SEEK_MODEL`) and the `settings` row.
- Size, as a guide: a 40-turn task is a few hundred spans and about 1 MB of compressed
  payloads. `MONITOR_PAYLOADS=full|summary|off` and `MONITOR_PAYLOAD_DAYS`,
  `MONITOR_SPAN_DAYS` change the defaults.

### 6.5 Never in the way

- On the task's path a span costs building one object and pushing it on a list. No database
  call is awaited there.
- The recorder writes a batch every 500 ms or 200 spans. A failed batch is tried once more,
  then dropped and counted; the count is shown on the System screen.
- The queue is capped (10,000 spans, 32 MB of payloads). Over the cap, payloads go first,
  then the oldest spans.
- On shutdown the queue is flushed with a 2-second limit.
- The 1 % budget is measured in phase 5 by running the same scripted task with and without
  `MONITOR=off`.

### 6.6 Secrets and privacy

Telemetry stores only what the app already stores or already sends to a model, minus this
list. Each rule has a unit test:

1. Images in a prompt become `{type: "image", bytes, mediaType}`. The picture is shown from
   the screenshot file of the tool call that took it, and only for screenshots the runner
   already treats as safe to show (not `hasSensitiveValue`, nothing from the portal).
2. In any URL under `/approve/` or `/portal/`, the token is replaced by `…`.
3. A message rejected as a passcode is recorded as its routing result and length only.
4. No request headers, API keys, environment values, Vapi webhook bodies (type and ids only),
   passcode or authenticator input.
5. A hand-off is recorded as start, end and outcome. Nothing typed or shown in the portal.
6. Each side of a payload is cut at 256 KB with a note of its real size.

Stored prompts contain what the model saw, including the owner's saved details (name, area).
They stay on the server, on the private port, for 14 days (§11, question 3).

The monitoring API is mounted only on the panel app (port 4200), never on the public app
(port 4300). No login is added **(call)**: the exposure is the same as today's panel.

### 6.7 Cost

Prices live with the models on the settings page (§7.4): each model of each provider has a
price per million tokens for input, output, cache read and cache write. The built-in
Anthropic models are seeded from Anthropic's pricing page at build time, never from memory,
and the owner can edit them. Cost is computed when the span is recorded and stored with it.
A model without a price gets no cost and a warning on the System screen. Parallel and Vapi
calls are counted, not priced.

### 6.8 Corrections from the plan review (8 December 2026)

An independent read of this plan against the code found these. They override §6.1-§6.5 where
they conflict **(call)**:

- **First update** means the first owner-visible message after the inbound one that is not
  the immediate routing acknowledgement (an outbox row, a line spoken by
  `PhoneCallCoordinator`, or `send_message`). With none before the answer, it equals the
  answer time. The runner is not changed to create progress messages.
- **A kill** loses the spans open at that moment. On resume the same trace continues under a
  new root marked `resumed`, and finished orphans are re-attached to it. Owner-wait time and
  approval and hand-off counts come from the `approvals` and `handoffs` tables and the
  question events, so they survive a restart.
- **Trace roots** open in all six task launchers (`launchReplayTask` and the four resume paths
  included), not only `runTaskLoop`. The scope classifier runs in `createAndMaybeStartTask`
  before the trace exists, and outbox delivery runs from a timer: both get the task id passed in.
- **Memory model calls** (both episode calls, the learner, the safety filter) use
  `MemoryJsonCompleter` in `model/`, which needs `purpose` too. `LlmJsonResponse` gains a
  `stopReason` (`anthropic.ts`).
- **`messages` holds only inbound owner messages.** On the phone, `PhoneCallCoordinator`
  marks outbox rows sent itself and speaks through `postControl`: `channel.out` is recorded
  there. Telegram and Vapi acknowledgements go straight to the channel and are covered by
  the edge taps.
- **Full approvals** (`auth/approvalPage.ts`) and portal Resume and Cancel
  (`runner/portal/router.ts`) write the store directly; the runner sees them by polling every
  50 ms. Their `wait` spans close where the runner observes the resolution. A question
  cancelled while waiting closes its `wait` span as `cancelled`.
- **Helper statuses** are done, blocked, timeout, failed and cancelled. A memory stop is
  `blocked` with `attrs.reason = "memory"`. Nothing detects bot checks for helpers today
  (`detectVerificationGate` runs only on the lead's snapshots); helper bot checks are counted
  only if that check can run cheaply on a helper's snapshot.

## 7. What the owner sees

One web app on port 4200 with two areas and one design system **(call)**:

### 7.1 CATScan (monitoring), at `/monitor`

Every screen shares a time range, filters kept in the address (so a view can be bookmarked),
and an export button. Every number opens the traces behind it.

| Screen | Shows | Helps decide |
|---|---|---|
| **Overview** | the four CATS layers as a live map with calls, share of time, errors and cost in each; requests, success rate, median and p95 time to answer, time to first update, cost per request, cache hit rate; trends | where to look first |
| **Traces** | every request: channel, goal, status, time, cost, turns, helpers, scripts, code version; filter and sort by any of them; group by code version or model settings to compare before and after | whether a change helped |
| **Trace** | one request as a timeline of every span across the lead, helpers and scripts; time per layer; a side panel with the prompt, reply, tool input and result, screenshot and gate decision of the selected span | why this run was slow, costly or wrong |
| **Models** | per role and model: calls, tokens (fresh input, cache read, cache write, output), cost, p50 and p95 time, stop reasons, errors; cache hit rate; input size by turn number; largest and slowest calls | which model and effort per role; whether the prompt cache works; whether context grows too fast |
| **Tools** | per tool: calls, errors, p50 and p95, share of time; gate decisions by rule; approvals and how long they waited; helpers by outcome (done, blocked, timeout, failed, memory); `seek` found rate and moves; per site: page-open and page-read times, bot checks, hand-offs | which tool or site to fix; how many helpers are worth running |
| **Scripts** | every `run_script`: the owner's request, the purpose, the code, outcome, time, calls and primitives used; outcome mix; why scripts stop (approval, block, hand-off, timeout, call cap, memory, error); turns per task with and without a script | what kind of code the lead writes for which request, and whether it saves turns |
| **Channels** | per channel: messages in and how they were routed, wait in the queue, time to first update and to answer, deliveries out with failures and retries; phone: calls, answered live or by call-back, voice-assistant tool round trips; the paths requests take (in on phone → task → out on phone and Telegram) | which channel is slow or loses messages |
| **Store** | time and calls per store method; size and rows of every table; memory: episodes, skills, facts, retrieval hits and tokens packed; telemetry's own size and clean-up | whether the database or memory costs time |
| **System** | free memory against the guard's floor, helpers refused for memory, queue lengths, dropped spans, uptime and restarts, code version, models per role, missing prices | whether the server or the monitoring itself is the limit |

Sketches (layout, not look):

```
 CATScan    Overview  Traces  Models  Tools  Scripts  Channels  Store  System      [Last 24 h v]  (o) live

 Requests 42    Done 86 %    Answer p50 1m 48s    First update 9s    Cost $3.12 ($0.07 / request)    Cache 71 %

 +- CHANNEL --------+     +- AI ----------------+     +- TOOLS ---------------+     +- STORE ----------+
 | 51 in / 97 out   | --> | 1,204 calls         | --> | 2,310 calls           | --> | 18.4k operations |
 | 2 % of time      |     | 58 % of time        |     | 37 % of time          |     | 3 % of time      |
 | 1 failed send    |     | p95 6.1 s  $3.12    |     | 4.2 % errors          |     | p95 11 ms        |
 +------------------+     +---------------------+     +-----------------------+     +------------------+
   waiting for you: 6m 10s in 3 requests                                             runner glue: 1 %

 Time to answer, p50 and p95 by hour      Cost by role by day      Slowest tools | Costliest roles | Sites that block
```

```
 < Traces    "Which theater near Berkeley has the most back-row seats ..."     phone  done  2m 31s  $0.19  72afffc
 Channel 1 %   AI 61 %   Tools 35 %   Store 2 %   |  waited for you 0s  |  first update 8s  |  14 model calls, 31 tool calls

 0s            30s            60s            90s            120s           150s
 channel.in    phone -> started_task
 turn 1        ### loop (opus) 4.1s     # web_search 2.0s
 turn 2        ## loop                  ###################### run_helpers 58s
   helper 1      # llm  # observe  ## llm  ### seek ...                         done
   helper 2      # llm  ## act  [gate refused: helper-send] ...                 blocked
 turn 3        ## loop   ###### run_script 9.8s (5 calls)
 turn 4        # loop    | finish   ## completion_check 1.9s
 channel.out   phone (live) 0.4s   telegram 0.3s
                                              [ selected span:  Prompt | Reply | Input | Result | Screenshot | Gate ]
```

```
 run_script   "compare showtimes on three sites"   ok   9.8 s   5 calls        asked: "Which theater near Berkeley ..."
 +- code -------------------------------+   +- calls ---------------------------------------+
 | 1  const r = await search([...])     |   | 1  search            2.0 s   ok               |
 | 2  const pages = await parallel(     |   | 2  observe  \                                 |
 | 3    () => observe(), ...            |   | 3  observe  /  side by side   1.4 s   ok      |
 | ...                                  |   | 4  act               5.1 s   ok               |
 +--------------------------------------+   +-----------------------------------------------+
 returned: {"best": "AMC Bay Street 16", ...}        limits used: 9.8 of 90 s, 5 of 40 calls       [open the turn that wrote it]
```

### 7.2 CATS Console (the panel), at `/`

Everything today's panel does, kept **(owner: "the web panel")**:

- the request box with Run, Replay last and Stop;
- the approval banner (Approve, Deny, or the link to the full approval page), the question
  banner with its answer box, the hand-off banner with the portal link, the queue;
- the running task: goal, criteria and checked facts, next step, steps with filters and
  search, timeline, memory lookups, elapsed time, model calls, tokens, step health;
- the live browser picture with its refresh interval, pause, refresh, expand and copy-address.

Added:

- **helper cards** while helpers run: brief, current step, status and latest screenshot;
- cost next to tokens;
- **recent runs from the database**, so they survive a restart, each opening its trace in CATScan.

The console keeps the panel's existing API (`/api/task`, `/api/cancel`, `/api/replay`,
`/api/answer`, `/api/approval`, `/api/browser/frame`, `/events`, `/api/dashboard`, `/state`), which stays
in `channels/panel/server.ts`, and reads history and helper activity from `/monitor/api`.

```
 CATS Console                                                    (o) running, phone            CATScan >
 [ Ask the agent ...                                                    ]  [Run] [Replay last] [Stop]
 ! Needs you: approve "Place order, $24.50 on fandango.com"     [Approve] [Deny]
 +- Now ------------------------------------+   +- Browser, live ------------------------------+
 | goal; criteria: done, done, open; next   |   |                                              |
 | turn 6   1m 12s   $0.11   18 steps       |   |                live picture                  |
 | Steps | Timeline | Memory                |   |                                              |
 +- Helpers --------------------------------+   +----------------------------------------------+
 | 1 fandango  reading   2 amc  blocked     |     Queue (2)        Recent runs  (open in CATScan)
 +------------------------------------------+
```

### 7.3 The look

The 2 December spec said to keep the panel's warm paper style. The owner now asks for an
enterprise product **(owner)**, so that style is replaced. Direction **(call, to confirm on
mockups in phase 0)**: data first, dense and calm; light and dark; one accent colour; numbers
in tabular figures; machine text (URLs, code, ids) in a mono face; keyboard access to
everything, with a command palette. The status colours keep today's meanings, so nothing has
to be relearned: amber means the agent needs you, green done, red failed.

Technology **(call)**: React, Vite and TypeScript in `app/web/`, built to static files that
Express serves. API types are imported from `app/src/model/types.ts` as types only, so the
server and the screens cannot drift apart. This adds one step to a deploy:
`npm run build:web` before the restart. `npm start` is unchanged and says so plainly when the
build is missing. The old single-file panel stays at `/legacy` until the owner confirms the
new console, then it is deleted.

### 7.4 Settings, at `/settings` **(owner)**

The owner adds third-party models: "a setting page, where I can add third party models, with
its base URL and API key, and other configuration relevant to it" **(owner)**.

- **Providers.** Name, kind (`anthropic` or `openai_compatible`, which covers OpenAI,
  OpenRouter, Together, Groq, Ollama, vLLM, LM Studio and most others), base URL, API key,
  extra headers, timeout, retries, enabled. The key is encrypted with `AUTH_ENCRYPTION_KEY`
  (AES-256-GCM, `auth/crypto.ts`) and is never sent back; the page shows its last 4
  characters. The built-in Anthropic provider uses `ANTHROPIC_API_KEY` from the environment
  and cannot be deleted. A **Test connection** button makes one tiny call.
- **Models per provider.** Id, label, context window, max output, capabilities (vision, tool
  calling, JSON schema, effort) and prices. The code adapts to capabilities: no screenshots
  to a model without vision, JSON asked for in the prompt when there is no JSON schema mode.
- **Model per role.** Orchestrator, helper, seek, compose, finish checker, memory; each with
  provider, model, effort and max tokens. Calls are routed by their purpose tag (§6.3), so
  the runner does not change. A role whose model lacks tool calling cannot be the
  orchestrator, helper or seek (refused with a message).
- **Limits.** Helpers at once, helper time and turns, helper rounds, seek moves.
- Read at run time on the next model call; no restart. With nothing saved, everything runs
  exactly as today (env `PLANNER_MODEL`, `HELPER_MODEL`, `SEEK_MODEL`).
- Shapes: `app/src/model/providers.ts`. Code: `adapters/llm/openaiCompat.ts` (the wire
  protocol, `fetch`, no new SDK), `runner/settings/` (the routing `LlmAdapter`, the service
  and the `/settings/api` router), migration `007_model_settings.sql`.
- Like the rest of port 4200, the page has no login; keys never leave the server.

## 8. Build plan

Branch `feat/monitoring` **(call)**, one commit per task, tests written first for the capture
code. Each phase ends with its tests passing and a short note of what was built and decided.
Times are rough, for an agent doing the work.

| Phase | What | Rough time |
|---|---|---|
| 0 | The look: mockups for the owner to pick from | 1 h |
| 1 | Capture: everything recorded, nothing shown yet | 4 h |
| 2 | The read API and the live feed | 1.5 h |
| 3 | The CATScan site | 5 h |
| 4 | The console | 3 h |
| 5 | Ship: docs, deploy, live check, overhead | 1.5 h |
| 6 | Settings: providers, models per role, limits (§7.4); built beside phase 1 | 3 h |

### Phase 0: the look

- Static HTML mockups with sample numbers of four screens: Overview, Trace, Scripts, Console,
  in two directions. No app code.
- **Done when** the owner has picked one; its colours, type and spacing are written down as
  the design tokens for phase 3.

Phase 0 and phase 1 do not depend on each other and can run at the same time.

### Phase 1: capture

| Task | Files | Tests |
|---|---|---|
| 1.1 Types, migration, store | `model/types.ts`, `migrations/006_telemetry.sql`, `model/store/pgTelemetry.ts`, `model/store/Store.ts` (`store.telemetry`), `test/fakes/store.ts` | migration in the applied list; spans, payloads and summaries round-trip; retention deletes by age |
| 1.2 Monitor core | `monitor/Telemetry.ts`, `context.ts`, `tracer.ts`, `recorder.ts`, `scrub.ts`, `pricing.ts` | nesting; side-by-side children; self time; a throwing `fn`; batching; drop on overflow; a failing store never reaches the caller; each scrub rule of §6.6; cost per call |
| 1.3 AI layer | `adapters/llm/Llm.ts` (`purpose`), `monitor/taps/llm.ts`, the twelve call sites | every purpose of §6.3 appears with tokens and cost; a failed call is an `error` span and still throws; images become references |
| 1.4 Tools layer | `runner/taskRunner.ts` (task, turn, tool, script, gate), `runner/helpers.ts`, `runner/seek.ts`, `runner/script/` (extra numbers in the result), `monitor/taps/engine.ts`, `monitor/taps/web.ts` | a scripted run with the fakes (lead turns, two helpers, a script using `parallel`, a `seek`, a refused click) yields the exact span tree; script children sit under the script |
| 1.5 Channel layer | `runner/taskRunner.ts` (entry points), `runner/outbox.ts`, `runner/phoneCalls.ts`, `monitor/taps/events.ts`, tap functions in `channels/telegram.ts` and `channels/vapi.ts` | each routing result gives the right `channel.in`; a retried delivery gives two `channel.out` spans; a rejected passcode stores no text; approval, hand-off and question give `wait` spans |
| 1.6 Store layer and gauges | `monitor/taps/store.ts`, a sampler in `monitor/` | store time lands on the span it ran in; transactions are covered; telemetry's own writes are not counted |
| 1.7 Totals and clean-up | `monitor/summary.ts`, `monitor/retention.ts`, `main.ts` wiring, `MONITOR=off` | a finished task has a summary whose totals equal its spans; after-answer cost is apart; with `MONITOR=off` the same scripted run writes nothing and ends the same |
| 1.8 Rules and a report | `test/architecture.test.ts` (`monitor-boundary`), `scripts/monitor-report.ts` (`npm run monitor:report -- <task id or "last">`) | the self-test blocks a forbidden import |

**Done when** all tests pass, a kill-and-resume run keeps one trace with no duplicate spans,
and `monitor:report` prints a real task from the server as a tree with totals that agree with
its `llm_calls` and `tool_calls` rows.

### Phase 2: the read API and the live feed

- `monitor/http/router.ts` under `/monitor/api`: `overview`, `traces`, `traces/:id`,
  `spans/:id` (with payload), `models`, `tools`, `tools/sites`, `gate`, `helpers`, `scripts`,
  `scripts/:id`, `channels`, `channels/paths`, `store`, `system`, `export` (CSV and NDJSON),
  `screenshot` (files under the screenshot folder only), `live` (SSE).
- All of them take `from` and `to`; lists page with a cursor.
- `scripts/seed-monitor.ts` fills a database with a few hundred realistic traces.
- **Tests:** every endpoint against the fake store; export shape; the screenshot route refuses
  paths outside its folder; the router is mounted on the panel app only.
- **Done when** the seeded database answers every endpoint.

### Phase 3: the CATScan site

- `app/web/`: project, design tokens from phase 0, the shell (navigation, time range, filters
  in the address, command palette, light and dark).
- Screens in this order, each usable when finished: Traces and Trace, Overview, Models,
  Tools, Scripts, Channels, Store, System.
- Loading, empty and error states on every screen; export on every table.
- **Tests:** a browser smoke test on the seeded data: Overview loads, a trace opens, a span's
  prompt and result show, a script shows its code and calls.
- **Done when** the owner has clicked through it on the seeded data.

### Phase 4: the console

- The list of §7.2 rebuilt in the shell, on the existing panel API.
- Helper cards from the live feed; recent runs from the database; cost.
- **Tests:** the panel tests in `test/channels.test.ts` pass unchanged; a browser smoke test
  runs a task against the fakes, answers a question and taps an approval.
- **Done when** the owner confirms nothing from the old panel is missing; then `/legacy` and
  the old HTML are removed.

### Phase 5: ship

- README and `RUNBOOK.md`: the build step, the `MONITOR_*` settings, retention, the tables
  for people who want SQL.
- Deploy on the server; one real request from the panel, one from Telegram and one phone
  call, each checked in CATScan against `llm_calls`, `tool_calls` and `outbox`.
- The overhead measurement of §6.5.

## 9. How it is verified

- **Capture is right:** the scripted-run test of task 1.4 is the centre: it fixes the whole
  span tree for one run. Totals are checked against the existing tables on a real task.
- **Capture is harmless:** `MONITOR=off` gives an identical run; a store that throws on every
  telemetry write changes nothing; the kill-and-resume tests in `test/killResume.test.ts`
  still pass.
- **Nothing secret is stored:** the scrub tests, plus a test that runs a task with a passcode
  message, an approval and a hand-off and then searches every telemetry row for the passcode,
  the tokens and base64 image data.
- **The layers hold:** `architecture.test.ts` with the new rule.
- **The screens are true:** the smoke tests, and a hand check of one real trace against the
  database.
- Known failures that predate this work (from the kick-off note): one `phone.test.ts`
  call-back test; `store.test.ts` migration and `killResume.test.ts` can time out under the
  full suite and pass alone.

## 10. Left to the builder

Column types and indexes; the SQL of the aggregates; batch sizes and caps within §6.5; which
`Engine` methods get a span; the chart library; the component structure and token names; the
wording in the screens; the shapes of the seeded data; how lists page; how `monitor:report`
lays out its tree.

## 11. Owner answers, 8 December 2026

1. Build it into the app, as long as nothing stops it running on the cloud server **(owner)**.
   Langfuse and react-admin are dropped.
2. Keep the warm paper style, with an enterprise look **(owner)**, designed with the
   frontend-design skill. Direction: the warm palette and Recursive kept; dense, structured
   screens; one signature element, the CATS strip (four segments sized by each layer's share
   of time) on the Overview and every trace **(call)**. Phase 0 mockups are folded into
   phase 3: the owner reviews the built screens on seeded data.
3. Full prompts kept 14 days **(owner)**.
4. Add the settings page, with third-party models **(owner)**: §7.4, phase 6.
5. The names are fine for now **(owner)**.

## 12. Calls made while writing this

Change any of them freely.

- One trace per task; a message that starts no task is its own one-span trace.
- A small tracer of our own on `AsyncLocalStorage`, with OpenTelemetry's field names, not the
  OpenTelemetry SDK.
- Spans are written when they end; live state comes from memory.
- Telemetry tables have no foreign keys and their own retention; `llm_calls` and `tool_calls`
  are untouched.
- The lead's tool payloads and message texts are referenced, not copied.
- Store operations are counters and per-minute totals, not spans.
- Browser commands under 25 ms are counted, not stored.
- Retention: payloads 14 days, spans 180 days, summaries kept, metrics 30 days.
- No login; the same private port as the panel; never on port 4300.
- React, Vite and TypeScript in `app/web/`; one more deploy step.
- One web app for the console and CATScan, with the old panel at `/legacy` during the change.
- Helper cards show the latest screenshot, not a live stream.
- Prices come from a checked-in file filled from the provider's pricing page.
- Branch `feat/monitoring`.
