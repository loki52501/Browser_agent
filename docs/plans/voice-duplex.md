# Voice: from turn taking to full duplex

## Goal

Move the phone voice from turn taking to full duplex, behind a provider switch
(`VOICE_PROVIDER = vapi | vapi_live | openai_live`), without breaking the Vapi path. The voice
model only talks and calls tools. All work still goes through `start_task` to the existing
runner. The gate, approval levels, passcode and authenticator, and the takeover portal are not
touched.

## Data shapes

```ts
// channels/voice/VoiceProvider.ts
type VoiceProviderName = "vapi" | "vapi_live" | "openai_live";
interface VoiceProvider {
  name: VoiceProviderName;
  inbound(deps: { callerOf; tap? }): express.Router | undefined; // webhook: calls, tool calls, transcripts
  speak(liveRef: string, content: string): Promise<void>;        // system message into a live call
  endCall(liveRef: string, sayFirst?: string): Promise<void>;
  canCall(): boolean;
  placeOutboundCall(req: { number; text; callback?: { goal; answer } }): Promise<OutboundCallResult>;
}
type VoiceCaller = { kind: "user"; runner; context?; onCallEvent?; invite? } | { kind: "refused"; reply; hangUpWith? };
type VoiceCallEvent =
  | { type: "status-update"; vapiCallId; status; controlUrl? }
  | { type: "end-of-call-report"; vapiCallId; endedReason?; transcript?; usage?: CallUsage };
// model/types.ts
interface CallUsage { provider: string; activeSeconds: number; standbySeconds: number; costUsd: number | null }
// runner/phoneCalls.ts (structural, so runner/ never imports channels/)
interface LiveCallVoice { speak(controlUrl: string, content: string): Promise<void> }
```

`liveRef` is the calls row's `control_url`. On Vapi it is the call's `monitor.controlUrl`. On
openai_live it is the Live session id. `vapi_call_id` holds each provider's call id.

## Layout

| File | Role |
| --- | --- |
| `channels/voice/VoiceProvider.ts` | The interface and the caller and event types (the `Vapi*` names in `vapi.ts` are aliases). |
| `channels/voice/tools.ts` | The 8 tool specs (`get_context`, `remember`, `start_task`, `run_again`, `decide`, `task_status`, `invite_user`, `stop_task`) and `runVoiceTool`, the one handler both providers call. |
| `channels/voice/prompt.ts` | The shared rules, Vapi's turn-taking rules, the duplex rules, and `voiceSystemPrompt(provider)`. |
| `channels/voice/sender.ts` | The outbox's phone sender, on any provider. |
| `channels/vapi.ts` | `VapiVoiceProvider` (both `vapi` and `vapi_live`), the webhook router, code calls. |
| `channels/voice/vapiAssistant.ts` | What vapi-sync writes, its fallback, and the startup check for vapi_live. |
| `channels/voice/openaiLive.ts` | `OpenAiLiveVoiceProvider`. |
| `migrations/013_call_usage.sql` | `calls.voice_provider`, `active_seconds`, `standby_seconds`, `cost_usd`. |

`PhoneCallCoordinator` takes `voice: LiveCallVoice`. Without it, it falls back to Vapi
`add-message` through `postControl`, which keeps the existing tests unchanged. The outbox only
sees `OutboxSender`. A call-back row now carries the task's `goal`, and the outbox passes
`callback: { goal, answer }` to the sender.

## Step 2: Vapi, closer to duplex

Field names come from Vapi's OpenAPI spec (`https://api.vapi.ai/api-json`, `CreateAssistantDTO`):

- **Background voice filtering**: `backgroundSpeechDenoisingPlan.smartDenoisingPlan.enabled: true`
  (Krisp, which filters noise and background speech while the caller talks).
  `fourierDenoisingPlan` stays off. Vapi marks it experimental, and on a speakerphone it can
  drop the second person in group mode.
- **Backchanneling: not set.** `backchannelingEnabled` is not in Vapi's current spec, and no
  official docs page describes it. Community threads suggest it was removed. No field name was
  invented. In group mode the assistant stays silent until someone says "agent", which the
  existing prompt rule already covers.
- `stopSpeakingPlan` and `startSpeakingPlan` are unchanged.

## Step 3: full duplex

### vapi_live

Vapi's spec lists `"gpt-live-1"` and `"gpt-live-1.1"` in `OpenAIModel.model`, with
`provider: "openai"` (docs.vapi.ai/gpt-live/configuration). vapi-sync with
`VOICE_PROVIDER=vapi_live` sets `model.provider: "openai"`, `model.model: OPENAI_LIVE_MODEL`
(default `gpt-live-1.1`), and `voice: { provider: "openai", voiceId: "marin" }`. GPT-Live accepts
only OpenAI voices. Everything else stays the same. If Vapi answers the PATCH with a 4xx, the
sync logs it and writes the `vapi` settings. At startup the app GETs the assistant. If
`model.model` does not start with `gpt-live`, it logs once and runs as `vapi`.

Vapi's GPT-Live page, which changes how we drive it:

- Live call control takes `{"type":"append-context","kind":"instructions","content":...}`.
  "GPT-Live doesn't support the HTTP `say`, `add-message`, or mute and unmute controls."
  `speak` on vapi_live uses `append-context`. `endCall` with a line asks the voice to say it,
  then posts `{"type":"end-call"}` after 15 s.
- `firstMessageMode: "assistant-waits-for-user"` and `variableValues` (LiquidJS `{{ name }}`)
  are in `AssistantOverrides`. A vapi_live call-back sets both, with `callback_goal` and
  `callback_answer`. The vapi_live prompt has the matching template line.
- "Classic transcriber selection, text-to-speech settings, and start and stop speaking plans
  don't configure a GPT-Live conversation." The voicemail tool is "Not supported". The
  `voicemailDetection` override is still sent. If Vapi refuses it (HTTP 400), the existing code
  places the call again without overrides.

### openai_live

Field names copied from developers.openai.com (guides/voice-sip, live-delegation,
live-conversations, voice-server-controls, webhooks, models/gpt-live-1.1):

| What | Confirmed from the docs |
| --- | --- |
| Incoming call webhook | `type: "live.transport.incoming"` (deprecated: `live.call.incoming`), `data.type: "sip"`, `data.session_id`, `data.sip_headers[] {name, value}` |
| Webhook signature | Standard Webhooks: headers `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`; five-minute tolerance; secret `whsec_...` |
| Accept / reject / hang up | `POST /v1/live/sessions/{session_id}/accept` with `{session: {type: "live", model, instructions, audio: {output: {voice}}, delegation}}`; `.../reject` with `{status_code}`; `.../hangup` with no body |
| Outbound call | `POST /v1/live/sessions` with `{session, transport: {type: "sip", destination, trunk: {provider_url, auth: {type: "digest", username, password}, caller_number}}}` returns `{session: {id}}`; then `transport.ringing` / `transport.answered` / `transport.failed` |
| Sideband | `wss://api.openai.com/v1/live/sessions/{session_id}/attach`, `Authorization: Bearer`; replays the last 3 s, so events are deduplicated by `event_id` |
| Session fields | `model`, `instructions`, `input` (messages: `{type: "message", role: "developer", content: [{type: "input_text", text}]}`), `audio.output.voice`, `delegation` |
| Tools | `delegation: {type: "responses", responses: {model, instructions, tools, tool_choice: "auto"}}`; calls arrive as `response.event` → `event.type: "response.output_item.done"`, `item: {type: "function_call", call_id, name, arguments}`; results go back as `response.item.create` with `item: {type: "function_call_output", call_id, output}`, then one `response.create` |
| Steering | `session.instructions.append` with `delegation_id: null`, `content` (500 tokens max) |
| Transcripts | `session.input_transcript.delta`, `session.output_transcript.delta` (`delta`) |
| Usage | `session.usage.updated` `usage.seconds` (cumulative), `session.closed` `usage.seconds`, `reason` |
| Standby | `session.paused` / `session.resumed`; `session.wake_policy` is documented for WebRTC sessions only |
| Model and price | `gpt-live-1.1`; $0.05 per active minute, $0.02 per standby minute ("applies to WebRTC sessions while inference is paused") |

Not confirmed, and how the code treats each:

- **Connection headers.** The sideband needs "the same connection headers" as session creation,
  but the docs don't name them. Only `Authorization` is sent, with a `TODO(voice-duplex)` in
  `openaiLive.ts`.
- **The model id in SIP examples.** They use `gpt-live-1`, while the model page names
  `gpt-live-1.1`. The default is `gpt-live-1.1`, and `OPENAI_LIVE_MODEL` overrides it.
- **The Responses function-tool shape.** `{type: "function", name, description, parameters}` is
  the Responses API format. The Live delegation page links to it but does not repeat it.
- **Voicemail.** No answering-machine detection is documented. The duplex prompt tells the voice
  to leave `VOICEMAIL_MESSAGE` and call `endCall`. The full answer has already gone to Telegram
  before the call is placed.
- **Standby on SIP.** It is documented for WebRTC only, so nothing turns it on for SIP. Standby
  seconds come from `session.paused` / `session.resumed` if OpenAI sends them, and otherwise stay 0.
- **Active seconds** = final `usage.seconds` − standby seconds. This is inferred, because the
  docs do not say whether `usage.seconds` includes standby.
- **Unknown callers.** The call is accepted with refusal-only instructions and no tools, then
  hung up after 12 s. A refused call with nothing to say, such as a code call, is rejected with 403.

### Duplex prompt rules (both live providers)

`DUPLEX_RULES` in `prompt.ts` uses the headings the GPT-Live prompting guide asks for:
"Backchannel policy", "Interruption policy" and "Delegation policy". It adds call-back, group
mode and approval policies, plus "under two sentences unless reading an answer". The `vapi`
prompt is unchanged.

## Safety

Webhook signatures are checked before anything else, and a bad one gets a 400 with nothing done.
Bodies, audio, codes and card numbers are never logged. Only the event type, call id and outcome
reach CATScan. Transcripts go to `calls.transcript` in the same `AI:` / `User:` lines.
`sip_headers` only name a number, which then goes through the same verified-number lookup.

## Manual test script

These steps were not run. They need a real number, Vapi or OpenAI credit, and a deploy. Run
each once per provider (`vapi`, `vapi_live`, `openai_live`) after `npm run vapi:sync` (Vapi modes)
or after setting the OpenAI webhook and SIP trunk (openai_live). Check `Phone voice: <name>` in
the startup log first.

1. **Inbound call.** Call from your verified number. Expect a greeting by name after
   `get_context`. Ask "what's the weather in Edison?". Expect "on it", then the answer. Check
   `calls` for the row, its transcript and, on openai_live, `active_seconds` and `cost_usd`.
   Call from an unverified number. Expect the refusal sentence, then the call ends.
2. **Interrupt mid-answer.** Ask for something with a long answer. While it is being read, say
   "yeah" (it keeps going), then "wait, what about tomorrow?" (it stops and answers the new
   question). On `vapi` the whole answer is cut off. On the live modes it stops within a moment.
3. **Call-back answered with "hi".** Ask for something slow, let the call-back promise play, and
   hang up. When the phone rings, pick up and say only "hi". Expect, on the live modes: "it's your
   personal agent calling back about ...", then the answer in full. Never "what should I do?".
   Interrupt once mid-answer with a question. It answers, then finishes the answer. Let a second
   call-back go to voicemail. Expect the voicemail note and the Telegram message.
4. **Two people on speaker.** Put the phone on speaker with a second person. Introduce them.
   Expect "When you want me, just say agent." once. Talk to each other for 30 s. Expect no
   words and no "mm-hm" sounds. Say "agent, find us a restaurant near Edison for two". Expect a
   reply that uses what you discussed.
