import { createHash, randomUUID } from "node:crypto";
import type {
  AuthService,
  CreateApprovalRequestInput,
  CreateApprovalRequestResult,
  SendEmailFallbackResult,
  SubmitApprovalDecisionInput,
  SubmitApprovalDecisionResult,
  TotpSetupResult,
} from "../../src/auth/Auth";
import type { Store } from "../../src/model/store/Store";
import type { ApprovalRecord } from "../../src/model/types";
import { FakeStore } from "./store";

/** Configuration options for `FakeAuth`. */
export interface FakeAuthOptions {
  store?: Store;
  initialPasscode?: string | null;
  initialTotpCode?: string;
  initialFallbackCode?: string;
  emailConfigured?: boolean;
  maskedRecipient?: string;
  maxAttempts?: number;
}

function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

/**
 * In-memory `AuthService` implementation for runner and channel tests.
 * Uses `FakeStore` (or a caller-provided `Store`) so approval persistence stays consistent.
 */
export class FakeAuth implements AuthService {
  public readonly sentFallbackCodes: Array<{ approvalId: string; code: string }> = [];

  private readonly store: Store;
  private passcode: string | null;
  private totpSecret: string | null = null;
  private readonly validTotpCode: string;
  private fallbackCode: string | null = null;
  private readonly defaultFallbackCode: string;
  private readonly emailConfigured: boolean;
  private readonly maskedRecipient: string;
  private readonly maxAttempts: number;

  constructor(options: FakeAuthOptions = {}) {
    this.store = options.store ?? new FakeStore();
    this.passcode = options.initialPasscode ?? null;
    this.validTotpCode = options.initialTotpCode ?? "654321";
    this.defaultFallbackCode = options.initialFallbackCode ?? "999888";
    this.emailConfigured = options.emailConfigured ?? true;
    this.maskedRecipient = options.maskedRecipient ?? "o***@example.com";
    this.maxAttempts = options.maxAttempts ?? 5;
  }

  async setPasscode(passcode: string): Promise<void> {
    this.passcode = passcode;
  }

  async verifyPasscode(passcode: string): Promise<boolean> {
    return this.passcode !== null && passcode === this.passcode;
  }

  async setupTotp(
    accountLabel = "owner",
    issuer = "AgentBrowser"
  ): Promise<TotpSetupResult> {
    this.totpSecret = "JBSWY3DPEHPK3PXP";
    return {
      secretBase32: this.totpSecret,
      otpauthUrl: `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}?secret=${this.totpSecret}&issuer=${encodeURIComponent(issuer)}`,
    };
  }

  async verifyTotp(code: string): Promise<boolean> {
    return code === this.validTotpCode;
  }

  async sendEmailFallbackCode(approvalId: string): Promise<SendEmailFallbackResult> {
    if (!this.emailConfigured) {
      return { sent: false, error: "Mail adapter not configured" };
    }
    this.fallbackCode = this.defaultFallbackCode;
    this.sentFallbackCodes.push({ approvalId, code: this.fallbackCode });
    return { sent: true, maskedRecipient: this.maskedRecipient };
  }

  async verifyEmailFallbackCode(code: string): Promise<boolean> {
    if (this.fallbackCode === null || code !== this.fallbackCode) {
      return false;
    }
    this.fallbackCode = null;
    return true;
  }

  looksLikePasscode(text: string): boolean {
    const trimmed = text.trim();
    if (this.passcode !== null && trimmed === this.passcode) {
      return true;
    }
    return /^\d{4,8}$/.test(trimmed);
  }

  async createApprovalRequest(
    input: CreateApprovalRequestInput
  ): Promise<CreateApprovalRequestResult> {
    const rawToken = randomUUID();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 300) * 1000);
    const approval = await this.store.approvals.create({
      taskId: input.taskId,
      toolCallId: input.toolCallId,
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
      return { ok: false, status: "denied", error: "Approval not found" };
    }

    if (
      input.rawToken !== undefined &&
      hashToken(input.rawToken) !== approval.tokenHash
    ) {
      return { ok: false, status: approval.status, error: "Invalid approval token" };
    }

    if (approval.status !== "pending") {
      return {
        ok: false,
        status: approval.status,
        error: `Approval is already ${approval.status}`,
      };
    }

    if (Date.parse(approval.expiresAt) <= Date.now()) {
      await this.store.approvals.deny(approval.id, "expired");
      return { ok: false, status: "expired", error: "Approval expired" };
    }

    if (input.decision === "deny") {
      const denied = await this.store.approvals.deny(approval.id, "denied");
      return { ok: true, status: denied?.status ?? "denied" };
    }

    if (approval.level === "full") {
      const passcodeOk = await this.verifyPasscode(input.passcode ?? "");
      const secondFactorOk = input.useFallbackEmailCode
        ? await this.verifyEmailFallbackCode(input.secondFactorCode ?? "")
        : await this.verifyTotp(input.secondFactorCode ?? "");

      if (!passcodeOk || !secondFactorOk) {
        const updated = await this.store.approvals.incrementFailedAttempts(
          approval.id,
          this.maxAttempts
        );
        return {
          ok: false,
          status: updated?.status ?? approval.status,
          error: "Invalid passcode or second factor",
        };
      }
    }

    const approved = await this.store.approvals.approve(approval.id);
    return { ok: true, status: approved?.status ?? "approved" };
  }

  async consumeApprovalForExecution(
    approvalId: string
  ): Promise<ApprovalRecord | null> {
    return this.store.approvals.consumeApproved(approvalId);
  }

  async verifyApprovalPageToken(rawToken: string): Promise<ApprovalRecord | null> {
    return this.store.approvals.getByTokenHash(hashToken(rawToken));
  }
}
