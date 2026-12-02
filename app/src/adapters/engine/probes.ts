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

/**
 * A saved card shown by brand plus last four: "Visa ending 4242", "Visa •••• 4242",
 * "Mastercard ●●●● ●●●● 1234", "Amex XXXX-XXXX-XXXX-1234". Mask runs may be bullets
 * (• · ● ∙), asterisks or x/X groups, separated by spaces or dashes. The page probe
 * collapses whitespace before testing, so the brand and digits may sit in separate elements.
 */
export const SAVED_CARD_PATTERN =
  /\b(visa|master ?card|amex|american express|discover)\b[^\n]{0,40}?(?:\bending(?: in)?\s*|(?:[•*·●∙]{2,}|\bx{2,})(?:[\s-]*(?:[•*·●∙]{2,}|x{2,}))*[\s-]*)\d{4}\b/i;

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
  // True when needle occurs in hay as whole words ("go" is in "go now", not in "google").
  function containsWord(hay, needle) {
    var WORD = /[\\p{L}\\p{N}_]/u;
    var from = 0, i;
    while ((i = hay.indexOf(needle, from)) !== -1) {
      var before = i === 0 ? "" : hay.charAt(i - 1), after = hay.charAt(i + needle.length);
      var startOk = !before || !WORD.test(before) || !WORD.test(needle.charAt(0));
      var endOk = !after || !WORD.test(after) || !WORD.test(needle.charAt(needle.length - 1));
      if (startOk && endOk) return true;
      from = i + 1;
    }
    return false;
  }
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
      // A link counts only when it resolves to a real http(s) address on another page
      // and nothing marks it as a script-driven button.
      var proto = "", resolved = "";
      try { var u = new URL(control.getAttribute("href") || "", document.baseURI); proto = u.protocol; u.hash = ""; resolved = u.href; } catch (e) { proto = ""; }
      var here = String(location.href).split("#")[0];
      var jsMethod = control.hasAttribute("data-method") || control.hasAttribute("data-turbo-method");
      var scripted = jsMethod || role === "button" || control.hasAttribute("onclick");
      if ((proto === "http:" || proto === "https:") && !scripted && resolved !== here) out.kind = "link";
      else out.kind = "script";
    } else if (isSubmit) {
      // Only an explicit GET opens a page; a missing method (often a JS-handled form),
      // "dialog" or anything else is treated as script.
      var fmAttr = control.hasAttribute("formmethod") ? control.getAttribute("formmethod") : form.getAttribute("method");
      var fm = String(fmAttr || "").trim().toLowerCase();
      if (fm === "post") { out.kind = "post_submit"; out.formMethod = "post"; }
      else if (fm === "get" && !form.hasAttribute("onsubmit")) { out.kind = "get_submit"; out.formMethod = "get"; }
      else { out.kind = "script"; out.formMethod = fm === "get" ? "get" : null; }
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
  } else if (isSubmit) {
    // formMethod set above (explicit method only)
  } else if (form && out.kind !== "link") {
    var m = String(form.getAttribute("method") || "").trim().toLowerCase();
    out.formMethod = m === "post" ? "post" : m === "get" ? "get" : null;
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
  out.matchedName = text.length > 0 && want.length > 0 && (text === want || containsWord(text, want) || (text.length >= 4 && containsWord(want, text)));
  // The amount may only come from the control's own section; never the whole page.
  var container = control.closest("form") || control.closest("section,article,dialog,[role=dialog],[role=alertdialog],[role=region],main,[role=main]");
  var ctext = container ? String(container.innerText || "") : "";
  // Totals usually sit near the end (just above the button), so keep the tail.
  out.containerText = ctext.length > 2000 ? ctext.slice(ctext.length - 2000) : ctext;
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
  // Landmark chrome (header/footer/nav/aside) is dropped only at the top level: one
  // nested inside main, a dialog or a form is part of the content and stays.
  function inContent(e) {
    for (var a = e.parentElement; a && a !== clone; a = a.parentElement) {
      var at = a.tagName, ar = (a.getAttribute("role") || "").toLowerCase();
      if (at === "MAIN" || at === "DIALOG" || at === "FORM" || ar === "main" || ar === "dialog" || ar === "alertdialog" || a.getAttribute("aria-modal") === "true") return true;
    }
    return false;
  }
  var drop = clone.querySelectorAll("header,footer,nav,aside,[role=banner],[role=contentinfo],[role=navigation],[role=complementary],script,style,noscript,[aria-label]");
  for (var i = 0; i < drop.length; i++) {
    var d = drop[i];
    if (!d.parentNode) continue;
    var tg = d.tagName;
    var landmark = tg === "HEADER" || tg === "FOOTER" || tg === "NAV" || tg === "ASIDE" || d.hasAttribute("role") && /^(banner|contentinfo|navigation|complementary)$/i.test(d.getAttribute("role"));
    if (tg === "SCRIPT" || tg === "STYLE" || tg === "NOSCRIPT" || isAd(d) || landmark && !inContent(d)) {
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
  // Card logos are often images: "<img alt=Visa> •••• 4242".
  var imgs = clone.querySelectorAll("img[alt]");
  for (var g = 0; g < imgs.length; g++) {
    if (imgs[g].parentNode) imgs[g].parentNode.insertBefore(document.createTextNode(" " + imgs[g].getAttribute("alt") + " "), imgs[g]);
  }
  var all = clone.querySelectorAll("*");
  for (var n = 0; n < all.length; n++) all[n].appendChild(document.createTextNode(" "));
  var scanned = String(clone.textContent || "").replace(/\\s+/g, " ");
  if (SAVED.test(scanned)) signals.push("saved card");
  return JSON.stringify({ moneyInPlay: signals.length > 0, moneySignals: signals });
})()`;
