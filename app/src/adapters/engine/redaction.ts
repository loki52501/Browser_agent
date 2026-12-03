import type { PageBlock, PageElement, Snapshot } from "../../model/types";
import type { ParsedPageElement } from "./snapshotParser";

export const REDACTED_PLACEHOLDER = "[REDACTED]";

const SENSITIVE_LABEL_SOURCE = [
  "(?:(?:current|new|confirm|old|master|account)\\s+)?pass\\s*word",
  "pass\\s*phrase",
  "pass\\s*code",
  "pwd",
  "pin",
  "(?:credit|debit)?\\s*card\\s*(?:number|no\\.?|#|num)",
  "(?:credit|debit)\\s*card",
  "cc\\s*(?:number|no\\.?|#)",
  "cvv2?",
  "cvc2?",
  "cid",
  "(?:security|verification|authenticator|auth|sms|email|backup|recovery)\\s*code",
  "one[- ]?time[- ]?(?:code|pass(?:word|code)?)",
  "(?:two[- ]?factor|2fa|mfa|totp|otp)(?:\\s*code)?",
  "expir(?:y|ation)(?:\\s*date)?",
  "exp\\.?\\s*date",
  "valid\\s*thru(?:ough)?",
  "routing(?:\\s*(?:number|no\\.?|#|num))?",
  "(?:bank|checking|savings)\\s*account(?:\\s*(?:number|no\\.?|#|num))?",
  "(?:account|acct)\\s*(?:number|no\\.?|#|num)",
  "iban",
].join("|");

const SENSITIVE_LABEL_RE = new RegExp(`\\b(?:${SENSITIVE_LABEL_SOURCE})\\b`, "i");

const LABEL_COLON_VALUE_RE = new RegExp(
  `(\\b(?:${SENSITIVE_LABEL_SOURCE})\\b)(\\s*[:=]\\s*)([^\\r\\n]+?)(?=\\s+\\b(?:${SENSITIVE_LABEL_SOURCE})\\b\\s*[:=]|$)`,
  "gi",
);

const CODE_IS_VALUE_RE =
  /(\b(?:one[- ]?time[- ]?(?:code|pass(?:word|code)?)|(?:two[- ]?factor|2fa|mfa|totp|otp)(?:\s*code)?|verification\s*code|security\s*code|auth(?:enticator)?\s*code|pass\s*code|pin|cvv2?|cvc2?)\b(?:\s+is)?\s+)((?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{3,16})\b/gi;

const LEAKED_ATTR_VALUE_RE = /(\bvalue\s*=\s*)(?:"((?:\\.|[^"\\])*)"|([^\s]+))/gi;

const CARD_SEQUENCE_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;

/** Result returned by `redactSnapshot`. */
export interface RedactionResult {
  url: string;
  title: string;
  elements: ParsedPageElement[];
  pageText?: string;
  hasSensitiveValue: boolean;
  redactedFields: string[];
}

function recordField(fields: string[], seen: Set<string>, label: string): void {
  const normalized = label.trim().replace(/\s+/g, " ");
  if (!normalized) return;
  const key = normalized.toLowerCase();
  if (!seen.has(key)) {
    seen.add(key);
    fields.push(normalized);
  }
}

function extractSensitiveLabel(text: string): string | null {
  const match = SENSITIVE_LABEL_RE.exec(text);
  return match ? match[0].trim() : null;
}

function redactCardSequences(
  text: string,
  onRedacted: () => void,
): { text: string; changed: boolean } {
  let changed = false;
  const next = text.replace(CARD_SEQUENCE_RE, (candidate) => {
    const digits = candidate.replace(/\D/g, "");
    if (digits.length < 13 || digits.length > 19) {
      return candidate;
    }
    changed = true;
    onRedacted();
    return REDACTED_PLACEHOLDER;
  });
  return { text: next, changed };
}

function redactTextLine(
  line: string,
  fields: string[],
  seen: Set<string>,
): { line: string; redacted: boolean } {
  let redacted = false;
  let next = line.replace(
    LABEL_COLON_VALUE_RE,
    (full, label: string, sep: string, value: string) => {
      const trimmed = value.trim();
      if (!trimmed || trimmed === REDACTED_PLACEHOLDER) {
        return full;
      }
      redacted = true;
      recordField(fields, seen, label);
      const trailingSpace = /\s+$/.exec(value)?.[0] ?? "";
      return `${label}${sep}${REDACTED_PLACEHOLDER}${trailingSpace}`;
    },
  );

  next = next.replace(CODE_IS_VALUE_RE, (full, prefix: string, value: string) => {
    if (!value || value === REDACTED_PLACEHOLDER) {
      return full;
    }
    const label = extractSensitiveLabel(prefix) ?? "verification_code";
    redacted = true;
    recordField(fields, seen, label);
    return `${prefix}${REDACTED_PLACEHOLDER}`;
  });

  const cardPass = redactCardSequences(next, () => {
    redacted = true;
    recordField(fields, seen, "card_number");
  });
  next = cardPass.text;

  return { line: next, redacted };
}

function redactElement(
  el: ParsedPageElement,
  fields: string[],
  seen: Set<string>,
): { element: ParsedPageElement; hasSensitiveValue: boolean } {
  let hasSensitive = false;
  let nextName = el.name;
  let nextValue = el.value;

  const sensitiveLabel = extractSensitiveLabel(el.name);

  if (sensitiveLabel && /\bvalue\s*=/i.test(nextName)) {
    nextName = nextName.replace(
      LEAKED_ATTR_VALUE_RE,
      (full, prefix: string, quoted: string | undefined, bare: string | undefined) => {
        const raw = quoted ?? bare ?? "";
        if (!raw.trim() || raw.trim() === REDACTED_PLACEHOLDER) {
          return full;
        }
        hasSensitive = true;
        recordField(fields, seen, sensitiveLabel);
        return quoted !== undefined
          ? `${prefix}"${REDACTED_PLACEHOLDER}"`
          : `${prefix}${REDACTED_PLACEHOLDER}`;
      },
    );
  }

  const lineRedaction = redactTextLine(nextName, fields, seen);
  if (lineRedaction.redacted) {
    nextName = lineRedaction.line;
    hasSensitive = true;
  }

  if (nextValue !== undefined) {
    const trimmedVal = nextValue.trim();
    if (sensitiveLabel) {
      if (trimmedVal.length > 0 && trimmedVal !== REDACTED_PLACEHOLDER) {
        nextValue = REDACTED_PLACEHOLDER;
        hasSensitive = true;
        recordField(fields, seen, sensitiveLabel);
      }
    } else if (trimmedVal.length > 0 && trimmedVal !== REDACTED_PLACEHOLDER) {
      const cardCheck = redactCardSequences(nextValue, () => {
        hasSensitive = true;
        recordField(fields, seen, el.name || "card_number");
      });
      if (cardCheck.changed) {
        nextValue = cardCheck.text;
      }
    }
  }

  const element: ParsedPageElement = {
    ref: el.ref,
    role: el.role,
    name: nextName,
    ...(nextValue !== undefined ? { value: nextValue } : {}),
    ...(el.scope !== undefined ? { scope: el.scope } : {}),
  };

  return { element, hasSensitiveValue: hasSensitive };
}

/**
 * Redacts sensitive field values (passwords, passcodes, PINs, card details,
 * routing/account numbers, OTP/2FA codes) from elements and `pageText`.
 * Sets `hasSensitiveValue = true` whenever any sensitive field holds a non-empty value.
 */
export function redactSnapshot(
  input: Pick<Snapshot, "url" | "title"> & {
    elements: ParsedPageElement[];
    pageText?: string;
  },
): RedactionResult {
  const redactedFields: string[] = [];
  const seenFields = new Set<string>();
  let hasSensitiveValue = false;

  const elements = input.elements.map((el) => {
    const res = redactElement(el, redactedFields, seenFields);
    if (res.hasSensitiveValue) {
      hasSensitiveValue = true;
    }
    return res.element;
  });

  let pageText = input.pageText;
  if (pageText !== undefined) {
    const lines = pageText.split(/\r?\n/).map((line) => {
      const res = redactTextLine(line, redactedFields, seenFields);
      if (res.redacted) {
        hasSensitiveValue = true;
      }
      return res.line;
    });
    pageText = lines.join("\n");
  }

  return {
    url: input.url,
    title: input.title,
    elements,
    ...(pageText !== undefined ? { pageText } : {}),
    hasSensitiveValue,
    redactedFields,
  };
}

/**
 * Filters snapshot elements by a case-insensitive substring/token query on `role` or `name`,
 * preserving original `@eN` refs.
 */
export function filterElementsByQuery<T extends PageElement>(
  elements: T[],
  query?: string,
): T[] {
  const trimmed = query?.trim().toLowerCase();
  if (!trimmed) {
    return [...elements];
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return elements.filter((el) => {
    const role = el.role.toLowerCase();
    const name = el.name.toLowerCase();
    if (role.includes(trimmed) || name.includes(trimmed)) {
      return true;
    }
    return tokens.every((token) => role.includes(token) || name.includes(token));
  });
}

/**
 * Redacts page-view blocks as snapshot() redacts elements and page text: control names and
 * values, heading and text lines. Order and every other field are kept.
 */
export function redactPageBlocks(
  url: string,
  title: string,
  blocks: PageBlock[],
): { blocks: PageBlock[]; hasSensitiveValue: boolean } {
  const controls = blocks.filter((b) => b.kind === "control");
  const lines = blocks.filter((b) => b.kind !== "control");
  const red = redactSnapshot({
    url,
    title,
    elements: controls.map((b) => ({
      ref: b.ref ?? "",
      role: b.role ?? "",
      name: b.name ?? "",
      ...(b.value !== undefined ? { value: b.value } : {}),
    })),
    ...(lines.length > 0 ? { pageText: lines.map((b) => (b.text ?? "").replace(/\r?\n/g, " ")).join("\n") } : {}),
  });
  const textOut = red.pageText !== undefined ? red.pageText.split("\n") : [];
  let ci = 0;
  let ti = 0;
  const out = blocks.map((b): PageBlock => {
    if (b.kind === "control") {
      const el = red.elements[ci++];
      const next: PageBlock = { ...b, name: el.name };
      if (el.value !== undefined) next.value = el.value;
      return next;
    }
    const t = textOut[ti++];
    return b.text !== undefined ? { ...b, text: t ?? b.text } : b;
  });
  return { blocks: out, hasSensitiveValue: red.hasSensitiveValue };
}
