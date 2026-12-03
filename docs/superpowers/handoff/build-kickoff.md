# Build kickoff: finish plans 2–5 (for a fresh Claude Code session in fast mode)

You are continuing the build of the owner's browser agent app in `F:\agentic_browser\app`. The owner started you in a new session with `/fast` so the work runs in fast mode. **Do the work yourself in this session** (superpowers:executing-plans, task by task). Do not hand tasks to subagents or workflows unless the owner asks: fast mode is only guaranteed for this conversation. You may use one fresh reviewer subagent at the end of each plan.

## Where things stand (2 December 2026, 20:25 PST)

- Branch: `feat/visual-view`. Master is at `d80e669` (phase 0). Do not merge into master until the owner says so.
- Plan 1 (visual view) is done and checked on real Fandango.
- Plan 2 (`docs/superpowers/plans/2026-12-02-plan-2-phase-1-primitives.md`): Tasks 0, 1, 2 and 3 are done and committed (`b4485ec`..`84138cf`). **Task 4 was interrupted**: its uncommitted changes are in `app/src/adapters/engine/{Engine,agentBrowser,probes}.ts`, `app/src/model/types.ts`, `app/test/fakes/engine.ts`, and the new `app/test/engineInput.test.ts` and `app/test/engineInput.live.test.ts`. Read them, keep what is correct, and finish Task 4.
- Then plan 2 Tasks 5 to 15, then plan 3, plan 4 and plan 5, in that order:
  - `docs/superpowers/plans/2026-12-02-plan-3-shared-job-record.md`. It includes Task 9b: visible tool call ids and screenshot evidence. That task fixes the live failure in which the agent read the free seats from the Fandango pop-up but `finish` was rejected.
  - `docs/superpowers/plans/2026-12-02-plan-4-phase-2-helpers.md`
  - `docs/superpowers/plans/2026-12-02-plan-5-phase-3-site-tools.md`
- Specs: `docs/superpowers/specs/2026-12-02-lead-agent-helpers-site-tools-design.md` (see §16 and §17 for owner answers) and `docs/superpowers/specs/2026-12-02-shared-job-record-and-visual-view-design.md`.
- Hand-off notes: `memory.yaml` at the repo root.

## Owner rules

1. **Real sites only, no fake sites.** Do not create fixture HTML pages, even where a plan says to. Every test that opens a browser runs against a real site, such as `https://www.fandango.com/avengers-doomsday-2026-237176/movie-overview?zip=94103`, `https://www.amctheatres.com`, or another real site that fits the task. Use your own session name and a temp profile, gate the test behind `RUN_LIVE_BROWSER_TESTS=1`, and assert facts that hold on the live page rather than text that changes daily. Unit tests that never open a browser (fake exec, pure functions) are fine. Look at the screenshots you take. Never click anything that buys, books or pays, and never submit personal data.
2. **Finish fast.** Commit after each task. Ask the owner only for decisions that change what gets built.
3. **Pre-approved, no need to ask:** installing pg-boss, uBlock Origin Lite, quickjs-emscripten and Langfuse (Docker), and a live check at the end of each phase, including restarting the app on port 4200 and spending API credit.
4. **Never approve an approval or purchase on the owner's behalf.**
5. **Pressing Enter stays ungated** (owner's choice). Do not add a gate check on Enter.
6. The owner writes the 10 benchmark questions. Do not invent them.

## Environment

- Run vitest from **PowerShell** at `F:\agentic_browser\app` (capital F), e.g. `npx vitest run test/x.test.ts`. In Git Bash, the lowercase `f:` path breaks vitest. Type check with `npx tsc --noEmit`.
- DB tests need `$env:TEST_DATABASE_URL` set, in the same command, to the `DATABASE_URL` line from `app/.env`. Never print it. Postgres runs in the Docker container `agent-app-pg`.
- **Never run agent-browser against session `agent-app`.** That relaunches the owner's browser.
- The app runs with `npm start` in `app/` on port 4200 (panel), with no supervisor. To restart it, stop the `npm-cli.js start` process tree and run `npm start` again. The app migrates the database on start; do not run `npm run migrate` by hand.
- Known failures that predate this work: `test/phone.test.ts` "retries unanswered outbound callback once…". `store.test.ts`'s migration test can time out under full-suite load.
- When editing regexes, use the Edit/Write tools. Do not pass them through shell or python string escapes: that once turned `\b` into backspace characters.
- End every commit message with a blank line, then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never commit `demo/scripts/vapi-sync.ts`, `sample.ts`, `Claude outputs/`, or the untracked root files (`crates/`, `design.md`, `reports/`, `research_notes/`, `Cargo.toml`, `DESIGN.v1.md`).

## After each plan

Run the full suite and `npx tsc --noEmit`, then do the real-site check the plan calls for. At the end of a phase, restart the app and run a real task through the panel: `POST http://127.0.0.1:4200/api/task {"goal": "..."}`. Use the Avengers question: "Check if there is availability of seats for the movie Avengers: Doomsday, at SF or Berkeley". Report to the owner in plain words: what works on the real site, what does not, and the commits. Update `memory.yaml`.
