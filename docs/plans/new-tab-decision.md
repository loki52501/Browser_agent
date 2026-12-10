# New tab decision: close it or drive it

## Goal

When a click opens a new tab (a `target=_blank` link or a `window.open` pop-up), the agent
decides at once whether to close that tab or to work in it. Today it does neither.

## What the code and the browser do today

Checked against agent-browser 0.45.0 on a throwaway headless Chrome (own port, own session),
never the shared 9222 browser.

- **Shared browser (`--cdp --pin-tab`, the owner's lead and helpers).** The session stays on
  its pinned tab after the click. The new tab is never seen and stays open in the owner's
  window.
- **Own browser (no CDP: members, helpers without BROWSER_CDP).** agent-browser follows every
  new tab by itself, including `about:blank` and ad tabs, and never closes them. When the
  followed tab closes itself, the session falls back to some other tab (seen: the most
  recently used one, not the opener).
- **Opener.** CDP `Target.getTargets` on the browser endpoint gives each page its `openerId`,
  set for `target=_blank` links (also `noopener`), `window.open`, and `about:blank` tabs.
  agent-browser's `tab list --json` gives `targetId` and `active` but no opener.
  `get cdp-url` gives the browser endpoint in both modes, so one detection path serves both.
- **Timing (measured).** The new target is already listed when the `click` command returns:
  4 of 4 cases, both modes (target=_blank, window.open, about:blank, open + navigate). So the
  check needs no wait. The only wait is for a tab that is still `about:blank`, bounded at 1.5 s.
  A click that opens nothing pays one `tab list --json` (6.7 ms) and one `Target.getTargets`
  (9.5 ms): means of 20 runs on a local headless Chrome with 11 tabs.
- **Rebinding.** `tab <targetId>` moves the session (and its pin) to that tab.
  `tab close <targetId>` closes another tab and keeps the binding. Closing the bound tab under
  `--pin-tab` makes every later command fail with `tab_gone`.
- **Background tabs.** A pinned tab not in front is throttled: one click took 5.1 s until
  `tab keep live` was set on it, then 74 ms. A tab the session moves to gets `keep live`.

## Data shapes

```ts
// model/types.ts
type Step = ... | { action: "tab"; op: "back" | "close" | "switch"; tab?: number };

type NewTabReason = "blank" | "duplicate" | "ad_host" | "gate_refused"   // closed
                  | "opened_for_this" | "auth_popup" | "unclear";        // focused
interface TabView { n: number; url: string; title: string }
interface NewTabReport {
  decision: "closed" | "focused";
  reason: NewTabReason;
  detail?: string;          // the host or the gate's reason
  tab: TabView;             // the new tab
  opener: TabView;          // the tab the click was in, as it is now
}
interface StepOutcome { ...; newTabs?: NewTabReport[] }

// adapters/engine/newTab.ts (pure)
interface NewTabFacts {
  openerBefore: string;     // opener URL before the click
  openerAfter: string;      // and after
  url: string;              // new tab URL after the blank settle
}
type NewTabDecision = { decision: "closed" | "focused"; reason: NewTabReason; detail?: string };
decideNewTab(facts, refuse: (url) => string | null): NewTabDecision
```

The engine keeps its own tabs as an ordered list `{ n, targetId, openerId }` plus the current
one. A tab belongs to the session only if the session started in it or its `openerId` is one of
the session's tabs. Nothing else is ever switched to or closed. Only tabs the browser reported
as opened from one of the session's tabs are closed by target id; the tab the session started
in is closed only as before, by `tab close` on the bound tab at `stop()`.

## Decision table (first match wins)

| # | New tab | Decision | Reason |
|---|---|---|---|
| 1 | still `about:blank` (or empty) after 1.5 s | close | blank |
| 2 | the gate refuses its URL (`checkOrigin`, internal hosts, non-http) | close | gate_refused |
| 3 | same URL as the opener before or after (hash ignored) | close | duplicate |
| 4 | host on the ad/tracker/share list | close | ad_host |
| 5 | auth host or `/login`, `/signin`, `/oauth`, `/authorize` path | focus, return when it closes | auth_popup |
| 6 | opener URL did not change | focus | opened_for_this |
| 7 | otherwise (both changed) | focus, tell the model, offer `tab` | unclear |

Return-on-close is general, not only for auth pop-ups: whenever the tab the session drives is
gone, the session moves to that tab's opener (or the newest own tab still open), in both modes.
The `tab_gone` healing tries this before opening a fresh blank tab.

The gate policy is injected into the engine (`refuseNewTab`), built in main.ts from
`gate.checkOrigin(url, allowRealWeb)` (helpers: `true`, as for their navigate). adapters/ may not
import runner/, so the engine cannot call the gate directly.

## The `tab` step

`{"action":"tab","op":"back"}` returns to the opener and leaves this tab open;
`"close"` closes this tab and returns to the opener; `"switch"` with `tab: n` moves to own tab n.
The runner checks the destination URL with `gate.checkOrigin` before it runs, like navigate.
Only the lead gets it (helpers get the automatic decisions and a line saying what happened).

## Cleanup and memory

- At task end (`runPostTaskHooks`) the runner calls `engine.releaseTabs()`: back to the first
  own tab still open, close the other own tabs.
- `stop()` in the shared browser does the same, then `tab close` on its first tab as before,
  then detaches (own browser: `close`).
- At most 4 own tabs are kept; focusing a fifth closes the oldest opened tab the session is not in.
- The memory guard reads free memory from the OS, so open tabs already count against it; with
  the cap and the cleanup no extra accounting is added.

## Reporting

- The click's outcome line gets `; new tab closed (ad host doubleclick.net)` or
  `; new tab focused: checkout.example.com "Checkout"`. Unclear: both tabs with URL and title,
  and the `tab` step to go back.
- The engine tap emits a `new_tab` event per report on the act span
  (`decision`, `reason`, `host`, `detail`), so the monitor shows it.
- The engine logs each closed tab with its reason.

## Results

`npm run tabs:drill`: 8 cases x 2 modes, all as the table says, and no tab left after `stop()`
in the pinned mode. A click that opened a tab took 160-360 ms including the decision; a blank
tab 1.75 s (the 1.5 s wait).

## What is not proven

- The shared 9222 browser with `--pin-tab` and the tab-groups extension: tested only on a
  throwaway headless Chrome on another port, with no extension loaded.
- Pop-ups that open later than the click command (after an async request) are caught at the
  next click, not at once.
- A human clicking in the takeover portal is not covered (no detection outside `act`).

## Steps

1. Plan (this file).
2. `newTab.ts`: pure decision + host tables, with unit tests.
3. `cdpBrowser.ts`: shared browser-endpoint helper; tabGroups uses it.
4. Engine: own tabs, detection after click/press batches, close/focus, healing to own tabs,
   `tab` step, `releaseTabs`, stop cleanup. Fake-CLI tests.
5. Runner: Step kind, tool schema, gate check, outcome line, release at task end, monitor event.
6. `npm run tabs:drill` against a local page in a headless throwaway session.
