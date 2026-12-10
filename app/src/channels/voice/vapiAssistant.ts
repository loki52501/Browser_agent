import { VAPI_FIRST_MESSAGE, VAPI_TOOLS, VAPI_TURN_TAKING } from "../vapi";
import { voiceSystemPrompt } from "./prompt";
import type { VoiceProviderName } from "./VoiceProvider";

/** The Vapi modes: the classic pipeline, or GPT-Live as the assistant's model. */
export type VapiMode = Extract<VoiceProviderName, "vapi" | "vapi_live">;

/**
 * Background voice filtering, field names from Vapi's API (`backgroundSpeechDenoisingPlan`):
 * Krisp smart denoising filters noise and background speech while the caller talks. Fourier
 * denoising stays off: Vapi marks it experimental, and on a speakerphone it can drop the second
 * person in group mode.
 */
export const VAPI_VOICE_FILTER = {
  backgroundSpeechDenoisingPlan: { smartDenoisingPlan: { enabled: true } },
} as const;

/** True when a Vapi model object runs GPT-Live (`model.model` "gpt-live-1" or "gpt-live-1.1"). */
export function isGptLiveModel(model: unknown): boolean {
  const id = (model as { model?: unknown } | null)?.model;
  return typeof id === "string" && id.startsWith("gpt-live");
}

export interface VapiPatchInput {
  mode: VapiMode;
  /** The assistant's current model, kept apart from what is set here. */
  existingModel: Record<string, unknown>;
  webhookUrl: string;
  webhookSecret: string;
  /** vapi_live: the GPT-Live model id and its OpenAI voice. */
  liveModel?: string;
  liveVoice?: string;
}

/**
 * The assistant settings vapi-sync writes. Both modes keep the webhook, tools, turn-taking plans and
 * voice filter. vapi_live sets GPT-Live as the model (OpenAI voice, duplex prompt); Vapi ignores the
 * turn-taking plans there, so they stay for a switch back.
 */
export function vapiAssistantPatch(input: VapiPatchInput): Record<string, unknown> {
  const { mode, existingModel } = input;
  if (mode === "vapi" && isGptLiveModel(existingModel)) {
    throw new Error(
      "The assistant's model is GPT-Live; pick a classic model in Vapi before syncing VOICE_PROVIDER=vapi."
    );
  }
  const live = mode === "vapi_live";
  return {
    server: {
      url: input.webhookUrl,
      timeoutSeconds: 20,
      headers: { "x-vapi-secret": input.webhookSecret },
    },
    serverMessages: ["tool-calls", "status-update", "end-of-call-report"],
    firstMessage: VAPI_FIRST_MESSAGE,
    // Keep long tasks alive on quiet phone lines before callback handoff/recovery.
    silenceTimeoutSeconds: 600,
    maxDurationSeconds: 3600,
    // Live turn taking: the caller can interrupt at any time, the greeting included.
    ...VAPI_TURN_TAKING,
    ...VAPI_VOICE_FILTER,
    model: {
      ...existingModel,
      ...(live ? { provider: "openai", model: input.liveModel ?? "gpt-live-1.1" } : {}),
      messages: [{ role: "system", content: voiceSystemPrompt(mode) }],
      tools: VAPI_TOOLS,
    },
    ...(live ? { voice: { provider: "openai", voiceId: input.liveVoice ?? "marin" } } : {}),
  };
}

export interface VapiSyncOptions {
  fetchFn?: typeof fetch;
  apiKey: string;
  assistantId: string;
  mode: VapiMode;
  webhookUrl: string;
  webhookSecret: string;
  liveModel?: string;
  liveVoice?: string;
  log?: (line: string) => void;
}

/**
 * Writes the assistant. For vapi_live, a refusal of the GPT-Live settings (HTTP 4xx: the model is
 * not offered to this account) is logged and the assistant is synced as "vapi" instead.
 */
export async function syncVapiAssistant(opts: VapiSyncOptions): Promise<{ name: string; mode: VapiMode }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const url = `https://api.vapi.ai/assistant/${encodeURIComponent(opts.assistantId)}`;
  const auth = { Authorization: `Bearer ${opts.apiKey}` };

  const getRes = await fetchFn(url, { method: "GET", headers: auth });
  if (!getRes.ok) throw new Error(`Failed to fetch Vapi assistant (HTTP ${getRes.status})`);
  const assistant = (await getRes.json()) as { name?: string; model?: unknown };
  const existing =
    assistant.model && typeof assistant.model === "object" && !Array.isArray(assistant.model)
      ? (assistant.model as Record<string, unknown>)
      : {};

  const patch = (mode: VapiMode) =>
    fetchFn(url, {
      method: "PATCH",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(vapiAssistantPatch({ ...opts, mode, existingModel: existing })),
    });

  let mode = opts.mode;
  let res = await patch(mode);
  if (!res.ok && mode === "vapi_live" && res.status >= 400 && res.status < 500) {
    opts.log?.(`[voice] Vapi refused GPT-Live for this assistant (HTTP ${res.status}); synced as vapi.`);
    mode = "vapi";
    res = await patch(mode);
  }
  if (!res.ok) throw new Error(`Failed to update Vapi assistant (HTTP ${res.status})`);
  const updated = (await res.json()) as { name?: string };
  return { name: updated.name ?? assistant.name ?? opts.assistantId, mode };
}

/**
 * The provider that actually runs, decided once at startup: vapi_live only when the Vapi assistant
 * runs GPT-Live, openai_live only with an OpenAI key; otherwise "vapi", said once in the log.
 */
export async function effectiveVoiceProvider(opts: {
  requested: VoiceProviderName;
  openaiConfigured: boolean;
  assistantRunsLive: () => Promise<boolean>;
  log: (line: string) => void;
}): Promise<VoiceProviderName> {
  const { requested, log } = opts;
  if (requested === "vapi") return requested;
  if (requested === "openai_live") {
    if (opts.openaiConfigured) return requested;
    log("[voice] VOICE_PROVIDER=openai_live needs OPENAI_API_KEY; running as vapi.");
    return "vapi";
  }
  if (await opts.assistantRunsLive()) return requested;
  log(
    "[voice] VOICE_PROVIDER=vapi_live, but the Vapi assistant does not run GPT-Live (not offered to this account, or vapi:sync has not run with vapi_live); running as vapi."
  );
  return "vapi";
}

/** Reads the assistant: true when vapi-sync has set GPT-Live as its model. */
export async function vapiAssistantRunsLive(opts: {
  fetchFn?: typeof fetch;
  apiKey?: string;
  assistantId?: string;
}): Promise<boolean> {
  if (!opts.apiKey || !opts.assistantId) return false;
  try {
    const res = await (opts.fetchFn ?? fetch)(
      `https://api.vapi.ai/assistant/${encodeURIComponent(opts.assistantId)}`,
      { method: "GET", headers: { Authorization: `Bearer ${opts.apiKey}` } }
    );
    if (!res.ok) return false;
    return isGptLiveModel(((await res.json()) as { model?: unknown }).model);
  } catch {
    return false;
  }
}
