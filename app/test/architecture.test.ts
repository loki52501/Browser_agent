import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

interface StringLiteral {
  value: string;
  line: number;
}

interface ParsedImport {
  specifier: string;
  line: number;
}

interface SourceScanResult {
  imports: ParsedImport[];
  stringLiterals: StringLiteral[];
}

export interface Violation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "else",
  "do",
  "new",
]);

/**
 * Determine whether a `/` at index `i` can start a regex literal based on the
 * immediately preceding non-whitespace token in `code`.
 */
function canStartRegex(precedingCode: string): boolean {
  const trimmed = precedingCode.trimEnd();
  if (trimmed.length === 0) return true;
  const lastChar = trimmed[trimmed.length - 1];
  if ("([,;:?=&|!~+-*%^<>/{}".includes(lastChar)) {
    return true;
  }
  const wordMatch = trimmed.match(/([A-Za-z_$][A-Za-z0-9_$]*)$/);
  if (wordMatch && REGEX_PRECEDING_KEYWORDS.has(wordMatch[1])) {
    return true;
  }
  return false;
}

/**
 * Scan TypeScript/TSX source text while stripping comments, skipping regex literals,
 * and extracting string/template literals and import/require specifiers.
 */
function scanSource(source: string): SourceScanResult {
  const stringLiterals: StringLiteral[] = [];
  let code = "";
  let line = 1;
  let i = 0;

  // Stack of `{ braceDepth }` for active `${...}` expressions inside template literals.
  const templateStack: Array<{ braceDepth: number; line: number; chunks: string[] }> = [];

  function pushStringToken(value: string, startLine: number): string {
    const idx = stringLiterals.length;
    stringLiterals.push({ value, line: startLine });
    return `"__STR_${idx}__"`;
  }

  function scanQuotedString(quote: string): { value: string; startLine: number } {
    const startLine = line;
    i++; // consume opening quote
    let value = "";
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === "\n") {
          line++;
        } else if (next !== undefined) {
          value += next;
        }
        i += 2;
        continue;
      }
      if (ch === "\n") {
        line++;
      }
      if (ch === quote) {
        i++; // consume closing quote
        return { value, startLine };
      }
      value += ch;
      i++;
    }
    return { value, startLine };
  }

  function continueTemplateLiteral(entry: {
    braceDepth: number;
    line: number;
    chunks: string[];
  }): void {
    let chunk = "";
    let hasInterpolation = entry.chunks.length > 0;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "\\") {
        const next = source[i + 1];
        if (next === "\n") {
          line++;
        } else if (next !== undefined) {
          chunk += next;
        }
        i += 2;
        continue;
      }
      if (ch === "\n") {
        line++;
      }
      if (ch === "$" && source[i + 1] === "{") {
        hasInterpolation = true;
        entry.chunks.push(chunk);
        entry.braceDepth = 1;
        templateStack.push(entry);
        code += " ";
        i += 2;
        return;
      }
      if (ch === "`") {
        entry.chunks.push(chunk);
        const fullText = entry.chunks.join(" ");
        i++;
        if (hasInterpolation) {
          stringLiterals.push({ value: fullText, line: entry.line });
          code += " ";
        } else {
          code += pushStringToken(fullText, entry.line);
        }
        return;
      }
      chunk += ch;
      i++;
    }
    entry.chunks.push(chunk);
    stringLiterals.push({ value: entry.chunks.join(" "), line: entry.line });
  }

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i++;
      }
      code += " ";
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") {
          line++;
          code += "\n";
        }
        i++;
      }
      if (i < source.length) i += 2;
      code += " ";
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const { value, startLine } = scanQuotedString(ch);
      code += pushStringToken(value, startLine);
      continue;
    }

    // Template literal start
    if (ch === "`") {
      const entry = { braceDepth: 0, line, chunks: [] as string[] };
      i++; // consume opening backtick
      continueTemplateLiteral(entry);
      continue;
    }

    // Track braces when inside a template `${...}` expression
    if (templateStack.length > 0) {
      const top = templateStack[templateStack.length - 1];
      if (ch === "{") {
        top.braceDepth++;
      } else if (ch === "}") {
        top.braceDepth--;
        if (top.braceDepth === 0) {
          templateStack.pop();
          i++; // consume closing `}` of `${...}`
          continueTemplateLiteral(top);
          continue;
        }
      }
    }

    // Regex literal
    if (ch === "/" && canStartRegex(code)) {
      i++; // consume opening `/`
      let inCharClass = false;
      while (i < source.length) {
        const rc = source[i];
        if (rc === "\\") {
          i += 2;
          continue;
        }
        if (rc === "[") {
          inCharClass = true;
        } else if (rc === "]" && inCharClass) {
          inCharClass = false;
        } else if (rc === "/" && !inCharClass) {
          i++;
          while (i < source.length && /[a-z]/i.test(source[i])) {
            i++;
          }
          break;
        } else if (rc === "\n") {
          line++;
          break;
        }
        i++;
      }
      code += " __REGEX__ ";
      continue;
    }

    if (ch === "\n") {
      line++;
    }
    code += ch;
    i++;
  }

  const imports: ParsedImport[] = [];
  const seen = new Set<string>();

  const addImport = (strIdxText: string) => {
    const idx = Number.parseInt(strIdxText, 10);
    const literal = stringLiterals[idx];
    if (!literal) return;
    const key = `${literal.line}:${literal.value}`;
    if (!seen.has(key)) {
      seen.add(key);
      imports.push({ specifier: literal.value, line: literal.line });
    }
  };

  // Match static `import ... from "..."` and `export ... from "..."`
  const fromPattern = /\b(?:import|export)\s+(?:type\s+)?[^;"]*?\bfrom\s+"__STR_(\d+)__"/g;
  for (const match of code.matchAll(fromPattern)) {
    addImport(match[1]);
  }

  // Match side-effect `import "..."`
  const sideEffectPattern = /\bimport\s+"__STR_(\d+)__"/g;
  for (const match of code.matchAll(sideEffectPattern)) {
    addImport(match[1]);
  }

  // Match dynamic `import("...")` and CommonJS `require("...")`
  const callPattern = /\b(?:import|require)\s*\(\s*"__STR_(\d+)__"\s*\)/g;
  for (const match of code.matchAll(callPattern)) {
    addImport(match[1]);
  }

  return { imports, stringLiterals };
}

type ResolvedImport =
  | { kind: "relative"; target: string }
  | { kind: "package"; pkg: string };

function normalizeRelativeTarget(fromRelPath: string, specifier: string): string {
  const raw = specifier.startsWith("src/")
    ? specifier.slice(4)
    : path.posix.join(path.posix.dirname(fromRelPath), specifier);
  let normalized = path.posix.normalize(raw);
  normalized = normalized.replace(/\.(?:[cm]?[tj]sx?)$/, "");
  normalized = normalized.replace(/\/index$/, "");
  return normalized;
}

function resolveImport(fromRelPath: string, specifier: string): ResolvedImport {
  if (specifier.startsWith(".") || specifier.startsWith("src/")) {
    return {
      kind: "relative",
      target: normalizeRelativeTarget(fromRelPath, specifier),
    };
  }
  if (specifier.startsWith("node:")) {
    return { kind: "package", pkg: specifier };
  }
  const pkg = specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : specifier.split("/")[0];
  return { kind: "package", pkg };
}

function isUnder(target: string, prefix: string): boolean {
  return target === prefix || target.startsWith(`${prefix}/`);
}

const SQL_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "CREATE TABLE", regex: /\bCREATE\s+TABLE\b/i },
  { label: "ALTER/DROP TABLE", regex: /\b(?:ALTER|DROP)\s+TABLE\b/i },
  {
    label: "INSERT INTO",
    regex: /\bINSERT\s+INTO\s+[a-zA-Z_"][a-zA-Z0-9_"]*/i,
  },
  {
    label: "UPDATE ... SET",
    regex: /\bUPDATE\s+[a-zA-Z_"][a-zA-Z0-9_"]*\s+SET\b/i,
  },
  {
    label: "DELETE FROM",
    regex:
      /\bDELETE\s+FROM\s+(?!(?:the|a|an|this|that|your|my|our|their)\b)[a-zA-Z_"][a-zA-Z0-9_"]*/i,
  },
  {
    label: "SELECT ... FROM",
    regex:
      /\bSELECT\s+(?:\*|[a-zA-Z_][a-zA-Z0-9_.*]*(?:\s+AS\s+[a-zA-Z_]\w*)?(?:\s*,\s*[a-zA-Z_][a-zA-Z0-9_.*]*(?:\s+AS\s+[a-zA-Z_]\w*)?)*|\w+\([^)]*\))\s+FROM\s+(?!(?:the|a|an|this|that|your|my|our|their|any|each|one)\b)[a-zA-Z_"\$]/i,
  },
];

/** The adapter interfaces CATScan wraps from outside; never a concrete adapter. */
const MONITOR_ADAPTER_INTERFACES = ["adapters/llm/Llm", "adapters/engine/Engine", "adapters/web/parallel"];

function checkRelativeImportForLayer(
  file: string,
  line: number,
  specifier: string,
  target: string,
): Violation | null {
  if (target === ".." || target.startsWith("../")) {
    return {
      file,
      line,
      rule: "src-boundary",
      message: `Relative import "${specifier}" escapes src/ (${target})`,
    };
  }

  if (isUnder(file, "channels")) {
    const allowed =
      isUnder(target, "channels") ||
      isUnder(target, "runner") ||
      isUnder(target, "model/types");
    if (!allowed) {
      return {
        file,
        line,
        rule: "channels-boundary",
        message: `channels/ may only import from runner/ or model/types (found "${specifier}" -> "${target}")`,
      };
    }
    return null;
  }

  if (isUnder(file, "model")) {
    if (file === "model/types.ts" || isUnder(file, "model/types")) {
      if (!isUnder(target, "model/types")) {
        return {
          file,
          line,
          rule: "model-types-boundary",
          message: `model/types must not import "${specifier}" -> "${target}"`,
        };
      }
      return null;
    }
    if (!isUnder(target, "model")) {
      return {
        file,
        line,
        rule: "model-boundary",
        message: `model/ must not import outside model/ (found "${specifier}" -> "${target}")`,
      };
    }
    return null;
  }

  if (isUnder(file, "adapters")) {
    const allowed =
      isUnder(target, "adapters") ||
      isUnder(target, "model/types") ||
      target === "config";
    if (!allowed) {
      return {
        file,
        line,
        rule: "adapters-boundary",
        message: `adapters/ may not import "${specifier}" -> "${target}" (only adapters/ and model/types allowed)`,
      };
    }
    return null;
  }

  if (isUnder(file, "auth")) {
    const allowed =
      isUnder(target, "auth") ||
      isUnder(target, "model") ||
      isUnder(target, "adapters/mail");
    if (!allowed) {
      return {
        file,
        line,
        rule: "auth-boundary",
        message: `auth/ may only import from model/ and adapters/mail/ (found "${specifier}" -> "${target}")`,
      };
    }
    return null;
  }

  if (isUnder(file, "runner/script")) {
    if (!isUnder(target, "runner/script") && !isUnder(target, "model/types")) {
      return {
        file,
        line,
        rule: "script-sandbox-boundary",
        message: `runner/script/ may only import runner/script/ and model/types (found "${specifier}" -> "${target}")`,
      };
    }
    return null;
  }

  if (isUnder(file, "monitor")) {
    const allowed =
      isUnder(target, "monitor") ||
      isUnder(target, "model") ||
      MONITOR_ADAPTER_INTERFACES.includes(target) ||
      target === "config";
    if (!allowed) {
      return {
        file,
        line,
        rule: "monitor-boundary",
        message: `monitor/ may import only model/, the adapter interfaces it wraps and config (found "${specifier}" -> "${target}")`,
      };
    }
    return null;
  }

  if (isUnder(file, "runner") && isUnder(target, "monitor") && target !== "monitor/Telemetry") {
    return {
      file,
      line,
      rule: "monitor-boundary",
      message: `runner/ may import only monitor/Telemetry from monitor/ (found "${specifier}" -> "${target}")`,
    };
  }

  if (isUnder(file, "runner")) {
    if (isUnder(target, "channels") || target === "main") {
      return {
        file,
        line,
        rule: "runner-boundary",
        message: `runner/ must never import from "${target}" (via "${specifier}")`,
      };
    }
    return null;
  }

  if (file === "config.ts") {
    return {
      file,
      line,
      rule: "config-boundary",
      message: `config.ts must not import internal layer modules (found "${specifier}" -> "${target}")`,
    };
  }

  return null;
}

/**
 * Validate a single `src/` file's content against all §5 architectural boundary rules.
 */
export function checkFileArchitecture(file: string, content: string): Violation[] {
  const violations: Violation[] = [];
  const { imports, stringLiterals } = scanSource(content);
  const inModelStore = isUnder(file, "model/store");
  const inAdaptersLlm = isUnder(file, "adapters/llm");

  for (const imp of imports) {
    const resolved = resolveImport(file, imp.specifier);
    if (resolved.kind === "package") {
      if (resolved.pkg === "pg" && !inModelStore) {
        violations.push({
          file,
          line: imp.line,
          rule: "pg-only-in-store",
          message: `Only src/model/store/** may import "pg" (found in ${file})`,
        });
      }
      if (resolved.pkg === "@anthropic-ai/sdk" && !inAdaptersLlm) {
        violations.push({
          file,
          line: imp.line,
          rule: "anthropic-only-in-llm-adapter",
          message: `Only src/adapters/llm/** may import "@anthropic-ai/sdk" (found in ${file})`,
        });
      }
      continue;
    }

    const relViolation = checkRelativeImportForLayer(
      file,
      imp.line,
      imp.specifier,
      resolved.target,
    );
    if (relViolation) {
      violations.push(relViolation);
    }
  }

  if (!inModelStore) {
    for (const lit of stringLiterals) {
      for (const pattern of SQL_PATTERNS) {
        if (pattern.regex.test(lit.value)) {
          violations.push({
            file,
            line: lit.line,
            rule: "sql-only-in-store",
            message: `Raw SQL (${pattern.label}) is only allowed in src/model/store/** (found in ${file}:${lit.line})`,
          });
          break;
        }
      }
    }
  }

  return violations;
}

function collectSourceFiles(dir: string, baseDir: string = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full, baseDir));
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      files.push(path.relative(baseDir, full).split(path.sep).join("/"));
    }
  }
  return files.sort();
}

describe("§5 layer architecture boundaries", () => {
  const srcFiles = collectSourceFiles(SRC_DIR);

  it("scans non-empty TypeScript files under app/src/", () => {
    expect(srcFiles.length).toBeGreaterThan(0);
    expect(srcFiles).toContain("model/types.ts");
    expect(srcFiles).toContain("model/store/Store.ts");
    expect(srcFiles).toContain("channels/Channel.ts");
    expect(srcFiles).toContain("runner/Runner.ts");
    expect(srcFiles).toContain("adapters/llm/Llm.ts");
    expect(srcFiles).toContain("auth/Auth.ts");
  });

  it("enforces all §5 layer import and SQL/SDK boundaries across app/src/", () => {
    const allViolations: Violation[] = [];
    for (const relFile of srcFiles) {
      const fullPath = path.join(SRC_DIR, relFile);
      const content = fs.readFileSync(fullPath, "utf8");
      allViolations.push(...checkFileArchitecture(relFile, content));
    }

    expect(allViolations).toEqual([]);
  });
});

describe("architecture checker self-tests", () => {
  it("blocks channels/ from importing store, memory, adapters, auth, pg, or anthropic SDK", () => {
    const badImports = [
      `import { PostgresStore } from "../model/store/Store";`,
      `import type { Retriever } from "../model/memory/Memory";`,
      `import type { Engine } from "../adapters/engine/Engine";`,
      `import type { AuthService } from "../auth/Auth";`,
      `import { Pool } from "pg";`,
      `import Anthropic from "@anthropic-ai/sdk";`,
    ];
    for (const code of badImports) {
      const violations = checkFileArchitecture("channels/TelegramChannel.ts", code);
      expect(violations.length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }

    const goodCode = `
      import express from "express";
      import type { Runner } from "../runner/Runner";
      import type { Channel } from "../model/types";
      import type { ChannelSender } from "./Channel";
    `;
    expect(checkFileArchitecture("channels/TelegramChannel.ts", goodCode)).toEqual([]);
  });

  it("blocks model/ from importing channels, runner, adapters, auth, or anthropic SDK", () => {
    const badImports = [
      `import type { ChannelSender } from "../../channels/Channel";`,
      `import type { Runner } from "../../runner/Runner";`,
      `import type { LlmAdapter } from "../../adapters/llm/Llm";`,
      `import type { AuthService } from "../../auth/Auth";`,
      `import Anthropic from "@anthropic-ai/sdk";`,
    ];
    for (const code of badImports) {
      const violations = checkFileArchitecture("model/memory/Retriever.ts", code);
      expect(violations.length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }

    // Multi-line type-only import and re-export from adapters/ must also be caught.
    const multilineBad = `
      import type {
        LlmAdapter,
      } from "../../adapters/llm/Llm";
      export { MailAdapter } from "../../adapters/mail/Mail";
    `;
    expect(checkFileArchitecture("model/memory/Retriever.ts", multilineBad)).toHaveLength(2);

    expect(
      checkFileArchitecture("model/memory/Retriever.ts", `import { Pool } from "pg";`),
    ).toHaveLength(1);
    expect(
      checkFileArchitecture("model/store/Store.ts", `import type { Pool } from "pg";`),
    ).toEqual([]);
  });

  it("blocks adapters/ from importing channels, runner, auth, model/store, or model/memory", () => {
    const badImports = [
      `import type { ChannelSender } from "../../channels/Channel";`,
      `import type { Runner } from "../../runner/Runner";`,
      `import type { AuthService } from "../../auth/Auth";`,
      `import type { Store } from "../../model/store/Store";`,
      `import type { Retriever } from "../../model/memory/Memory";`,
      `import { Pool } from "pg";`,
    ];
    for (const code of badImports) {
      const violations = checkFileArchitecture("adapters/engine/AgentEngine.ts", code);
      expect(violations.length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }

    // Only adapters/llm/** may import @anthropic-ai/sdk
    expect(
      checkFileArchitecture(
        "adapters/judge/RuleJudge.ts",
        `import Anthropic from "@anthropic-ai/sdk";`,
      ),
    ).toHaveLength(1);
    expect(
      checkFileArchitecture(
        "adapters/llm/AnthropicLlm.ts",
        `import Anthropic from "@anthropic-ai/sdk";
         import type { ToolName } from "../../model/types";`,
      ),
    ).toEqual([]);
  });

  it("restricts auth/ to model/ and adapters/mail/", () => {
    const badImports = [
      `import type { ChannelSender } from "../channels/Channel";`,
      `import type { Runner } from "../runner/Runner";`,
      `import type { Engine } from "../adapters/engine/Engine";`,
      `import type { LlmAdapter } from "../adapters/llm/Llm";`,
      `import type { JudgeAdapter } from "../adapters/judge/Judge";`,
      `import { Pool } from "pg";`,
      `import Anthropic from "@anthropic-ai/sdk";`,
    ];
    for (const code of badImports) {
      const violations = checkFileArchitecture("auth/AuthServiceImpl.ts", code);
      expect(violations.length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }

    const goodCode = `
      import argon2 from "@node-rs/argon2";
      import type { Store } from "../model/store/Store";
      import type { ApprovalRecord } from "../model/types";
      import type { MailAdapter } from "../adapters/mail/Mail";
      import type { AuthService } from "./Auth";
    `;
    expect(checkFileArchitecture("auth/AuthServiceImpl.ts", goodCode)).toEqual([]);
  });

  it("blocks runner/ from importing channels/, pg, or @anthropic-ai/sdk", () => {
    const badImports = [
      `import type { ChannelSender } from "../channels/Channel";`,
      `import { Pool } from "pg";`,
      `import Anthropic from "@anthropic-ai/sdk";`,
      `const pg = require("pg");`,
      `const sdk = await import("@anthropic-ai/sdk");`,
    ];
    for (const code of badImports) {
      const violations = checkFileArchitecture("runner/Loop.ts", code);
      expect(violations.length, `Expected violation for: ${code}`).toBeGreaterThan(0);
    }

    const goodCode = `
      import type { Store } from "../model/store/Store";
      import type { Retriever } from "../model/memory/Memory";
      import type { Engine } from "../adapters/engine/Engine";
      import type { LlmAdapter } from "../adapters/llm/Llm";
      import type { AuthService } from "../auth/Auth";
    `;
    expect(checkFileArchitecture("runner/Loop.ts", goodCode)).toEqual([]);
  });

  it("keeps the run_script sandbox away from the runner, store and SDK", () => {
    for (const code of [
      `import { TaskRunner } from "../taskRunner";`,
      `import type { Store } from "../../model/store/Store";`,
      `import Anthropic from "@anthropic-ai/sdk";`,
    ]) {
      expect(checkFileArchitecture("runner/script/sandbox.ts", code)).toHaveLength(1);
    }
    expect(
      checkFileArchitecture(
        "runner/script/sandbox.ts",
        `import { PRIMITIVES } from "./types";\nimport type { Step } from "../../model/types";`,
      ),
    ).toEqual([]);
  });

  it("keeps monitor/ on the model, the adapter interfaces it wraps and config (monitor-boundary)", () => {
    for (const code of [
      `import { TaskRunner } from "../../runner/taskRunner";`,
      `import type { Runner } from "../../runner/Runner";`,
      `import { createPanelRouter } from "../../channels/panel/server";`,
      `import type { AuthService } from "../../auth/Auth";`,
      `import { AnthropicLlm } from "../../adapters/llm/anthropic";`,
      `import { AgentBrowserEngine } from "../../adapters/engine/agentBrowser";`,
      `import "../../main";`,
    ]) {
      const violations = checkFileArchitecture("monitor/http/router.ts", code);
      expect(violations.map((v) => v.rule), code).toEqual(["monitor-boundary"]);
    }
    expect(
      checkFileArchitecture(
        "monitor/taps/llm.ts",
        `import type { LlmAdapter } from "../../adapters/llm/Llm";
         import type { Engine } from "../../adapters/engine/Engine";
         import type { WebTools } from "../../adapters/web/parallel";
         import type { Store } from "../../model/store/Store";
         import type { SpanRecord } from "../../model/telemetry";
         import type { Telemetry } from "../Telemetry";
         import { loadConfig } from "../../config";
         import express from "express";`,
      ),
    ).toEqual([]);
  });

  it("lets runner/ open spans through monitor/Telemetry only, and nothing below the runner see monitor/", () => {
    expect(checkFileArchitecture("runner/helpers.ts", `import { NOOP_TELEMETRY } from "../monitor/Telemetry";`)).toEqual([]);
    expect(checkFileArchitecture("runner/helpers.ts", `import { Tracer } from "../monitor/tracer";`).map((v) => v.rule)).toEqual(["monitor-boundary"]);
    expect(checkFileArchitecture("runner/helpers.ts", `import { createMonitor } from "../monitor";`).map((v) => v.rule)).toEqual(["monitor-boundary"]);
    expect(checkFileArchitecture("runner/script/sandbox.ts", `import type { Telemetry } from "../../monitor/Telemetry";`)).toHaveLength(1);
    expect(checkFileArchitecture("channels/telegram.ts", `import type { Telemetry } from "../monitor/Telemetry";`)).toHaveLength(1);
    expect(checkFileArchitecture("adapters/llm/anthropic.ts", `import type { Telemetry } from "../../monitor/Telemetry";`)).toHaveLength(1);
    expect(checkFileArchitecture("model/store/pgStore.ts", `import type { Telemetry } from "../../monitor/Telemetry";`)).toHaveLength(1);
    expect(checkFileArchitecture("auth/service.ts", `import type { Telemetry } from "../monitor/Telemetry";`)).toHaveLength(1);
  });

  it("detects raw SQL outside model/store/ while ignoring comments and normal UI prose", () => {
    const badSql = [
      `const q = "SELECT id, status FROM tasks WHERE id = $1";`,
      "const q = `INSERT INTO messages (id) VALUES ($1)`;",
      `const q = "UPDATE tasks SET status = 'done' WHERE id = $1";`,
      `const q = "DELETE FROM outbox WHERE id = $1";`,
      `const q = "CREATE TABLE foo (id TEXT)";`,
    ];
    for (const code of badSql) {
      expect(checkFileArchitecture("runner/Loop.ts", code)).toHaveLength(1);
    }

    // Allowed inside model/store/**
    for (const code of badSql) {
      expect(checkFileArchitecture("model/store/TaskRepo.ts", code)).toEqual([]);
    }

    // Ignored in comments, regexes, and normal UI prose
    const benign = `
      // SELECT * FROM tasks -- comment only
      /* INSERT INTO messages */
      const prompt = "Please select an option from the list and update your cart.";
      const help = "You can delete from the cart before checkout.";
      const re = /['"]SELECT \\* FROM tasks['"]/;
    `;
    expect(checkFileArchitecture("channels/Panel.ts", benign)).toEqual([]);
  });
});
