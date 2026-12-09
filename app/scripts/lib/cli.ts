import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Loads app/.env without overriding variables already set, then returns the two every account script needs. */
export function loadAppEnv(): { databaseUrl: string; encryptionKey: string } {
  const file = path.join(APP_ROOT, ".env");
  if (fs.existsSync(file)) {
    for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = raw.trim().replace(/^export\s+/, "");
      const eq = line.indexOf("=");
      if (!line || line.startsWith("#") || eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
      else value = value.replace(/\s+#.*$/, "");
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const encryptionKey = process.env.AUTH_ENCRYPTION_KEY?.trim();
  if (!databaseUrl || !encryptionKey) {
    throw new Error("DATABASE_URL and AUTH_ENCRYPTION_KEY must be set (app/.env).");
  }
  return { databaseUrl, encryptionKey };
}

/** `--name value` from argv. */
export function flag(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Line prompts; secret answers are not echoed on a terminal. Piped stdin works too, one answer per line. */
export function createPrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const close = () => rl.close();
  if (!process.stdin.isTTY) {
    const lines = rl[Symbol.asyncIterator]();
    const ask = async (question: string): Promise<string> => {
      process.stdout.write(question);
      const next = await lines.next();
      if (next.done) throw new Error("Input ended before every question was answered.");
      process.stdout.write("\n");
      return next.value.trim();
    };
    return { ask, askSecret: ask, close };
  }
  let muted = false;
  const output = rl as unknown as { _writeToOutput(text: string): void };
  const write = output._writeToOutput.bind(rl);
  output._writeToOutput = (text) => write(muted ? "" : text);
  const ask = async (question: string): Promise<string> => (await rl.question(question)).trim();
  const askSecret = async (question: string): Promise<string> => {
    const answer = rl.question(question);
    muted = true;
    try {
      return await answer;
    } finally {
      muted = false;
      process.stdout.write("\n");
    }
  };
  return { ask, askSecret, close };
}
