import type { PageBlock, PageRegion, PageStateRaw } from "../../model/types";

/**
 * Banners the runner dismisses by itself after a page load, without a model call: cookie
 * notices, newsletter boxes and chat bubbles. Each dismissal click still goes through the
 * gate, and one the gate would not allow outright is skipped.
 * `popupOnly`: the text and button must sit in an open pop-up (a generic "Close" or "No
 * thanks" elsewhere on the page is not noise).
 */
export const NOISE_RULES: Array<{ dialogText: RegExp; buttonNames: string[]; popupOnly?: boolean }> = [
  {
    dialogText: /\bcookies?\b|\bconsent\b|\bprivacy\b|\bterms of (use|service)\b/i,
    // Owner rule: cookie banners may always be answered; the minimal option first, else accept.
    buttonNames: [
      "Reject all",
      "Reject all cookies",
      "Reject non-essential",
      "Reject optional cookies",
      "Necessary only",
      "Necessary cookies only",
      "Only necessary",
      "Only necessary cookies",
      "Use necessary cookies only",
      "Accept necessary",
      "Accept necessary cookies",
      "Accept only necessary",
      "Essential only",
      "Only essential",
      "Accept essential cookies",
      "Decline all",
      "Decline optional cookies",
      "Continue without accepting",
      "Accept all",
      "Accept all cookies",
      "Accept cookies",
      "Accept",
      "Allow all",
      "Allow all cookies",
      "Allow cookies",
      "I accept",
      "I agree",
      "Agree",
      "Agree and close",
      "Got it",
      // Fandango's privacy/terms pop-up offers only this.
      "Continue",
    ],
  },
  {
    dialogText: /newsletter|subscribe|sign up for (our )?(emails?|updates|offers)|get \d+% off/i,
    buttonNames: ["No thanks", "No, thanks", "Not now", "Maybe later", "Close", "Dismiss", "Close dialog"],
    popupOnly: true,
  },
  {
    dialogText: /chat with us|live chat|need help\?|we'?re online|ask us anything/i,
    buttonNames: ["Close chat", "Minimize chat", "Minimize", "Close", "Dismiss"],
    popupOnly: true,
  },
];

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function blockText(b: PageBlock): string {
  return b.kind === "control" ? (b.name ?? "") : (b.text ?? "");
}

/**
 * The button that dismisses a noise banner on this page, or null. The banner's text must
 * match a rule and a button or link in the same part of the page must carry one of that
 * rule's names. Ads are never looked at. Page text only picks a button here; whether it may
 * be clicked is the gate's call.
 */
export function findNoiseDismissal(view: PageStateRaw): { role: string; name: string } | null {
  for (const rule of NOISE_RULES) {
    const regions = new Set<PageRegion>(
      rule.popupOnly ? ["popup"] : ["popup", "main", "header", "footer", "nav", "aside"],
    );
    // Popup first, so a banner in a pop-up wins over a same-named control on the page.
    const order: PageRegion[] = ["popup", ...[...regions].filter((r) => r !== "popup")];
    for (const region of order) {
      if (!regions.has(region)) continue;
      const blocks = view.blocks.filter((b) => b.region === region);
      if (!blocks.some((b) => rule.dialogText.test(blockText(b)))) continue;
      for (const wanted of rule.buttonNames) {
        const hit = blocks.find(
          (b) =>
            b.kind === "control" &&
            (b.role === "button" || b.role === "link") &&
            norm(b.name ?? "") === norm(wanted) &&
            !(b.state ?? []).includes("disabled"),
        );
        if (hit) return { role: hit.role!, name: hit.name! };
      }
    }
  }
  return null;
}
