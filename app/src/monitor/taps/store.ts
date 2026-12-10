/**
 * The Store layer's tap. Store calls are counters, not spans: each outermost call adds its time
 * to the span it ran in (store time, store calls) and to a per-minute total for its method.
 * Calls inside a transaction, or inside another store call, are counted per method but not
 * charged to the span again. Telemetry's own reads and writes are not counted.
 *
 * The store is instrumented in place, so every holder of it (runner, memory, auth) is counted.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import type { Store } from "../../model/store/Store";
import type { Tracer } from "../tracer";

type Namespace = Exclude<keyof Store, "transaction" | "close" | "telemetry">;

const NAMESPACES = [
  "conversations",
  "messages",
  "tasks",
  "llmCalls",
  "toolCalls",
  "approvals",
  "handoffs",
  "calls",
  "outbox",
  "episodes",
  "knowledge",
  "skills",
  "persona",
  "retrievalLogs",
  "authSecrets",
  "settings",
  "modelSettings",
] as const satisfies readonly Namespace[];

// A namespace added to Store and not listed here fails to compile.
type Unlisted = Exclude<Namespace, (typeof NAMESPACES)[number]>;
const allListed: [Unlisted] extends [never] ? true : Unlisted = true;
void allListed;

const instrumented = new WeakSet<object>();
const insideStoreCall = new AsyncLocalStorage<true>();

export function instrumentStore<S extends Store>(store: S, tracer: Tracer): S {
  if (instrumented.has(store)) return store;
  instrumented.add(store);

  const timed = <T>(method: string, run: () => Promise<T>): Promise<T> => {
    const outermost = !insideStoreCall.getStore();
    const start = performance.now();
    return insideStoreCall.run(true, run).finally(() => tracer.storeCall(method, performance.now() - start, outermost));
  };

  for (const ns of NAMESPACES) {
    const target = store[ns] as unknown as Record<string, unknown>;
    for (const [name, fn] of Object.entries(target)) {
      if (typeof fn !== "function") continue;
      target[name] = (...args: unknown[]) => timed(`${ns}.${name}`, () => (fn as (...a: unknown[]) => Promise<unknown>).apply(target, args));
    }
  }
  const transaction = store.transaction.bind(store);
  store.transaction = <T>(fn: (tx: Store) => Promise<T>): Promise<T> =>
    timed("transaction", () => transaction((tx) => fn(instrumentStore(tx, tracer))));
  return store;
}
