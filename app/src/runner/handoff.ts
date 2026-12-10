import { createHash, randomBytes } from "node:crypto";
import type { AuditEntry } from "../model/accounts";
import type { Store } from "../model/store/Store";
import type { HandoffRecord, HandoffStatus, Snapshot } from "../model/types";

const CAPTCHA_URL_RE = /validatecaptcha|captcha|challenge|turnstile|arkose/i;
const CAPTCHA_TEXT_RE =
  /enter the characters you see|type the characters you see|verify you are human|are you a robot|robot check|confirm you('re| are) human|press & hold|solving this puzzle|cloudflare turnstile|recaptcha|hcaptcha|performing security verification/i;

const MFA_URL_RE =
  /\/ap\/mfa|\/ap\/cvf|\/mfa|\/2fa|\/otp|two-factor|verify-code/i;
const MFA_TEXT_RE =
  /two-step verification|two-factor authentication|one-time password|enter verification code|enter the code we sent|authenticator app|approve the notification|security code/i;

const LOGIN_URL_RE =
  /\/ap\/signin|\/signin|\/sign-in|\/login|\/log-in|accounts\.google\.com\/v3\/signin/i;
const PASSWORD_FIELD_RE = /\b(password|passcode|pin)\b/i;

/** A bot check (CAPTCHA, Cloudflare) on the page: what the owner must do, or null. */
export function detectBotCheck(snapshot: Snapshot): string | null {
  const reason = detectVerificationGate(snapshot);
  return reason?.startsWith("Complete the bot check") ? reason : null;
}

/**
 * Inspects a browser page snapshot to detect login, MFA/2FA, or CAPTCHA
 * verification gates that require human handoff via the portal.
 */
export function detectVerificationGate(snapshot: Snapshot): string | null {
  let host = "this site";
  try {
    host = new URL(snapshot.url).host || host;
  } catch {
    // Keep fallback host.
  }

  const combinedText = `${snapshot.title}\n${snapshot.pageText ?? ""}`;

  if (CAPTCHA_URL_RE.test(snapshot.url) || CAPTCHA_TEXT_RE.test(combinedText)) {
    return `Complete the bot check / CAPTCHA on ${host}`;
  }

  if (MFA_URL_RE.test(snapshot.url) || MFA_TEXT_RE.test(combinedText)) {
    return `Complete MFA / 2FA verification on ${host}`;
  }

  const hasPasswordField = snapshot.elements.some(
    (el) =>
      (el.role === "textbox" || el.role === "password") &&
      PASSWORD_FIELD_RE.test(el.name)
  );
  if (LOGIN_URL_RE.test(snapshot.url) || hasPasswordField) {
    return `Sign in with your email and password on ${host}`;
  }

  return null;
}

/** Input for creating a DB-backed human verification handoff session. */
export interface CreateHandoffSessionInput {
  taskId: string;
  toolCallId?: string | null;
  reason: string;
  url: string;
  ttlSeconds?: number;
}

/** Result of creating a handoff session, returning the unpersisted raw token once. */
export interface CreatedHandoffSession {
  handoff: HandoffRecord;
  rawToken: string;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Postgres/Store-backed human handoff manager storing only SHA-256 token hashes
 * so portal links survive process restarts and cannot leak raw tokens from DB dumps.
 */
export class HandoffManager {
  constructor(
    private readonly store: Store,
    private readonly defaultTtlSeconds: number = 600,
    private readonly audit: (entry: AuditEntry) => Promise<void> = async () => undefined
  ) {}

  async create(
    input: CreateHandoffSessionInput
  ): Promise<CreatedHandoffSession> {
    const rawToken = randomBytes(24).toString("hex");
    const tokenHash = sha256Hex(rawToken);
    const ttlSeconds = input.ttlSeconds ?? this.defaultTtlSeconds;
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

    const handoff = await this.store.handoffs.create({
      taskId: input.taskId,
      toolCallId: input.toolCallId ?? null,
      reason: input.reason,
      url: input.url,
      tokenHash,
      expiresAt,
    });

    return { handoff, rawToken };
  }

  async verifyToken(
    rawToken: string | undefined
  ): Promise<HandoffRecord | null> {
    if (!rawToken || typeof rawToken !== "string") {
      return null;
    }
    const trimmed = rawToken.trim();
    if (!trimmed) {
      return null;
    }

    const record = await this.store.handoffs.getByTokenHash(sha256Hex(trimmed));
    if (!record || record.status !== "pending") {
      return null;
    }

    const expiresMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      return null;
    }

    return record;
  }

  async resolveByToken(
    rawToken: string | undefined,
    outcome: Exclude<HandoffStatus, "pending">
  ): Promise<HandoffRecord | null> {
    const verified = await this.verifyToken(rawToken);
    if (!verified) {
      return null;
    }
    const resolved = await this.store.handoffs.resolve(verified.id, outcome);
    await this.audit({ action: `handoff.${outcome}`, outcome: resolved ? "ok" : "fail", target: verified.id }).catch(() => undefined);
    return resolved;
  }

  async getPendingForTask(taskId: string): Promise<HandoffRecord | null> {
    return this.store.handoffs.getPendingForTask(taskId);
  }
}
