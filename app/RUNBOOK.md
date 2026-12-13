# Agent App Operations Runbook (Windows)

All commands below run from the `app/` directory (`f:\agentic_browser\app`).

---

## 1. Prerequisites

- **Node.js 22+** and **npm**
- **Docker Desktop** (for local Postgres)
- **Google Chrome** installed (default path: `C:\Program Files\Google\Chrome\Application\chrome.exe`)
- **`agent-browser`** native CLI available on `PATH`
- **Tunnel CLI** (`tailscale` Funnel or `cloudflared`) if using Vapi phone calls, remote `/approve`, or remote `/portal`

Install dependencies if not already installed:

```powershell
npm install
```

---

## 2. Database Setup (Docker Postgres on port `55432`)

Start a Postgres 16 container bound to host port `55432`:

```powershell
docker run -d `
  --name agent-app-pg `
  -e POSTGRES_USER=postgres `
  -e POSTGRES_PASSWORD=postgres `
  -e POSTGRES_DB=agent_app `
  -p 55432:5432 `
  postgres:16
```

Create `app/.env` from `app/.env.example`:

```powershell
Copy-Item .env.example .env
```

Generate a 32-byte hex `AUTH_ENCRYPTION_KEY`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Edit `app/.env` and set at minimum:

- `DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/agent_app`
- `AUTH_ENCRYPTION_KEY=<generated-64-hex-chars>`
- `ANTHROPIC_API_KEY=<your-anthropic-api-key>`
- Optional channels & fallback email:
  - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`
  - `VAPI_API_KEY`, `VAPI_ASSISTANT_ID`, `VAPI_WEBHOOK_SECRET`, `VAPI_PHONE_NUMBER_ID`, `OWNER_PHONE_NUMBER`
  - `MAIL_FROM`, `OWNER_EMAIL`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`

---

## 3. Run Database Migrations

```powershell
npm run migrate
```

Verify migrations are tracked in `schema_migrations` (the app also runs pending migrations automatically on startup).

---

## 4. Configure Passcode & Authenticator (2FA)

Before approving payments or account-changing actions, initialize the owner passcode and TOTP authenticator secret from the local terminal:

```powershell
npm run setup-auth
```

Follow the prompts to:
1. Set your owner passcode (stored as an Argon2id hash in `auth_secrets`).
2. Generate and scan the TOTP `otpauth://` secret in your authenticator app (stored AES-256-GCM encrypted using `AUTH_ENCRYPTION_KEY`).

---

## 5. Tunnel & Vapi Phone Sync

1. Start an HTTPS tunnel pointing at `VAPI_PORT` (`http://127.0.0.1:4300`):
   - **Tailscale Funnel:**
     ```powershell
     tailscale funnel 4300
     ```
   - **Cloudflared quick tunnel:**
     ```powershell
     cloudflared tunnel --url http://127.0.0.1:4300
     ```
2. Save the HTTPS base URL (no trailing slash) into `app/.tunnel-url` or set `PORTAL_BASE_URL` in `app/.env`.
   - Both `/approve` and `/portal` are mounted on `VAPI_PORT` (`4300`) as well as `PANEL_PORT` (`4200`), so tunnel links work for Vapi webhooks, approvals, and human verification handoffs.
3. Sync the Vapi assistant configuration (`VAPI_FIRST_MESSAGE`, `VAPI_SYSTEM_PROMPT`, `VAPI_TOOLS`, `silenceTimeoutSeconds: 600`, `maxDurationSeconds: 3600`, `serverMessages: ["tool-calls", "status-update", "end-of-call-report"]`):

   ```powershell
   npm run vapi:sync
   ```

   *(You can also pass `--url https://your-tunnel.example` explicitly.)*

---

## 6. Build the Web Pages, Then Start the App

The console, CATScan and Settings pages are a separate web build in `app/web/`. Build them after `npm install` and after every pull that changes `app/web/`:

```powershell
npm run build:web
```

`build:web` installs the packages of `app/web/` and writes `app/web/dist`. The app looks for that build once, at start, so start or restart the app after the first build.

- **Direct start (development / interactive):**
  ```powershell
  npm start
  ```
- **Supervised start (auto-restarts on crash with 3s backoff):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\supervise.ps1
  ```
- **Linux service (README, step 9):**
  ```bash
  npm run build:web
  sudo systemctl restart agentic-browser
  ```

At start the app logs `CATScan monitoring: on (payloads full)`, or the mode and payload setting you chose. When the build is missing it also logs this line, and `/monitor` and `/settings` answer `503` with the same advice:

```text
[web] The console and CATScan are not built, so / shows the old panel and /monitor and /settings show a notice. Run `npm run build:web` in app/, then restart.
```

On first run (when `persona_facts` is empty), `src/main.ts` imports `app/profile.json` into `persona_facts` if that file exists. Any pending or interrupted tasks are resumed via `runner.resumePending()`, and the transactional `OutboxWorker` drains unsent deliveries.

---

## 7. Pages on the Panel Port

The panel app listens on `127.0.0.1` at `PANEL_PORT` (default `4200`) and serves these pages:

| Address | Page |
|---|---|
| `/` | The CATS Console: tasks, helpers, questions, approvals and recent runs. Without a build, the old panel. |
| `/legacy` | The old single-file panel. |
| `/monitor` | CATScan: traces, models, tools, scripts, channels, store and system screens. |
| `/settings` | Model providers and their models, the model per role, the limits, and the owner's time zone. |

Every page and API on this port needs a signed-in session, except `/approve` and `/portal`, which use their one-time links. The app mounts them only on the panel app, never on the phone app at `VAPI_PORT` (`4300`).

| Address | Who |
|---|---|
| `/login`, `/invite/<token>` | Anyone with the page. |
| `/account` | Any signed-in user: password, authenticator, phone, sessions. Admins also invite here. |
| `/settings`, `/settings/api` | Admins and the owner. A change needs the password or authenticator code from the last 10 minutes. |
| `/monitor`, `/monitor/api` | Every signed-in user. A member sees only their own runs, spans, screenshots and live feed. Admins and the owner see everyone's. `/monitor/api/system` and `/monitor/api/store` describe the whole process, so they are admin-only. |
| `/`, `/api/*`, `/events`, `/legacy` | Every signed-in user, each in their own harness: their tasks, questions, approvals and event stream. |
| `/admin/api` | Admins and the owner: `GET users`, `POST invites`, `POST users/<id>/disable`, `PUT users/<id>/role`. |

Set up the owner once, after the app has started on this version (it applies migration 009):

```bash
npm run user:bootstrap
```

It asks for a username, phone, password and, if there is none yet, an authenticator. The authenticator you set up with `setup-auth` carries over: sign-ins and money approvals both ask for its code. Running it again changes nothing.

Invite someone (the link works once, for 7 days):

```bash
npm run user:invite -- --role member --phone +14155550123
```

The link starts with the public base URL the approval and portal links use (`PORTAL_BASE_URL`, else `app/.tunnel-url`): the sign-up pages (`/invite/:token`, `/login`, `/logout`, `/account`) are served on the public port 4300 as well as on the panel.

The owner and admins can also ask for an invite without the terminal. The link goes only to the requester's own linked Telegram chat, or to their confirmed email:

- Telegram, from a linked chat: `/invite +14155550123`, `/invite +14155550123 admin` (owner only), `/invite +14155550123 email`.
- Phone: "invite +1 415 555 0123". The assistant reads the number back, then says where the link went. It never reads a link aloud.
- Panel: the invite form on `/account` shows the link, or sends it to your Telegram or email.

Members cannot invite. The browser agent has no invite tool.

The session cookie is `__Host-sid` with `Secure`, so browsers keep it only over HTTPS or on `localhost`. Open the panel at `http://localhost:4200` through an SSH tunnel, or over HTTPS with `tailscale serve`:

```bash
ssh -L 4200:127.0.0.1:4200 user@server
```

> Never publish port 4200 with Tailscale Funnel, Caddy or any other public proxy. Publish only port 4300.

### One harness per user

Each user's tasks, memory (persona, episodes, knowledge, skills), approvals, hand-offs and monitor rows carry their `user_id`, and nothing else reads them:

- The app's store for a user filters every query on that user, and its Postgres connection runs as the role `agent_rls` with `app.user_id` set to that user. Row-level security on the 18 harness tables (migration 010) then hides every other user's rows even from a query that forgets its filter. Migrations and the admin scripts (`user:bootstrap`, `user:invite`, `memory`, `migrate`) connect as the superuser and are not limited this way.
- Tasks run one at a time across all users, in the order they were asked. Each task, its events and its spans are tagged with its user.
- The owner's tasks use the shared visible browser (`BROWSER_CDP`), Telegram and the phone. A member's tasks launch a fresh Chromium of their own (headless when `BROWSER_HEADLESS=true`) and reach the member only on the panel. Per-user browser profiles (P5) and linked channels (P4) come later.
- Approvals check the approving user's own passcode and authenticator. A member who has not set an approval passcode cannot pass a full (money) approval yet.

`agent_rls` is created by migration 010 without a password. The app reaches it with `SET ROLE` at connect time (`-c role=agent_rls`), so `DATABASE_URL` can stay the superuser it is today. Another database user can run the app only if it is a member of `agent_rls` (`GRANT agent_rls TO <user>`).

Check isolation on a running staging copy (it seeds two members and an admin into that copy's database, and refuses the live one):

```bash
npm run staging
npm run idor:sweep
npm run staging:stop
```

---

## 8. CATScan Monitoring

CATScan records every model, browser, web, store and channel call of every request as spans in Postgres. The pages at `/monitor` read them.

### Settings

Set these in `app/.env` and restart the app. They are read once, at start.

| Variable | Default | What it does |
|---|---|---|
| `MONITOR` | `on` | `off` records nothing, runs no clean-up, and makes `/monitor/api` answer `503`. Any other value means `on`. |
| `MONITOR_PAYLOADS` | `full` | `full` stores prompts and replies. `summary` stores only the reply or result. `off` stores neither. Any other value means `full`. |
| `MONITOR_PAYLOAD_DAYS` | `14` | Days to keep `trace_payloads` rows. |
| `MONITOR_SPAN_DAYS` | `180` | Days to keep `trace_spans` rows. |
| `MONITOR_METRIC_DAYS` | `30` | Days to keep `monitor_metrics` rows. |
| `OWNER_TIMEZONE` | `UTC` | The owner's IANA time zone, for example `America/New_York`. It sets "today" for the lead and the finish check. A time zone saved on `/settings` overrides it. An unknown name stops the app at start. |

A days value that is not a positive number falls back to its default.

### Retention

Stored prompts contain what the model saw, including the owner's saved details. They are kept 14 days (`MONITOR_PAYLOAD_DAYS`).

The app deletes old telemetry one minute after start, then every hour, from three tables:

| Table | Deleted when | Holds |
|---|---|---|
| `trace_payloads` | `created_at` is older than `MONITOR_PAYLOAD_DAYS` (14) | Prompts and replies of model calls, and a helper's tool input and result. Each side is cut at 256 KB. |
| `trace_spans` | `started_at` is older than `MONITOR_SPAN_DAYS` (180) | One row per finished span: timing, status, model, tokens and cost. |
| `monitor_metrics` | `minute` is older than `MONITOR_METRIC_DAYS` (30) | Per-minute totals: store time per method, free memory, queue length and dropped spans. |

- `trace_summaries` rows (one per request) are never deleted.
- A system prompt or tool list that many calls share is stored once in `trace_payloads`. While calls still use it, the app moves its `created_at` forward, at most once an hour, so it is not deleted.
- The clean-up runs only while monitoring is on. With `MONITOR=off`, rows already stored stay until you turn monitoring on again.
- The clean-up does not touch the app's own tables (`llm_calls`, `tool_calls`, `messages`, `outbox`).
- Each pass adds the number of deleted rows to `monitor_metrics` as `telemetry.cleanup.spans`, `telemetry.cleanup.payloads` and `telemetry.cleanup.metrics`. A failed pass adds 1 to `telemetry.cleanup.errors`. The Store screen shows when the last pass ran.

### Tables for SQL

Open `psql` in the Postgres container from the README:

```bash
docker exec -it agent-app-pg psql -U postgres agent_app
```

The telemetry tables come from `migrations/006_telemetry.sql`. They have no foreign keys to the app's tables.

| Table | Key | Columns you will use |
|---|---|---|
| `trace_spans` | `span_id` | `trace_id` (the task id), `parent_span_id`, `kind`, `layer`, `name`, `agent`, `phase`, `status`, `started_at`, `duration_ms`, `self_ms`, `model`, the four token columns, `cost_usd`, `site`, `ref_table` and `ref_id` (the app row the span points at), `attrs` |
| `trace_payloads` | `span_id`, or `sha256:<hex>` for a shared part | `trace_id`, `input`, `output`, `input_bytes`, `output_bytes`, `created_at` |
| `trace_summaries` | `trace_id` | `task_id`, `channel`, `status`, `started_at`, `ended_at`, `code_version`, `settings_hash`, `wall_ms`, `cost_usd`, and `summary` (JSON with the goal, the times, time per layer, calls, tokens and costs) |
| `monitor_metrics` | `name`, `minute` | `value`, `count` |

`kind` is one of `channel.in`, `channel.out`, `channel.edge`, `call`, `task`, `turn`, `llm`, `tool`, `script`, `helper`, `seek.move`, `gate`, `engine`, `web` or `wait`.

The settings tables come from `migrations/007_model_settings.sql` and `migrations/008_owner_time_zone.sql`:

| Table | Holds |
|---|---|
| `model_providers` | One row per provider: `name`, `kind` (`anthropic` or `openai_compatible`), `base_url`, `api_key_enc` (AES-256-GCM with `AUTH_ENCRYPTION_KEY`), `key_hint` (the key's last 4 characters), `headers_json`, `timeout_ms`, `max_retries`, `enabled`, `builtin`, `models_json` |
| `model_settings` | One row (`id = 1`): `roles_json` (model per role), `limits_json` (`NULL` means the defaults), `time_zone` (`NULL` means `OWNER_TIMEZONE`) |

With no providers, no roles and no limits saved, the app runs on `PLANNER_MODEL`, `HELPER_MODEL` and `SEEK_MODEL` from the environment.

The 10 slowest requests of the last day:

```sql
SELECT trace_id, channel, status, wall_ms / 1000.0 AS seconds,
       round(cost_usd::numeric, 3) AS usd, summary->>'goal' AS goal
FROM trace_summaries
WHERE started_at > now() - interval '1 day'
ORDER BY wall_ms DESC
LIMIT 10;
```

Model calls per model over the last 7 days:

```sql
SELECT model, count(*) AS calls,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50_ms,
       sum(input_tokens) AS input_tokens, sum(cache_read_tokens) AS cache_read_tokens,
       round(sum(cost_usd)::numeric, 2) AS usd
FROM trace_spans
WHERE kind = 'llm' AND started_at > now() - interval '7 days'
GROUP BY model
ORDER BY usd DESC NULLS LAST;
```

The saved model settings:

```sql
SELECT roles_json, limits_json, time_zone FROM model_settings;
SELECT id, name, kind, base_url, key_hint, enabled FROM model_providers;
```

### Scripts

| Command | What it does |
|---|---|
| `npm run monitor:report -- <task id or last>` | Prints one trace as a tree with its totals, then checks the totals against the task's `llm_calls` and `tool_calls` rows. It only reads the database (`DATABASE_URL` from `app/.env`). |
| `npm run monitor:live -- --smoke` | Seeds a throwaway Postgres schema, serves CATScan on the app's real routers, runs `web/scripts/smoke.mjs --live` against it, and drops the schema. Needs the web build and `TEST_DATABASE_URL` (or `DATABASE_URL`) set in the shell. This script does not read `app/.env`. Without `--smoke` it serves the site on port 5191 (`PORT`) until Ctrl-C. |
| `npm run console:live -- --smoke` | Runs a real task runner on the fakes (scripted model, fake browser, in-memory store, no database), serves the console, and runs `web/scripts/console-smoke.mjs`. The test answers the task's question, taps its approval and opens the run in CATScan. Needs the web build. Without `--smoke` it serves on port 5192 (`PORT`) until Ctrl-C. |
| `npm run traceroot:backfill -- <task id, last or all>` | Sends stored traces to TraceRoot. See "Sending traces to TraceRoot". |
| `npm run traceroot:signals -- [--all]` | Lists TraceRoot's open signals with the findings behind them and the task each is about (goal and how it ended). The work list for improving the agent. It only reads. |
| `npm run monitor:overhead` | Measures what monitoring costs a task. See the next section. |
| `npm run harness:overhead -- --before-dir <dir>` | Measures what per-user scoping (the RLS role, a user filter on every query) costs the owner's task in Postgres. `<dir>` is a copy of `app/` from before P3 with this script copied in. Needs `TEST_DATABASE_URL`. |

Both smoke tests start a headless Chromium of their own (`CHROME_PATH`, else `/usr/bin/chromium`). They do not use the shared browser on `BROWSER_CDP`.

### Sending traces to TraceRoot

With `TRACEROOT_API_KEY` in `app/.env`, every span CATScan records is also sent to [TraceRoot](https://traceroot.ai) as an OpenTelemetry span. The app then logs `TraceRoot export: on (https://app.traceroot.ai)` at start. Postgres stays the record `/monitor` reads; TraceRoot is a copy.

| Variable | Default | What it does |
|---|---|---|
| `TRACEROOT_API_KEY` | none | The project key. Without it nothing is sent. |
| `TRACEROOT_ENABLED` | `true` | `false` stops the export and keeps the key. |
| `TRACEROOT_HOST_URL` | `https://app.traceroot.ai` | The API origin, for a self-hosted TraceRoot. |
| `TRACEROOT_ENVIRONMENT` | none | A label on every span, for example `live`. |
| `TRACEROOT_GIT_REPO` | none | The GitHub `owner/name`. With it, each trace carries the repository and the commit it ran at, which TraceRoot's root-cause analysis uses. |

What is sent:

- **One trace per task**, named by the task's goal. Its id is the task id without the dashes, so a trace there is the task here. The root span carries the goal as input, the task's final summary as output, and the trace's totals as metadata (status, channel, wall and work time, time per layer, turns, model and tool calls, tool errors, helpers, scripts, gate blocks, approvals, hand-offs, cost). It is tagged `status:<status>` and `channel:<channel>`. The root waits up to 15 seconds for the totals, so it arrives last.
- **Model calls** (`llm <purpose>`): the system prompt, the messages, the names of the tools offered, the reply, the model, the four token counts and the cost.
- **Tool calls, scripts, helpers, gate checks and web searches**, each as a tool span under the turn that made it, with its arguments and result. For a span that points at an app row, the row is read when the span is sent, as `/monitor` reads it: a tool call's arguments and result text, the message that went out, the approval or hand-off that was asked for and how it ended.
- **Browser commands** (`browser.<command>`): what was asked (the steps of an `act`, an address without its query, a click's point, a key) and what came of it (each step's outcome and wait, the number of elements in a snapshot, the loading signs). Text typed into a page is sent as a length, never as the text.
- **Status**: a span that ended `error`, `timeout` or `stalled` is an error there. Every span carries its CATScan status, agent, phase and site.

Prompts and replies follow `MONITOR_PAYLOADS`, and are scrubbed the same way as the stored ones (pictures become references; link tokens and API keys are removed). Each side is cut at 128 KB. With `MONITOR=off` nothing is sent. Staging (`ENV_FILE`) does not read `app/.env`, so it sends nothing unless its own file has a key.

Spans go out every 5 seconds, or sooner once 100 are waiting. A batch TraceRoot does not accept is dropped: the first failure is logged, and `monitor_metrics` counts `traceroot.exported_spans`, `traceroot.export_errors` and `traceroot.dropped_spans`.

Per-minute counters (`monitor_metrics`: store time per method, free memory, queue lengths, browser commands under 25 ms) are not spans and stay in Postgres.

To send traces stored before the key was set, run `npm run traceroot:backfill -- <task id | last | all> [--days 14]`. It reads the database and writes nothing to it. Prompts and replies go with a trace while they are still kept (`MONITOR_PAYLOAD_DAYS`). Send a trace once: TraceRoot stores what it is sent, and each trace can use a detector run.

Detectors and signals are set up in TraceRoot, not here. A detector reads each finished trace with a model and answers yes or no for one problem (a failed task, a hallucination, a logic error); TraceRoot groups the findings into signals. A project key can read them (`GET /api/v1/public/signals`) but only a signed-in user can create a detector.

### What monitoring costs

Measured on 8 December 2026 at commit `27f3df6` (2 vCPU, Node 22.23.5), with `npm run monitor:overhead -- --rounds 10`:

| | Median | p90 | Range |
|---|---|---|---|
| Task, `MONITOR=off` | 11.41 ms | 12.78 ms | 8.32 to 14.31 ms |
| Task, monitoring on | 21.19 ms | 25.08 ms | 16.49 to 147.16 ms |
| Recorder flush after the task | 0.90 ms | 1.05 ms | 0.50 to 1.17 ms |

Monitoring adds 9.77 ms per task (95% bootstrap interval 9.08 to 10.31 ms, 100 runs per side), or 10.67 ms with the flush. A real task waits on the model and the browser, so the same cost is 0.016% of the 68-second two-helper live test and 0.007% of a 2.5-minute broad run. Both durations come from the live runs noted in `memory.yaml` on 3 December 2026. The plan's budget is 1%.

How the script measures:

- The task is the same scripted run each time: a web search, two helpers that each look at the page with a screenshot, two looks, a click, a finish that cites a look, and the finish check. It makes 11 model calls and 32 spans.
- The model, browser, web tools and store are the test fakes, and they answer at once. So the run is only the agent's own work. Monitoring adds 86% to that work, which makes the percentage an upper bound. Against a real task it is far smaller.
- Each side runs in its own process. The processes alternate (on, off, off, on, and so on), and each does 5 warm-up runs before 10 timed runs. A single process cannot measure the off side, because the tracer's `AsyncLocalStorage` turns on Node's promise hooks for the whole process.
- The clock runs from `submitMessage` to `waitForIdle`. Every run must end `done` with `run_helpers`, `finish` and no tool errors, or the script exits with code 1.

What limits the number, from a CPU profile of 200 runs per side:

- Payload handling for each model call: the tap reads the prompt's shape, scrubs it, and the recorder hashes the shared system prompt and tool list with sha256. This cost grows with prompt size, and real prompts are larger than the fake ones.
- The in-memory store copies each telemetry row with `structuredClone`. Postgres serializes rows instead, so this share is specific to the fakes.
- The rest is the tracer, the live feed and the store tap. The work is single-threaded CPU on one core.

The cost per model call is 0.97 ms. At that cost, a 68-second task would reach 1% only at about 700 model calls. Real prompts cost more per call, so treat that count as a rough ceiling. One monitored run took 147 ms. The p90 of 25 ms shows that it was a single outlier.

To measure again, stop other heavy work on the machine and run:

```bash
npm run monitor:overhead -- --rounds 10
```

`--rounds` sets the processes per side (default 6), `--runs` the timed runs per process (default 10), and `--warmup` the warm-up runs per process (default 5). The output states the run count, the load average and whether garbage collection ran between runs.

---

## 9. Memory Inspection & Evaluation

- **Inspect / manage memory (`knowledge_entries`, `skills`, `persona_*`, `episodes`, `retrieval_logs`):**
  ```powershell
  npm run memory -- --help
  ```
- **Run memory on/off evaluation benchmark:**
  ```powershell
  npm run eval:memory
  ```

---

## 10. Typecheck & Test Suite

```powershell
npm run typecheck
npm test
npm run smoke
```

---

## 11. Debugging Map (§13)

| Symptom | Where to look |
|---|---|
| A request was slow or cost too much | `/monitor` (Traces, then the trace), `npm run monitor:report -- <task id>`, `trace_summaries` and `trace_spans` |
| CATScan shows nothing new | The start log line `CATScan monitoring: ...`, then **Dropped spans** on the System screen |
| A message was not received or sent | `src/channels/` (`telegram.ts`, `vapi.ts`, `terminal.ts`), `outbox` table |
| Phone callback / dropped call / live call issue | `src/runner/phoneCalls.ts`, `calls` & `outbox` tables |
| The agent chose a wrong step | `llm_calls` and `retrieval_logs` rows for that task/turn |
| A step failed on the page | `src/adapters/engine/`, `tool_calls` table, saved screenshots |
| Agent forgot or repeated something | `tasks.checkpoint_json`, `src/runner/contextBuilder.ts` |
| Agent used a wrong fact about the owner | `persona_facts`, `persona_preferences` and their `evidence_task_ids_json` |
| An approval problem (passcode, TOTP, email fallback, expiry) | `src/auth/` (`service.ts`, `approvalPage.ts`), `approvals` & `auth_secrets` tables |
| Agent learned something wrong | `knowledge_history` (supports rollback via `npm run memory`) |
