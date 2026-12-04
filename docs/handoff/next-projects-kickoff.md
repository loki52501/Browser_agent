# Kickoff: observability, credential vault, model-agnostic code mode

For a new Claude Code session on the cloud server (Debian 12, headless). The owner wants this work driven with **pstack** (`/pstack:poteto-mode`, `/pstack:tdd`, `/pstack:interrogate`, `/pstack:swarm`...). Do not mix in other workflow-skill systems for these projects.

Read first: this file, `README.md`, `memory.yaml` (repo root), then the code pointers below.

## Where things stand (3 December 2026)

- Branch `master` = `feat/visual-view`, pushed to github.com/loki52501/Browser_agent.
- The app runs on this server as the systemd service `agentic-browser` (`xvfb-run … npm start` in `app/`), Postgres in Docker (`agent-app-pg`, 127.0.0.1:55432), public address `https://browser-cloud.taila4a750.ts.net` via Tailscale Funnel → port 4300. The panel (port 4200) has no login: tailnet only.
- Working today: one Claude orchestrator for phone (Vapi), Telegram and panel; web search first (Parallel `web_search`, `web_decide`); `run_helpers` (1-4 helpers, own Chromium each, Haiku, look-up only, max 3 rounds); `seek` (Haiku screen loop); stateful follow-ups; phone `get_context`/`remember`; `send_message`; safety gate on every click; screen takeover portal for bot checks.
- Open from earlier: Vapi may still point at the laptop until `PORTAL_BASE_URL` is set to the server address and `npm run vapi:sync` is run; helpers hit Cloudflare bot checks on fresh profiles (new rule: orchestrator opens the page itself and hands off — untested live); helpers-as-tabs in one browser (plan in `memory.yaml`) not started.

## The three projects, in this order

### 1. Traces and settings (~3-4 h)
Owner's words: "I want to see what the agent did", "see tool call tracing", "some settings should be configurable like changing AI models".
- A per-task trace in the panel: orchestrator turns → tool calls (input, output, duration, gate decision) → helper runs → each helper's turns and tool calls → `seek` moves → Parallel calls; screenshots per agent.
- Gap to close: helpers (`app/src/runner/helpers.ts`) and `seek` (`app/src/runner/seek.ts`) do not record their model calls or steps today; only their final report reaches `tool_calls`. The orchestrator's calls are in `llm_calls` and `tool_calls`.
- Settings page: model and effort per role (orchestrator, helpers, seek), helper count, rounds, time budgets; stored in the DB (`settings` table exists), read at run time (today: env `PLANNER_MODEL`, `HELPER_MODEL`, `SEEK_MODEL`).
- Earlier approved direction for traces/cost: Langfuse self-hosted + react-admin control center (spec `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` §15-16). Re-decide with the owner whether to extend the existing panel or adopt those.

### 2. Credential vault (~2 h)
Owner's words: "my usernames and passwords to certain sites are encrypted, and could be accessed only via a tool, the AI shouldn't have those".
- Encrypted at rest (reuse `AUTH_ENCRYPTION_KEY` AES-256-GCM as in `app/src/auth/`), one entry per site.
- The AI only calls a tool like `log_in(site)`; code fills the stored username/password straight into the page's login form; values never enter model context, tool results, logs, traces or screenshots (sensitive-field redaction exists: `hasSensitiveValue`).
- Bound to the site's origin: a credential is only filled on its own domain (no exfiltration via a look-alike page); only into real login fields chosen by code, never into a field the model names.
- Owner adds/edits credentials in the panel only after passcode + authenticator (`auth_secrets`); one-time codes still go through the takeover portal.
- Today's prompt rule 4 says never type passwords and `hand_off` instead; update it for vault sites.

### 3. Model-agnostic "code mode" (~6-10 h)
Owner's words: "also others, model agnostic", "the bigger build will be like a code mode".
- Connectors for Claude, Gemini, OpenAI and Parallel's models behind `LlmAdapter` (`app/src/adapters/llm/`), plus a capability list per model (vision, tool calling, speed, price) so the code adapts (e.g. no screenshots to a text-only model; "decision model" for screen moves selectable).
- Code mode (Cloudflare's sense): the model writes a short script against a typed API of our tools (`search()`, `decide()`, `openPage()`, `seek()`, `runHelpers()`, `sendMessage()`…), run in a sandbox (quickjs-emscripten, already chosen in plan 5 `docs/superpowers/plans/2026-12-02-plan-5-phase-3-site-tools.md` §8.4). Every browser action inside the script still goes through the gate (`app/src/runner/gate.ts`, `consent.ts`); no page.evaluate or other gate bypass. Traces (project 1) show the script and each call.

## Owner rules (keep)
- Prove features on real sites (isolated agent-browser session + temp profile), no fake fixture sites.
- Never approve purchases/approvals on the owner's behalf; never weaken the gate; Enter stays ungated (owner's choice).
- Credentials and secrets never reach a model, a log or git. Never print `app/.env`.
- Commit as you go; trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Linux commands (this server)
```bash
cd ~/Browser_agent/app
npm run typecheck
TEST_DATABASE_URL="$(grep '^DATABASE_URL=' .env | cut -d= -f2-)" npm test
sudo systemctl restart agentic-browser && journalctl -u agentic-browser -f
```
Known test failures that predate this work: `test/phone.test.ts` "retries unanswered outbound callback once…"; `store.test.ts` migration and `killResume.test.ts` can time out under full-suite load (pass alone).

## Suggested first command
```
/pstack:poteto-mode Project 1 from docs/handoff/next-projects-kickoff.md: traces of everything each agent did plus a settings page for the model per role
```
