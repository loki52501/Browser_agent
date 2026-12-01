# Willow & Co. Agentic Browser Demo

## agent-browser commands

Verified against `agent-browser 0.45.0` (`npm install -g agent-browser@0.45.0`):

- **Browser-path flag:** `--executable-path <path>` (also reads `AGENT_BROWSER_EXECUTABLE_PATH`).
- **Real Windows native executable:** `C:\Users\Admin\AppData\Roaming\npm\node_modules\agent-browser\bin\agent-browser-win32-x64.exe` (resolved from `where agent-browser` -> `agent-browser.cmd` -> native `.exe`, never spawned through a shell).
- **Flags passed on every call:** `--session <name> --profile <dir> --executable-path <chrome> --headed`
- **Verified commands (matching the plan table with no breaking differences):**
  - Open: `open <url>`
  - Snapshot: `snapshot -i` (plain-text accessibility tree; parser accepts both `@eN [role] "Name"` and `- role "Name" [ref=eN]`)
  - Act on a ref: `click @eN`, `fill @eN <text>`, `select @eN <value> --by label`
  - Batch: `batch --bail --json "<command>" "<command>" ...` (note: `--help` also supports stdin JSON arrays and `--omit-command`)
  - Read: `get url`, `get title`
  - Screenshot: `screenshot <path>`
  - Close: `close`
- **Notes from `0.45.0 --help`:**
  - `select` documents `select <selector> [--by value|label] [--] <value...>` and also accepts trailing `--by value` / `--by label` (as shown in its example `agent-browser select "#idx" 1 --by value`).
  - `fill` clears the field before entering text and accepts `--` before literal values that look like flags.
  - Global flags (`--session`, `--profile`, `--executable-path`, `--headed`) go before the subcommand.

## Measured Timings

### Task 5: Live AI Smoke (`npm run smoke -- --ai`)

- **Total time (including approval wait):** 45.1 s (45,070 ms; ~13.4 s waiting for terminal approval)
- **AI calls:** 6 (avg 2.36 s/call; zero retries)
- **Result:** `done` — Order `WC-706787` confirmed for Grade-A English Willow Bat (Short Handle), shipping to 42 MG Road, Bengaluru 560001.

### Tasks 6 & 7: Terminal + Stage Panel Live Run (`npm run demo`)

- **AI run:** 45.9 s (45,885 ms, including approval wait), 6 AI calls — Order `WC-945583`
- **Replay (`again`):** 6.3 s (6,309 ms, including approval wait; ~2 s active replay up to payment), 0 AI calls — Replayed cleanly with live panel steps, stopwatch, approval banner, and footer comparison.
