# Agentic Browser

A personal browser agent you can call on the phone, message on Telegram, or drive from a web panel. One Claude orchestrator takes every request, searches the web first, sends parallel helper agents to the pages that matter, reads them (including seat maps and other drawn content from screenshots), and reports back on the channel you asked for. It never buys, books or pays without your approval, and when a site shows a CAPTCHA or login it hands the live screen to you.

The app lives in [`app/`](app/). (`demo/` is an older prototype; `docs/superpowers/` holds the design documents and build plans.)

## What it does

| Feature | How |
|---|---|
| **One orchestrator for every channel** | Phone (Vapi), Telegram, the web panel and the terminal all send requests to the same Claude orchestrator (`PLANNER_MODEL`, default `claude-opus-5-5` at low effort), which has every tool. |
| **Web search first** | Every task starts with `web_search` ([Parallel](https://parallel.ai) Search API); browser tools unlock only after it. `web_decide` (Parallel Decisions API) makes web-grounded judgements (yes/no, pick one, score). |
| **Parallel helpers (subagents)** | `run_helpers` starts 1-4 helpers at once, each in its own tab of the shared browser (`BROWSER_CDP`) or its own clean Chromium, with a link the orchestrator chose from the search results. Helpers only look things up. After each round the orchestrator checks your criteria and sends helpers again for what is missing (at most 3 rounds). |
| **Fast screen moves** | `seek` lets a small vision model (`claude-haiku-5-5`) scroll and click towards a concrete goal ("open the seat preview for 4:45p") one move at a time, without a full orchestrator turn per scroll. |
| **Code as action** | `run_script` lets the orchestrator write one short JavaScript script for predictable work (search and read several sources, compare, repeat a known site routine, scroll until found), so it takes one turn instead of many. See [run_script](#run_script). |
| **Reads what text cannot show** | Pop-ups are listed first, a screenshot is attached automatically for canvases, seat maps and embedded frames, and findings seen only in a screenshot can be cited as evidence. |
| **Safety gate** | Every click, including those made by helpers and `seek`, passes a deterministic gate. Real purchases, payments, account changes and messages need your approval (one tap, or passcode + authenticator for money). Plain "Buy tickets" links that only open showtimes, and cookie/privacy banners, are allowed. Helpers can never pass an approval. |
| **Screen takeover** | When a CAPTCHA, login or 2FA appears, the agent pauses and sends you a one-time portal link: you see the live browser and click, type and scroll in it, then press Resume. |
| **Memory and state** | Your goal and criteria are pinned in every model call; follow-ups in the same conversation start from the previous answer; a summary of each run is kept as advisory memory; your details (name, area, preferences) are saved when you mention them on a call. |
| **Phone calls** | The Vapi voice assistant ("personal agent") loads your details and recent results at the start of each call and asks for missing details. You can interrupt it at any time. When a request takes long it promises a call-back and asks if you have other questions, keeping the call open; the answer is spoken live if you are still on the line, otherwise it calls you back (leaving a voicemail if needed) and sends the full text to Telegram. Several requests on one call are queued and answered in the order asked. With several people on the call it answers only when someone says "agent", and addresses each answer to whoever asked. A security check during a call is announced at once (portal link on Telegram, open 20 minutes). |
| **Done check** | `finish` must cite real evidence for every criterion, and an independent model checks the claim against your goal. |

## How a request flows

```
phone / Telegram / panel
        │
        ▼
  Claude orchestrator ── web_search / web_decide (Parallel)
        │
        ├── run_helpers ──► helper 1 (own tab) ─┐
        │                   helper 2 (own tab) ─┼─► reports
        │                   helper 3 (own tab) ─┘
        ├── observe / act / seek on its own browser
        │        every click ──► safety gate ──► approval (you) when needed
        │        CAPTCHA/login ──► portal link (you take over the screen)
        └── finish (evidence checked) ──► reply + send_message (Telegram / phone / panel)
```

## run_script

The orchestrator can answer one turn with a short JavaScript script instead of one tool call. The script runs in a QuickJS sandbox ([`app/src/runner/script/`](app/src/runner/script/)) with no `fetch`, `require`, `process` or timers. It can call only these:

| Call | Runs |
|---|---|
| `search(queries)`, `decide(question, options?)` | `web_search`, `web_decide` |
| `read(urls, objective?, { full, fresh }?)` | `read_page` |
| `open(url)`, `act(steps)`, `observe()`, `seek(goal, maxMoves?)` | the same tools; `open` is an act with one navigate step |
| `note(item, result)` | a checked item in the task checkpoint |
| `waitFor({ text?, gone?, upToMs? })` | waits until `text` is on the page or `gone` has left it (for "Loading..."), at most 30 s per call; returns `{ ready, waitedMs, stillLoading, progressed }` |
| `parallel(...fns)` | up to 4 functions at once, which may call only `search`, `decide`, `read`, `observe` and `waitFor` |
| `sleep(ms)` | a pause of at most 5 s |

Every call goes through the same handler as the orchestrator's own tool call, so every click still passes the safety gate. Each call is stored as its own tool call with `parent_tool_call_id` set to the script's call, and `finish` can cite it. A step that needs your approval, a step the gate blocks, and a CAPTCHA or login all stop the script there: the orchestrator then runs that step with a normal `act` (or `hand_off`), so approvals work exactly as before. Browser calls and `read` wait until the task has made a web search. A script stops after 90 s, 40 calls or 64 MB, and keeps at most 8,000 characters of its returned value. Time a `waitFor` spends on a page that shows loading signs or open requests does not count toward the 90 s, and each `waitFor` counts as one call. `waitFor` changes nothing, so it is never gated, and helpers have it too as their `wait_for` tool. After a step that loads results, the orchestrator calls `waitFor` for the text it expects, and calls it again while `stillLoading` is not empty and `progressed` is true.

## Waiting on slow pages

Waits follow the page, not a fixed clock. After every step the agent waits until the page is quiet or the step's expected result shows, up to 15 s. If the page is still loading then, it looks again. A page that changed since the last look (a new address, other loading signs, or other visible text) gets 5 s more. A page with no change for 20 s has stalled, and the step reports `stalled` with what is still loading. No wait after a step goes past 60 s. An `observe` of a page that is still loading starts with `Page still loading: <signs>`, and the agent never reports a page as empty or failed while it says so.

A helper works on a lease instead of a time budget. It starts with 60 s, and the lease renews to 60 s whenever a turn shows progress: a new address, new page content, a new note, or a tool call that worked. Looking at the same page again does not count. When under 25 s of lease is left, its next turn must report what it found so far. With no progress for a minute it stops as `stalled`. A helper that meets a bot check stops at once and reports it, so you can solve it. The turn cap (`helperMaxTurns`) still applies.

The **helper ceiling** (Settings, Limits, "Helper ceiling, seconds", default 600, 60 to 3600) is only a safety net for pages that keep changing forever; the stall rule ends almost every helper first. It replaces the old "Helper time" budget. Migration `014_helper_ceiling.sql` turns a saved budget into a ceiling of at least 600 s, and a budget above 600 s carries over.

Each act and `wait_for` result stores `waitedMs`, `extendedMs` and `endedBy`, and the tool's span in CATScan carries them too. A wait or helper that stalled shows as `stalled` in the trace view. If the app restarts during a script, the script is marked "outcome unknown" and is not run again.

## Reading without the browser

When the agent only needs to read a page, it reads it through Parallel's Extract API instead of opening a Chrome tab: `read_page` for the orchestrator and helpers, `read(urls, objective?, { full, fresh }?)` inside a script. With an objective it gets the relevant excerpts; with `full`, or with no objective, it gets the page text. `fresh: true` asks for a copy at most 10 minutes old, for live data. Chrome stays for clicks, logins, JavaScript-rendered pages and screenshots. A page that came back with an error, with under 300 characters, or as a "enable JavaScript" or bot-check page is marked `needs_browser`, and the agent opens it with `open` and `observe`.

Reading is unlocked by the first web search, like the browser tools. It refuses non-http(s) URLs, localhost, private and link-local addresses, `.local` and `.internal` names, the app's own pages (the panel, the phone webhook, `/approve`, `/portal`) and any URL with a `token`, and strips secret-looking query parameters (`key`, `sig`, `session`, `code`, ...) before a URL is sent or saved. Extract fetches pages from Parallel's servers, not this one. A helper that only reads never opens a tab, so it does not wait for memory.

## Requirements

- A Linux server (Ubuntu 22.04/24.04 tested in this guide) with **4 vCPU and 8 GB RAM** or more: each helper runs its own Chromium.
- Node.js 22+, Docker (for Postgres), Xvfb (a virtual display for the browser).
- API keys: **Anthropic** (required), **Parallel** (web search and decisions), and optionally **Telegram** (bot), **Vapi** (phone), SMTP (email fallback for approvals).
- A public HTTPS address for Vapi webhooks, approval pages and the takeover portal (Tailscale Funnel or your own domain).

## Setup on a Linux cloud server

All commands run as a normal user with `sudo`.

### 1. System packages

```bash
sudo apt-get update
sudo apt-get install -y git curl ca-certificates xvfb xauth fonts-liberation fonts-noto-color-emoji
# Node.js 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
# Docker
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker "$USER" && newgrp docker
```

### 2. Code and dependencies

```bash
git clone https://github.com/loki52501/Browser_agent.git
cd Browser_agent
cd app
npm ci
npm run build:web      # the console, CATScan and Settings pages (app/web)
```

Run `npm run build:web` again after every pull that changes `app/web/`, then restart the app. The app looks for the build only at start. Without it, `npm start` logs a `[web] ... not built` line, `/` shows the old panel, and `/monitor` and `/settings` answer `503`.

### 3. The browser driver (agent-browser + Chromium)

```bash
sudo npm install -g agent-browser
agent-browser install                 # downloads its Chromium
# If Chromium fails to start because system libraries are missing, install them:
npx -y playwright install-deps chromium
```

Leave `CHROME_PATH` empty in `.env` on Linux: the app then uses agent-browser's Chromium.

**One shared browser (optional).** To watch the agent in a browser you can see (e.g. over noVNC), start Chromium yourself with `--remote-debugging-port=9222` and set `BROWSER_CDP=9222`. The app then launches no browsers: the orchestrator and every helper each work in their own tab of that one window, sharing its cookies (a bot check solved once helps every tab). Helper tabs close when the helper finishes. Add `--load-extension=<repo>/app/browser-ext/tab-groups` to that Chromium and each agent's tabs sit in their own Chrome tab group: `lead` for the orchestrator, `task <id>` for one task's helpers.

**Memory.** A helper opens its tab only while one more tab (`MEMORY_TAB_MB`, default 250) fits above `MEMORY_FLOOR_MB` free (default 400). Otherwise it waits up to a minute, then reports that it was blocked. Running helpers stop early when free memory falls under the floor, and the app logs when that starts and ends.

### 4. Postgres

```bash
docker run -d --name agent-app-pg --restart unless-stopped \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD='choose-a-password' -e POSTGRES_DB=agent_app \
  -p 127.0.0.1:55432:5432 postgres:16
```

The app creates and migrates its tables on start.

### 5. Configuration (`app/.env`)

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # for AUTH_ENCRYPTION_KEY
nano .env
```

| Variable | Required | What it is |
|---|---|---|
| `DATABASE_URL` | yes | `postgres://postgres:choose-a-password@127.0.0.1:55432/agent_app` |
| `AUTH_ENCRYPTION_KEY` | yes | 64 hex characters from the command above; encrypts the authenticator secret |
| `ANTHROPIC_API_KEY` | yes | Claude API key |
| `PLANNER_MODEL` | no | Orchestrator model (default `claude-opus-5-5`) |
| `HELPER_MODEL` / `SEEK_MODEL` | no | Helper and screen-move models (default `claude-haiku-5-5`) |
| `PARALLEL_API_KEY` | strongly recommended | Parallel Search and Decisions; without it there is no web-search-first step |
| `CHROME_PATH` | no | Leave empty on Linux |
| `BROWSER_CDP` | no | CDP port/URL of a Chrome you started (e.g. `9222`): work in tabs of that one browser instead of launching Chromium |
| `MEMORY_FLOOR_MB` | no | Free memory (MB) helpers never plan to go under (default 400) |
| `MEMORY_TAB_MB` | no | Expected memory of one agent tab (MB, default 250) |
| `PROFILE_DIR` | no | The orchestrator's browser profile folder (default `.profile`); sites you sign into stay signed in |
| `ALLOW_REAL_WEB` | no | `true` to browse the real web (default) |
| `PANEL_PORT` / `VAPI_PORT` | no | 4200 (panel) and 4300 (Vapi webhook, approvals, portal) |
| `PORTAL_BASE_URL` | yes for remote use | Your public HTTPS address, e.g. `https://agent.example.com`; used in approval and portal links |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | optional | Telegram bot (create with @BotFather) and your chat id |
| `VAPI_API_KEY`, `VAPI_ASSISTANT_ID`, `VAPI_WEBHOOK_SECRET`, `VAPI_PHONE_NUMBER_ID`, `OWNER_PHONE_NUMBER` | optional | Phone calls and call-backs |
| `MAIL_FROM`, `OWNER_EMAIL`, `SMTP_*` | optional | Email fallback for approval links |
| `OWNER_TIMEZONE` | no | Your IANA time zone, for example `America/New_York` (default `UTC`). It sets "today" for the agent. A time zone saved on `/settings` overrides it |
| `MONITOR` | no | `off` turns CATScan monitoring off (default on) |
| `MONITOR_PAYLOADS` | no | `full` (default) stores prompts and replies, `summary` only replies and results, `off` neither |
| `MONITOR_PAYLOAD_DAYS`, `MONITOR_SPAN_DAYS`, `MONITOR_METRIC_DAYS` | no | Days to keep prompts and replies (14), spans (180) and per-minute metrics (30) |

Your own details can be preloaded from `app/profile.json` (a flat JSON object, imported once when none are saved); otherwise the phone assistant saves them as you mention them.

### 6. Passcode and authenticator (for approvals with money)

```bash
npm run migrate        # creates the database tables (safe to run again)
npm run setup-auth
```

Set a passcode and scan the authenticator QR code. Purchases and payments ask for both. If `setup-auth` says `password authentication failed`, the password in `DATABASE_URL` does not match the container's `POSTGRES_PASSWORD` (use letters and digits only, or URL-encode it).

### 7. Public HTTPS address

Vapi, the approval pages and the takeover portal need to reach port **4300** over HTTPS. Keep port 4200 **private**. It serves the console, CATScan and Settings with no login, so anyone who reaches it can read stored prompts and change the model settings. Publish only port 4300.

**Option A: Tailscale Funnel** (no domain needed)

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
sudo tailscale funnel --bg 4300
tailscale funnel status          # shows https://<machine>.<tailnet>.ts.net
```

Set `PORTAL_BASE_URL=https://<machine>.<tailnet>.ts.net`. Reach the panel privately over your tailnet at `http://<machine>:4200`, or with `ssh -L 4200:127.0.0.1:4200 user@server` and then `http://localhost:4200`.

**Option B: your domain with Caddy**

```bash
sudo apt-get install -y caddy
echo 'agent.example.com {
  reverse_proxy 127.0.0.1:4300
}' | sudo tee /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Point the domain's DNS at the server, open ports 80 and 443, and set `PORTAL_BASE_URL=https://agent.example.com`. Do not proxy port 4200 publicly.

### 8. Phone assistant

```bash
npm run vapi:sync        # pushes the voice prompt and tools; the webhook is PORTAL_BASE_URL + /vapi
```

Run it again whenever the voice prompt or tools change.

`VOICE_PROVIDER` in `.env` picks the voice stack. The startup log says which one runs (`Phone voice: ...`).

| `VOICE_PROVIDER` | What answers the phone | Setup |
| --- | --- | --- |
| `vapi` (default) | Vapi's classic pipeline: it takes turns, and the caller's speech cuts it off. Background voice filtering is on. | `npm run vapi:sync` |
| `vapi_live` | Vapi with OpenAI GPT-Live as the model: full duplex, the same webhook and tools. | Set `VOICE_PROVIDER=vapi_live`, then `npm run vapi:sync`. If Vapi refuses GPT-Live for the account, the sync falls back to `vapi` and says so. At startup, an assistant that does not run GPT-Live is used as `vapi`, with one log line. |
| `openai_live` | OpenAI GPT-Live over SIP, with no Vapi in the call. | `OPENAI_API_KEY`, `OPENAI_WEBHOOK_SECRET` (a webhook for `live.transport.incoming` pointed at `PORTAL_BASE_URL/openai/voice`), and a SIP trunk pointed at `sip:$PROJECT_ID@sip.api.openai.com;transport=tls`. Call-backs also need `OPENAI_SIP_TRUNK_URL` (`sips:...`), `OPENAI_SIP_CALLER_NUMBER` and, when the trunk asks for it, `OPENAI_SIP_TRUNK_USERNAME` / `OPENAI_SIP_TRUNK_PASSWORD`. Optional: `OPENAI_LIVE_MODEL` (default `gpt-live-1.1`), `OPENAI_LIVE_VOICE` (`marin`), `OPENAI_LIVE_DELEGATE_MODEL` (`gpt-5.6-luna`). Without `OPENAI_API_KEY` it runs as `vapi`. |

All three use the same tools and the same handlers. A caller is still matched to a user by verified number, and unknown numbers hear a refusal and the call ends. Approval and portal links still go to Telegram or email, and the call only says where they went. The Vapi webhook stays up in every mode, because number-check calls go through Vapi. On `openai_live`, the calls row also keeps the active and standby seconds and their cost. The design, the doc field names and a manual test script are in [docs/plans/voice-duplex.md](docs/plans/voice-duplex.md).

#### Questions before a task

Before it books, buys or reserves something, the voice calls `prepare_request`. That tool matches the request to a checklist by keyword and fills remembered preferences from the caller's own saved details. It returns what is already known and what to ask, required items first. The voice skips what the caller already said, asks every required item and at most two preferences, and uses the defaults for the rest. Those defaults go into the task as `Assumed: ...`, and the answer repeats them ("I assumed carry-on only"). A plain lookup (weather, a price, opening hours) starts with no questions.

| Checklist | Required | Preferences (asking order; remembered ones marked *) |
| --- | --- | --- |
| flight | trip type, dates, travellers (default 1) | stops*, bags*, time of day |
| restaurant | date and time, party size | area, cuisine or budget |
| movie tickets | film, date and time, seats | seat area, format* |
| store order | items, pickup or delivery | substitutions* |

To add a checklist, append an entry to `CHECKLISTS` in `app/src/channels/voice/intake.ts`. Give it a name, the match words (whole words, first match wins, so put specific lists before general ones), and items in asking order: `{ key, question, kind: "required" | "preference", default?, remember }`. Set `remember: true` only for a lasting preference. The voice saves it under that key, and the next call reads it back as known. No prompt change and no `vapi:sync` is needed, since the checklist lives on the server.

### 9. Run it as a service (with a virtual display)

The browser runs headed so screenshots and the takeover portal show a real screen; on a server it draws into Xvfb.

```bash
sudo tee /etc/systemd/system/agentic-browser.service >/dev/null <<EOF
[Unit]
Description=Agentic Browser
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=$USER
WorkingDirectory=$HOME/Browser_agent/app
ExecStart=/usr/bin/xvfb-run -a --server-args="-screen 0 1366x900x24" /usr/bin/npm start
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now agentic-browser
journalctl -u agentic-browser -f        # logs
```

You should see `CATScan monitoring: on (payloads full)`, `Web tools (Parallel): enabled`, `Panel + Approve + Portal: http://127.0.0.1:4200` and `Telegram: listening`.

To update, pull, then rebuild the pages and restart:

```bash
git pull
npm ci
npm run build:web
sudo systemctl restart agentic-browser
```

### 10. Check it

1. Open the panel (privately) and run: *"Which theater near Berkeley has the most back-row seats for Avengers: Doomsday this Friday? Send me the answer on Telegram."*
2. Call your Vapi number, tell it your name and area, ask for something. When it says it will call back, ask something else or hang up; the answer comes on the call or as a call-back.
3. `curl -X POST $PORTAL_BASE_URL/vapi` should answer `401` (reachable; the secret is required).

## Taking over the screen (CAPTCHAs, logins, bot checks)

When a page shows a CAPTCHA, a "verify you are human" check, a login or a 2FA prompt, the orchestrator stops and calls `hand_off` (it is also detected automatically). You get a message on the channel you are using, or a spoken prompt on a call, with a **one-time portal link** (`PORTAL_BASE_URL/portal/<token>`):

- the portal shows the live browser screen, refreshed continuously;
- your clicks, scrolls, typing, keys and address changes are sent straight to that browser;
- press **Resume** when you are done and the agent continues from there, or **Cancel** to stop the task.

The link works once and expires; nothing you type there is stored by the agent. Helpers never hand off: they report the block to the orchestrator, which can continue in its own browser where you can take over.

## Using it

- **Phone:** call the Vapi number. It knows your saved details and recent results; for long tasks it promises a call-back and stays on the line for more questions. With friends on the call, say "agent" when you want it. After changing the voice prompt or settings in `app/src/channels/vapi.ts`, run `npm run vapi:sync` in `app/`.
- **Telegram:** message the bot. Say "again" to repeat the last task, "stop" to cancel.
- **Panel:** live steps, screenshots, timeline, approvals and the current browser screen.
- Ask for delivery anywhere: *"…and send me the answer on Telegram."*

The panel port (`127.0.0.1:4200`) serves these pages:

| Address | Page |
|---|---|
| `/` | The CATS Console: tasks, helpers, questions, approvals and recent runs |
| `/legacy` | The old single-file panel |
| `/monitor` | CATScan: every request as a trace of its model, browser, web, store and channel calls, with time, tokens and cost |
| `/settings` | Model providers, the model per role, limits and your time zone |

## Monitoring (CATScan)

CATScan stores each request's calls as spans in Postgres, with the prompts and replies and a summary per request. An hourly clean-up deletes prompts and replies after 14 days, spans after 180 days and per-minute metrics after 30 days. It never deletes request summaries. To print one request as a tree from the terminal, run `npm run monitor:report -- last` in `app/`.

Monitoring adds about 10 ms of CPU to a task with 11 model calls, measured on fakes with `npm run monitor:overhead`. That is under 0.02% of a one-minute task. [`app/RUNBOOK.md`](app/RUNBOOK.md), section 8, has the settings, the retention rules, the tables with example SQL, the test scripts and the measurement.

## Development

```bash
cd app
npm run typecheck
TEST_DATABASE_URL="$DATABASE_URL" npm test               # unit and DB tests
RUN_LIVE_BROWSER_TESTS=1 npm test -- test/*.live.test.ts  # real-site browser tests (own session, temp profile)
```

Key code: `app/src/runner/taskRunner.ts` (orchestrator loop), `tools.ts` (tools and rules), `helpers.ts` (parallel helpers), `seek.ts` (fast screen loop), `script/` (run_script sandbox), `gate.ts` and `consent.ts` (safety gate), `orchestration.ts` (web-search-first, rounds, follow-ups), `adapters/web/parallel.ts` (Parallel APIs), `channels/` (Vapi, Telegram, panel), `runner/portal/` (screen takeover).

## Known limits

- Fandango and similar sites load slowly on a fresh profile (about 25 s for the first page); helpers continue once the page is usable.
- Some sites put seat maps behind a ticket-quantity step; look-up helpers will not go past it, so the orchestrator falls back to seat previews or asks you.
- Phone speech recognition can mishear names ("Doomsday" as "Doom. Stay"); the assistant asks when unsure.
