import { createHash } from "node:crypto";
import type {
  PageSignature,
  PageType,
  SignatureTag,
  Snapshot,
  TaskPhase,
} from "../types";
import type { BuildSignatureInput, SignatureBuilder } from "./Memory";

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "me.uk",
  "ltd.uk",
  "plc.uk",
  "ac.uk",
  "gov.uk",
  "net.uk",
  "co.in",
  "org.in",
  "net.in",
  "gov.in",
  "ac.in",
  "co.jp",
  "or.jp",
  "ne.jp",
  "go.jp",
  "gr.jp",
  "ed.jp",
  "ac.jp",
  "co.kr",
  "co.nz",
  "org.nz",
  "net.nz",
  "ac.nz",
  "co.za",
  "org.za",
  "co.id",
  "co.il",
  "co.th",
  "com.au",
  "org.au",
  "net.au",
  "gov.au",
  "edu.au",
  "com.br",
  "com.cn",
  "edu.cn",
  "com.hk",
  "edu.hk",
  "com.mx",
  "com.my",
  "com.sg",
  "edu.sg",
  "com.tr",
  "com.tw",
  "edu.tw",
  "com.ar",
  "com.co",
  "com.eg",
  "com.ng",
  "com.pk",
  "com.ph",
  "com.sa",
  "com.ua",
  "com.vn",
]);

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "but",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "by",
  "from",
  "up",
  "about",
  "into",
  "over",
  "after",
  "is",
  "am",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "do",
  "does",
  "did",
  "will",
  "would",
  "should",
  "could",
  "can",
  "may",
  "might",
  "must",
  "me",
  "my",
  "mine",
  "you",
  "your",
  "yours",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "some",
  "any",
  "all",
  "no",
  "not",
  "only",
  "just",
  "very",
  "so",
  "than",
  "then",
  "there",
  "here",
  "when",
  "where",
  "who",
  "what",
  "which",
  "how",
  "please",
  "want",
  "need",
  "like",
]);

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Extracts the registrable domain (eTLD+1) from a URL or hostname string.
 * Handles IPv4/IPv6 literals, localhost, and common multi-part public suffixes.
 */
export function extractRegistrableDomain(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    return "";
  }

  let hostname = "";
  try {
    const parsed = trimmed.includes("://")
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return "";
  }

  if (!hostname) {
    return "";
  }

  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname;
  }

  if (IPV4_RE.test(hostname) || hostname.includes(":") || !hostname.includes(".")) {
    return hostname;
  }

  const parts = hostname.split(".").filter(Boolean);
  if (parts.length <= 2) {
    return parts.join(".");
  }

  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }

  return parts.slice(-2).join(".");
}

/**
 * Extracts lowercased, deduplicated keywords from a task goal, removing stop words.
 */
export function extractGoalWords(goal: string): string[] {
  const tokens = goal
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));

  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    if (!seen.has(token)) {
      seen.add(token);
      result.push(token);
      if (result.length >= 24) {
        break;
      }
    }
  }
  return result;
}

function getCombinedText(snapshot: Snapshot): string {
  return `${snapshot.title ?? ""}\n${snapshot.pageText ?? ""}`;
}

function getPathAndQuery(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function hasDuplicateControlNames(snapshot: Snapshot): boolean {
  const counts = new Map<string, number>();
  for (const el of snapshot.elements) {
    const name = el.name.trim().toLowerCase();
    if (!name) continue;
    const next = (counts.get(name) ?? 0) + 1;
    if (next >= 2) {
      return true;
    }
    counts.set(name, next);
  }
  return false;
}

function hasAddressForm(snapshot: Snapshot, combined: string): boolean {
  const allText = `${combined}\n${snapshot.elements.map((el) => el.name).join("\n")}`;
  const cuePatterns = [
    /\b(?:street\s+address|address\s+line\s*1?|mailing\s+address|shipping\s+address|billing\s+address)\b/i,
    /\bcity\b/i,
    /\b(?:state|province|region)\b/i,
    /\b(?:zip(?:\s*code)?|postal\s*code|postcode)\b/i,
    /\bcountry\b/i,
  ];
  let hits = 0;
  for (const pattern of cuePatterns) {
    if (pattern.test(allText)) {
      hits++;
    }
  }
  return hits >= 2;
}

function hasPagination(snapshot: Snapshot, combined: string): boolean {
  if (
    /\b(?:page\s+\d+\s+of\s+\d+|showing\s+\d+\s*[-–]\s*\d+\s+of\s+\d+)\b/i.test(
      combined
    )
  ) {
    return true;
  }

  let hasNext = false;
  let hasPrev = false;
  let numericPages = 0;

  for (const el of snapshot.elements) {
    const name = el.name.trim();
    if (/^(?:next\s+page|previous\s+page)$/i.test(name)) {
      return true;
    }
    if (/^next$/i.test(name)) {
      hasNext = true;
    }
    if (/^(?:prev|previous)$/i.test(name)) {
      hasPrev = true;
    }
    if (
      (el.role === "link" || el.role === "button") &&
      /^(?:page\s+)?\d{1,3}$/i.test(name)
    ) {
      numericPages++;
    }
  }

  return (hasNext && hasPrev) || numericPages >= 2;
}

function hasCookieBanner(snapshot: Snapshot, combined: string): boolean {
  const elementNames = snapshot.elements.map((el) => el.name).join("\n");
  const allText = `${combined}\n${elementNames}`;
  if (
    /\b(?:accept\s+(?:all\s+)?cookies|reject\s+(?:all\s+)?cookies|cookie\s+(?:settings|preferences|policy|notice|consent|banner)|we\s+use\s+cookies|manage\s+cookies)\b/i.test(
      allText
    )
  ) {
    return true;
  }

  const mentionsCookie = /\bcookies?\b/i.test(allText);
  const hasConsentAction = snapshot.elements.some(
    (el) =>
      el.role === "button" &&
      /\b(?:accept|agree|reject|decline|got\s+it|allow\s+all)\b/i.test(el.name)
  );
  return mentionsCookie && hasConsentAction;
}

function hasModalOpen(snapshot: Snapshot, combined: string): boolean {
  if (
    snapshot.elements.some(
      (el) => el.role === "dialog" || el.role === "alertdialog"
    )
  ) {
    return true;
  }
  const hasCloseButton = snapshot.elements.some(
    (el) =>
      el.role === "button" &&
      /^(?:close|dismiss|x|×|close\s+(?:modal|dialog|popup))$/i.test(
        el.name.trim()
      )
  );
  return (
    hasCloseButton && /\b(?:modal|dialog|popup|overlay)\b/i.test(combined)
  );
}

/**
 * Extracts all deterministic boolean `SignatureTag` values from the snapshot
 * and task progression state.
 */
export function extractSignatureTags(input: BuildSignatureInput): SignatureTag[] {
  const { snapshot } = input;
  const combined = getCombinedText(snapshot);
  const elementNames = snapshot.elements.map((el) => el.name).join("\n");
  const allText = `${combined}\n${elementNames}`;
  const pathAndQuery = getPathAndQuery(snapshot.url);
  const currentSite = extractRegistrableDomain(snapshot.url);

  const tags: SignatureTag[] = [];

  if (hasCookieBanner(snapshot, combined)) {
    tags.push("cookie_banner");
  }

  if (hasModalOpen(snapshot, combined)) {
    tags.push("modal_open");
  }

  const hasPasswordInput = snapshot.elements.some(
    (el) =>
      (el.role === "textbox" || el.role === "password") &&
      /\b(?:password|passcode|pin)\b/i.test(el.name)
  );
  const hasUsernameOrEmailInput = snapshot.elements.some(
    (el) =>
      el.role === "textbox" &&
      /\b(?:email|username|user\s*id|phone)\b/i.test(el.name)
  );
  const hasLoginButton = snapshot.elements.some(
    (el) =>
      el.role === "button" &&
      /^(?:sign\s+in|log\s+in|login)$/i.test(el.name.trim())
  );
  if (
    /\/(?:ap\/signin|signin|sign-in|login|log-in|auth\/login|oauth)\b/i.test(
      pathAndQuery
    ) ||
    hasPasswordInput ||
    (hasUsernameOrEmailInput && hasLoginButton)
  ) {
    tags.push("login_form");
  }

  const hasRedactedPayment =
    snapshot.redactedFields?.some((field) =>
      /card|cvv|cvc|expir|cc-|payment|iban|routing/i.test(field)
    ) ?? false;
  const hasPaymentControl = snapshot.elements.some((el) =>
    /\b(?:card\s*number|credit\s*card|debit\s*card|cvv|cvc|security\s*code|expir(?:ation|y)\s*(?:date|month|year)?|cardholder\s*name|name\s*on\s*card|billing\s*zip)\b/i.test(
      el.name
    )
  );
  if (
    hasRedactedPayment ||
    hasPaymentControl ||
    /\b(?:card\s*number|expiration\s*date|cvv\s*\/?\s*cvc|enter\s+card\s+details|credit\s+or\s+debit\s+card)\b/i.test(
      combined
    )
  ) {
    tags.push("payment_fields");
  }

  if (hasDuplicateControlNames(snapshot)) {
    tags.push("duplicate_control_names");
  }

  if (
    snapshot.elements.some(
      (el) =>
        el.role === "date" ||
        el.role === "calendar" ||
        /\b(?:check[- ]?in|check[- ]?out|departure\s*date|return\s*date|birth\s*date|date\s*of\s*birth|select\s+(?:a\s+)?date|calendar|date\s*picker|start\s*date|end\s*date)\b/i.test(
          el.name
        )
    ) ||
    /\b(?:choose\s+a\s+date|select\s+a\s+date|date\s*picker|mm\/dd\/yyyy|yyyy-mm-dd)\b/i.test(
      combined
    ) ||
    /\b(?:mo\s+tu\s+we\s+th\s+fr|mon\s+tue\s+wed\s+thu\s+fri)\b/i.test(combined)
  ) {
    tags.push("date_picker");
  }

  if (hasPagination(snapshot, combined)) {
    tags.push("pagination");
  }

  if (
    /\b(?:load\s+more|show\s+more\s+(?:results|items)|infinite\s+scroll|scroll\s+(?:down\s+)?for\s+more|loading\s+more\s+(?:items|results|posts)|end\s+of\s+results)\b/i.test(
      allText
    ) ||
    snapshot.elements.some(
      (el) =>
        el.role === "button" &&
        /^(?:load\s+more|show\s+more)$/i.test(el.name.trim())
    )
  ) {
    tags.push("endless_scroll");
  }

  if (
    snapshot.elements.some(
      (el) =>
        (el.role === "alert" || el.role === "status") &&
        /\b(?:error|failed|unable|wrong|declined|unavailable|denied|invalid)\b/i.test(
          el.name
        )
    ) ||
    /\b(?:something\s+went\s+wrong|an\s+error\s+occurred|unable\s+to\s+(?:process|complete|load|connect)|payment\s+(?:failed|declined)|card\s+declined|order\s+failed|we\s+couldn'?t\s+process|server\s+error|404\s+not\s+found|500\s+internal|error\s*:)\b/i.test(
      combined
    )
  ) {
    tags.push("error_banner");
  }

  if (input.lastStepFailed) {
    tags.push("last_step_failed");
  }

  if ((input.samePageTurns ?? 0) >= 3) {
    tags.push("same_page_three_turns");
  }

  if (
    /validatecaptcha|captcha|challenge|turnstile|arkose/i.test(snapshot.url) ||
    /\b(?:recaptcha|hcaptcha|turnstile|captcha|i'?m\s+not\s+a\s+robot|verify\s+you\s+are\s+human|robot\s+check|enter\s+the\s+characters\s+you\s+see|solving\s+this\s+puzzle|are\s+you\s+a\s+robot)\b/i.test(
      allText
    )
  ) {
    tags.push("captcha_present");
  }

  if (
    /\/(?:mfa|2fa|otp|two-factor|verify-code|ap\/mfa|ap\/cvf)\b/i.test(
      pathAndQuery
    ) ||
    snapshot.elements.some(
      (el) =>
        (el.role === "textbox" ||
          el.role === "spinbutton" ||
          el.role === "password") &&
        /\b(?:otp|one[- ]time\s*(?:code|password|passcode)|verification\s*code|security\s*code|2fa\s*code|authenticator\s*code|sms\s*code|6[- ]digit\s*code)\b/i.test(
          el.name
        )
    ) ||
    /\b(?:enter\s+(?:the\s+)?(?:6[- ]digit\s+)?(?:verification|security|one[- ]time)\s+code|one[- ]time\s+pass(?:word|code)|authenticator\s+app)\b/i.test(
      combined
    )
  ) {
    tags.push("otp_field");
  }

  if (
    /(?:[$₹€£¥]\s?\d[\d,]*(?:\.\d{1,2})?|\b(?:USD|EUR|GBP|INR|CAD|AUD)\s+\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{2})?\s*(?:USD|EUR|GBP|INR)\b)/i.test(
      allText
    )
  ) {
    tags.push("price_visible");
  }

  if (
    /\b(?:cart|basket|bag)\s*(?:\(\s*\d+\s*\)|\[\s*\d+\s*\]|:\s*\d+|\s+\d+\b)/i.test(
      allText
    ) ||
    /\b\d+\s+items?\s+in\s+(?:your\s+)?(?:cart|bag|basket)\b/i.test(allText)
  ) {
    tags.push("cart_badge");
  }

  if (
    /\b(?:out\s+of\s+stock|sold\s+out|currently\s+unavailable|temporarily\s+out\s+of\s+stock|back\s*ordered|no\s+longer\s+available)\b/i.test(
      allText
    )
  ) {
    tags.push("out_of_stock");
  }

  if (
    /\b(?:no\s+results\s*(?:found|for)|0\s+results|nothing\s+found|no\s+matching\s+(?:items|products|results|records)|your\s+search\s+returned\s+no|no\s+items\s+match|we\s+couldn'?t\s+find\s+any)\b/i.test(
      allText
    )
  ) {
    tags.push("empty_results");
  }

  if (
    /\b(?:this\s+field\s+is\s+required|field\s+is\s+required|is\s+required|please\s+enter\s+a\s+valid|invalid\s+(?:email|phone|zip|postal|date|card|input|format|value)|must\s+be\s+at\s+least|passwords?\s+do\s+not\s+match|cannot\s+be\s+empty|please\s+correct\s+the\s+errors)\b/i.test(
      allText
    )
  ) {
    tags.push("form_validation_error");
  }

  if (hasAddressForm(snapshot, combined)) {
    tags.push("address_form");
  }

  if (
    /\b(?:standard\s+shipping|express\s+shipping|free\s+shipping|overnight\s+shipping|next[- ]day\s+delivery|two[- ]day\s+shipping|shipping\s+(?:method|options)|delivery\s+(?:method|options)|pick\s*up\s+in\s+store)\b/i.test(
      allText
    )
  ) {
    tags.push("shipping_options");
  }

  if (
    snapshot.elements.some(
      (el) =>
        (el.role === "checkbox" || el.role === "switch") &&
        /\b(?:terms|conditions|privacy\s+policy|agree|accept|tos|eula|user\s+agreement)\b/i.test(
          el.name
        )
    ) ||
    /\b(?:i\s+agree\s+to\s+the\s+terms|accept\s+(?:the\s+)?terms\s+(?:and\s+conditions|of\s+(?:service|use)))\b/i.test(
      combined
    )
  ) {
    tags.push("terms_checkbox");
  }

  if (
    /\b(?:promo\s*code|discount\s*code|coupon\s*code|voucher\s*code|gift\s*card\s*(?:or\s+promo)?|apply\s+(?:promo|coupon|discount)|have\s+a\s+promo\s+code)\b/i.test(
      allText
    )
  ) {
    tags.push("discount_code_field");
  }

  const prevSite = input.previousSignature?.site ?? "";
  if (
    (prevSite !== "" && currentSite !== "" && currentSite !== prevSite) ||
    /\b(?:you\s+are\s+leaving|redirecting\s+to|external\s+site|continue\s+to\s+external)\b/i.test(
      combined
    ) ||
    /[?&](?:redirect_uri|return_url|next|continue)=https?(?::|%3A)/i.test(
      snapshot.url
    )
  ) {
    tags.push("external_redirect");
  }

  if (
    snapshot.elements.some(
      (el) =>
        el.role === "combobox" || el.role === "listbox" || el.role === "select"
    )
  ) {
    tags.push("dropdown_select");
  }

  if (
    /\b(?:step\s+\d+\s+of\s+\d+|wizard|progress\s+bar)\b/i.test(allText) ||
    (/\bstep\s+1\b/i.test(combined) && /\bstep\s+2\b/i.test(combined)) ||
    (/\b1\.\s*(?:shipping|details|account|info)\b/i.test(combined) &&
      /\b2\.\s*(?:payment|billing|review|confirm)\b/i.test(combined))
  ) {
    tags.push("multi_step_wizard");
  }

  if (
    /\b(?:(?:order|confirmation|booking|reservation|reference|tracking|ticket)\s*(?:#|no\.?|number|id|code)\s*[:#-]?\s*(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,}|order\s+confirmed|booking\s+confirmed|thank\s+you\s+for\s+your\s+order)\b/i.test(
      combined
    )
  ) {
    tags.push("confirmation_number");
  }

  return tags;
}

/**
 * Infers the current workflow `TaskPhase` from page type, signature tags, and goal.
 */
export function inferTaskPhase(
  pageType: PageType,
  tags: SignatureTag[],
  goal: string,
  requestedPhase?: TaskPhase
): TaskPhase {
  if (requestedPhase) {
    return requestedPhase;
  }

  if (tags.includes("confirmation_number")) {
    return "verify";
  }

  if (
    (pageType === "article" || pageType === "other") &&
    /\b(?:verify|confirm\s+status|check\s+(?:if|whether|status|confirmation|order\s+status)|track)\b/i.test(
      goal
    )
  ) {
    return "verify";
  }

  if (pageType === "checkout" || tags.includes("payment_fields")) {
    return "pay";
  }

  if (
    pageType === "login" ||
    pageType === "form" ||
    pageType === "seat_map" ||
    tags.includes("login_form") ||
    tags.includes("otp_field") ||
    tags.includes("address_form") ||
    tags.includes("date_picker") ||
    tags.includes("shipping_options") ||
    tags.includes("discount_code_field") ||
    tags.includes("terms_checkbox")
  ) {
    return "fill";
  }

  if (
    pageType === "item_page" ||
    pageType === "cart" ||
    (pageType === "results_list" &&
      /\b(?:compare|cheapest|best|lowest|highest|rated|review|versus|vs\b|filter|under\s+\$?\d+)\b/i.test(
        goal
      ))
  ) {
    return "compare";
  }

  return "find";
}

function classifyPageTypeFallback(snapshot: Snapshot): PageType {
  const pathAndQuery = getPathAndQuery(snapshot.url);
  const title = snapshot.title ?? "";
  const pageText = snapshot.pageText ?? "";
  const combined = `${title}\n${pageText}`;

  if (
    /(?:^|\/)(?:404|500|502|503|error|not-found|unavailable)(?:\/|$|\.)/i.test(
      pathAndQuery
    ) ||
    /\b(?:404|500|502|503|page\s+not\s+found|not\s+found|something\s+went\s+wrong|access\s+denied|service\s+unavailable)\b/i.test(
      title
    )
  ) {
    return "error";
  }

  if (
    /\/(?:checkout|place-order|order-review|payment|billing)\b/i.test(
      pathAndQuery
    ) ||
    /\b(?:checkout|payment|place\s+your\s+order|order\s+summary)\b/i.test(title)
  ) {
    return "checkout";
  }

  if (
    /\/(?:ap\/signin|ap\/mfa|signin|sign-in|login|log-in|mfa|2fa|otp)\b/i.test(
      pathAndQuery
    ) ||
    /\b(?:sign\s+in|log\s+in|login|two-factor|verification\s+code)\b/i.test(
      title
    ) ||
    snapshot.elements.some(
      (el) =>
        (el.role === "textbox" || el.role === "password") &&
        /\b(?:password|passcode|pin)\b/i.test(el.name)
    )
  ) {
    return "login";
  }

  if (
    /\/(?:cart|basket|bag|trolley)\b/i.test(pathAndQuery) ||
    /\b(?:shopping\s+cart|your\s+cart|my\s+cart|shopping\s+bag|basket)\b/i.test(
      title
    )
  ) {
    return "cart";
  }

  if (
    /\/(?:seat|seats|seatmap|seat-map|seating)\b/i.test(pathAndQuery) ||
    /\b(?:select\s+(?:your\s+)?seats?|seat\s*map|seating\s+chart)\b/i.test(
      title
    )
  ) {
    return "seat_map";
  }

  if (
    /(?:\/search|\/results|\/browse|\/catalog|[?&](?:q|query|search|keyword|k)=)/i.test(
      pathAndQuery
    ) ||
    /\b(?:search\s+results|results\s+for|showing\s+results)\b/i.test(title)
  ) {
    return "results_list";
  }

  if (
    /(?:\/item\/|\/product\/|\/products\/[^/]+|\/dp\/|\/p\/)/i.test(
      pathAndQuery
    )
  ) {
    return "item_page";
  }

  if (
    /\/(?:contact|apply|application|survey|feedback|register|signup|profile|settings)\b/i.test(
      pathAndQuery
    )
  ) {
    return "form";
  }

  if (
    /\/(?:article|blog|news|post|docs|guide|wiki|help|faq)\b/i.test(
      pathAndQuery
    ) ||
    pageText.trim().length >= 280
  ) {
    return "article";
  }

  return "other";
}

/** Configuration options for `DefaultSignatureBuilder`. */
export interface DefaultSignatureBuilderOptions {
  classifyPageType?: (snapshot: Snapshot) => Promise<PageType> | PageType;
}

/**
 * Deterministic `SignatureBuilder` computing site, page type, phase, 26 boolean
 * tags, goal keywords, and a canonical SHA-256 hex prefix hash.
 */
export class DefaultSignatureBuilder implements SignatureBuilder {
  private readonly classifyPageTypeFn: (
    snapshot: Snapshot
  ) => Promise<PageType> | PageType;

  constructor(options: DefaultSignatureBuilderOptions = {}) {
    this.classifyPageTypeFn =
      options.classifyPageType ?? classifyPageTypeFallback;
  }

  async build(input: BuildSignatureInput): Promise<PageSignature> {
    const site = extractRegistrableDomain(input.snapshot.url);
    const pageType = await this.classifyPageTypeFn(input.snapshot);
    const tags = extractSignatureTags(input);
    const phase = inferTaskPhase(pageType, tags, input.goal, input.phase);
    const goalWords = extractGoalWords(input.goal);

    const canonical = JSON.stringify({
      site,
      pageType,
      phase,
      tags,
      goalWords,
    });
    const signatureHash = createHash("sha256")
      .update(canonical)
      .digest("hex")
      .slice(0, 16);

    return {
      site,
      url: input.snapshot.url,
      pageType,
      phase,
      tags,
      goalWords,
      signatureHash,
    };
  }
}
