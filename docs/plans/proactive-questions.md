# Proactive questions on the phone

## Goal

Before the phone voice starts a task that books, buys or reserves something, it asks the questions that task needs, skips what the caller already said or saved, and says what it assumed. Plain lookups (weather, a price, opening hours) start at once.

## Data

`app/src/channels/voice/intake.ts` holds the checklists as data:

```ts
interface IntakeItem { key: string; question: string; kind: "required" | "preference"; default?: string; remember: boolean }
interface Checklist { name: string; match: readonly string[]; items: readonly IntakeItem[] }
```

Four checklists: flight, restaurant, movie tickets, store order. The item order is the asking order, so the first preference is the most important one.

Matching is keyword matching on whole words of the request, in checklist order, with no model call.

## Filling from saved facts

Only items marked `remember` are filled from saved facts, by exact key (`stops`, `bags`, `seat_area`, `format`, `substitutions`). One-off details (trip type, dates, party size) always come from this request, so an old answer is never reused as if it were new.

The facts are the caller's own. `prepare_request` reads them through the caller's `PhoneContext`, the same per-user source that `get_context` and `remember` use. A verified number resolves to its user, and that user's store is scoped by `user_id` with RLS.

## The tool

`prepare_request({ request })` is the 9th shared voice tool. It is listed after `remember` in `VOICE_TOOLS`, so Vapi, vapi_live and openai_live all get it. It returns short text:

- the checklist name
- the known items with their saved values
- the items to ask, required first and then preferences, each with its default and whether to remember it
- the rule: at most two preferences, defaults for the rest, as "Assumed: ..." in the goal

With no match it returns "No checklist. Ask only for a detail the request cannot run without."

## Prompt

The VOICE_RULES sentence "When a request needs a detail ... ask one short question first." is replaced by these rules: call prepare_request before booking, buying or reserving; skip what was said; ask every required item and at most two preferences; ask one question per turn and offer the default; ask nothing for plain lookups; put answers and "Assumed: ..." in the start_task goal; remember only items marked remember, never trip_type or dates; in group mode ask only the requester.

## Saying what was assumed

The runner gets one new core rule. When the goal has "Assumed: ...", it lists those assumptions in the `finish` summary, so the voice reads them out. The gate, the approvals and the runner loop do not change.

## Tests

- intake: "book a flight to Chennai" matches flight. With `stops` saved, stops is known.
- prepare_request lists required items before preferences, and returns the no-match text.
- prompt: it has the new rules and not the old sentence.
- prepare_request is on the vapi, vapi_live and openai_live tool lists.
- DB-backed: prepare_request for user A never reports user B's saved facts as known.

## Not proven

No real call is placed. Whether the voice model follows the rules on a live call is checked only by reading the prompt.
