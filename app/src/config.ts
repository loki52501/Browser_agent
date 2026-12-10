/** The voice stacks VOICE_PROVIDER can name (channels/voice/VoiceProvider has the same list). */
const VOICE_PROVIDERS = ["vapi", "vapi_live", "openai_live"] as const;
export type VoiceProviderName = (typeof VOICE_PROVIDERS)[number];

/** Application runtime configuration loaded from environment variables. */
export interface AppConfig {
  databaseUrl: string;
  authEncryptionKey?: string;
  shopPort: number;
  panelPort: number;
  vapiPort: number;
  chromePath: string;
  /** CDP port/URL of a running Chrome to work in (one tab per session); empty = launch our own. */
  browserCdp?: string;
  /** Without BROWSER_CDP: launch the agent's Chromium headless (BROWSER_HEADLESS, default false). */
  browserHeadless: boolean;
  /** Helpers open a browser tab only while free memory stays above this (MB), and stop under it. */
  memoryFloorMb: number;
  /** Expected memory of one agent tab (MB). */
  memoryTabMb: number;
  profileDir: string;
  /** Members' Chromium profiles, one folder per user id (PROFILES_DIR). */
  profilesDir: string;
  /** A member's Chromium closes after this many minutes with no command and no active task. */
  memberBrowserIdleMinutes: number;
  screenshotDir: string;
  shopCurrency: string;
  allowRealWeb: boolean;
  portalBaseUrl?: string;
  plannerModel: string;
  anthropicApiKey?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  vapiApiKey?: string;
  vapiAssistantId?: string;
  vapiWebhookSecret?: string;
  vapiPhoneNumberId?: string;
  /** Which voice stack answers the phone (VOICE_PROVIDER): vapi (default), vapi_live or openai_live. */
  voiceProvider: VoiceProviderName;
  /** openai_live: the API key, the webhook secret (whsec_...), and the Live model and voice. */
  openaiApiKey?: string;
  openaiWebhookSecret?: string;
  openaiLiveModel: string;
  openaiLiveVoice: string;
  /** openai_live: the backend model that decides when to call the voice tools (Responses delegation). */
  openaiLiveDelegateModel: string;
  /** openai_live call-backs: the SIP trunk OpenAI dials out through, and the number it calls from. */
  openaiSipTrunkUrl?: string;
  openaiSipTrunkUsername?: string;
  openaiSipTrunkPassword?: string;
  openaiSipCallerNumber?: string;
  ownerPhoneNumber?: string;
  mailFrom?: string;
  ownerEmail?: string;
  /** The owner's IANA time zone until the settings page saves one (OWNER_TIMEZONE, default UTC). */
  ownerTimeZone: string;
  smtpHost?: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPass?: string;
}

/**
 * Windows: the usual Chrome install. Elsewhere (Linux servers, macOS): empty, so agent-browser
 * uses its own Chromium (install it with `agent-browser install`).
 */
const DEFAULT_CHROME_PATH =
  process.platform === "win32" ? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" : "";

function optionalString(
  env: Record<string, string | undefined>,
  key: string
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function requireString(
  env: Record<string, string | undefined>,
  key: string
): string {
  const value = optionalString(env, key);
  if (value === undefined) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

function parseIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number
): number {
  const raw = optionalString(env, key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for ${key}: "${raw}"`);
  }
  return Number.parseInt(raw, 10);
}

function parsePortEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number
): number {
  const port = parseIntEnv(env, key, fallback);
  if (port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${key}: ${port} (expected 1-65535)`);
  }
  return port;
}

/** The zone in Intl's spelling ("america/new_york" -> "America/New_York"), or null when Intl does not know it. */
export function canonicalTimeZone(name: string): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name.trim() }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

function parseTimeZoneEnv(
  env: Record<string, string | undefined>,
  key: string
): string {
  const raw = optionalString(env, key) ?? "UTC";
  const zone = canonicalTimeZone(raw);
  if (zone === null) {
    throw new Error(`Invalid time zone for ${key}: "${raw}" (expected an IANA name such as America/New_York)`);
  }
  return zone;
}

function parseBoolEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: boolean
): boolean {
  const raw = optionalString(env, key)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === "1" || raw === "true" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "no") return false;
  throw new Error(`Invalid boolean for ${key}: "${raw}"`);
}

function parseVoiceProvider(env: Record<string, string | undefined>): VoiceProviderName {
  const raw = optionalString(env, "VOICE_PROVIDER")?.toLowerCase() ?? "vapi";
  if (!(VOICE_PROVIDERS as readonly string[]).includes(raw)) {
    throw new Error(`Invalid VOICE_PROVIDER: "${raw}" (expected ${VOICE_PROVIDERS.join(", ")})`);
  }
  return raw as VoiceProviderName;
}

/**
 * Loads and validates `AppConfig` from an environment variable dictionary.
 * Defaults to `process.env` when no argument is provided.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env
): AppConfig {
  return {
    databaseUrl: requireString(env, "DATABASE_URL"),
    authEncryptionKey: optionalString(env, "AUTH_ENCRYPTION_KEY"),
    shopPort: parsePortEnv(env, "SHOP_PORT", 4100),
    panelPort: parsePortEnv(env, "PANEL_PORT", 4200),
    vapiPort: parsePortEnv(env, "VAPI_PORT", 4300),
    chromePath: optionalString(env, "CHROME_PATH") ?? DEFAULT_CHROME_PATH,
    browserCdp: optionalString(env, "BROWSER_CDP"),
    browserHeadless: parseBoolEnv(env, "BROWSER_HEADLESS", false),
    memoryFloorMb: parseIntEnv(env, "MEMORY_FLOOR_MB", 400),
    memoryTabMb: parseIntEnv(env, "MEMORY_TAB_MB", 250),
    profileDir: optionalString(env, "PROFILE_DIR") ?? ".profile",
    profilesDir: optionalString(env, "PROFILES_DIR") ?? "profiles",
    memberBrowserIdleMinutes: parseIntEnv(env, "MEMBER_BROWSER_IDLE_MINUTES", 10),
    screenshotDir: optionalString(env, "SCREENSHOT_DIR") ?? "screenshots",
    shopCurrency: optionalString(env, "SHOP_CURRENCY") ?? "₹",
    allowRealWeb: parseBoolEnv(env, "ALLOW_REAL_WEB", true),
    portalBaseUrl: optionalString(env, "PORTAL_BASE_URL"),
    plannerModel: optionalString(env, "PLANNER_MODEL") ?? "claude-opus-5-5",
    anthropicApiKey: optionalString(env, "ANTHROPIC_API_KEY"),
    telegramBotToken: optionalString(env, "TELEGRAM_BOT_TOKEN"),
    telegramChatId: optionalString(env, "TELEGRAM_CHAT_ID"),
    vapiApiKey: optionalString(env, "VAPI_API_KEY"),
    vapiAssistantId: optionalString(env, "VAPI_ASSISTANT_ID"),
    vapiWebhookSecret: optionalString(env, "VAPI_WEBHOOK_SECRET"),
    vapiPhoneNumberId: optionalString(env, "VAPI_PHONE_NUMBER_ID"),
    voiceProvider: parseVoiceProvider(env),
    openaiApiKey: optionalString(env, "OPENAI_API_KEY"),
    openaiWebhookSecret: optionalString(env, "OPENAI_WEBHOOK_SECRET"),
    openaiLiveModel: optionalString(env, "OPENAI_LIVE_MODEL") ?? "gpt-live-1.1",
    openaiLiveVoice: optionalString(env, "OPENAI_LIVE_VOICE") ?? "marin",
    openaiLiveDelegateModel: optionalString(env, "OPENAI_LIVE_DELEGATE_MODEL") ?? "gpt-5.6-luna",
    openaiSipTrunkUrl: optionalString(env, "OPENAI_SIP_TRUNK_URL"),
    openaiSipTrunkUsername: optionalString(env, "OPENAI_SIP_TRUNK_USERNAME"),
    openaiSipTrunkPassword: optionalString(env, "OPENAI_SIP_TRUNK_PASSWORD"),
    openaiSipCallerNumber: optionalString(env, "OPENAI_SIP_CALLER_NUMBER"),
    ownerPhoneNumber: optionalString(env, "OWNER_PHONE_NUMBER"),
    mailFrom: optionalString(env, "MAIL_FROM"),
    ownerEmail: optionalString(env, "OWNER_EMAIL"),
    ownerTimeZone: parseTimeZoneEnv(env, "OWNER_TIMEZONE"),
    smtpHost: optionalString(env, "SMTP_HOST"),
    smtpPort: parsePortEnv(env, "SMTP_PORT", 587),
    smtpSecure: parseBoolEnv(env, "SMTP_SECURE", false),
    smtpUser: optionalString(env, "SMTP_USER"),
    smtpPass: optionalString(env, "SMTP_PASS"),
  };
}
