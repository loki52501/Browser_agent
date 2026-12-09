import { internalHostReason } from "./internalHost";
import type {
  ApprovalLevel,
  GateDecisionRecord,
  GateFacts,
  GateRule,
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

const HELPER_SEND_PATTERN =
  /\b(send(\s+(message|email|reply|inquiry|feedback|request))?|submit(\s+(review|form|comment|feedback|application|inquiry|request|ticket))?|post\s+(comment|review|reply|message)|publish|sign\s*up|subscribe|register|create\s+account)\b/i;

const HELPER_DESTRUCTIVE_PATTERN = /\b(delete|remove|cancel)\b/i;

const STANDALONE_CONFIRM_PATTERN = /^\s*confirm\s*$/i;

const RISKY_URL_PATTERN =
  /\/(checkout|pay(ment)?|billing|order|account|security|password|delete|settings\/security)\b/i;

/** Amount-line labels, strongest first: the amount the click will actually charge wins. */
const TOTAL_LINE_LABEL_TIERS: readonly RegExp[] = [
  /\b(grand\s+total|order\s+total|total\s+due|amount\s+due|total\s+to\s+pay)\b/i,
  /\btotal\b/i,
  /\b(subtotal|price|amount)\b/i,
];

const CURRENCY_AMOUNT_PATTERN =
  /(?:[$₹€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b(?:USD|INR|EUR|GBP|CAD|AUD)\s+\d[\d,]*(?:\.\d{1,2})?)/i;

/** Labels that commit something (money, a message, an account change): never relaxed by element kind alone. */
function isCommittingLabel(label: string): boolean {
  return (
    FULL_LABEL_PATTERN.test(label) ||
    STANDALONE_CONFIRM_PATTERN.test(label) ||
    ONE_TAP_LABEL_PATTERN.test(label) ||
    HELPER_SEND_PATTERN.test(label) ||
    HELPER_DESTRUCTIVE_PATTERN.test(label)
  );
}

/**
 * A plain "buy" ("Buy tickets", "BUY TICKETS for 4:45 PM") usually only starts
 * a purchase flow. One-click wording or a price on the label is a purchase.
 */
const PLAIN_BUY_PATTERN = /\bbuy\b/i;
const ONE_CLICK_BUY_PATTERN =
  /\bbuy\s+(it\s+)?now\b|\b(1|one)[-\s]?click\b|\binstant(ly)?\b/i;

/** True when "buy" is the label's only committing word and it reads as starting the flow. */
function isPlainBuyLabel(label: string): boolean {
  if (!PLAIN_BUY_PATTERN.test(label)) return false;
  if (ONE_CLICK_BUY_PATTERN.test(label) || CURRENCY_AMOUNT_PATTERN.test(label)) return false;
  return !isCommittingLabel(label.replace(/\bbuy\b/gi, " "));
}

function realHref(href: string | null): boolean {
  if (!href) return false;
  const h = href.trim();
  return h !== "" && !h.startsWith("#") && !/^javascript:/i.test(h);
}

/** True when the label or page is one where the label itself is worth a facts probe. Not exhaustive: the ad rule can change any click, so the runner probes every click. */
export function labelNeedsFacts(
  step: Step,
  signature: PageSignature,
  url: string
): boolean {
  if (step.action !== "click") return false;
  const label = step.name.trim();
  return (
    FULL_LABEL_PATTERN.test(label) ||
    ONE_TAP_LABEL_PATTERN.test(label) ||
    AMBIGUOUS_COMMIT_PATTERN.test(label) ||
    STANDALONE_CONFIRM_PATTERN.test(label) ||
    HELPER_SEND_PATTERN.test(label) ||
    HELPER_DESTRUCTIVE_PATTERN.test(label) ||
    RISKY_URL_PATTERN.test(url) ||
    RISKY_URL_PATTERN.test(signature.url) ||
    signature.pageType === "checkout"
  );
}

/** A checkout, pay-phase or risky-address page: where a plain "buy" no longer just starts the flow. */
function isCheckoutish(signature: PageSignature, url: string): boolean {
  return (
    signature.pageType === "checkout" ||
    signature.phase === "pay" ||
    RISKY_URL_PATTERN.test(url) ||
    RISKY_URL_PATTERN.test(signature.url)
  );
}

/** The decision record for a step with (possibly empty) gate facts. */
function recordFromFacts(
  facts: GateFacts | undefined,
  rule: GateRule
): GateDecisionRecord {
  const target = facts?.target ?? null;
  const probes = facts?.probes;
  return {
    session: facts?.session ?? "lead",
    elementKind: target?.kind ?? "unknown",
    href: target?.href ?? null,
    formMethod: target?.formMethod ?? null,
    region: target?.region ?? null,
    moneyInPlay: facts?.page?.moneyInPlay ?? null,
    moneySignals: facts?.page?.moneySignals ?? [],
    rule,
    ...(target ? { matchedName: target.matchedName } : {}),
    ...(probes
      ? {
          targetProbe: probes.target,
          pageProbe: probes.page,
          probeMs: probes.ms,
          ...(probes.targetReason ? { targetProbeReason: probes.targetReason } : {}),
          ...(probes.pageReason ? { pageProbeReason: probes.pageReason } : {}),
        }
      : {}),
  };
}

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

  return extractAmountFromText(sources.join("\n"));
}

/**
 * Extracts a monetary amount from plain text, preferring a line labeled as an
 * order/grand total over any other amount.
 */
export function extractAmountFromText(text: string): string | null {
  const lines = text.split(/\r?\n/);

  for (const tier of TOTAL_LINE_LABEL_TIERS) {
    for (const line of lines) {
      if (!tier.test(line)) continue;
      const match = line.match(CURRENCY_AMOUNT_PATTERN);
      if (match) {
        return match[0].trim();
      }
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
    url: string,
    facts?: GateFacts
  ): StepClassification {
    if (step.action === "click_at") {
      return this.classifyPointClick(step, signature, url, facts);
    }
    if (step.action !== "click") {
      return {
        needsApproval: false,
        level: null,
        reason: "Non-gated step",
      };
    }
    if (!facts) {
      return {
        ...this.classifyByWordList(step.name, signature, url),
        record: {
          session: "lead",
          elementKind: "unknown",
          href: null,
          formMethod: null,
          region: null,
          moneyInPlay: null,
          moneySignals: [],
          rule: "legacy",
        },
      };
    }

    const label = step.name.trim();
    const target = facts.target;
    const decide = (
      rule: GateRule,
      base: StepClassification
    ): StepClassification => ({
      ...base,
      record: recordFromFacts(facts, rule),
    });
    const none = (reason: string): StepClassification => ({
      needsApproval: false,
      level: null,
      reason,
    });
    const gated = (level: ApprovalLevel, reason: string): StepClassification => ({
      needsApproval: true,
      level,
      reason,
    });

    if (target?.region === "ad") {
      return decide("ad-refused", {
        ...none("Clicking inside an ad is not allowed"),
        refused: true,
      });
    }

    const known =
      target !== null &&
      target.matchedName &&
      target.kind !== "unknown" &&
      target.kind !== "frame";
    const isLink = known && target.kind === "link" && realHref(target.href);
    // A GET form opens a page, but a committing label on one still goes through
    // the word list: script may intercept the submit.
    const isGetForm =
      known && target.kind === "get_submit" && !isCommittingLabel(label);
    const opensPage = isLink || isGetForm;

    if (facts.page?.moneyInPlay) {
      // With money in play, only a plainly non-committing label may skip approval.
      const commitsOrder =
        FULL_LABEL_PATTERN.test(label) || STANDALONE_CONFIRM_PATTERN.test(label);
      if (
        known &&
        (target.kind === "toggle" || target.kind === "option") &&
        !commitsOrder
      ) {
        return decide(
          "non-committing-control",
          none(`"${label}" only changes the view, not the order`)
        );
      }
      if (isLink && !commitsOrder && !AMBIGUOUS_COMMIT_PATTERN.test(label)) {
        return decide(
          "link-opens-page",
          none(`"${label}" opens another page`)
        );
      }
      return decide(
        "money-in-play",
        gated("full", `Money is in play on this page; "${label}" needs full approval`)
      );
    }

    // Unknown target or failed page probe: relax nothing, use today's rules.
    if (!known || facts.page === null) {
      return decide(
        "lead-word-list",
        this.classifyByWordList(label, signature, url)
      );
    }

    if (opensPage) {
      return decide(
        isLink ? "link-opens-page" : "get-form-opens-page",
        none(`"${label}" opens another page`)
      );
    }

    if (facts.session === "helper") {
      if (HELPER_SEND_PATTERN.test(label)) {
        return decide(
          "helper-send",
          gated("one_tap", `Helper send action "${label}" needs one-tap approval`)
        );
      }
      if (HELPER_DESTRUCTIVE_PATTERN.test(label)) {
        return decide(
          "helper-destructive",
          gated("full", `Helper destructive action "${label}" needs full approval`)
        );
      }
      return decide(
        "helper-moves-through-site",
        none(`"${label}" moves through the site`)
      );
    }

    const leadSignature = {
      ...signature,
      tags: signature.tags.filter((t) => t !== "payment_fields"),
    };
    // Owner rule: a plain "Buy tickets" on a page with no money in play only
    // opens showtimes or a seat map. The real purchase page has card fields, a
    // saved card or a checkout address, and still needs approval.
    if (!isCheckoutish(signature, url) && isPlainBuyLabel(label)) {
      return decide(
        "buy-starts-flow",
        none(`"${label}" starts the ticket flow; no money is in play on this page`)
      );
    }
    return decide(
      "lead-word-list",
      this.classifyByWordList(label, leadSignature, url)
    );
  }

  /**
   * Spec §5.3: a point click is judged by what lies under the point and the
   * page facts; without facts it asks for full approval, never "Non-gated".
   */
  private classifyPointClick(
    step: Extract<Step, { action: "click_at" }>,
    signature: PageSignature,
    url: string,
    facts?: GateFacts
  ): StepClassification {
    const point = { x: step.x, y: step.y, describe: step.describe };
    const target = facts?.target ?? null;
    const annotate = (
      res: StepClassification,
      rule: GateRule
    ): StepClassification => ({
      ...res,
      record: {
        ...(res.record ?? recordFromFacts(facts, rule)),
        rule,
        ...(target
          ? { matchedName: target.matchedName, label: target.label ?? "" }
          : {}),
        point,
      },
    });
    const none = (reason: string): StepClassification => ({
      needsApproval: false,
      level: null,
      reason,
    });
    const full = (reason: string): StepClassification => ({
      needsApproval: true,
      level: "full",
      reason,
    });

    const probeFailed =
      facts?.probes !== undefined &&
      facts.probes.target !== "ok" &&
      facts.probes.target !== "skipped";
    if (!facts || !target || probeFailed) {
      return annotate(
        full("Nothing is known about what lies under the point; full approval needed"),
        "point-no-facts"
      );
    }
    if (target.region === "ad") {
      return annotate(
        { ...none("Clicking inside an ad is not allowed"), refused: true },
        "ad-refused"
      );
    }

    const checkoutish = isCheckoutish(signature, url);
    const describe = step.describe.trim();
    // The model's own description of the point can only raise the level.
    const describeLevel = (): StepClassification | null => {
      if (!checkoutish && isPlainBuyLabel(describe)) return null;
      const words =
        facts.page !== null
          ? { ...signature, tags: signature.tags.filter((t) => t !== "payment_fields") }
          : signature;
      const res = this.classifyByWordList(describe, words, url);
      return res.level === null
        ? null
        : { ...res, reason: `Point described as "${describe}": ${res.reason}` };
    };

    const label = (target.label ?? "").trim();
    const readable =
      target.kind !== "frame" && target.kind !== "unknown" && label !== "";
    if (readable) {
      // Whatever is under the point is what gets clicked: judge it by its own label.
      const asClick: Step = {
        action: "click",
        role: target.kind === "link" ? "link" : "button",
        name: label,
      };
      const res = this.classifyStep(asClick, signature, url, {
        ...facts,
        target: { ...target, matchedName: true },
      });
      const rule = res.record?.rule ?? "lead-word-list";
      const raised = describeLevel();
      if (raised && levelRank(raised.level) > levelRank(res.level)) {
        return annotate({ ...res, ...raised, record: res.record }, "point-describe-word-list");
      }
      return annotate(res, rule);
    }

    if (facts.page === null) {
      return annotate(
        full("The page could not be checked for money; a point click on an unreadable spot needs full approval"),
        "point-unreadable-no-page-facts"
      );
    }
    if (facts.page.moneyInPlay) {
      return annotate(
        full("Money is in play on this page; a point click on an unreadable spot needs full approval"),
        "money-in-play"
      );
    }
    if (checkoutish) {
      return annotate(
        full("A point click on an unreadable spot of a checkout page needs full approval"),
        "point-on-checkout"
      );
    }
    const raised = describeLevel();
    if (raised) return annotate(raised, "point-describe-word-list");
    return annotate(
      none(`Point click on "${describe}": nothing readable there and no money in play`),
      "point-unreadable-no-money"
    );
  }

  private classifyByWordList(
    rawLabel: string,
    signature: PageSignature,
    url: string
  ): StepClassification {
    const label = rawLabel.trim();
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

    const internal = this.allowedOrigins.has(parsed.origin) ? null : internalHostReason(parsed);
    if (internal) {
      return { allowed: false, origin: parsed.origin, reason: `Navigation to ${parsed.origin} blocked: ${internal}` };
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

  buildApprovalSummary(
    step: Step,
    snapshot: Snapshot,
    facts?: GateFacts
  ): string {
    const host = safeHostname(snapshot.url);
    if (step.action === "click_at") {
      const there = facts?.target?.label?.trim() || step.describe;
      const amount = facts
        ? facts.target?.containerText
          ? extractAmountFromText(facts.target.containerText)
          : null
        : extractReadableAmount(snapshot);
      const suffix = amount
        ? ` for ${amount}`
        : facts
          ? " (amount not shown)"
          : "";
      return `About to click "${there}" at (${step.x}, ${step.y}) on ${host}${suffix}`;
    }
    const label =
      "name" in step
        ? step.name
        : step.action === "navigate"
          ? step.url
          : step.action;
    if (facts) {
      const formAmount = facts.target?.containerText
        ? extractAmountFromText(facts.target.containerText)
        : null;
      return formAmount
        ? `About to "${label}" on ${host} for ${formAmount}`
        : `About to "${label}" on ${host} (amount not shown)`;
    }
    const amount = extractReadableAmount(snapshot);

    if (amount) {
      return `About to "${label}" on ${host} for ${amount}`;
    }
    return `About to "${label}" on ${host}`;
  }
}
