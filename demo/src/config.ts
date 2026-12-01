export interface Config {
  shopPort: number;
  panelPort: number;
  vapiPort: number;
  chromePath: string;
  shopCurrency: string;
  approvalTimeoutMs: number;
  plannerModel: string;
  anthropicApiKey?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  vapiApiKey?: string;
  vapiAssistantId?: string;
  vapiWebhookSecret?: string;
}

const DEFAULT_CHROME_PATH = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

function optionalString(env: Record<string, string | undefined>, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function parseIntEnv(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = optionalString(env, key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for ${key}: "${raw}"`);
  }
  return Number.parseInt(raw, 10);
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  return {
    shopPort: parseIntEnv(env, "SHOP_PORT", 4100),
    panelPort: parseIntEnv(env, "PANEL_PORT", 4200),
    vapiPort: parseIntEnv(env, "VAPI_PORT", 4300),
    chromePath: optionalString(env, "CHROME_PATH") ?? DEFAULT_CHROME_PATH,
    shopCurrency: optionalString(env, "SHOP_CURRENCY") ?? "₹",
    approvalTimeoutMs: parseIntEnv(env, "APPROVAL_TIMEOUT_MS", 120000),
    plannerModel: optionalString(env, "PLANNER_MODEL") ?? "claude-opus-5-5",
    anthropicApiKey: optionalString(env, "ANTHROPIC_API_KEY"),
    telegramBotToken: optionalString(env, "TELEGRAM_BOT_TOKEN"),
    telegramChatId: optionalString(env, "TELEGRAM_CHAT_ID"),
    vapiApiKey: optionalString(env, "VAPI_API_KEY"),
    vapiAssistantId: optionalString(env, "VAPI_ASSISTANT_ID"),
    vapiWebhookSecret: optionalString(env, "VAPI_WEBHOOK_SECRET"),
  };
}
