import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VAPI_FIRST_MESSAGE, VAPI_SYSTEM_PROMPT, VAPI_TOOLS } from "../src/channels/vapi";
import { loadConfig } from "../src/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoDir = path.resolve(__dirname, "..");
const envPath = path.join(demoDir, ".env");
const tunnelUrlPath = path.join(demoDir, ".tunnel-url");

async function main() {
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }

  const config = loadConfig(process.env);
  const missing: string[] = [];
  if (!config.vapiApiKey) missing.push("VAPI_API_KEY");
  if (!config.vapiAssistantId) missing.push("VAPI_ASSISTANT_ID");
  if (!config.vapiWebhookSecret) missing.push("VAPI_WEBHOOK_SECRET");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s) in demo/.env: ${missing.join(", ")}`);
  }

  if (!fs.existsSync(tunnelUrlPath)) {
    throw new Error(`Tunnel URL file not found at ${tunnelUrlPath}. Run "npm run tunnel" first.`);
  }

  const tunnelUrl = fs.readFileSync(tunnelUrlPath, "utf8").trim().replace(/\/+$/, "");
  if (!tunnelUrl.startsWith("https://")) {
    throw new Error(`Invalid tunnel URL in ${tunnelUrlPath}`);
  }

  const webhookUrl = `${tunnelUrl}/vapi`;
  const assistantUrl = `https://api.vapi.ai/assistant/${encodeURIComponent(config.vapiAssistantId!)}`;

  const getRes = await fetch(assistantUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${config.vapiApiKey}`,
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
    assistant.model && typeof assistant.model === "object" && !Array.isArray(assistant.model)
      ? assistant.model
      : {};

  const patchBody = {
    server: {
      url: webhookUrl,
      timeoutSeconds: 20,
      headers: {
        "x-demo-secret": config.vapiWebhookSecret,
      },
    },
    firstMessage: VAPI_FIRST_MESSAGE,
    model: {
      ...existingModel,
      messages: [{ role: "system", content: VAPI_SYSTEM_PROMPT }],
      tools: VAPI_TOOLS,
    },
  };

  const patchRes = await fetch(assistantUrl, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${config.vapiApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(patchBody),
  });
  if (!patchRes.ok) {
    throw new Error(`Failed to update Vapi assistant (HTTP ${patchRes.status})`);
  }

  const updated = (await patchRes.json()) as { name?: string };
  const assistantName = updated.name ?? assistant.name ?? config.vapiAssistantId;
  console.log(`Assistant: ${assistantName}`);
  console.log(`Webhook URL: ${webhookUrl}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
