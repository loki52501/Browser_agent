import type { Store } from "../store/Store";
import type { PersonaFact, PersonaPreference } from "../types";
import type { PersonaService, RecordPreferenceInput } from "./Memory";

const CARD_NUMBER_PATTERN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/;

const SENSITIVE_KEYWORD_PATTERNS: readonly RegExp[] = [
  /\bpasscode\b/i,
  /\bpassword\b/i,
  /\bpasswd\b/i,
  /\bpwd\b/i,
  /\bcvv\b/i,
  /\bcvc\b/i,
  /\bcsc\b/i,
  /\bpin\b/i,
  /\botp\b/i,
  /\btotp\b/i,
  /\b2fa\b/i,
  /\bmfa\b/i,
  /otpauth:\/\//i,
  /\bone[- ]time[- ](?:code|passcode|password)\b/i,
  /\bverification[- ]code\b/i,
  /\b(?:auth|authenticator|recovery|backup|fallback)[- ]?(?:secret|code)\b/i,
  /\b(?:secret|api|private)[- ]?key\b/i,
  /\b(?:card[- ]?number|credit[- ]?card|debit[- ]?card|security[- ]?code)\b/i,
  /\bbearer\s+[a-z0-9._-]{8,}/i,
];

const PREFERENCE_CONFIDENCE_INITIAL = 0.3;
const PREFERENCE_CONFIDENCE_STEP = 0.25;
const PREFERENCE_CONTRADICTION_PENALTY = 0.35;
const PREFERENCE_DEACTIVATE_THRESHOLD = 0.15;
const PREFERENCE_ESTABLISHED_OBSERVATIONS = 3;

/**
 * Returns `true` if `text` appears to contain a passcode, password, card number
 * (13-19 digits), CVV, PIN, OTP, or authenticator/API secret.
 */
export function containsSensitiveSecret(text: string): boolean {
  if (!text) {
    return false;
  }
  if (CARD_NUMBER_PATTERN.test(text)) {
    return true;
  }
  return SENSITIVE_KEYWORD_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Formats a learned preference for prompt injection, distinguishing tentative
 * observations (`< 3` tasks) from established preferences (`>= 3` tasks).
 */
export function formatPreferenceNote(pref: PersonaPreference): string {
  const scope = pref.site ? ` [${pref.site}]` : "";
  const detail = `${pref.category}${scope}: ${pref.preference}`;
  if (pref.observationCount < PREFERENCE_ESTABLISHED_OBSERVATIONS) {
    return `Suggestion (ask first): ${detail}`;
  }
  return `Established preference (apply and mention): ${detail}`;
}

function assertNoSensitiveSecret(label: string, ...values: string[]): void {
  for (const value of values) {
    if (containsSensitiveSecret(value)) {
      throw new Error(`Refused to store sensitive secret in persona ${label}`);
    }
  }
}

function roundConfidence(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}

function flattenProfileEntries(
  obj: Record<string, unknown>,
  prefix = "",
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [rawKey, val] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${rawKey}` : rawKey;
    if (val === null || val === undefined) {
      continue;
    }
    if (
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean"
    ) {
      const str = String(val).trim();
      if (str.length > 0) {
        entries.push([key, str]);
      }
      continue;
    }
    if (Array.isArray(val)) {
      const joined = val
        .filter((item) => item !== null && item !== undefined)
        .map((item) => String(item).trim())
        .filter((item) => item.length > 0)
        .join(", ");
      if (joined.length > 0) {
        entries.push([key, joined]);
      }
      continue;
    }
    if (typeof val === "object") {
      entries.push(
        ...flattenProfileEntries(val as Record<string, unknown>, key),
      );
    }
  }
  return entries;
}

/**
 * Manages explicit owner stated facts and cross-task learned preferences,
 * enforcing the §8.3 secret exclusion and 3-task promotion rules.
 */
export class PersonaManager implements PersonaService {
  constructor(private readonly store: Store) {}

  async getStatedFacts(): Promise<PersonaFact[]> {
    return this.store.persona.listFacts();
  }

  async setStatedFact(
    key: string,
    value: string,
    source = "owner",
  ): Promise<PersonaFact> {
    const trimmedKey = key.trim();
    const trimmedValue = value.trim();
    if (trimmedKey.length === 0) {
      throw new Error("Persona fact key must not be empty");
    }
    if (trimmedValue.length === 0) {
      throw new Error("Persona fact value must not be empty");
    }
    assertNoSensitiveSecret("facts", trimmedKey, trimmedValue);
    return this.store.persona.upsertFact(trimmedKey, trimmedValue, source);
  }

  async deleteFact(key: string): Promise<boolean> {
    return this.store.persona.deleteFact(key);
  }

  async importProfileFacts(profile: Record<string, unknown>): Promise<number> {
    const flattened = flattenProfileEntries(profile);
    for (const [key, value] of flattened) {
      assertNoSensitiveSecret("facts", key, value);
    }
    for (const [key, value] of flattened) {
      await this.store.persona.upsertFact(key, value, "profile.json");
    }
    return flattened.length;
  }

  async listPreferences(): Promise<PersonaPreference[]> {
    return this.store.persona.listPreferences();
  }

  async recordPreferenceObservation(
    input: RecordPreferenceInput,
  ): Promise<PersonaPreference> {
    const category = input.category.trim();
    const preference = input.preference.trim();
    const site = input.site?.trim() ? input.site.trim() : null;
    const taskId = input.taskId.trim();

    if (category.length === 0 || preference.length === 0) {
      throw new Error("Preference category and description must not be empty");
    }
    if (taskId.length === 0) {
      throw new Error("Preference observation requires a taskId");
    }
    assertNoSensitiveSecret("preferences", category, preference);

    const existingList = await this.store.persona.listPreferences();
    const match = existingList.find(
      (p) =>
        p.active &&
        p.category.toLowerCase() === category.toLowerCase() &&
        p.preference.toLowerCase() === preference.toLowerCase() &&
        (p.site?.toLowerCase() ?? null) === (site?.toLowerCase() ?? null),
    );

    const now = new Date();
    if (!match) {
      return this.store.persona.createPreference({
        category,
        preference,
        site,
        evidenceTaskIds: [taskId],
        confidence: PREFERENCE_CONFIDENCE_INITIAL,
        observationCount: 1,
        lastSeenAt: now,
      });
    }

    if (match.evidenceTaskIds.includes(taskId)) {
      const refreshed = await this.store.persona.updatePreference(match.id, {
        lastSeenAt: now,
      });
      return refreshed ?? match;
    }

    const nextEvidence = [...match.evidenceTaskIds, taskId];
    const nextCount = match.observationCount + 1;
    const nextConfidence = roundConfidence(
      match.confidence + PREFERENCE_CONFIDENCE_STEP,
    );

    const updated = await this.store.persona.updatePreference(match.id, {
      evidenceTaskIds: nextEvidence,
      observationCount: nextCount,
      confidence: nextConfidence,
      lastSeenAt: now,
    });
    return updated ?? match;
  }

  async contradictPreference(
    id: string,
    replacement?: string,
  ): Promise<PersonaPreference | null> {
    const trimmedReplacement = replacement?.trim();
    if (trimmedReplacement !== undefined && trimmedReplacement.length > 0) {
      assertNoSensitiveSecret("preferences", trimmedReplacement);
    }

    const all = await this.store.persona.listPreferences();
    const existing = all.find((p) => p.id === id);
    if (!existing) {
      return null;
    }

    const nextConfidence = roundConfidence(
      existing.confidence - PREFERENCE_CONTRADICTION_PENALTY,
    );
    const hasReplacement =
      trimmedReplacement !== undefined && trimmedReplacement.length > 0;
    const shouldDeactivate =
      hasReplacement || nextConfidence <= PREFERENCE_DEACTIVATE_THRESHOLD;

    const updatedOld = await this.store.persona.updatePreference(existing.id, {
      confidence: nextConfidence,
      active: shouldDeactivate ? false : existing.active,
      lastSeenAt: new Date(),
    });

    if (hasReplacement) {
      return this.store.persona.createPreference({
        category: existing.category,
        preference: trimmedReplacement,
        site: existing.site,
        evidenceTaskIds: [],
        confidence: PREFERENCE_CONFIDENCE_INITIAL,
        observationCount: 1,
        lastSeenAt: new Date(),
      });
    }

    return updatedOld;
  }

  async deletePreference(id: string): Promise<boolean> {
    return this.store.persona.deletePreference(id);
  }

  async formatStableFactsBlock(): Promise<string> {
    const facts = await this.store.persona.listFacts();
    const safeFacts = facts
      .filter(
        (fact) =>
          !containsSensitiveSecret(fact.key) &&
          !containsSensitiveSecret(fact.value),
      )
      .sort((a, b) => a.key.localeCompare(b.key));

    if (safeFacts.length === 0) {
      return "";
    }

    const lines = safeFacts.map((fact) => `- ${fact.key}: ${fact.value}`);
    return `Owner profile (stated facts):\n${lines.join("\n")}`;
  }
}
