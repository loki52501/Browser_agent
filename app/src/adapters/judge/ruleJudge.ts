import type {
  JudgeAdapter,
  JudgeStepOutcomeInput,
} from "./Judge";
import type { PageType, Snapshot, Step } from "../../model/types";

const ERROR_URL_RE =
  /(?:^|\/)(?:404|500|502|503|error|not-found|unavailable)(?:\/|$|\.)/i;
const ERROR_TITLE_RE =
  /\b(?:404|500|502|503|page\s+not\s+found|not\s+found|something\s+went\s+wrong|access\s+denied|service\s+unavailable|error\s+occurred|application\s+error|unexpected\s+error)\b/i;
const ERROR_TEXT_RE =
  /\b(?:404\s+not\s+found|page\s+(?:not\s+found|doesn't\s+exist|could\s+not\s+be\s+found)|500\s+internal\s+server\s+error|service\s+temporarily\s+unavailable|this\s+page\s+isn'?t\s+available)\b/i;

const LOGIN_URL_RE =
  /\/(?:ap\/signin|ap\/mfa|ap\/cvf|signin|sign-in|login|log-in|auth\/login|oauth|sso|mfa|2fa|otp|verify-code)\b/i;
const LOGIN_TITLE_RE =
  /\b(?:sign\s+in|log\s+in|login|authenticate|two-factor|two-step\s+verification|verification\s+code|enter\s+otp)\b/i;
const PASSWORD_FIELD_RE = /\b(?:password|passcode|pin)\b/i;
const OTP_FIELD_RE =
  /\b(?:otp|one[- ]time\s*(?:code|password|passcode)|verification\s*code|security\s*code|2fa\s*code|authenticator\s*code)\b/i;

const CHECKOUT_URL_RE =
  /\/(?:checkout|place-order|order-review|payment|billing|one-page-checkout)\b/i;
const CHECKOUT_TITLE_RE =
  /\b(?:checkout|payment|place\s+your\s+order|order\s+summary|billing\s*(?:&|and)?\s*shipping|complete\s+(?:your\s+)?(?:order|purchase))\b/i;
const PAYMENT_FIELD_RE =
  /\b(?:card\s*number|credit\s*card|debit\s*card|cvv|cvc|security\s*code|expir(?:ation|y)\s*(?:date|month|year)?|cardholder\s*name|name\s*on\s*card)\b/i;
const REDACTED_PAYMENT_RE = /card|cvv|cvc|expir|cc-|payment|iban|routing/i;
const CHECKOUT_CTA_RE =
  /\b(?:place\s+(?:your\s+|an\s+)?order|pay\s+now|complete\s+(?:purchase|order|payment)|submit\s+(?:order|payment)|confirm\s+and\s+pay|authorize\s+payment)\b/i;

const CART_URL_RE = /\/(?:cart|basket|bag|trolley|shopping-bag)\b/i;
const CART_TITLE_RE =
  /\b(?:shopping\s+cart|your\s+cart|my\s+cart|shopping\s+bag|your\s+bag|your\s+basket|basket)\b/i;
const CART_CTA_RE = /\b(?:proceed\s+to\s+checkout|go\s+to\s+checkout|view\s+cart)\b/i;

const SEAT_MAP_URL_RE = /\/(?:seat|seats|seatmap|seat-map|seating)\b/i;
const SEAT_MAP_TITLE_RE =
  /\b(?:select\s+(?:your\s+)?seats?|seat\s*map|choose\s+(?:your\s+)?seats?|seating\s+chart)\b/i;
const SEAT_ELEMENT_RE =
  /\b(?:row\s+[a-z0-9]+|seat\s+[a-z0-9]+|[a-z]\d{1,2}\s*[-–:]?\s*(?:available|selected|occupied|taken|aisle|window))\b/i;

const RESULTS_URL_RE =
  /(?:\/search|\/results|\/browse|\/catalog|\/category|\/listings|[?&](?:q|query|search|keyword|k)=)/i;
const RESULTS_TITLE_RE =
  /\b(?:search\s+results|results\s+for|showing\s+results)\b/i;
const RESULTS_TEXT_RE =
  /\b(?:\d+\s+results(?:\s+for)?|showing\s+\d+(?:\s*[-–]\s*\d+)?\s+of\s+\d+|no\s+results\s+found|sort\s+by)\b/i;

const ITEM_URL_RE =
  /(?:\/item\/|\/product\/|\/products\/[^/]+|\/dp\/|\/p\/|\/gp\/product|\/listing\/|\/sku\/)/i;
const ITEM_CTA_RE = /\b(?:add\s+to\s+(?:cart|bag|basket)|buy\s+now)\b/i;

const FORM_URL_RE =
  /\/(?:contact|apply|application|survey|feedback|register|signup|sign-up|onboarding|profile|settings|inquiry|ticket)\b/i;
const FORM_TITLE_RE =
  /\b(?:contact\s+us|application|registration|sign\s+up|create\s+account|survey|feedback\s+form|request\s+(?:a\s+)?quote)\b/i;

const ARTICLE_URL_RE =
  /\/(?:article|articles|blog|news|post|posts|docs|guide|wiki|help|faq|story|read)\b/i;
const ARTICLE_TEXT_RE = /\b(?:\d+\s+min\s+read|published\s+on|table\s+of\s+contents)\b/i;

const EXPLICIT_PAY_STEP_RE =
  /\b(?:pay(?:\s+now)?|place\s+(?:your\s+|an\s+)?order|buy(?:\s+now)?|purchase|confirm\s+(?:and\s+pay|order|payment|purchase)|complete\s+(?:purchase|order|checkout|payment)|submit\s+(?:order|payment)|checkout\s+now|make\s+payment|authorize\s+payment|charge\s+card|send\s+money|transfer\s+funds|donate(?:\s+now)?)\b/i;
const NON_PAY_STEP_RE =
  /\b(?:proceed\s+to\s+checkout|go\s+to\s+checkout|continue\s+to\s+checkout|add\s+to\s+(?:cart|bag|basket)|view\s+cart|remove|cancel|back|edit|apply\s+(?:promo|coupon|discount))\b/i;
const CHECKOUT_COMMIT_STEP_RE = /\b(?:confirm|submit|complete|finish|order)\b/i;

const ERROR_BANNER_PHRASE_RE =
  /\b(?:payment\s+(?:declined|failed)|card\s+declined|transaction\s+failed|order\s+failed|invalid\s+(?:card|code|coupon|promo|email|password|input|cvv)|something\s+went\s+wrong|unable\s+to\s+(?:process|complete|submit|add|sign\s+in)|could\s+not\s+(?:process|complete|submit)|this\s+field\s+is\s+required|please\s+enter\s+a\s+valid|out\s+of\s+stock|session\s+expired|an\s+error\s+occurred|error\s*:)\b/gi;
const CAPTCHA_GATE_RE =
  /\b(?:recaptcha|hcaptcha|turnstile|captcha|verify\s+you\s+are\s+human|robot\s+check|enter\s+the\s+characters\s+you\s+see)\b/i;

const FORM_INPUT_ROLES = new Set([
  "textbox",
  "combobox",
  "checkbox",
  "radio",
  "spinbutton",
  "listbox",
  "select",
  "password",
]);

function extractUrlPathAndQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function hasPaymentFieldsOnPage(snapshot: Snapshot): boolean {
  if (
    snapshot.redactedFields?.some((field) => REDACTED_PAYMENT_RE.test(field))
  ) {
    return true;
  }
  return snapshot.elements.some((el) => PAYMENT_FIELD_RE.test(el.name));
}

function hasErrorAlertElement(snapshot: Snapshot): boolean {
  return snapshot.elements.some(
    (el) =>
      (el.role === "alert" || el.role === "status") &&
      /\b(?:error|failed|unable|wrong|declined|unavailable|denied|invalid)\b/i.test(
        el.name
      )
  );
}

function extractErrorMarkers(snapshot: Snapshot): Set<string> {
  const markers = new Set<string>();
  const combined = `${snapshot.title}\n${snapshot.pageText ?? ""}`;
  for (const match of combined.matchAll(ERROR_BANNER_PHRASE_RE)) {
    markers.add(match[0].toLowerCase().replace(/\s+/g, " ").trim());
  }
  for (const el of snapshot.elements) {
    if (
      (el.role === "alert" || el.role === "status") &&
      /\b(?:error|failed|unable|wrong|declined|unavailable|denied|invalid)\b/i.test(
        el.name
      )
    ) {
      markers.add(`alert:${el.name.toLowerCase().replace(/\s+/g, " ").trim()}`);
    }
  }
  return markers;
}

function serializeElements(snapshot: Snapshot): string {
  return snapshot.elements
    .map((el) => `${el.role}:${el.name.trim()}`)
    .join("|");
}

/**
 * Synchronous rule-based page classification used by `RuleJudge`.
 */
export function classifyPageTypeSync(snapshot: Snapshot): PageType {
  const pathAndQuery = extractUrlPathAndQuery(snapshot.url);
  const title = snapshot.title ?? "";
  const pageText = snapshot.pageText ?? "";
  const combined = `${title}\n${pageText}`;

  if (
    ERROR_URL_RE.test(pathAndQuery) ||
    ERROR_TITLE_RE.test(title) ||
    (ERROR_TEXT_RE.test(pageText) && snapshot.elements.length < 20)
  ) {
    return "error";
  }

  const hasPasswordInput = snapshot.elements.some(
    (el) =>
      (el.role === "textbox" || el.role === "password") &&
      PASSWORD_FIELD_RE.test(el.name)
  );
  const hasOtpInput = snapshot.elements.some(
    (el) =>
      (el.role === "textbox" || el.role === "spinbutton" || el.role === "password") &&
      OTP_FIELD_RE.test(el.name)
  );
  const hasPaymentFields = hasPaymentFieldsOnPage(snapshot);
  const hasCheckoutCta = snapshot.elements.some(
    (el) => el.role === "button" && CHECKOUT_CTA_RE.test(el.name)
  );

  if (
    CHECKOUT_URL_RE.test(pathAndQuery) ||
    CHECKOUT_TITLE_RE.test(title) ||
    hasPaymentFields ||
    (hasCheckoutCta && /\b(?:subtotal|total|shipping)\b/i.test(combined))
  ) {
    return "checkout";
  }

  if (
    LOGIN_URL_RE.test(pathAndQuery) ||
    LOGIN_TITLE_RE.test(title) ||
    hasPasswordInput ||
    hasOtpInput
  ) {
    return "login";
  }

  const hasCartCta = snapshot.elements.some(
    (el) =>
      (el.role === "button" || el.role === "link") && CART_CTA_RE.test(el.name)
  );
  if (
    CART_URL_RE.test(pathAndQuery) ||
    CART_TITLE_RE.test(title) ||
    (hasCartCta &&
      /\b(?:subtotal|quantity|remove)\b/i.test(combined) &&
      !snapshot.elements.some(
        (el) => el.role === "button" && /\badd\s+to\s+cart\b/i.test(el.name)
      ))
  ) {
    return "cart";
  }

  const seatMatches = snapshot.elements.filter((el) =>
    SEAT_ELEMENT_RE.test(el.name)
  ).length;
  if (
    SEAT_MAP_URL_RE.test(pathAndQuery) ||
    SEAT_MAP_TITLE_RE.test(title) ||
    seatMatches >= 2
  ) {
    return "seat_map";
  }

  const addToCartButtons = snapshot.elements.filter(
    (el) => el.role === "button" && ITEM_CTA_RE.test(el.name)
  ).length;
  if (
    RESULTS_URL_RE.test(pathAndQuery) ||
    RESULTS_TITLE_RE.test(title) ||
    RESULTS_TEXT_RE.test(pageText) ||
    addToCartButtons >= 2
  ) {
    return "results_list";
  }

  if (
    ITEM_URL_RE.test(pathAndQuery) ||
    (addToCartButtons === 1 &&
      (/\$\s?\d|\b(?:USD|EUR|GBP|INR)\s+\d/i.test(combined) ||
        /\b(?:in\s+stock|out\s+of\s+stock|description|specifications|reviews)\b/i.test(
          combined
        )))
  ) {
    return "item_page";
  }

  const inputCount = snapshot.elements.filter((el) =>
    FORM_INPUT_ROLES.has(el.role)
  ).length;
  const hasFormSubmit = snapshot.elements.some(
    (el) =>
      el.role === "button" &&
      /\b(?:submit|save|send|apply|register|create\s+account|continue|next)\b/i.test(
        el.name
      )
  );
  if (
    FORM_URL_RE.test(pathAndQuery) ||
    FORM_TITLE_RE.test(title) ||
    (inputCount >= 2 && hasFormSubmit)
  ) {
    return "form";
  }

  if (
    ARTICLE_URL_RE.test(pathAndQuery) ||
    ARTICLE_TEXT_RE.test(pageText) ||
    (pageText.trim().length >= 280 &&
      /[.!?]\s+/.test(pageText) &&
      inputCount <= 2)
  ) {
    return "article";
  }

  return "other";
}

/**
 * Deterministic rule-based `JudgeAdapter` serving as the default implementation
 * for the Jev slot (§10).
 */
export class RuleJudge implements JudgeAdapter {
  async classifyPageType(snapshot: Snapshot): Promise<PageType> {
    return classifyPageTypeSync(snapshot);
  }

  async doesStepPay(step: Step, snapshot: Snapshot): Promise<boolean> {
    if (step.action !== "click") {
      return false;
    }

    const label = step.name.trim();
    if (!label) {
      return false;
    }

    if (EXPLICIT_PAY_STEP_RE.test(label)) {
      return true;
    }

    if (NON_PAY_STEP_RE.test(label)) {
      return false;
    }

    const pageType = classifyPageTypeSync(snapshot);
    const onPaymentContext =
      pageType === "checkout" ||
      CHECKOUT_URL_RE.test(extractUrlPathAndQuery(snapshot.url)) ||
      hasPaymentFieldsOnPage(snapshot);

    if (onPaymentContext && CHECKOUT_COMMIT_STEP_RE.test(label)) {
      return true;
    }

    return false;
  }

  async didStepSucceed(
    input: JudgeStepOutcomeInput
  ): Promise<{ succeeded: boolean; reason: string }> {
    const { intent, before, after } = input;

    const beforeType = classifyPageTypeSync(before);
    const afterType = classifyPageTypeSync(after);

    if (afterType === "error" && beforeType !== "error") {
      return {
        succeeded: false,
        reason: `Navigated to an error page (${after.title || after.url})`,
      };
    }

    const beforeCombined = `${before.title}\n${before.pageText ?? ""}`;
    const afterCombined = `${after.title}\n${after.pageText ?? ""}`;

    if (CAPTCHA_GATE_RE.test(afterCombined) && !CAPTCHA_GATE_RE.test(beforeCombined)) {
      return {
        succeeded: false,
        reason: "Blocked by a CAPTCHA or bot verification check",
      };
    }

    const beforeErrors = extractErrorMarkers(before);
    const afterErrors = extractErrorMarkers(after);
    for (const marker of afterErrors) {
      if (!beforeErrors.has(marker)) {
        return {
          succeeded: false,
          reason: `New error indicator appeared after step: ${marker}`,
        };
      }
    }

    if (hasErrorAlertElement(after) && !hasErrorAlertElement(before)) {
      return {
        succeeded: false,
        reason: "New error alert appeared after step",
      };
    }

    if (before.url !== after.url) {
      return {
        succeeded: true,
        reason: `URL progressed from ${before.url} to ${after.url}`,
      };
    }

    if ((before.title ?? "") !== (after.title ?? "")) {
      return {
        succeeded: true,
        reason: `Page title progressed to "${after.title}"`,
      };
    }

    if ((before.pageText ?? "") !== (after.pageText ?? "")) {
      return {
        succeeded: true,
        reason: "Visible page text changed after step",
      };
    }

    if (serializeElements(before) !== serializeElements(after)) {
      return {
        succeeded: true,
        reason: "Page interactive elements updated after step",
      };
    }

    if (
      Boolean(before.hasSensitiveValue) !== Boolean(after.hasSensitiveValue) ||
      (before.redactedFields ?? []).join(",") !==
        (after.redactedFields ?? []).join(",")
    ) {
      return {
        succeeded: true,
        reason: "Form field state updated after step",
      };
    }

    if (/\b(?:wait|pause|look|inspect|read)\b/i.test(intent)) {
      return {
        succeeded: true,
        reason: "Passive observation step completed without errors",
      };
    }

    return {
      succeeded: false,
      reason: "No observable progression in URL, title, text, or elements",
    };
  }
}
