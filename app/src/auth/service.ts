import { randomBytes } from "node:crypto";
import type { MailAdapter } from "../adapters/mail/Mail";
import type { AuditEntry } from "../model/accounts";
import type { Store } from "../model/store/Store";
import type { ApprovalRecord } from "../model/types";
import type {
  AuthService,
  CreateApprovalRequestInput,
  CreateApprovalRequestResult,
  SendEmailFallbackResult,
  SubmitApprovalDecisionInput,
  SubmitApprovalDecisionResult,
  TotpSetupResult,
} from "./Auth";
import {
  buildOtpAuthUrl,
  constantTimeEqual,
  decryptSecret,
  encryptSecret,
  generateRandomNumericCode,
  generateTotpSecretBase32,
  hashPasscode,
  hashToken,
  verifyPasscodeHash,
  verifyTotpCode,
} from "./crypto";

/** Construction options for {@link AuthServiceImpl}. */
export interface AuthServiceOptions {
  store: Store;
  encryptionKey: string;
  mail?: MailAdapter;
  ownerEmail?: string;
  maxAttempts?: number;
  fallbackCodeTtlSeconds?: number;
  defaultApprovalTtlSeconds?: number;
  now?: () => Date;
  /** Approval decisions go to the audit log. A failed audit write never blocks a decision. */
  audit?: (entry: AuditEntry) => Promise<void>;
}

const STANDALONE_NUMERIC_CODE_RE = /^\d{4,8}$/;
const GROUPED_SIX_DIGIT_CODE_RE = /^\d{3}[\s-]\d{3}$/;
const LABELED_NUMERIC_CODE_RE =
  /^(?:my\s+)?(?:passcode|pass\s*code|pin|totp|otp|auth(?:enticator)?\s*code|verification\s*code|code)\s*(?:is|:|=)?\s*\d{4,8}$/i;
const EXPLICIT_SECRET_ASSIGNMENT_RE =
  /\b(?:passcode|pass\s*code|pin\s*(?:code|number)?|totp|otp|verification\s*code|auth(?:enticator)?\s*code)\s*(?:is|:|=)\s*\S+/i;

function maskEmail(email: string): string {
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf("@");
  if (atIndex <= 0) {
    return "***";
  }
  const local = trimmed.slice(0, atIndex);
  const domain = trimmed.slice(atIndex + 1);
  return `${local[0]}***@${domain}`;
}

/**
 * Production {@link AuthService} backed by Argon2id passcodes, AES-256-GCM encrypted TOTP secrets,
 * single-use SHA-256 approval tokens, and expiring email fallback codes.
 */
export class AuthServiceImpl implements AuthService {
  private readonly store: Store;
  private readonly encryptionKey: string;
  private readonly mail?: MailAdapter;
  private readonly ownerEmail?: string;
  private readonly maxAttempts: number;
  private readonly fallbackCodeTtlSeconds: number;
  private readonly defaultApprovalTtlSeconds: number;
  private readonly now: () => Date;
  private readonly audit: (entry: AuditEntry) => Promise<void>;

  constructor(options: AuthServiceOptions) {
    if (!options.encryptionKey.trim()) {
      throw new Error("AuthServiceImpl requires a non-empty encryptionKey");
    }
    this.store = options.store;
    this.encryptionKey = options.encryptionKey;
    this.mail = options.mail;
    this.ownerEmail = options.ownerEmail?.trim() || undefined;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.fallbackCodeTtlSeconds = options.fallbackCodeTtlSeconds ?? 300;
    this.defaultApprovalTtlSeconds = options.defaultApprovalTtlSeconds ?? 300;
    this.now = options.now ?? (() => new Date());
    const audit = options.audit;
    this.audit = audit ? (entry) => audit(entry).catch(() => undefined) : async () => undefined;
  }

  async setPasscode(passcode: string): Promise<void> {
    if (!passcode) {
      throw new Error("Passcode must not be empty");
    }
    const hashed = await hashPasscode(passcode);
    await this.store.authSecrets.upsertPasscode(hashed);
  }

  async verifyPasscode(passcode: string): Promise<boolean> {
    if (!passcode) {
      return false;
    }
    const secrets = await this.store.authSecrets.get();
    if (!secrets?.passcodeHash) {
      return false;
    }
    return verifyPasscodeHash(secrets.passcodeHash, passcode);
  }

  async setupTotp(
    accountLabel = "owner",
    issuer = "AgentBrowser"
  ): Promise<TotpSetupResult> {
    const secretBase32 = generateTotpSecretBase32();
    const encrypted = encryptSecret(secretBase32, this.encryptionKey);
    await this.store.authSecrets.upsertTotp(encrypted);
    return {
      secretBase32,
      otpauthUrl: buildOtpAuthUrl(secretBase32, accountLabel, issuer),
    };
  }

  async verifyTotp(code: string): Promise<boolean> {
    const secrets = await this.store.authSecrets.get();
    if (!secrets?.totpEncryptedSecret) {
      return false;
    }
    const secretBase32 = decryptSecret(
      secrets.totpEncryptedSecret,
      this.encryptionKey
    );
    return verifyTotpCode(secretBase32, code, this.now().getTime(), 1);
  }

  async sendEmailFallbackCode(
    approvalId: string
  ): Promise<SendEmailFallbackResult> {
    if (!this.mail || !this.mail.isConfigured()) {
      return { sent: false, error: "Mail adapter is not configured" };
    }
    if (!this.ownerEmail) {
      return { sent: false, error: "Owner email is not configured" };
    }

    const approval = await this.store.approvals.get(approvalId);
    if (!approval) {
      return { sent: false, error: "Approval request not found" };
    }
    if (approval.status !== "pending") {
      return { sent: false, error: `Approval is already ${approval.status}` };
    }

    const nowMs = this.now().getTime();
    if (Date.parse(approval.expiresAt) <= nowMs) {
      await this.store.approvals.deny(approval.id, "expired");
      return { sent: false, error: "Approval request has expired" };
    }

    const code = generateRandomNumericCode(6);
    const codeHash = await hashPasscode(code);
    const expiresAt = new Date(nowMs + this.fallbackCodeTtlSeconds * 1000);

    await this.store.authSecrets.setFallbackCode(codeHash, expiresAt);

    try {
      await this.mail.sendCode(this.ownerEmail, code, approval.summary);
    } catch (err) {
      await this.store.authSecrets.clearFallbackCode();
      return {
        sent: false,
        error: err instanceof Error ? err.message : "Failed to send fallback code",
      };
    }

    return {
      sent: true,
      maskedRecipient: maskEmail(this.ownerEmail),
    };
  }

  async verifyEmailFallbackCode(code: string): Promise<boolean> {
    const normalized = code.replace(/[\s-]+/g, "");
    if (!/^\d{6}$/.test(normalized)) {
      return false;
    }

    const secrets = await this.store.authSecrets.get();
    if (!secrets?.fallbackCodeHash || !secrets.fallbackCodeExpiresAt) {
      return false;
    }

    if (Date.parse(secrets.fallbackCodeExpiresAt) <= this.now().getTime()) {
      await this.store.authSecrets.clearFallbackCode();
      return false;
    }

    const matched = await verifyPasscodeHash(secrets.fallbackCodeHash, normalized);
    if (!matched) {
      return false;
    }

    await this.store.authSecrets.clearFallbackCode();
    return true;
  }

  looksLikePasscode(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }
    return (
      STANDALONE_NUMERIC_CODE_RE.test(trimmed) ||
      GROUPED_SIX_DIGIT_CODE_RE.test(trimmed) ||
      LABELED_NUMERIC_CODE_RE.test(trimmed) ||
      EXPLICIT_SECRET_ASSIGNMENT_RE.test(trimmed)
    );
  }

  async createApprovalRequest(
    input: CreateApprovalRequestInput
  ): Promise<CreateApprovalRequestResult> {
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = hashToken(rawToken);
    const ttlSeconds = input.ttlSeconds ?? this.defaultApprovalTtlSeconds;
    const expiresAt = new Date(this.now().getTime() + ttlSeconds * 1000);

    const approval = await this.store.approvals.create({
      taskId: input.taskId,
      toolCallId: input.toolCallId ?? null,
      level: input.level,
      step: input.step,
      site: input.site,
      summary: input.summary,
      tokenHash,
      expiresAt,
      facts: input.facts ?? null,
    });

    return { approval, rawToken };
  }

  async submitApprovalDecision(
    input: SubmitApprovalDecisionInput
  ): Promise<SubmitApprovalDecisionResult> {
    const approval = await this.store.approvals.get(input.approvalId);
    if (!approval) {
      return { ok: false, status: "denied", error: "Approval request not found" };
    }

    if (input.rawToken !== undefined) {
      const providedHash = hashToken(input.rawToken);
      if (!constantTimeEqual(providedHash, approval.tokenHash)) {
        return {
          ok: false,
          status: approval.status,
          error: "Invalid approval token",
        };
      }
    }

    if (approval.status !== "pending") {
      return {
        ok: false,
        status: approval.status,
        error: `Approval is already ${approval.status}`,
      };
    }

    if (Date.parse(approval.expiresAt) <= this.now().getTime()) {
      await this.store.approvals.deny(approval.id, "expired");
      return {
        ok: false,
        status: "expired",
        error: "Approval request has expired",
      };
    }

    if (input.decision === "deny") {
      const denied = await this.store.approvals.deny(approval.id, "denied");
      await this.audit({ action: "approval.deny", outcome: denied ? "ok" : "fail", target: approval.id, detail: { level: approval.level } });
      return {
        ok: Boolean(denied),
        status: denied?.status ?? "denied",
      };
    }

    if (approval.level === "full") {
      const passcodeOk = await this.verifyPasscode(input.passcode ?? "");
      const secondFactorOk = passcodeOk
        ? input.useFallbackEmailCode
          ? await this.verifyEmailFallbackCode(input.secondFactorCode ?? "")
          : await this.verifyTotp(input.secondFactorCode ?? "")
        : false;

      if (!passcodeOk || !secondFactorOk) {
        const updated = await this.store.approvals.incrementFailedAttempts(
          approval.id,
          this.maxAttempts
        );
        await this.audit({ action: "approval.approve", outcome: "fail", target: approval.id, detail: { level: approval.level, status: updated?.status ?? approval.status } });
        return {
          ok: false,
          status: updated?.status ?? approval.status,
          error: "Invalid passcode or second factor",
        };
      }
    }

    const approved = await this.store.approvals.approve(approval.id);
    await this.audit({ action: "approval.approve", outcome: approved ? "ok" : "fail", target: approval.id, detail: { level: approval.level } });
    if (!approved) {
      const current = await this.store.approvals.get(approval.id);
      return {
        ok: false,
        status: current?.status ?? approval.status,
        error: "Approval could not be completed",
      };
    }

    return {
      ok: true,
      status: approved.status,
    };
  }

  async consumeApprovalForExecution(
    approvalId: string
  ): Promise<ApprovalRecord | null> {
    return this.store.approvals.consumeApproved(approvalId);
  }

  async verifyApprovalPageToken(rawToken: string): Promise<ApprovalRecord | null> {
    if (!rawToken) {
      return null;
    }
    return this.store.approvals.getByTokenHash(hashToken(rawToken));
  }
}
