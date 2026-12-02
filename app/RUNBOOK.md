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

## 6. Start & Supervise the App

- **Direct start (development / interactive):**
  ```powershell
  npm start
  ```
- **Supervised start (auto-restarts on crash with 3s backoff):**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\supervise.ps1
  ```

Open the live stage panel at `http://127.0.0.1:4200`.

On first run (when `persona_facts` is empty), `src/main.ts` imports `../demo/profile.json` into `persona_facts` automatically. Any pending or interrupted tasks are resumed via `runner.resumePending()`, and the transactional `OutboxWorker` drains unsent deliveries.

---

## 7. Memory Inspection & Evaluation

- **Inspect / manage memory (`knowledge_entries`, `skills`, `persona_*`, `episodes`, `retrieval_logs`):**
  ```powershell
  npm run memory -- --help
  ```
- **Run memory on/off evaluation benchmark:**
  ```powershell
  npm run eval:memory
  ```

---

## 8. Typecheck & Test Suite

```powershell
npm run typecheck
npm test
npm run smoke
```

---

## 9. Debugging Map (§13)

| Symptom | Where to look |
|---|---|
| A message was not received or sent | `src/channels/` (`telegram.ts`, `vapi.ts`, `terminal.ts`), `outbox` table |
| Phone callback / dropped call / live call issue | `src/runner/phoneCalls.ts`, `calls` & `outbox` tables |
| The agent chose a wrong step | `llm_calls` and `retrieval_logs` rows for that task/turn |
| A step failed on the page | `src/adapters/engine/`, `tool_calls` table, saved screenshots |
| Agent forgot or repeated something | `tasks.checkpoint_json`, `src/runner/contextBuilder.ts` |
| Agent used a wrong fact about the owner | `persona_facts`, `persona_preferences` and their `evidence_task_ids_json` |
| An approval problem (passcode, TOTP, email fallback, expiry) | `src/auth/` (`service.ts`, `approvalPage.ts`), `approvals` & `auth_secrets` tables |
| Agent learned something wrong | `knowledge_history` (supports rollback via `npm run memory`) |
