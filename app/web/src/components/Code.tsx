/** Code and JSON views in the mono voice, with a light highlight: script primitives stand out. */
import type { ReactNode } from "react";

const PRIMITIVES = new Set(["search", "decide", "read", "open", "act", "observe", "seek", "note", "parallel", "sleep"]);
const KEYWORDS = new Set(["const", "let", "await", "return", "for", "of", "if", "else", "new", "async", "function"]);

function highlight(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\/\/.*$)|(`(?:\\.|[^`])*`|"(?:\\.|[^"])*"|'(?:\\.|[^'])*')|\b([A-Za-z_]\w*)\b/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push(line.slice(last, m.index));
    if (m[1]) out.push(<span key={k++} className="tok-com">{m[1]}</span>);
    else if (m[2]) out.push(<span key={k++} className="tok-str">{m[2]}</span>);
    else if (m[3] && PRIMITIVES.has(m[3]) && line[m.index + m[3].length] === "(") out.push(<span key={k++} className="tok-prim">{m[3]}</span>);
    else if (m[3] && KEYWORDS.has(m[3])) out.push(<span key={k++} className="tok-kw">{m[3]}</span>);
    else out.push(m[0]);
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

export function CodeView({ code, label = "Script code" }: { code: string; label?: string }) {
  return (
    <pre className="code" aria-label={label}>
      {code.split("\n").map((line, i) => (
        <div key={i}>
          <span className="ln">{i + 1}</span>
          {highlight(line)}
        </div>
      ))}
    </pre>
  );
}

function jsonTokens(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b|\b(true|false|null)\b/g;
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(<span key={k++} className={m[2] ? "k" : "s"}>{m[1]}</span>, m[2] ?? "");
    else if (m[3]) out.push(<span key={k++} className="n">{m[3]}</span>);
    else out.push(<span key={k++} className="b">{m[4]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function JsonView({ value, label }: { value: unknown; label?: string }) {
  if (typeof value === "string") return <pre className="json" aria-label={label}>{value}</pre>;
  const text = JSON.stringify(value, null, 2) ?? "null";
  return (
    <pre className="json" aria-label={label}>
      {text.length > 60_000 ? text.slice(0, 60_000) + "\n… (cut for display)" : jsonTokens(text)}
    </pre>
  );
}
