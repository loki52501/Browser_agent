/**
 * The run_script sandbox: one QuickJS runtime per script, with the PRIMITIVES as its only
 * way out. The sync build of quickjs-emscripten is used with QuickJS promises: each
 * primitive returns a promise the host settles later, so up to `maxParallel` primitive
 * calls run at once (the asyncify build suspends the whole VM per host call, one at a time).
 */
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from "quickjs-emscripten";
import {
  DEFAULT_SCRIPT_LIMITS,
  PRIMITIVES,
  type HostPrimitive,
  type PrimitiveName,
  type ScriptCallRecord,
  type ScriptHost,
  type ScriptLimits,
  type ScriptOutcome,
  type ScriptRunResult,
} from "./types";

export interface RunScriptOptions {
  /** The task has made a web search before this script (or the search-first rule is off). */
  searched: boolean;
  limits?: ScriptLimits;
}

/** What a primitive gives back to the script: a value, or an error the script sees thrown. */
type HostAnswer = { ok: unknown } | { err: string };

export async function runScript(code: string, host: ScriptHost, opts: RunScriptOptions): Promise<ScriptRunResult> {
  const limits = opts.limits ?? DEFAULT_SCRIPT_LIMITS;
  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(1024 * 1024);
  const vm = runtime.newContext();

  const startedAt = Date.now();
  const timedOut: ScriptOutcome = { status: "timeout", message: `The script ran past ${limits.wallMs / 1000} s and was stopped.` };
  // waitFor on a loading page moves the deadline on by the time it waited (the clock pauses).
  let deadline = startedAt + limits.wallMs;
  let waiting = 0;
  let outcome: ScriptOutcome | null = null;
  let resolveDone!: (o: ScriptOutcome) => void;
  const done = new Promise<ScriptOutcome>((r) => (resolveDone = r));
  const end = (o: ScriptOutcome): void => {
    if (outcome) return;
    outcome = o;
    resolveDone(o);
  };
  // Stops the VM at its next check once the script has ended for any reason.
  runtime.setInterruptHandler(() => outcome !== null || Date.now() > deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (ms: number): void => {
    timer = setTimeout(() => {
      if (outcome) return;
      if (waiting > 0) return arm(250);
      const left = deadline - Date.now();
      if (left > 0) return arm(left);
      end(timedOut);
    }, ms);
  };
  arm(limits.wallMs);

  let searched = opts.searched;
  let primitiveCount = 0;
  const primitives: Partial<Record<PrimitiveName, number>> = {};
  let parallelRunning = 0;
  const calls: ScriptCallRecord[] = [];
  const running = new Set<Promise<HostAnswer>>();
  const liveDeferreds = new Set<QuickJSDeferredPromise>();
  const heldHandles = new Set<QuickJSHandle>();

  const failure = (message: string): ScriptOutcome => {
    if (Date.now() >= deadline || /\binterrupted\b/.test(message)) {
      return timedOut;
    }
    if (/out of memory/i.test(message)) {
      return { status: "memory", message: `The script used more than ${limits.memoryBytes / (1024 * 1024)} MB and was stopped.` };
    }
    return { status: "error", message };
  };

  const errorText = (handle: QuickJSHandle): string => {
    try {
      const e = vm.dump(handle) as unknown;
      if (e && typeof e === "object" && "message" in e) {
        const { name, message } = e as { name?: unknown; message?: unknown };
        return `${typeof name === "string" ? `${name}: ` : ""}${String(message)}`;
      }
      return String(e);
    } catch {
      return "out of memory while reading the error";
    } finally {
      handle.dispose();
    }
  };

  const drain = (): void => {
    if (outcome) return;
    const res = runtime.executePendingJobs();
    if (res.error) end(failure(errorText(res.error)));
  };

  const jsonParse = vm.getProp(vm.global, "JSON").consume((j) => vm.getProp(j, "parse"));
  heldHandles.add(jsonParse);
  const toVm = (value: unknown): QuickJSHandle => {
    if (value === undefined) return vm.undefined;
    const text = vm.newString(JSON.stringify(value));
    const res = vm.callFunction(jsonParse, vm.undefined, text);
    text.dispose();
    return vm.unwrapResult(res);
  };

  /** Hands `work`'s answer to the script once it is ready, unless the script has ended. */
  const settle = (deferred: QuickJSDeferredPromise, work: Promise<HostAnswer>): void => {
    liveDeferreds.add(deferred);
    void work.then((answer) => {
      liveDeferreds.delete(deferred);
      if (outcome) {
        deferred.dispose();
        return;
      }
      try {
        if ("ok" in answer) {
          const h = toVm(answer.ok);
          deferred.resolve(h);
          h.dispose();
        } else {
          const e = vm.newError(answer.err);
          deferred.reject(e);
          e.dispose();
        }
      } catch (err) {
        end(failure(err instanceof Error ? err.message : String(err)));
      }
      deferred.dispose();
      drain();
    });
  };

  const callPrimitive = async (name: PrimitiveName, args: Record<string, unknown>): Promise<HostAnswer> => {
    if (outcome) return { err: "the script has ended" };
    if (Date.now() >= deadline) {
      // The timer waits while a waitFor runs; a call that starts past the deadline ends the script.
      end(timedOut);
      return { err: "the script has ended" };
    }
    primitiveCount += 1;
    primitives[name] = (primitives[name] ?? 0) + 1;
    if (primitiveCount > limits.maxCalls) {
      end({ status: "call_cap", message: `The script made more than ${limits.maxCalls} primitive calls and was stopped.` });
      return { err: "call limit reached" };
    }
    const spec = PRIMITIVES[name];
    if (parallelRunning > 0 && !spec.readOnly) {
      return { err: `${name}() cannot run while parallel() is running: only search, decide, read and observe can` };
    }
    if (spec.needsSearch && !searched) {
      return { err: `${name}() needs a web search first: call search() before opening or reading pages` };
    }
    if (name === "sleep") {
      const ms = Math.min(Math.max(Number(args.ms) || 0, 0), limits.maxSleepMs, Math.max(0, deadline - Date.now()));
      await new Promise((r) => setTimeout(r, ms));
      return { ok: null };
    }
    if (name === "search") searched = true;
    let reply;
    if (name === "waitFor") waiting += 1;
    try {
      reply = await host.call(name as HostPrimitive, args);
    } catch (err) {
      end({ status: "error", message: `${name}() failed in the runner: ${err instanceof Error ? err.message : String(err)}` });
      return { err: "runner error" };
    } finally {
      if (name === "waitFor") waiting -= 1;
    }
    if (name === "waitFor" && reply.kind === "ok" && typeof reply.data?.pausedMs === "number") deadline += reply.data.pausedMs;
    if (reply.kind === "stop") {
      end(reply.stop);
      return { err: "the script has stopped" };
    }
    calls.push({ toolCallId: reply.toolCallId, toolName: PRIMITIVES[name as HostPrimitive].toolName, isError: reply.isError, text: reply.text });
    return { ok: { toolCallId: reply.toolCallId, text: reply.text, isError: reply.isError, data: reply.data } };
  };

  /** Runs the thunks at most `maxParallel` at a time; resolves with their values in order. */
  const runParallel = async (thunks: QuickJSHandle[]): Promise<HostAnswer> => {
    await Promise.resolve();
    parallelRunning += 1;
    const results: unknown[] = new Array(thunks.length);
    let firstError: string | null = null;
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < thunks.length && firstError === null && !outcome) {
        const i = next++;
        const thunk = thunks[i];
        const called = vm.callFunction(thunk, vm.undefined);
        thunk.dispose();
        heldHandles.delete(thunk);
        if (called.error) {
          firstError = errorText(called.error);
          break;
        }
        const settled = vm.resolvePromise(called.value);
        called.value.dispose();
        drain();
        const res = await settled;
        if (res.error) {
          firstError = errorText(res.error);
        } else {
          results[i] = vm.dump(res.value);
          res.value.dispose();
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(limits.maxParallel, thunks.length) }, lane));
    } finally {
      parallelRunning -= 1;
    }
    return firstError !== null ? { err: firstError } : { ok: results };
  };

  for (const name of Object.keys(PRIMITIVES) as PrimitiveName[]) {
    const fn = vm.newFunction(name, (...argHandles) => {
      const args = Object.fromEntries(
        PRIMITIVES[name].params.map((p, i) => [p, argHandles[i] ? vm.dump(argHandles[i]) : undefined])
      );
      const deferred = vm.newPromise();
      const work = callPrimitive(name, args);
      running.add(work);
      void work.finally(() => running.delete(work));
      settle(deferred, work);
      return deferred.handle;
    });
    vm.setProp(vm.global, name, fn);
    fn.dispose();
  }
  const parallel = vm.newFunction("parallel", (...thunkHandles) => {
    const deferred = vm.newPromise();
    const notFunction = thunkHandles.findIndex((h) => vm.typeof(h) !== "function");
    if (notFunction >= 0) {
      settle(deferred, Promise.resolve({ err: `parallel() takes functions: argument ${notFunction + 1} is not one` }));
    } else {
      const thunks = thunkHandles.map((h) => h.dup());
      for (const t of thunks) heldHandles.add(t);
      settle(deferred, runParallel(thunks));
    }
    return deferred.handle;
  });
  vm.setProp(vm.global, "parallel", parallel);
  parallel.dispose();

  const evaluated = vm.evalCode(`(async () => {\n${code}\n})()`, "script.js");
  if (evaluated.error) {
    end(failure(errorText(evaluated.error)));
  } else {
    void vm.resolvePromise(evaluated.value).then((res) => {
      if (res.error) {
        end(failure(errorText(res.error)));
        return;
      }
      try {
        end({ status: "ok", valueText: clip(JSON.stringify(vm.dump(res.value)) ?? "null", limits.maxResultChars) });
      } catch (err) {
        end(failure(err instanceof Error ? err.message : String(err)));
      } finally {
        res.value.dispose();
      }
    });
    evaluated.value.dispose();
    drain();
  }

  const final = await done;
  clearTimeout(timer);
  // A primitive already talking to the engine finishes, so its step is recorded whole.
  while (running.size > 0) await Promise.allSettled([...running]);
  dispose(vm, runtime, liveDeferreds, heldHandles);
  return {
    outcome: final,
    calls,
    primitiveCount,
    primitives,
    ms: Date.now() - startedAt,
    limits: { wallMs: limits.wallMs, maxCalls: limits.maxCalls },
  };
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated: the returned value was ${text.length} characters; only the first ${max} are kept]`;
}

function dispose(
  vm: QuickJSContext,
  runtime: QuickJSRuntime,
  deferreds: Set<QuickJSDeferredPromise>,
  handles: Set<QuickJSHandle>
): void {
  for (const d of deferreds) if (d.alive) d.dispose();
  for (const h of handles) if (h.alive) h.dispose();
  vm.dispose();
  runtime.dispose();
}
