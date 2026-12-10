# Dynamic waits: extend while a page makes progress, stop when it stalls

Goal: replace the fixed time limits on step waits, script waits and helpers with
progress-based leases, so the agent keeps waiting on a page that is still loading and stops
on one that has stalled.

## What the 2026-12-10 SFO to Chennai trace shows

Task 2865d2a9. Read from `tool_calls.result_json` (run_helpers reports) and the helpers'
`trace_spans` and `trace_payloads`. Helper tool calls have no child `tool_calls` rows, so
the spans are the only per-step record.

### The 17:52 rejected answer

Turn 13 ran `navigate` to the Trip.com results URL, then a `wait_for` step on the text "USD".
The wait after the navigate ended by its 15 s limit with five loading signs
(`div.progress-loading`, four `div.list-placeholder-v2`). The `wait_for` failed after 30 s
because Trip.com shows prices as "$", not "USD". By then the page view already said
"25 flights found". The lead noted "Results never appeared", and `finish` was rejected
because the final page view showed 25 flights. The lead judged a page that was loading,
and later loaded, as failed.

### The helpers that stopped (rounds 2 and 3)

The helper budget was the default of 180 s with 16 turns; no limits were saved. The
"Time is almost up" turn only starts when under 25 s are left (past 155 s). No helper got
there, and none of the reports mentions a bot check, CAPTCHA, Cloudflare or "verify you
are human".

| Round | Helper | Site | Status | Time | Turns | Why it stopped |
|---|---|---|---|---|---|---|
| 2 | 1 | Google Flights | blocked | 9 s | 2 | Neither a bot check nor out of time. It read the overview and one search, then gave up: "I had about 3 minutes and no page gave exact-date results". The brief's "You have about 180 seconds" made it quit after 9 s. |
| 2 | 2 | Expedia | blocked | 36 s | 6 | Neither. The page was still loading ("91 percent loading"). It observed three times within 3 s (17:59:48 to 17:59:51) and reported. A loading page was judged too early. |
| 2 | 3 | Trip.com | done | 109 s | 8 | Finished. |
| 2 | 4 | Cheapflights | blocked | 6 s | 2 | Neither. It read the start page and reported without trying the search form. |
| 3 | 1 | Google Flights | blocked | 102 s | 15 | Neither. The date picker's overlay covered the Search button. It used 15 of 16 turns, close to the turn cap but not at it. |
| 3 | 2 | Trip.com | blocked | 99 s | 7 | Neither. It got partial results (outbound and return screens) and reported them. |
| 3 | 3 | Cheapflights | blocked | 8 s | 2 | Neither. It read the page and search snippets and reported without running the search. |

In short, no helper hit a bot check and no helper ran out of time. Two failure modes
dominate. Helpers quit early because the brief tells them they have little time (round 2
helper 1 cites it). Helpers also judge loading pages too soon (Expedia, and the lead at
17:52). Both are what this change targets.

## Data shapes

`runner/primitives/progress.ts` (pure):

```ts
interface ProgressSnapshot {
  url: string;
  signs: LoadingSign[];      // the loading-signs probe
  inflight: number;          // open requests the settle counters see
  textLength: number;        // visible text length
  textHash: string;          // FNV-1a of the visible text
  found?: boolean[];         // per asked needle: is it in the visible text
}
progressed(a, b): url, sign set (kind|detail, as a sorted list) or fingerprint changed
loadingLine(signs): "Page still loading: <signs>" | null
waitForPage(deps, { text?, gone?, upToMs }): { ready, waitedMs, pausedMs, stillLoading, progressed }
helperClock(now, { startedAt, renewedAt, ceilingMs }): { stop: "stalled" | "ceiling" | null, lastTurn }
```

Engine gains one optional probe, `progress(find?: string[])`, one `eval` that runs the
loading-signs probe and reads `location.href`, the settle counters' open requests and
`document.body.innerText` (hashed in the page; only the length and hash cross).

## Steps

1. `progress.ts` and its probe. Unit tests for `progressed`, `loadingLine`, `helperClock`.
2. `waitAfterStep` takes an optional `progress` dep. When the limit passes and the page is
   still loading: progress since the last check extends the limit by 5 s; no change for
   `stallMs` (20 s) since the last change ends it with `endedBy: "stalled"`. An absolute
   ceiling of 60 s still ends it with `"limit"` for pages that change forever (a ticker).
   `SettleRecord` gains `extendedMs`. A wait with no `progress` dep behaves as before.
3. `waitFor({ text?, gone?, upToMs })` primitive: a host primitive whose child row is
   `wait_for`. Read-only (allowed in `parallel`), never gated, capped at 30 s. The host
   reports `pausedMs`, the time the page showed loading signs or open requests, and the
   sandbox moves its deadline by that much. While a `waitFor` is running the script's
   timeout does not fire. Helpers get the same wait as a `wait_for` tool, since they do not
   run scripts. One line in the `run_script` description and in rule 18.
4. Helper lease: a 60 s lease renewed by progress, a `helperCeilingSeconds` setting
   (default 600) in place of `helperBudgetSeconds`, a new brief line, the last-turn rule on
   the lease, and `helperMaxTurns` kept. Progress for a turn: a new URL, new page content
   (an observe or wait_for whose fingerprint differs from the last), a new note (assistant
   text that differs from the last), or a tool result that was not an error. Observe and
   wait_for count only through new content, otherwise looking at a stuck page would renew
   the lease forever. A bot check seen by observe ends the helper at once with status
   blocked and the reason; it never gets more time.
5. Observe results add `Page still loading: <signs>` (lead and helpers). Rule 8 gains: never
   report a page empty or failed while an observe says it is still loading.

Monitoring: act results carry `waitedMs`, `extendedMs` and `endedBy` at the top of
`result_json`; `wait_for` rows carry the same; helper reports carry `endedBy`. The tool span
gets the same attrs, and a stalled wait or helper sets span status `stalled`, which the
trace view shows.

## Settings migration

`helperBudgetSeconds` was a saved limit in `model_settings.limits_json`. Migration 014
renames it to `helperCeilingSeconds` with value `GREATEST(600, LEAST(3600, old))`. The old
value bounded a typical run, while the ceiling is a safety net, so it never falls below
the new default. A budget raised above 600 carries over. The settings page shows "Helper
ceiling, seconds" where "Helper time, seconds" was.

## Not proven live

Everything is tested on fake engines and fake clocks. The new probe runs in the
engineProbes jsdom test, not on a real site, and no live task was run.
