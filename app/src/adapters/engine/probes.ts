/**
 * In-page probes the gate uses to read facts about a click target and about the page.
 * Both are plain JS source strings evaluated via `agent-browser eval`; they return a JSON string.
 */

export const PAYMENT_FRAME_HOSTS = [
  "stripe.com",
  "braintreegateway.com",
  "braintree-api.com",
  "adyen.com",
  "paypal.com",
  "squareup.com",
  "squarecdn.com",
] as const;

export const SAVED_CARD_PATTERN =
  /\b(visa|master ?card|amex|american express|discover)\b[^\n]{0,40}?(?:\bending(?: in)?|•{2,}|\*{2,}|\bx{2,})\s*\d{4}\b/i;

/** Shared helper source: is this element labelled as an advertisement? */
const AD_HELPER = `
  var AD_RE = /^(advertisements?|sponsored|ads?)$/i;
  function isAd(e) {
    if (!e || e.nodeType !== 1) return false;
    var label = (e.getAttribute("aria-label") || "").trim();
    if (AD_RE.test(label)) return true;
    var first = e.firstElementChild;
    if (first) {
      var t = (first.textContent || "").trim();
      if (t.length > 0 && t.length <= 15 && AD_RE.test(t)) return true;
    }
    return false;
  }
`;

/** Build the target probe for the element under viewport point (x, y). */
export function buildTargetProbe(x: number, y: number, name: string): string {
  return `(function () {
  var X = ${JSON.stringify(x)}, Y = ${JSON.stringify(y)}, STEP_NAME = ${JSON.stringify(name)};
  ${AD_HELPER}
  function norm(s) { return String(s || "").toLowerCase().replace(/\\s+/g, " ").trim(); }
  var el = document.elementFromPoint(X, Y);
  var out = { kind: "unknown", href: null, formMethod: null, region: "main", matchedName: false, containerText: "" };
  if (!el) return JSON.stringify(out);
  if (el.tagName === "IFRAME") {
    out.kind = "frame";
  }
  var control = el.closest("a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[role=spinbutton],[role=menuitem]") || (function () {
    var SKIP = /^(main|region|dialog|alertdialog|document|presentation|none|navigation|banner|contentinfo|complementary|article|form|group|list|listitem|row|table|grid|application|generic)$/;
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var rr = (n.getAttribute("role") || "").toLowerCase();
      if (rr && !SKIP.test(rr)) return n;
    }
    return null;
  })() || el;
  var tag = control.tagName;
  var type = (control.getAttribute("type") || "").toLowerCase();
  var role = (control.getAttribute("role") || "").toLowerCase();
  var form = control.form || control.closest("form");
  var isAnchor = tag === "A" && control.hasAttribute("href");
  if (out.kind !== "frame") {
    var isSubmit = form && ((tag === "BUTTON" && (type === "" || type === "submit")) || (tag === "INPUT" && (type === "submit" || type === "image")));
    if (isAnchor) {
      var rawHref = control.getAttribute("href");
      var trimmed = (rawHref || "").trim().toLowerCase();
      var jsMethod = control.hasAttribute("data-method") || control.hasAttribute("data-turbo-method");
      if (trimmed === "" || trimmed === "#" || trimmed.indexOf("javascript:") === 0 || jsMethod) out.kind = "script";
      else out.kind = "link";
    } else if (isSubmit) {
      var fm = (control.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase();
      out.kind = fm === "post" ? "post_submit" : "get_submit";
      out.formMethod = fm === "post" ? "post" : "get";
    } else if (role === "tab" || control.hasAttribute("aria-expanded") || tag === "SUMMARY") {
      out.kind = "toggle";
    } else if (type === "radio" || type === "checkbox" || type === "number" || role === "radio" || role === "checkbox" || role === "switch" || role === "option" || role === "spinbutton") {
      out.kind = "option";
    } else {
      out.kind = "script";
    }
  }
  if (isAnchor) out.href = control.getAttribute("href");
  if (out.kind === "post_submit" || out.kind === "get_submit") {
    // formMethod already set
  } else if (form && out.kind !== "link") {
    var m = (form.getAttribute("method") || "get").toLowerCase();
    out.formMethod = m === "post" ? "post" : "get";
  }
  var region = "main", structural = null, anc = control;
  var ad = false;
  while (anc && anc.nodeType === 1) {
    if (isAd(anc)) { ad = true; break; }
    if (!structural) {
      var t = anc.tagName, r = (anc.getAttribute("role") || "").toLowerCase();
      if (t === "HEADER" || r === "banner") structural = "header";
      else if (t === "FOOTER" || r === "contentinfo") structural = "footer";
      else if (t === "NAV" || r === "navigation") structural = "nav";
      else if (t === "ASIDE" || r === "complementary") structural = "aside";
    }
    anc = anc.parentElement;
  }
  out.region = ad ? "ad" : (structural || "main");
  var text = norm(control.getAttribute("aria-label") || control.innerText || control.value || control.getAttribute("title") || control.getAttribute("alt") || "");
  if (!text) { var img = control.querySelector("img[alt]"); if (img) text = norm(img.getAttribute("alt")); }
  var want = norm(STEP_NAME);
  out.matchedName = text.length > 0 && want.length > 0 && (text === want || text.indexOf(want) !== -1 || (text.length >= 4 && (" " + want + " ").indexOf(" " + text + " ") !== -1));
  var container = control.closest("form") || control.closest("section,article,[role=dialog],[role=region],main") || document.body;
  out.containerText = String(container.innerText || "").slice(0, 2000);
  return JSON.stringify(out);
})()`;
}

/** Page probe: does this page hold payment signals in its main content? */
export const PAGE_FACTS_PROBE = `(function () {
  ${AD_HELPER}
  var HOSTS = ${JSON.stringify(PAYMENT_FRAME_HOSTS)};
  var SAVED = new RegExp(${JSON.stringify(SAVED_CARD_PATTERN.source)}, ${JSON.stringify(SAVED_CARD_PATTERN.flags)});
  var roots = [];
  var main = document.querySelector("main,[role=main]") || document.body;
  roots.push(main);
  var dialogs = document.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]");
  for (var q = 0; q < dialogs.length; q++) {
    var dd = dialogs[q], inside = false;
    for (var r2 = 0; r2 < roots.length; r2++) if (roots[r2].contains(dd)) inside = true;
    if (!inside) roots.push(dd);
  }
  var clone = document.createElement("div");
  for (var r3 = 0; r3 < roots.length; r3++) clone.appendChild(roots[r3].cloneNode(true));
  var drop = clone.querySelectorAll("header,footer,nav,aside,[role=banner],[role=contentinfo],[role=navigation],[role=complementary],script,style,noscript,[aria-label]");
  for (var i = 0; i < drop.length; i++) {
    var d = drop[i];
    if (!d.parentNode) continue;
    var tg = d.tagName;
    if (tg === "HEADER" || tg === "FOOTER" || tg === "NAV" || tg === "ASIDE" || tg === "SCRIPT" || tg === "STYLE" || tg === "NOSCRIPT" || d.hasAttribute("role") && /^(banner|contentinfo|navigation|complementary)$/i.test(d.getAttribute("role")) || isAd(d)) {
      d.parentNode.removeChild(d);
    }
  }
  var signals = [];
  var inputs = clone.querySelectorAll('input[autocomplete^="cc-"]');
  for (var j = 0; j < inputs.length; j++) signals.push("card field " + inputs[j].getAttribute("autocomplete"));
  var frames = clone.querySelectorAll("iframe");
  for (var k = 0; k < frames.length; k++) {
    var host = "";
    try { host = new URL(frames[k].getAttribute("src") || "", document.baseURI).hostname.toLowerCase(); } catch (e) { host = ""; }
    for (var h = 0; h < HOSTS.length; h++) {
      if (host === HOSTS[h] || host.endsWith("." + HOSTS[h])) { signals.push("payment frame " + host); break; }
    }
  }
  var all = clone.querySelectorAll("*");
  for (var n = 0; n < all.length; n++) all[n].appendChild(document.createTextNode(" "));
  if (SAVED.test(clone.textContent || "")) signals.push("saved card");
  return JSON.stringify({ moneyInPlay: signals.length > 0, moneySignals: signals });
})()`;
