import type {
  ApprovalLevel,
  PageSignature,
  Snapshot,
  Step,
} from "../model/types";
import type { Gate, OriginCheckResult, StepClassification } from "./Runner";

/** Configuration options for `DeterministicGate`. */
export interface DeterministicGateOptions {
  shopUrl?: string;
  allowedOrigins?: string[];
}

const FULL_LABEL_PATTERN =
  /\b(pay(\s+now)?|place\s+(your\s+|an\s+)?order|buy(\s+now)?|confirm\s+(order|payment|purchase)|complete\s+(purchase|order|checkout|payment)|submit\s+order|checkout\s+now|make\s+payment|authorize\s+payment|charge\s+card|donate|delete(\s+(account|profile|item|my))?|remove\s+account|close\s+account|deactivate\s+account|cancel\s+subscription|erase|change\s+password|reset\s+password|update\s+password|change\s+email|update\s+email|enable\s+2fa|disable\s+2fa|two-factor|security\s+settings|revoke\s+access|transfer\s+ownership)\b/i;

const ONE_TAP_LABEL_PATTERN =
  /\b(send(\s+(message|email|reply|inquiry|feedback|request))?|submit(\s+(review|form|comment|feedback|application|inquiry|request|ticket))?|post\s+(comment|review|reply|message)|publish)\b/i;

const AMBIGUOUS_COMMIT_PATTERN =
  /\b(submit|continue|confirm|proceed|complete|finish|place|send|save|update|apply)\b/i;

const STANDALONE_CONFIRM_PATTERN = /^\s*confirm\s*$/i;

const RISKY_URL_PATTERN =
  /\/(checkout|pay(ment)?|billing|order|account|security|password|delete|settings\/security)\b/i;

const TOTAL_LINE_LABEL_PATTERN =
  /\b(grand\s+total|order\s+total|total\s+due|amount\s+due|total|subtotal|price|amount)\b/i;

const CURRENCY_AMOUNT_PATTERN =
  /(?:[$₹€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b(?:USD|INR|EUR|GBP|CAD|AUD)\s+\d[\d,]*(?:\.\d{1,2})?)/i;

function safeOrigin(urlStr: string | undefined): string | null {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function safeHostname(urlStr: string): string {
  try {
    return new URL(urlStr).host || "unknown site";
  } catch {
    return "unknown site";
  }
}

function levelRank(level: ApprovalLevel | null): number {
  if (level === "full") return 2;
  if (level === "one_tap") return 1;
  return 0;
}

function maxLevel(
  a: ApprovalLevel | null,
  b: ApprovalLevel | null
): ApprovalLevel | null {
  return levelRank(a) >= levelRank(b) ? a : b;
}

/**
 * Extracts a readable monetary amount from a page snapshot, prioritizing lines
 * labeled as an order/grand total over arbitrary amounts on the page.
 */
export function extractReadableAmount(snapshot: Snapshot): string | null {
  const sources: string[] = [];
  if (snapshot.pageText) {
    sources.push(snapshot.pageText);
  }
  if (snapshot.title) {
    sources.push(snapshot.title);
  }
  if (snapshot.elements.length > 0) {
    sources.push(snapshot.elements.map((el) => el.name).join("\n"));
  }

  const lines = sources.flatMap((text) => text.split(/\r?\n/));

  for (const line of lines) {
    if (!TOTAL_LINE_LABEL_PATTERN.test(line)) continue;
    const match = line.match(CURRENCY_AMOUNT_PATTERN);
    if (match) {
      return match[0].trim();
    }
  }

  for (const line of lines) {
    const match = line.match(CURRENCY_AMOUNT_PATTERN);
    if (match) {
      return match[0].trim();
    }
  }

  return null;
}

/**
 * Deterministic §9 safety gate classifying candidate browser steps, validating
 * navigation origins, and building code-only approval summaries.
 */
export class DeterministicGate implements Gate {
  private readonly defaultShopOrigin: string | null;
  private readonly allowedOrigins: Set<string>;

  constructor(options: DeterministicGateOptions = {}) {
    this.defaultShopOrigin = safeOrigin(options.shopUrl);
    this.allowedOrigins = new Set<string>();
    if (this.defaultShopOrigin) {
      this.allowedOrigins.add(this.defaultShopOrigin);
    }
    for (const originOrUrl of options.allowedOrigins ?? []) {
      const normalized = safeOrigin(originOrUrl);
      if (normalized) {
        this.allowedOrigins.add(normalized);
      }
    }
  }

  classifyStep(
    step: Step,
    signature: PageSignature,
    url: string
  ): StepClassification {
    if (step.action !== "click") {
      return {
        needsApproval: false,
        level: null,
        reason: "Non-gated step",
      };
    }

    const label = step.name.trim();
    let baseLevel: ApprovalLevel | null = null;
    let reason = "Non-gated step";

    if (FULL_LABEL_PATTERN.test(label)) {
      baseLevel = "full";
      reason = `Matched full-approval action label "${label}"`;
    } else if (STANDALONE_CONFIRM_PATTERN.test(label)) {
      baseLevel = "full";
      reason = `Unclassified commitment action "${label}" defaults to full approval`;
    } else if (ONE_TAP_LABEL_PATTERN.test(label)) {
      baseLevel = "one_tap";
      reason = `Matched one-tap action label "${label}"`;
    }

    const hasPaymentFields = signature.tags.includes("payment_fields");
    const isCheckout =
      signature.pageType === "checkout" || signature.phase === "pay";
    const isRiskyUrl =
      RISKY_URL_PATTERN.test(url) || RISKY_URL_PATTERN.test(signature.url);

    let upgradedLevel = baseLevel;

    if (hasPaymentFields || isCheckout || isRiskyUrl) {
      if (baseLevel !== null) {
        upgradedLevel = maxLevel(upgradedLevel, "full");
      } else if (AMBIGUOUS_COMMIT_PATTERN.test(label)) {
        upgradedLevel = maxLevel(upgradedLevel, "full");
        reason = `Upgraded action "${label}" to full approval on ${
          hasPaymentFields
            ? "payment_fields"
            : isCheckout
              ? signature.pageType
              : "risky URL"
        }`;
      }
    }

    if (upgradedLevel === "full" && baseLevel !== "full" && baseLevel !== null) {
      reason = `Monotonically upgraded "${label}" from ${baseLevel} to full approval`;
    }

    if (upgradedLevel === null) {
      return {
        needsApproval: false,
        level: null,
        reason,
      };
    }

    return {
      needsApproval: true,
      level: upgradedLevel,
      reason,
    };
  }

  checkOrigin(
    url: string,
    allowRealWeb: boolean,
    allowedOrigin?: string
  ): OriginCheckResult {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return {
        allowed: false,
        origin: null,
        reason: `Invalid URL "${url}"`,
      };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        allowed: false,
        origin: null,
        reason: `Blocked unsupported URL protocol "${parsed.protocol}"`,
      };
    }

    if (!parsed.hostname) {
      return {
        allowed: false,
        origin: null,
        reason: `URL missing hostname "${url}"`,
      };
    }

    if (!allowRealWeb) {
      if (allowedOrigin !== undefined) {
        const expected = safeOrigin(allowedOrigin);
        if (!expected || parsed.origin !== expected) {
          return {
            allowed: false,
            origin: parsed.origin,
            reason: `Navigation to ${parsed.origin} blocked (allowed: ${expected ?? "none"})`,
          };
        }
      } else if (
        this.allowedOrigins.size === 0 ||
        !this.allowedOrigins.has(parsed.origin)
      ) {
        return {
          allowed: false,
          origin: parsed.origin,
          reason: `Navigation to ${parsed.origin} blocked because allowRealWeb is false`,
        };
      }
    }

    return {
      allowed: true,
      origin: parsed.origin,
    };
  }

  buildApprovalSummary(step: Step, snapshot: Snapshot): string {
    const host = safeHostname(snapshot.url);
    const label =
      "name" in step
        ? step.name
        : step.action === "navigate"
          ? step.url
          : step.action;
    const amount = extractReadableAmount(snapshot);

    if (amount) {
      return `About to "${label}" on ${host} for ${amount}`;
    }
    return `About to "${label}" on ${host}`;
  }
}
