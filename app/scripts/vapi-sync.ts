import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { syncVapiAssistant } from "../src/channels/voice/vapiAssistant";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");
const tunnelUrlPath = path.join(appRoot, ".tunnel-url");

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r")
      : inner;
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    const val = parseEnvValue(normalized.slice(eqIdx + 1));
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parseUrlArg(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--url" && i + 1 < argv.length) {
      return argv[i + 1].trim();
    }
    if (argv[i].startsWith("--url=")) {
      return argv[i].slice("--url=".length).trim();
    }
  }
  return undefined;
}

function resolvePublicBaseUrl(argv: readonly string[]): string {
  const argUrl = parseUrlArg(argv);
  const envUrl = process.env.PORTAL_BASE_URL?.trim();
  const fileUrl = fs.existsSync(tunnelUrlPath)
    ? fs.readFileSync(tunnelUrlPath, "utf8").trim()
    : undefined;

  const candidate = (argUrl || envUrl || fileUrl || "").replace(/\/+$/, "");
  if (!candidate) {
    throw new Error(
      `No public tunnel URL found. Pass --url https://..., set PORTAL_BASE_URL, or create ${tunnelUrlPath}.`
    );
  }
  if (!candidate.startsWith("https://")) {
    throw new Error(`Invalid tunnel URL "${candidate}" (must start with https://)`);
  }
  return candidate;
}

async function main(): Promise<void> {
  loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));
  loadDotEnvIfPresent(path.join(appRoot, ".env"));

  const vapiApiKey = process.env.VAPI_API_KEY?.trim();
  const vapiAssistantId = process.env.VAPI_ASSISTANT_ID?.trim();
  const vapiWebhookSecret = process.env.VAPI_WEBHOOK_SECRET?.trim();

  const missing: string[] = [];
  if (!vapiApiKey) missing.push("VAPI_API_KEY");
  if (!vapiAssistantId) missing.push("VAPI_ASSISTANT_ID");
  if (!vapiWebhookSecret) missing.push("VAPI_WEBHOOK_SECRET");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}`
    );
  }

  const baseUrl = resolvePublicBaseUrl(process.argv.slice(2));
  const webhookUrl = `${baseUrl}/vapi`;
  // vapi_live sets GPT-Live as the model; every other VOICE_PROVIDER keeps Vapi on its classic
  // pipeline (openai_live still uses it for number-check calls).
  const mode = process.env.VOICE_PROVIDER?.trim() === "vapi_live" ? "vapi_live" : "vapi";

  const synced = await syncVapiAssistant({
    apiKey: vapiApiKey!,
    assistantId: vapiAssistantId!,
    mode,
    webhookUrl,
    webhookSecret: vapiWebhookSecret!,
    liveModel: process.env.OPENAI_LIVE_MODEL?.trim() || undefined,
    liveVoice: process.env.OPENAI_LIVE_VOICE?.trim() || undefined,
    log: (line) => console.warn(line),
  });
  console.log(`Assistant: ${synced.name}`);
  console.log(`Mode: ${synced.mode}`);
  console.log(`Webhook URL: ${webhookUrl}`);
}
main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
