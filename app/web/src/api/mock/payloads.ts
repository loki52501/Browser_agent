/** Span details made on demand: the prompt and reply of a model call, a tool's input and result. */
import type { SpanDetailResponse, SpanRecord, TraceSummary } from "../types";
import { hashSeed, rng } from "./rng";
import type { World } from "./world";

const LEAD_TOOLS = ["web_search", "web_decide", "read_page", "observe", "act", "seek", "run_helpers", "run_script", "send_message", "ask_user", "hand_off", "recall", "compose", "finish"];

function toolInput(s: SpanRecord, goal: string): unknown {
  const site = s.site ? `https://www.${s.site}/` : null;
  switch (s.name) {
    case "web_search":
    case "search":
      return { queries: [goal.replace(/\?$/, ""), `${goal.split(" ").slice(0, 5).join(" ")} near Berkeley CA`] };
    case "web_decide":
    case "decide":
      return { question: `Which option best answers: ${goal}`, options: ["first source", "second source", "third source"] };
    case "read_page":
    case "read":
      return { urls: [site], objective: goal, full: false };
    case "observe":
      return {};
    case "act":
    case "open":
      return { steps: s.name === "open" || s.attrs.turn === 1 ? [{ kind: "navigate", url: site }] : [{ kind: "click", ref: "e42", text: "Select seats" }] };
    case "seek":
      return { goal: "the earliest evening slot next week", maxMoves: 8 };
    case "run_helpers":
      return { helpers: "(see the helper spans below this one)" };
    case "finish":
      return { answer: "AMC Bay Street 16 has the most: 14 back-row seats free for the 7:00 pm show.", evidence: ["tool_call 31: seat map rows K-M", "tool_call 34: showtime 7:00 pm"] };
    case "send_message":
      return { text: "Working on it: checking three theaters now. I'll call back in about two minutes." };
    case "ask_user":
      return { question: "Your 6 pm appointment can move to Tuesday 6:10 pm or Thursday 5:40 pm. Which one?" };
    case "hand_off":
      return { reason: "The site asks for a login with a one-time code.", site };
    case "compose":
      return { channel: "phone", facts: 3 };
    default:
      return { site };
  }
}

function toolOutput(s: SpanRecord): unknown {
  if (s.status === "blocked" && s.error) return { ok: false, blocked: s.error };
  if (s.status === "error") return { ok: false, error: s.error };
  switch (s.name) {
    case "web_search":
    case "search":
      return { results: [
        { title: "Dune: Part Three showtimes near Berkeley, CA | Fandango", url: "https://www.fandango.com/94704_movietimes", excerpt: "AMC Bay Street 16 · Regal UA Berkeley · Cinemark Century Hilltop" },
        { title: "AMC Bay Street 16 - Emeryville", url: "https://www.amctheatres.com/movie-theatres/san-francisco/amc-bay-street-16", excerpt: "Showtimes Friday: 4:10, 7:00, 9:50 pm" },
        { title: "Regal UA Berkeley", url: "https://www.regmovies.com/theatres/regal-ua-berkeley", excerpt: "Dune: Part Three, Friday 7:20 pm RPX" },
      ] };
    case "read_page":
    case "read":
      return [{ url: `https://www.${s.site}/`, excerpts: ["Open today until 9:00 pm. Holiday hours may vary.", "Last updated Dec 7"], needs_browser: false }];
    case "observe":
      return { url: `https://www.${s.site}/`, title: s.site, popups: [], items: 182, text: "Row K  ● ● ○ ○ ○ ● ●\nRow L  ○ ○ ○ ● ● ○ ○\nRow M  ○ ○ ○ ○ ○ ○ ○", screenshot: "attached (seat map is a canvas)" };
    case "act":
    case "open":
      return { ok: true, url: `https://www.${s.site}/`, changed: ["dialog closed", "seat map loaded"] };
    case "seek":
      return { found: s.attrs.found ?? true, moves: s.attrs.moves ?? 3, text: "Tue Dec 16, 6:10 PM available" };
    case "run_helpers":
      return { reports: [{ helper: 1, status: "done", summary: "Fandango: 14 back-row seats at AMC Bay Street, 7:00 pm" }, { helper: 2, status: "blocked", summary: "Gate refused a send for a helper" }] };
    case "finish":
      return { accepted: s.attrs.verdict ?? "accepted" };
    default:
      return { ok: true };
  }
}

function llmPayload(s: SpanRecord, t: TraceSummary): { input: unknown; output: unknown } {
  const r = rng(hashSeed(s.spanId));
  const lead = s.name === "loop";
  const turn = Number(s.attrs.turn ?? 1);
  const next = r.pick(["web_search", "observe", "run_script", "run_helpers", "read_page", "act"]);
  // The shape the capture stores (monitor/taps/llm.ts): system blocks, tool definitions, messages.
  const tools = lead ? LEAD_TOOLS : s.name === "helper.turn" ? ["observe", "act", "read_page", "report"] : s.name === "seek.move" ? ["move", "found"] : [];
  const input = {
    system: [{ type: "text", text: lead ? "You are the lead agent. Work toward the owner's goal with the tools below, one step at a time." : `You run the ${s.name} step for the lead agent.` }],
    tools: tools.map((name) => ({ name, description: `The ${name} tool.`, input_schema: { type: "object" } })),
    messages: [
      { role: "user", content: [{ type: "text", text: `[Checkpoint]\nGoal: ${t.goal}\nCriteria:\n- ${["the answer names a place", "evidence from at least two sources"].join("\n- ")}\nChannel: ${t.channel}. Today is Monday, December 8, 2026.` }] },
      ...(turn > 1 ? [{ role: "assistant", content: [{ type: "tool_use", name: "web_search", input: { queries: [t.goal] } }] }, { role: "user", content: [{ type: "tool_result", content: "(3 results, 1,840 characters)" }] }] : []),
      ...(Number(s.attrs.images ?? 0) > 0 ? [{ role: "user", content: [{ type: "image", bytes: 184_220, mediaType: "image/png" }, { type: "text", text: "Screenshot of the current page." }] }] : []),
    ],
  };
  const output = {
    stop_reason: s.attrs.stopReason,
    content:
      s.attrs.stopReason === "tool_use"
        ? [
            { type: "text", text: turn === 1 ? "I'll start with a web search to find which sites list this." : "The first source is clear; checking the seat maps next." },
            { type: "tool_use", name: lead ? next : s.name === "seek.move" ? "move" : "observe", input: lead && next === "run_script" ? { purpose: "count back-row seats at three theaters", code: "await open(…)\n…" } : {} },
          ]
        : [{ type: "text", text: s.name === "completion_check" ? '{"verdict":"pass","missing":[]}' : s.name.startsWith("compose") ? "AMC Bay Street in Emeryville has the most back-row seats for the 7 o'clock show: fourteen." : "Done." }],
    usage: s.tokens,
  };
  return { input, output };
}

/** A fake screenshot: a browser window with the site's name, drawn as SVG. */
function screenshot(site: string): string {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='960' height='600' viewBox='0 0 960 600'>
<rect width='960' height='600' fill='#f4f4f2'/><rect width='960' height='44' fill='#e3e1dc'/>
<circle cx='22' cy='22' r='6' fill='#c9c5bd'/><circle cx='42' cy='22' r='6' fill='#c9c5bd'/><circle cx='62' cy='22' r='6' fill='#c9c5bd'/>
<rect x='90' y='11' width='600' height='22' rx='11' fill='#fff'/><text x='108' y='27' font-family='sans-serif' font-size='13' fill='#555'>https://www.${site}/</text>
<rect x='40' y='80' width='420' height='34' fill='#1f2a44'/><text x='52' y='103' font-family='sans-serif' font-size='18' fill='#fff'>${site}</text>
${Array.from({ length: 6 }, (_, row) => Array.from({ length: 14 }, (_, c) => `<rect x='${80 + c * 40}' y='${180 + row * 46}' width='30' height='30' rx='5' fill='${(row * 7 + c * 3) % 5 === 0 ? "#9aa3b5" : "#4f7a4a"}'/>`).join("")).join("")}
<text x='80' y='170' font-family='sans-serif' font-size='13' fill='#333'>SCREEN</text>
</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

export function spanDetail(w: World, id: string): SpanDetailResponse | null {
  const span = w.spanById.get(id);
  if (!span) return null;
  const t = w.traces.find((x) => x.traceId === span.traceId)!;
  let payload: SpanDetailResponse["payload"] = null;
  let referenced: SpanDetailResponse["referenced"] = null;
  if (span.kind === "llm") {
    const p = llmPayload(span, t);
    const inputBytes = JSON.stringify(p.input).length + (span.tokens?.cacheRead ?? 0) * 3;
    payload = { spanId: span.spanId, traceId: span.traceId, input: p.input, output: p.output, inputBytes, outputBytes: JSON.stringify(p.output).length };
  } else if ((span.kind === "tool" || span.kind === "script") && span.hasPayload) {
    payload = { spanId: span.spanId, traceId: span.traceId, input: toolInput(span, t.goal), output: toolOutput(span), inputBytes: 220, outputBytes: 1_900 };
  } else if (span.kind === "script") {
    referenced = { input: { purpose: span.attrs.purpose, code: span.attrs.code }, output: { outcome: span.attrs.outcome, returned: span.attrs.returned } };
  } else if (span.kind === "tool") {
    referenced = { input: toolInput(span, t.goal), output: toolOutput(span) };
  } else if (span.kind === "channel.in") {
    referenced = { input: span.attrs.routing === "rejected_secret" ? "(not stored: looked like a passcode)" : t.goal, output: { routing: span.attrs.routing } };
  } else if (span.kind === "channel.out") {
    referenced = { input: span.attrs.kind === "progress" ? "Working on it: checking three sites now. I'll message you in about two minutes." : "AMC Bay Street 16 in Emeryville has the most back-row seats for the 7:00 pm show: 14 free in rows K to M.", output: { status: span.status === "ok" ? "sent" : "failed", attempt: span.attrs.attempt, error: span.error } };
  } else if (span.kind === "helper") {
    payload = { spanId: span.spanId, traceId: span.traceId, input: { brief: span.attrs.brief, startUrl: span.attrs.startUrl }, output: { status: span.attrs.status, report: span.status === "ok" ? "Found 3 options; best is listed first with its price and link." : span.error }, inputBytes: 180, outputBytes: 640 };
  }
  const shot = (span.kind === "tool" && span.attrs.screenshot && span.site) ? screenshot(span.site) : null;
  return { span, payload, referenced, screenshotUrl: shot };
}
