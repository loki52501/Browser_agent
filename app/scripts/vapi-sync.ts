import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VAPI_FIRST_MESSAGE,
  VAPI_SYSTEM_PROMPT,
  VAPI_TOOLS,
  VAPI_TURN_TAKING,
} from "../src/channels/vapi";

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
  const assistantUrl = `https://api.vapi.ai/assistant/${encodeURIComponent(
    vapiAssistantId!
  )}`;

  const getRes = await fetch(assistantUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${vapiApiKey}`,
    },
  });
  if (!getRes.ok) {
    throw new Error(`Failed to fetch Vapi assistant (HTTP ${getRes.status})`);
  }

  const assistant = (await getRes.json()) as {
    name?: string;
    model?: Record<string, unknown>;
  };

  const existingModel =
    assistant.model &&
    typeof assistant.model === "object" &&
    !Array.isArray(assistant.model)
      ? assistant.model
      : {};

  const patchBody = {
    server: {
      url: webhookUrl,
      timeoutSeconds: 20,
      headers: {
        "x-vapi-secret": vapiWebhookSecret,
      },
    },
    serverMessages: ["tool-calls", "status-update", "end-of-call-report"],
    firstMessage: VAPI_FIRST_MESSAGE,
    // Keep long tasks alive on quiet phone lines before callback handoff/recovery.
    silenceTimeoutSeconds: 600,
    maxDurationSeconds: 3600,
    // Live turn taking: the caller can interrupt at any time, the greeting included.
    ...VAPI_TURN_TAKING,
    model: {
      ...existingModel,
      messages: [{ role: "system", content: VAPI_SYSTEM_PROMPT }],
      tools: VAPI_TOOLS,
    },
  };

  const patchRes = await fetch(assistantUrl, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${vapiApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(patchBody),
  });
  if (!patchRes.ok) {
    throw new Error(`Failed to update Vapi assistant (HTTP ${patchRes.status})`);
  }

  const updated = (await patchRes.json()) as { name?: string };
  const assistantName = updated.name ?? assistant.name ?? vapiAssistantId;
  console.log(`Assistant: ${assistantName}`);
  console.log(`Webhook URL: ${webhookUrl}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
