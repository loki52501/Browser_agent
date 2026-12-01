import crypto from "node:crypto";
import type { HandoffOutcome, Snapshot } from "./types";

export interface PendingHandoff {
  handoffId: string;
  taskId: string;
  reason: string;
  url: string;
  token: string;
}

interface ActiveHandoff extends PendingHandoff {
  resolve: (outcome: HandoffOutcome) => void;
  timer: ReturnType<typeof setTimeout>;
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export class Handoffs {
  private active: ActiveHandoff | null = null;

  constructor(private readonly timeoutMs: number) {}

  request(
    taskId: string,
    reason: string,
    url: string,
  ): { handoffId: string; token: string; outcome: Promise<HandoffOutcome> } {
    const handoffId = crypto.randomUUID();
    const token = crypto.randomBytes(20).toString("hex");
    let resolveFn!: (outcome: HandoffOutcome) => void;
    const outcome = new Promise<HandoffOutcome>((resolve) => {
      resolveFn = resolve;
    });

    const timer = setTimeout(() => {
      if (this.active && this.active.handoffId === handoffId) {
        this.active = null;
        resolveFn("timeout");
      }
    }, this.timeoutMs);

    this.active = { handoffId, taskId, reason, url, token, resolve: resolveFn, timer };
    return { handoffId, token, outcome };
  }

  resolve(handoffId: string, outcome: "resumed" | "cancelled"): boolean {
    if (!this.active || this.active.handoffId !== handoffId) {
      return false;
    }
    const current = this.active;
    this.active = null;
    clearTimeout(current.timer);
    current.resolve(outcome);
    return true;
  }

  resolveByToken(token: string | undefined, outcome: "resumed" | "cancelled"): boolean {
    const verified = this.verifyToken(token);
    if (!verified) return false;
    return this.resolve(verified.handoffId, outcome);
  }

  verifyToken(token: string | undefined): Omit<PendingHandoff, "token"> | null {
    if (!this.active || !token) return null;
    if (!tokensEqual(this.active.token, token)) return null;
    const { handoffId, taskId, reason, url } = this.active;
    return { handoffId, taskId, reason, url };
  }

  pending(): PendingHandoff | null {
    if (!this.active) return null;
    const { handoffId, taskId, reason, url, token } = this.active;
    return { handoffId, taskId, reason, url, token };
  }
}

const CAPTCHA_URL_RE = /validatecaptcha|captcha|challenge|turnstile|arkose/i;
const CAPTCHA_TEXT_RE =
  /enter the characters you see|type the characters you see|verify you are human|are you a robot|robot check|confirm you('re| are) human|press & hold|solving this puzzle|cloudflare turnstile|recaptcha|hcaptcha/i;

const MFA_URL_RE = /\/ap\/mfa|\/ap\/cvf|\/mfa|\/2fa|\/otp|two-factor|verify-code/i;
const MFA_TEXT_RE =
  /two-step verification|two-factor authentication|one-time password|enter verification code|enter the code we sent|authenticator app|approve the notification|security code/i;

const LOGIN_URL_RE = /\/ap\/signin|\/signin|\/sign-in|\/login|\/log-in|accounts\.google\.com\/v3\/signin/i;
const PASSWORD_FIELD_RE = /\b(password|passcode|pin)\b/i;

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
      (el.role === "textbox" || el.role === "password") && PASSWORD_FIELD_RE.test(el.name),
  );
  if (LOGIN_URL_RE.test(snapshot.url) || hasPasswordField) {
    return `Sign in with your email and password on ${host}`;
  }

  return null;
}
