import type { NewTabReason } from "../../model/types";

/**
 * What a click's new tab is for: close it, or drive it. Pure; the engine gathers the facts and
 * carries out the decision. First matching rule wins (docs/plans/new-tab-decision.md).
 */

/** Ads, trackers and share dialogs: a new tab on one of these hosts (or a subdomain) is closed. */
export const AD_HOSTS: readonly string[] = [
  "doubleclick.net",
  "googleadservices.com",
  "googlesyndication.com",
  "adservice.google.com",
  "adnxs.com",
  "criteo.com",
  "taboola.com",
  "outbrain.com",
  "amazon-adsystem.com",
  "adsrvr.org",
  "pubmatic.com",
  "rubiconproject.com",
  "facebook.com/sharer",
  "twitter.com/intent",
  "x.com/intent",
  "linkedin.com/sharing",
  "pinterest.com/pin/create",
  "reddit.com/submit",
  "wa.me",
  "api.whatsapp.com/send",
  "t.me/share",
];

/** Sign-in pop-ups: driven, and left when they close themselves. */
export const AUTH_HOSTS: readonly string[] = [
  "accounts.google.com",
  "appleid.apple.com",
  "login.microsoftonline.com",
  "login.live.com",
  "github.com/login",
  "facebook.com/dialog/oauth",
  "facebook.com/login",
];

const AUTH_PATH = /\/(log-?in|sign-?in|oauth2?|authorize|sso|auth)(\/|$|\?|\.)/i;

export interface NewTabFacts {
  /** The opener's URL before the click. */
  openerBefore: string;
  /** The opener's URL now. */
  openerAfter: string;
  /** The new tab's URL after the blank settle. */
  url: string;
}

export interface NewTabDecision {
  decision: "closed" | "focused";
  reason: NewTabReason;
  detail?: string;
}

export function isBlank(url: string): boolean {
  return url === "" || url === "about:blank";
}

function withoutHash(url: string): string {
  const i = url.indexOf("#");
  return i < 0 ? url : url.slice(0, i);
}

/** The list entry `url` matches: a host (or a subdomain of it), optionally followed by a path prefix. */
function matchEntry(url: URL, entries: readonly string[]): string | null {
  const host = url.hostname.toLowerCase();
  for (const entry of entries) {
    const slash = entry.indexOf("/");
    const entryHost = slash < 0 ? entry : entry.slice(0, slash);
    const entryPath = slash < 0 ? "" : entry.slice(slash);
    const hostMatches = host === entryHost || host.endsWith(`.${entryHost}`);
    if (hostMatches && url.pathname.toLowerCase().startsWith(entryPath)) return entryHost;
  }
  return null;
}

/** `refuse` is the gate: why the URL may not be opened, or null when it may. */
export function decideNewTab(facts: NewTabFacts, refuse: (url: string) => string | null): NewTabDecision {
  if (isBlank(facts.url)) return { decision: "closed", reason: "blank" };
  const refusal = refuse(facts.url);
  if (refusal) return { decision: "closed", reason: "gate_refused", detail: refusal };
  const target = withoutHash(facts.url);
  if (target === withoutHash(facts.openerBefore) || target === withoutHash(facts.openerAfter)) {
    return { decision: "closed", reason: "duplicate" };
  }
  let url: URL;
  try {
    url = new URL(facts.url);
  } catch {
    return { decision: "closed", reason: "gate_refused", detail: `invalid URL ${facts.url}` };
  }
  const ad = matchEntry(url, AD_HOSTS);
  if (ad) return { decision: "closed", reason: "ad_host", detail: ad };
  const auth = matchEntry(url, AUTH_HOSTS);
  if (auth || AUTH_PATH.test(url.pathname)) return { decision: "focused", reason: "auth_popup", detail: url.hostname };
  if (withoutHash(facts.openerAfter) === withoutHash(facts.openerBefore)) {
    return { decision: "focused", reason: "opened_for_this" };
  }
  return { decision: "focused", reason: "unclear" };
}
