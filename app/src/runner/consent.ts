/**
 * Owner rule: cookie, privacy and terms pop-ups may always be answered on any site. A click is
 * a consent dismissal only when every condition holds: it is a click on a consent-style button
 * ("Continue", "Accept", "Reject all", "Got it"...), a pop-up is open whose text is about
 * cookies, privacy, consent or terms, the address is not a checkout/payment/order page, and
 * the page probe says no money is in play. Anything else goes through the gate unchanged.
 */
import type { Engine } from "../adapters/engine/Engine";
import type { Step } from "../model/types";

export const CONSENT_BUTTON =
  /^(continue|accept|accept all|accept all cookies|accept cookies|accept and continue|allow all|allow all cookies|allow cookies|i accept|i agree|agree|agree and close|agree and continue|ok|okay|got it|close|reject all|reject all cookies|necessary only|only necessary|essential only|only essential|decline all|accept necessary|accept necessary cookies)$/i;

export const CONSENT_TEXT = /\bcookies?\b|\bconsent\b|\bprivacy\b|\bterms of (use|service)\b|\bterms\b/i;

const MONEY_URL = /\/(checkout|pay(ment)?|billing|order|cart)\b/i;

/** True when this step only answers a cookie/privacy/terms pop-up on a page with no money in play. */
export async function isConsentDismissal(engine: Engine, step: Step): Promise<boolean> {
  if (step.action !== "click") return false;
  const name = (step as { name?: string }).name?.trim() ?? "";
  if (!CONSENT_BUTTON.test(name)) return false;
  try {
    const url = await engine.url();
    if (MONEY_URL.test(url)) return false;
    const snap = await engine.snapshot({ screenshot: "never" });
    const popups = snap.popups ?? [];
    if (popups.length === 0) return false;
    const text = `${popups.map((p) => p.label).join(" ")} ${(snap.pageText ?? "").slice(0, 1500)}`;
    if (!CONSENT_TEXT.test(text)) return false;
    if (!engine.probePage) return false;
    const page = (await engine.probePage()).value;
    return page !== null && page.moneyInPlay === false;
  } catch {
    return false;
  }
}
