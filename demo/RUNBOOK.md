# Demo Runbook

All commands below run from the `demo/` directory.

## 1. Before the audience arrives

1. **Start the tunnel** (Terminal 1 — leave running):
   ```bash
   npm run tunnel
   ```
   Wait until it prints the public tunnel URL.
2. **Sync the Vapi assistant** to that tunnel URL (Terminal 2):
   ```bash
   npm run vapi:sync
   ```
3. **Start the demo** (Terminal 2 — leave running):
   ```bash
   npm run demo
   ```
4. **Open the stage panel** at `http://127.0.0.1:4200` in a second browser window.
5. **Arrange the screen:** place the Chrome window on the left and the stage panel on the right.
6. **Warm up a recipe:** run one full AI run end to end and **delete nothing**, so a saved recipe exists on disk before the audience arrives.
7. **Check Telegram:** send `/start` to the bot and confirm it replies.
8. **Check the phone channel:** make one test call to confirm the Vapi assistant answers and reaches the demo.

## 2. The script

1. **Ask**
   - Phone the Vapi number (or send a Telegram message) and say:
     > "Buy the Grade-A English Willow bat, short handle, and ship it to my office."
   - Let the audience watch the Chrome window find the bat, pick the size, and fill out checkout while the stage panel lists each step, the stopwatch, and `AI calls: N`.
2. **Approve**
   - At the payment page the browser stops. The phone assistant asks:
     > "It is about to pay 18,500 at the demo shop. Shall I go ahead?"
     *(On Telegram, a message arrives with **Approve** and **Cancel** buttons.)*
   - Say:
     > "Yes, go ahead."
     *(Or tap **Approve** on Telegram.)* The order completes.
3. **Replay**
   - Say:
     > "Same order again."
   - The browser redoes every step up to payment in about two seconds. Point to the panel showing `Replay` and `AI calls: 0` beside the first run's time, and note that it still stops for approval before paying. Approve again to finish.

## 3. If something goes wrong

- **Phone call fails:** switch to Telegram and send the same request there.
- **Telegram fails:** type the request directly in the `npm run demo` terminal.
- **AI run stalls:** say so out loud and run the replay instead (`Same order again.`).
- **Tunnel address changed:** run `npm run vapi:sync` again so Vapi points at the new URL.
- **Shop is in a strange state:** open `/reset` (`http://127.0.0.1:4100/reset`) in the demo browser to clear the session and return to `/`.

## 4. What to say if asked

- **Is the store real?** No — the shop is a local demo site with sample customer details and no real payments.
- **What drives the browser?** The engine underneath is the open-source `agent-browser` CLI behind an `Engine` interface, and will be replaced by our own engine.
- **Are the numbers real?** Yes — the timings and AI-call counts on the stage panel are measured live.

## 5. Stopping

1. Press `Ctrl+C` in the `npm run demo` terminal — this shuts down the servers and closes the browser.
2. Stop the tunnel (`Ctrl+C` in the `npm run tunnel` terminal).
