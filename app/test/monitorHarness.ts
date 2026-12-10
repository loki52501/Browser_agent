/**
 * Test wiring for CATScan: a Tracer whose finished spans land in memory, and the taps put on
 * the fakes the way main.ts puts them on the real adapters.
 */
import type { Engine } from "../src/adapters/engine/Engine";
import type { LlmAdapter } from "../src/adapters/llm/Llm";
import type { WebTools } from "../src/adapters/web/parallel";
import type { SpanRecord } from "../src/model/telemetry";
import { MetricBuffer } from "../src/monitor/metrics";
import { costUsd } from "../src/monitor/pricing";
import { traceEngine } from "../src/monitor/taps/engine";
import { TracedLlm } from "../src/monitor/taps/llm";
import { traceWebTools } from "../src/monitor/taps/web";
import type { PendingPayload } from "../src/monitor/tracer";
import { Tracer } from "../src/monitor/tracer";

export function memoryTracer() {
  const spans: SpanRecord[] = [];
  const payloads = new Map<string, PendingPayload>();
  const metrics = new MetricBuffer();
  const started: string[] = [];
  const tracer = new Tracer({
    metrics,
    price: (model, tokens) => costUsd(model, tokens),
    stamp: () => ({ codeVersion: "test", settingsHash: "test" }),
    onStart: (span) => started.push(span.spanId),
    sink: (span, payload) => {
      spans.push(span);
      if (payload) payloads.set(span.spanId, payload);
    },
  });
  return {
    tracer,
    spans,
    payloads,
    metrics,
    /** The spans under a root as labels; children in the order they started. */
    tree: (rootId: string) => spanTree(spans, rootId, started),
    llm: (llm: LlmAdapter) => new TracedLlm(llm, tracer),
    engine: <E extends Engine>(engine: E) => traceEngine(engine, tracer),
    web: (web: WebTools) => traceWebTools(web, tracer),
  };
}

function label(s: SpanRecord): string {
  const agent = s.agent === "lead" || s.agent === "system" ? "" : ` @${s.agent}`;
  const status = s.status === "ok" ? "" : ` [${s.status}]`;
  return `${s.kind} ${s.name}${agent}${status}`;
}

export interface TreeNode {
  label: string;
  children: TreeNode[];
}

/** Children sort by start order; spans recorded after the fact (never "started") go last. */
export function spanTree(spans: SpanRecord[], rootId: string, started: string[]): TreeNode {
  const root = spans.find((s) => s.spanId === rootId);
  if (!root) throw new Error(`no span ${rootId}`);
  const order = (s: SpanRecord) => {
    const i = started.indexOf(s.spanId);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const build = (s: SpanRecord): TreeNode => ({
    label: label(s),
    children: spans
      .filter((c) => c.parentSpanId === s.spanId)
      .sort((a, b) => order(a) - order(b))
      .map(build),
  });
  return build(root);
}

/** The tree as indented lines: easy to read in a failing assertion. */
export function treeLines(node: TreeNode, depth = 0): string[] {
  return [`${"  ".repeat(depth)}${node.label}`, ...node.children.flatMap((c) => treeLines(c, depth + 1))];
}
