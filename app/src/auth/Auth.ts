import type {
  ApprovalLevel,
  ApprovalRecord,
  ApprovalStatus,
  GateDecisionRecord,
  Step,
} from "../model/types";

/** Result returned when provisioning TOTP second-factor authentication. */
export interface TotpSetupResult {
  secretBase32: string;
  otpauthUrl: string;
}

/** Result of sending a single-use email fallback verification code. */
export interface SendEmailFallbackResult {
  sent: boolean;
  maskedRecipient?: string;
  error?: string;
}

/** Input for creating a persisted single-use approval request. */
export interface CreateApprovalRequestInput {
  taskId: string;
  toolCallId?: string | null;
  level: ApprovalLevel;
  step: Step;
  site: string;
  summary: string;
  ttlSeconds?: number;
  facts?: GateDecisionRecord | null;
}

/** Result of creating an approval request, including the raw one-time page token. */
export interface CreateApprovalRequestResult {
  approval: ApprovalRecord;
  rawToken: string;
}

/** Owner submission from the approval web page or one-tap channel callback. */
export interface SubmitApprovalDecisionInput {
  approvalId: string;
  rawToken?: string;
  decision: "approve" | "deny";
  passcode?: string;
  secondFactorCode?: string;
  useFallbackEmailCode?: boolean;
}

/** Result of validating and recording an approval decision. */
export interface SubmitApprovalDecisionResult {
  ok: boolean;
  status: ApprovalStatus;
  error?: string;
}

/** Passcode, TOTP/email second-factor, and single-use approval service. */
export interface AuthService {
  setPasscode(passcode: string): Promise<void>;
  verifyPasscode(passcode: string): Promise<boolean>;
  setupTotp(accountLabel?: string, issuer?: string): Promise<TotpSetupResult>;
  verifyTotp(code: string): Promise<boolean>;
  sendEmailFallbackCode(approvalId: string): Promise<SendEmailFallbackResult>;
  verifyEmailFallbackCode(code: string): Promise<boolean>;
  looksLikePasscode(text: string): boolean;
  createApprovalRequest(
    input: CreateApprovalRequestInput
  ): Promise<CreateApprovalRequestResult>;
  submitApprovalDecision(
    input: SubmitApprovalDecisionInput
  ): Promise<SubmitApprovalDecisionResult>;
  consumeApprovalForExecution(
    approvalId: string
  ): Promise<ApprovalRecord | null>;
  verifyApprovalPageToken(rawToken: string): Promise<ApprovalRecord | null>;
}
