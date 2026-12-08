# CATScan web app

The CATS Console (`/`), CATScan (`/monitor`) and Settings (`/settings`), served by the panel app
on port 4200. React, Vite and TypeScript. Response shapes come from `app/src/monitor/api.ts` and
`app/src/channels/panel/api.ts` as types only. The old single-file panel stays at `/legacy` until
the owner confirms the console; without a build, `/` is still the old panel.

## Build and run

- `npm run build:web` in `app/` installs this package and builds `web/dist`. Restart the app
  afterwards; it serves the build at `/`, `/monitor` and `/settings`. Without a build `/monitor`
  and `/settings` answer 503 with this command, and the app logs the same line at start.
- `npm run preview` in `app/web/` serves `dist` on http://127.0.0.1:5190/monitor without the app.
- `npm run dev` in `app/web/` runs Vite on port 5174 and proxies the APIs (the panel's too) to
  `PANEL_URL` (default http://127.0.0.1:4200).

## Live or mock data

`src/api/index.ts` picks the data source. The default is `live`: the app's `/monitor/api` and
`/settings/api`, so `npm run build` (and `npm run build:web` in `app/`) builds what the app
serves. `VITE_DATA=mock` reads a seeded week of traces built in the browser instead, for work on
the screens without the app: `VITE_DATA=mock npm run dev`, or `npm run build:mock`, which
writes `dist-mock` and leaves the app's `dist` alone.

In mock mode, `?mock=empty` shows the empty states, `?mock=fail` the error states, and
`?mock=slow` holds each answer for two seconds.

## Smoke test

`scripts/smoke.mjs` runs the checks in a headless Chromium of its own (`CHROME_PATH`, else
`/usr/bin/chromium`). `--shots` saves screenshots to `screenshots/`, `--dark` takes them in the
dark theme.

- `npm run smoke` builds `dist-mock` and checks it on the mock data, empty and error states
  included.
- `npm run monitor:live -- --smoke` in `app/` checks the live build (`npm run build:web` first)
  against the app's real routers over a throwaway Postgres schema seeded by `seed-monitor`
  (`TEST_DATABASE_URL`, else `DATABASE_URL`), and drops the schema after. Without `--smoke` it
  serves that site on port 5191 (`PORT`) until Ctrl-C.
- `npm run console:live -- --smoke` in `app/` checks the console (`npm run build:web` first)
  with `scripts/console-smoke.mjs`: a real task runner on the fakes (scripted model, fake
  browser, in-memory store, no database) runs a task with two helpers, and the test answers its
  question, taps its approval, and opens the run in CATScan. `--shots <dir>` saves screenshots.
  Without `--smoke` it serves the console on port 5192 (`PORT`) until Ctrl-C; every request
  plays the same script.
