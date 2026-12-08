# CATScan web app

CATScan (`/monitor`) and Settings (`/settings`), served by the panel app on port 4200.
React, Vite and TypeScript. Response shapes come from `app/src/monitor/api.ts` as types only.

## Build and run

- `npm run build:web` in `app/` installs this package and builds `web/dist`. Restart the app
  afterwards; it serves the build at `/monitor` and `/settings`. Without a build both pages
  answer 503 with this command, and the app logs the same line at start.
- `npm run preview` in `app/web/` serves `dist` on http://127.0.0.1:5190/monitor without the app.
- `npm run dev` in `app/web/` runs Vite on port 5174 and proxies the APIs to `PANEL_URL`
  (default http://127.0.0.1:4200).

## Mock or live data

`src/api/index.ts` picks the data source. The default is `mock`: a seeded week of traces built
in the browser. Build with `VITE_DATA=live` to read `/monitor/api` and `/settings/api`. To make
live the default, change the one line there.

In mock mode, `?mock=empty` shows the empty states, `?mock=fail` the error states, and
`?mock=slow` holds each answer for two seconds.

## Smoke test

`npm run build && npm run smoke` runs the checks in `scripts/smoke.mjs` against the build in a
headless Chromium of its own (`CHROME_PATH`, else `/usr/bin/chromium`). `--shots` saves
screenshots to `screenshots/`, `--dark` takes them in the dark theme.
