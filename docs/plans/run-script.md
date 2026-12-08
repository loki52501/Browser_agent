# run_script: code as action for the lead

## Goal

Known or structured work (search, read, compare, "scroll until found") runs as one short
JavaScript script instead of many Opus turns. New or unpredictable pages keep the normal
turn loop. Every safety rule stays exactly as strong as today.

## Data shapes

```ts
// runner/script/types.ts
type PrimitiveName = "search" | "decide" | "open" | "observe" | "act" | "seek" | "note" | "sleep";
type HostPrimitive = Exclude<PrimitiveName, "sleep">;   // sleep never leaves the sandbox

// One table drives the sandbox globals, dispatch, the read-only check in parallel(), and
// the search-first rule.
const PRIMITIVES: Record<HostPrimitive, {
  params: string[];          // positional names: open(url) gives { url }
  readOnly: boolean;         // allowed inside parallel()
  browser: boolean;          // withheld until the task has searched (search-first rule)
  toolName: string;          // tool_calls.tool_name of the child row, and the handler that runs it
  toolInput(args): Record<string, unknown>;   // the handler's input
}> & { sleep: { params; readOnly; browser } };

// What the runner hands the sandbox. The sandbox knows nothing else about the runner.
interface ScriptHost {
  call(name: HostPrimitive, args: Record<string, unknown>): Promise<PrimitiveReply>;
}
type PrimitiveReply =
  // data: the child row's resultJson, so a script can read search URLs without parsing text
  | { kind: "ok"; toolCallId: string; text: string; isError: boolean; data: Record<string, unknown> | null }
  | { kind: "stop"; stop: ScriptStop };          // the script ends here, nothing after runs

type ScriptStop =
  | { status: "paused_for_approval"; toolCallId: string; step: Step; reason: string }
  | { status: "blocked"; toolCallId: string; step: Step; reason: string }
  | { status: "needs_handoff"; toolCallId: string; reason: string }
  | { status: "cancelled" };

type ScriptOutcome =
  | { status: "ok"; valueText: string }          // the value as JSON, cut to 8,000 chars with a note
  | ScriptStop
  | { status: "error" | "timeout" | "call_cap" | "memory"; message: string };

interface ScriptRunResult {
  outcome: ScriptOutcome;
  calls: Array<{ toolCallId: string; toolName: string; isError: boolean; text: string }>;
  primitiveCount: number;                         // every call, refused ones and sleeps included
}
```

## Files

| File | Change |
|---|---|
| `app/src/runner/script/sandbox.ts` | `runScript(code, host, limits): Promise<ScriptRunResult>`. QuickJS context, primitives bound as host functions, limits, result truncation. No runner, store or SDK imports. |
| `app/src/runner/script/types.ts` | The shapes above and the `PRIMITIVES` table. |
| `app/src/runner/script/report.ts` | The run_script result text and which outcomes count as errors. |
| `app/src/runner/taskRunner.ts` | `case "run_script"` → `handleRunScriptTool`: builds a `ScriptHost` whose `call` runs the existing handler for that tool with a fresh child `toolCallId`, then writes the run_script row. `ActRun` gains `script: boolean`; in script mode `gateAndRunActStep` returns a new `{ kind: "pause" }` where it would create an approval, and the hand-off paths return a stop instead of waiting. |
| `app/src/runner/tools.ts` | `run_script` tool definition (lead list only, not helpers) and the system prompt rule. |
| `app/src/runner/orchestration.ts` | `toolsForTurn`: a `run_script` call with at least one search counts as searched. |
| `app/src/runner/contextBuilder.ts` | Child rows (non-null `parentToolCallId`) leave the tool_use/tool_result pairing and render as one-line stubs under their run_script result. |
| `app/src/runner/checkpoint.ts`, `model/types.ts` | `Checkpoint.inflightScript?: { toolCallId; purpose; startedAt }` (absent when no script runs, like `composed`, so checkpoints stored before this parse unchanged; `purpose` names the script in the recovered row); `ToolCallRecord.parentToolCallId?`; `"run_script"` in `ToolName`. |
| `app/src/model/store/pgStore.ts`, `test/fakes/store.ts` | Read and write `parent_tool_call_id`. |
| `app/migrations/005_tool_call_parent.sql` | `ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS parent_tool_call_id UUID;` and an index. No foreign key: children are written before the parent row. |

## How a run goes

1. Set `checkpoint.inflightScript` (write-ahead for the whole script).
2. Run the script. Each primitive call makes a child `toolCallId`, runs the existing handler
   (web_search, web_decide, observe, act, seek, reason), and the child row gets
   `parent_tool_call_id`. `open(url)` is `act([{action: "navigate", url}])`. Every engine step
   still goes through `gateAndRunActStep` → `runSingleStepWithInflight`.
3. A step the gate would ask approval for stops the script with `paused_for_approval` and
   the exact step. A gate block or refusal (an ad, a look-up task, an origin the gate
   refuses) stops it with `blocked`. A CAPTCHA or login stops it with `needs_handoff`: act
   itself has no hand-off path today (observe has), so in a script the page an act ends on
   is also checked, because the script cannot see it. A click `seek` stops before also
   stops the script, typed the same way. No approval or hand-off is created inside a script.
   The lead then runs the step with normal `act` (or `hand_off`).
4. Append the run_script row: args `{code, purpose}`, result `{status, primitiveCount,
   value (≤ 8,000 chars, truncated with a note), calls}`. Clear `inflightScript`.
5. Restart with `inflightScript` set: append the run_script row as `outcome_unknown` (an
   unfinished child step is already handled by `inflightStep`, and that row also gets the
   parent id). The script is not run again.

## Limits

90 s wall time, 40 primitive calls, 64 MB QuickJS memory, at most 4 thunks in flight in
`parallel()` (more are queued), `sleep` at most 5,000 ms. At the time limit the sandbox is
interrupted. A primitive already talking to the engine finishes first, so no step is left
half-recorded.

## Rules kept

- The search-first rule also applies inside a script: `open`, `observe`, `act` and `seek` refuse until
  the task has made a search, either earlier or earlier in the same script.
- `parallel()` refuses any non-read-only primitive while it runs. The sandbox host counts
  running `parallel()` calls (the script cannot change that count), so a non-read-only call
  made outside a thunk while a `parallel()` is still pending is refused too.
- `seek` steps do not use `runSingleStepWithInflight` today; inside a script the
  `inflightScript` marker still covers them, so a crash mid-seek resumes as `outcome_unknown`.
- The sandbox has no `process`, `require`, `fetch`, timers, or host objects.
- No Anthropic SDK and no raw SQL under `runner/script` (architecture test).
- The gate, its rules and the approval levels are unchanged. Only the runner's reaction to a
  `needsApproval` verdict differs, and only for script calls.

## Sandbox choice

The brief names the quickjs-emscripten asyncify variant. Asyncify suspends one host call
at a time, which may rule out concurrent `parallel()` thunks. The spike settled it: four
host calls of 200 ms each took 827 ms under asyncify with at most 1 in flight, and 210 ms
with 4 in flight under the sync variant with QuickJS promises (`newPromise` plus
`executePendingJobs`). We use the sync variant; it has the same memory and interrupt limits.
QuickJS checks the interrupt handler rarely while it allocates, so a script that fills its
64 MB runs about 4 to 10 s before it stops with `memory`.

## Tests

`test/runScript.test.ts` (runner level, fakes) and `test/scriptSandbox.test.ts`:
weather lookup in one Opus turn with finish citing a child observe row; gate pause
mid-script; blocked in look-up; timeout, call cap, memory cap; `parallel()` refusing
act/open and capping at 4 in flight; no host objects; crash between write-ahead and engine
reply resumes as `outcome_unknown` without re-running; context builder stubs; the
search-first rule from a script search. Existing tests unchanged except pinned lists: the
tool lists in `contextBuilder.test.ts` and `primitivesVocabulary.test.ts`, the migration list
in `migrations.test.ts`, and `longTask.test.ts`'s prompt budget (16,000 to 16,400 tokens: it
had about 35 tokens of headroom, and the run_script tool and rule add about 310).
