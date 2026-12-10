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
  /\b(visa|master ?card|amex|american express|discover)\b[^\n]{0,40}?(?:\bending(?: in)?\s*|(?:[•*·●∙]{2,}|\bx{2,})(?:[\s-]+(?:[•*·●∙]{2,}|x{2,}))*[\s-]*)\d{4}\b/i;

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

/** Elements a person can operate: the target probe's control list, also counted by the view probe. */
const CONTROL_SELECTOR =
  "a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[role=spinbutton],[role=menuitem]";

/** What counts as an open pop-up, and how much of it the view probe reports. */
export const POPUP_RULES = {
  /** A dialog-like element must cover at least this share of the viewport. */
  dialogMinShare: 0.05,
  /** A fixed or sticky panel must cover at least this share of the viewport. */
  panelMinShare: 1 / 3,
  maxPopups: 2,
  textCap: 1500,
} as const;

/**
 * When no control lies under a point, the target probe reads the plain element's own text only
 * if it is about button-sized: at most this many characters and this share of the viewport.
 * Larger containers give an empty label, so their text cannot reach the gate's word list.
 */
export const POINT_FALLBACK_RULES = {
  maxChars: 80,
  maxViewportShare: 0.05,
} as const;

/** How many elements of body the panel scan looks at. */
const PANEL_SCAN_LIMIT = 4000;

/** Points per side of the viewport grid whose element stacks the panel scan also walks. */
const PANEL_GRID = 6;

/**
 * JS source: helpers plus `function openPopups() -> Element[]` (largest viewport coverage
 * first; on equal coverage one that scrolls first, then the one drawn on top), shared by the
 * view and scroll probes. Also defines `visRect(e)` (the part of e's box inside the viewport,
 * or null), `isShown(e)` and `popupScrollable(e)`.
 */
export const POPUP_HELPER = `
  var POPUP_RULES = ${JSON.stringify(POPUP_RULES)};
  function visRect(e) {
    var r = e.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var x1 = Math.max(0, r.left), y1 = Math.max(0, r.top);
    var x2 = Math.min(vw, r.right), y2 = Math.min(vh, r.bottom);
    if (x2 <= x1 || y2 <= y1) return null;
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  function isShown(e) {
    if (e.hidden) return false;
    for (var n = e; n && n.nodeType === 1; n = n.parentElement) {
      var cs = getComputedStyle(n);
      if (cs.display === "none") return false;
      if (n === e && (cs.visibility === "hidden" || cs.visibility === "collapse")) return false;
      if (Number(cs.opacity) === 0) return false;
    }
    return true;
  }
  function popupScrolls(e) {
    if (e.scrollHeight <= e.clientHeight + 4) return false;
    return /^(auto|scroll|overlay)$/.test(getComputedStyle(e).overflowY);
  }
  /** The pop-up or one of its first 4,000 descendants has its own scrollbar. */
  function popupScrollable(e) {
    if (popupScrolls(e)) return true;
    var all = e.getElementsByTagName("*");
    for (var i = 0; i < all.length && i < 4000; i++) if (popupScrolls(all[i])) return true;
    return false;
  }
  function openPopups() {
    var vw = window.innerWidth || document.documentElement.clientWidth;
    var vh = window.innerHeight || document.documentElement.clientHeight;
    var vArea = Math.max(1, vw * vh);
    var cands = [];
    function share(e) { var b = visRect(e); return b ? (b.width * b.height) / vArea : 0; }
    var dialogs = document.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]");
    for (var i = 0; i < dialogs.length; i++) {
      var d = dialogs[i];
      if (cands.indexOf(d) < 0 && share(d) >= POPUP_RULES.dialogMinShare && isShown(d)) cands.push(d);
    }
    var checked = new Set();
    function considerPanel(e) {
      if (checked.has(e)) return;
      checked.add(e);
      if (cands.indexOf(e) >= 0) return;
      var pos = getComputedStyle(e).position;
      if (pos !== "fixed" && pos !== "sticky") return;
      if (share(e) < POPUP_RULES.panelMinShare || !isShown(e)) return;
      // An empty backdrop is not a pop-up: it needs text or a control.
      if (!String(e.innerText || "").trim() && !e.querySelector(${JSON.stringify(CONTROL_SELECTOR)})) return;
      cands.push(e);
    }
    var all = document.body ? document.body.getElementsByTagName("*") : [];
    var limit = Math.min(all.length, ${PANEL_SCAN_LIMIT});
    for (var j = 0; j < limit; j++) considerPanel(all[j]);
    // Large pages put pop-ups past the scan limit (fandango.com: element 4,102 of 5,259), so
    // also walk up from what lies at a grid of viewport points, every layer included.
    var GRID = ${PANEL_GRID};
    for (var gx = 0; gx < GRID; gx++) {
      for (var gy = 0; gy < GRID; gy++) {
        var stack = document.elementsFromPoint(((gx + 0.5) * vw) / GRID, ((gy + 0.5) * vh) / GRID);
        for (var s = 0; s < stack.length; s++) {
          for (var n = stack[s]; n && n.nodeType === 1 && n !== document.body && n !== document.documentElement; n = n.parentElement) {
            if (checked.has(n)) break;
            considerPanel(n);
          }
        }
      }
    }
    var outer = cands.filter(function (c) {
      for (var k = 0; k < cands.length; k++) if (cands[k] !== c && cands[k].contains(c)) return false;
      return true;
    });
    var scored = outer.map(function (c) {
      var b = visRect(c);
      var hit = b ? document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) : null;
      return {
        el: c,
        // Rounded as the view probe reports it, so equal reported coverage is a tie.
        coverage: Math.round(share(c) * 1000) / 1000,
        scrollable: popupScrollable(c) ? 1 : 0,
        top: hit && (hit === c || c.contains(hit)) ? 1 : 0,
      };
    });
    // Largest first: a small cookie or privacy banner drawn on top must not outrank the
    // panel the person opened (fandango.com's seat preview under its privacy banner).
    scored.sort(function (a, b) {
      if (a.coverage !== b.coverage) return b.coverage - a.coverage;
      if (a.scrollable !== b.scrollable) return b.scrollable - a.scrollable;
      if (a.top !== b.top) return b.top - a.top;
      // Ties: later in the document is drawn on top.
      return a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : -1;
    });
    return scored.slice(0, POPUP_RULES.maxPopups).map(function (s) { return s.el; });
  }
`;

/**
 * The view probe: marks each open pop-up with data-agent-popup="<token>-<i>" and returns
 * JSON ViewFacts (viewport, pop-ups in openPopups order, visual signals in the focus box,
 * which is the first pop-up's box).
 */
export function buildViewProbe(token: string): string {
  return `(function () {
  var TOKEN = ${JSON.stringify(token)};
  var CONTROLS = ${JSON.stringify(CONTROL_SELECTOR)};
  ${AD_HELPER}
  ${POPUP_HELPER}
  var vw = window.innerWidth || document.documentElement.clientWidth;
  var vh = window.innerHeight || document.documentElement.clientHeight;
  var vArea = vw * vh;
  var old = document.querySelectorAll("[data-agent-popup]");
  for (var o = 0; o < old.length; o++) old[o].removeAttribute("data-agent-popup");
  function rnd(n) { return Math.round(n); }
  function overlap(a, b) {
    var x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
    var x2 = Math.min(a.x + a.width, b.x + b.width), y2 = Math.min(a.y + a.height, b.y + b.height);
    return x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
  }
  function textOf(e) {
    return String(e.innerText || e.textContent || "").replace(/[ \\t\\u00a0]+/g, " ").replace(/ *\\n[\\s]*/g, "\\n").trim();
  }
  function nameOf(e) {
    return String(e.getAttribute("aria-label") || e.innerText || e.textContent || "").replace(/\\s+/g, " ").trim();
  }
  function labelOf(e) {
    var a = (e.getAttribute("aria-label") || "").trim();
    if (a) return a;
    var ids = (e.getAttribute("aria-labelledby") || "").trim();
    if (ids) {
      var parts = ids.split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? nameOf(n) : ""; }).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    var h = e.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]");
    if (h && nameOf(h)) return nameOf(h);
    return e.tagName.toLowerCase() + (e.id ? "#" + e.id : "");
  }
  var CLOSE_RE = /^(close|dismiss|x)\\b|^[\\u00d7\\u2715]|\\bclose\\b/i;
  function closeNameOf(e) {
    var btns = e.querySelectorAll("button,[role=button],a");
    for (var i = 0; i < btns.length; i++) {
      var n = nameOf(btns[i]);
      if (n && CLOSE_RE.test(n)) return n;
    }
    return null;
  }
  var els = openPopups();
  var popups = [], popupEls = [];
  for (var p = 0; p < els.length; p++) {
    var el = els[p], b = visRect(el);
    if (!b) continue;
    var mark = TOKEN + "-" + p;
    el.setAttribute("data-agent-popup", mark);
    popupEls.push(el);
    popups.push({
      label: labelOf(el).slice(0, 200),
      coverage: Math.round((b.width * b.height / vArea) * 1000) / 1000,
      scrollable: popupScrollable(el),
      closeName: closeNameOf(el),
      marker: '[data-agent-popup="' + mark + '"]',
      box: { x: rnd(b.x), y: rnd(b.y), width: rnd(b.width), height: rnd(b.height) },
      text: textOf(el).slice(0, POPUP_RULES.textCap),
    });
  }
  var focus = popups.length ? popups[0].box : { x: 0, y: 0, width: vw, height: vh };
  var focusArea = focus.width * focus.height;
  // With a pop-up open, the page behind it lies under the focus box but is not seen.
  var focusEl = popupEls.length ? popupEls[0] : null;
  function inFocus(e) {
    if (focusEl && !focusEl.contains(e)) return 0;
    var r = e.getBoundingClientRect();
    return overlap({ x: r.left, y: r.top, width: r.width, height: r.height }, focus);
  }
  var canvasArea = 0;
  var canvases = document.getElementsByTagName("canvas");
  for (var c = 0; c < canvases.length; c++) {
    var cr = canvases[c].getBoundingClientRect();
    if (cr.width < 100 || cr.height < 100) continue;
    var vis = visRect(canvases[c]);
    if (!vis || !(inFocus(canvases[c]) > 0) || !isShown(canvases[c])) continue;
    canvasArea += overlap(vis, focus);
  }
  var largeSvgs = 0;
  var svgs = document.getElementsByTagName("svg");
  for (var s = 0; s < svgs.length; s++) {
    var sr = svgs[s].getBoundingClientRect();
    if (sr.width < 200 || sr.height < 200) continue;
    if (inFocus(svgs[s]) > 0 && visRect(svgs[s]) && isShown(svgs[s])) largeSvgs++;
  }
  var AD_LABEL = /advertisement/i;
  function frameIsAd(f) {
    if (AD_LABEL.test(f.getAttribute("title") || "") || AD_LABEL.test(f.getAttribute("aria-label") || "")) return true;
    for (var n = f; n && n.nodeType === 1; n = n.parentElement) if (isAd(n)) return true;
    return false;
  }
  var opaqueFrames = 0;
  var frames = document.getElementsByTagName("iframe");
  for (var f = 0; f < frames.length; f++) {
    var fr = frames[f], frr = fr.getBoundingClientRect();
    if (frr.width < 200 || frr.height < 150) continue;
    if (!(inFocus(fr) > 0) || !visRect(fr) || !isShown(fr) || frameIsAd(fr)) continue;
    var doc = null;
    try { doc = fr.contentDocument; } catch (e) { doc = null; }
    var ftext = doc && doc.body ? String(doc.body.innerText || doc.body.textContent || "").trim() : "";
    if (!doc || ftext.length < 20) opaqueFrames++;
  }
  var textChars = 0;
  if (document.body) {
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var node, seen = 0;
    while ((node = walker.nextNode()) && seen < 5000) {
      seen++;
      var t = String(node.nodeValue || "").trim();
      if (!t) continue;
      var par = node.parentElement;
      if (!par || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(par.tagName)) continue;
      if (inFocus(par) > 0 && getComputedStyle(par).visibility === "visible") textChars += t.length;
    }
  }
  var controls = 0;
  var ctl = document.querySelectorAll(CONTROLS);
  for (var k = 0; k < ctl.length; k++) {
    if (inFocus(ctl[k]) > 0 && visRect(ctl[k]) && getComputedStyle(ctl[k]).visibility === "visible") controls++;
  }
  return JSON.stringify({
    viewport: { width: vw, height: vh },
    popups: popups,
    visual: {
      viewportArea: rnd(vArea),
      focusArea: rnd(focusArea),
      textChars: textChars,
      controls: controls,
      canvasArea: rnd(canvasArea),
      largeSvgs: largeSvgs,
      opaqueFrames: opaqueFrames,
    },
  });
})()`;
}

/** Where a scroll goes, as found by the scroll probe. */
export interface ScrollResolution {
  scope: "popup" | "element" | "page";
  /** CSS selector of the marked container; null scrolls the page. */
  selector: string | null;
  amount: number;
}

/** Pixels a page scroll moves (today's amount). */
export const PAGE_SCROLL_AMOUNT = 1000;

/**
 * The scroll probe: finds the container a scroll should move and marks it with
 * data-agent-scroll="<marker>". Starts at the element under `point` (viewport CSS px)
 * when given, else at the topmost open pop-up that scrolls, else scrolls the page. Returns JSON
 * ScrollResolution.
 */
export function buildScrollTargetProbe(point: { x: number; y: number } | null, marker: string): string {
  return `(function () {
  var POINT = ${JSON.stringify(point)};
  var MARK = ${JSON.stringify(marker)};
  ${POPUP_HELPER}
  var old = document.querySelectorAll("[data-agent-scroll]");
  for (var o = 0; o < old.length; o++) old[o].removeAttribute("data-agent-scroll");
  var PAGE = { scope: "page", selector: null, amount: ${PAGE_SCROLL_AMOUNT} };
  function isPage(e) {
    return !e || e === document.scrollingElement || e === document.documentElement || e === document.body;
  }
  function scrolls(e) {
    if (isPage(e) || e.scrollHeight <= e.clientHeight + 4) return false;
    return /^(auto|scroll|overlay)$/.test(getComputedStyle(e).overflowY);
  }
  function scrollingAncestor(e) {
    for (var n = e; n && n.nodeType === 1; n = n.parentElement) {
      if (isPage(n)) return null;
      if (scrolls(n)) return n;
    }
    return null;
  }
  function largestScrollingDescendant(e) {
    var best = null, bestArea = 0;
    var all = e.getElementsByTagName("*");
    for (var i = 0; i < all.length && i < 4000; i++) {
      if (!scrolls(all[i])) continue;
      var b = visRect(all[i]);
      var area = b ? b.width * b.height : 0;
      if (area > bestArea) { best = all[i]; bestArea = area; }
    }
    return best;
  }
  var popups = openPopups();
  var chosen = null;
  if (POINT) {
    chosen = scrollingAncestor(document.elementFromPoint(POINT.x, POINT.y));
  } else {
    // First pop-up that scrolls: a banner that does not scroll must not send it to the page.
    for (var q = 0; q < popups.length && !chosen; q++) {
      chosen = scrollingAncestor(popups[q]) || largestScrollingDescendant(popups[q]);
    }
  }
  if (!chosen) return JSON.stringify(PAGE);
  chosen.setAttribute("data-agent-scroll", MARK);
  var inPopup = false;
  for (var p = 0; p < popups.length; p++) if (popups[p] === chosen || popups[p].contains(chosen)) inPopup = true;
  return JSON.stringify({
    scope: inPopup ? "popup" : "element",
    selector: '[data-agent-scroll="' + MARK + '"]',
    amount: Math.max(1, Math.round(chosen.clientHeight * 0.8)),
  });
})()`;
}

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
  var control = el.closest(${JSON.stringify(CONTROL_SELECTOR)}) || (function () {
    var SKIP = /^(main|region|dialog|alertdialog|document|presentation|none|navigation|banner|contentinfo|complementary|article|form|group|list|listitem|row|table|grid|application|generic)$/;
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var rr = (n.getAttribute("role") || "").toLowerCase();
      if (rr && !SKIP.test(rr)) return n;
    }
    return null;
  })();
  // Nothing a person operates is there: the label can only come from the element itself.
  var fallback = !control;
  if (fallback) control = el;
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
  if (fallback && text) {
    // A plain container's text is the text of everything inside it (a card's "Buy Tickets"
    // link, say), not what the point is. Keep it only for something button-sized.
    var fb = control.getBoundingClientRect();
    var fvw = window.innerWidth || document.documentElement.clientWidth;
    var fvh = window.innerHeight || document.documentElement.clientHeight;
    if (text.length > ${POINT_FALLBACK_RULES.maxChars} || fb.width * fb.height > ${POINT_FALLBACK_RULES.maxViewportShare} * fvw * fvh) text = "";
  }
  out.label = text.slice(0, 300);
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

/** Window property where the settle script (Task 3) keeps its counters, e.g. `openRequests`. */
export const SETTLE_GLOBAL = "__agentSettle";

/** Limits of the page-state probe. */
export const PAGE_STATE_RULES = {
  /** Characters of one text block, heading or control name. */
  textCap: 300,
  valueCap: 100,
  maxBlocks: 1500,
  maxElements: 20000,
  maxErrors: 5,
  maxScriptHosts: 30,
  maxLoadingSigns: 5,
} as const;

/** Controls the page view lists: the gate's control list plus field and widget roles. */
const STATE_CONTROL_SELECTOR =
  CONTROL_SELECTOR +
  ",[role=combobox],[role=textbox],[role=searchbox],[role=slider],[role=listbox],[role=menuitemcheckbox],[role=menuitemradio],[role=treeitem]";

/**
 * The page-state probe behind the compact page view. Walks shown elements in reading order,
 * open pop-ups first (plan 1's openPopups order, each pop-up's close button first), and returns
 * JSON blocks (heading, text, control) tagged with their region: popup, ad (labelled as one),
 * header and footer (page-level only, as ARIA's banner and contentinfo), nav, aside, else main.
 * Also open requests (from the settle script's counters, 0 when not installed), failed loads,
 * script hosts, plain loading signs, and money in play (the page-facts probe). Controls carry
 * no ref: the engine joins them to `snapshot -i` by role and name. Password and card field
 * values are never read out.
 */
export const PAGE_STATE_PROBE = `(function () {
  ${AD_HELPER}
  ${POPUP_HELPER}
  var RULES = ${JSON.stringify(PAGE_STATE_RULES)};
  var CONTROLS = ${JSON.stringify(STATE_CONTROL_SELECTOR)};
  var CLOSE_RE = /^(close|dismiss|x)\\b|^[\\u00d7\\u2715]|\\bclose\\b/i;
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, HEAD: 1 };
  var blocks = [], walked = 0, sensitive = false, truncated = false, loading = [];
  var listed = new Set();
  var buf = [], bufRegion = null;
  function clean(s) { return String(s == null ? "" : s).replace(/\\s+/g, " ").trim(); }
  function cap(s, n) { return s.length > n ? s.slice(0, n - 1) + "\\u2026" : s; }
  function flush() {
    if (buf.length && blocks.length < RULES.maxBlocks) {
      var t = clean(buf.join(" "));
      if (t) blocks.push({ region: bufRegion, kind: "text", text: cap(t, RULES.textCap) });
    }
    buf = [];
    bufRegion = null;
  }
  function push(b) {
    flush();
    if (blocks.length < RULES.maxBlocks) blocks.push(b);
    else truncated = true;
  }
  function typeOf(e) { return String(e.getAttribute("type") || "").toLowerCase(); }
  function roleOf(e) {
    var r = clean(e.getAttribute("role")).split(" ")[0].toLowerCase();
    if (r) return r;
    var tag = e.tagName, type = typeOf(e);
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return e.multiple || e.size > 1 ? "listbox" : "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (e.hasAttribute("list")) return "combobox";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    return tag.toLowerCase();
  }
  function textOfNode(n) { return clean(n.innerText || n.textContent); }
  // A control's name from its content, as the accessibility tree reads it: aria-hidden and
  // hidden parts left out (fandango.com's date buttons read "Friday, December 18", not
  // "... FRI DEC 18"), image alt text kept; so it joins to the snapshot's name.
  function transformed(v, tt) {
    if (tt === "uppercase") return v.toUpperCase();
    if (tt === "lowercase") return v.toLowerCase();
    if (tt === "capitalize") return v.replace(/(^|\\s)(\\S)/g, function (m, a, b) { return a + b.toUpperCase(); });
    return v;
  }
  function contentName(e) {
    var out = [], len = 0;
    (function add(n, tt) {
      if (len > RULES.textCap) return;
      if (n.nodeType === 3) {
        var v = transformed(String(n.nodeValue || ""), tt);
        out.push(v);
        len += v.length;
        return;
      }
      if (n.nodeType !== 1 || SKIP[n.tagName]) return;
      var cs = getComputedStyle(n);
      // A block (an absolutely placed sr-only span counts as one) is set off by spaces.
      var block = n !== e && !/^(inline|contents)/.test(cs.display);
      if (n !== e) {
        if (n.getAttribute("aria-hidden") === "true") return;
        if (cs.display === "none" || cs.visibility === "hidden") return;
        if (n.tagName === "IMG") {
          var r = String(n.getAttribute("role") || "").toLowerCase();
          if (r !== "presentation" && r !== "none") out.push(" " + String(n.getAttribute("alt") || "") + " ");
          return;
        }
      }
      if (block) out.push(" ");
      var ch = kids(n);
      for (var i = 0; i < ch.length; i++) add(ch[i], cs.textTransform);
      if (block) out.push(" ");
    })(e, "none");
    return clean(out.join(""));
  }
  function nameOf(e) {
    var ids = clean(e.getAttribute("aria-labelledby"));
    if (ids) {
      var parts = ids.split(" ").map(function (id) { var n = document.getElementById(id); return n ? textOfNode(n) : ""; }).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    var a = clean(e.getAttribute("aria-label"));
    if (a) return a;
    var tag = e.tagName, type = typeOf(e);
    var field = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (field && e.labels && e.labels.length) {
      var l = clean(Array.prototype.map.call(e.labels, textOfNode).join(" "));
      if (l) return l;
    }
    if (tag === "INPUT" && (type === "button" || type === "submit" || type === "reset")) {
      return clean(e.value) || (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
    }
    if (tag === "INPUT" && type === "image") return clean(e.getAttribute("alt"));
    if (!field) {
      var t = contentName(e);
      if (t) return t;
      var img = e.querySelector("img[alt]");
      if (img && clean(img.getAttribute("alt"))) return clean(img.getAttribute("alt"));
    }
    return clean(e.getAttribute("title")) || clean(e.getAttribute("placeholder"));
  }
  function valueOf(e) {
    var tag = e.tagName, type = typeOf(e);
    if (tag === "INPUT") {
      if (/^(checkbox|radio|button|submit|reset|image|file|hidden)$/.test(type)) return "";
      var ac = String(e.getAttribute("autocomplete") || "").toLowerCase();
      if (type === "password" || ac.indexOf("cc-") === 0) {
        if (e.value) { sensitive = true; return "[REDACTED]"; }
        return "";
      }
      return String(e.value || "");
    }
    if (tag === "TEXTAREA") return String(e.value || "");
    if (tag === "SELECT") {
      var o = e.selectedOptions && e.selectedOptions[0];
      return o ? clean(o.label || o.textContent) : "";
    }
    return clean(e.getAttribute("aria-valuetext") || e.getAttribute("aria-valuenow") || "");
  }
  function stateOf(e) {
    var s = [];
    if (e.disabled === true || e.getAttribute("aria-disabled") === "true") s.push("disabled");
    var ex = e.getAttribute("aria-expanded");
    if (e.tagName === "SUMMARY" && e.parentElement && e.parentElement.tagName === "DETAILS") ex = e.parentElement.open ? "true" : "false";
    if (ex === "true") s.push("expanded");
    else if (ex === "false") s.push("collapsed");
    if (e.checked === true || e.getAttribute("aria-checked") === "true") s.push("checked");
    if (e.getAttribute("aria-pressed") === "true") s.push("pressed");
    if (e.getAttribute("aria-selected") === "true") s.push("selected");
    if (e.getAttribute("aria-busy") === "true") s.push("busy");
    return s;
  }
  function control(e, region) {
    var b = { region: region, kind: "control", role: roleOf(e), name: cap(nameOf(e), RULES.textCap) };
    var v = cap(valueOf(e), RULES.valueCap);
    if (v) b.value = v;
    var st = stateOf(e);
    if (st.length) b.state = st;
    return b;
  }
  function isHeading(e) {
    return /^H[1-6]$/.test(e.tagName) || String(e.getAttribute("role") || "").toLowerCase() === "heading";
  }
  function levelOf(e) {
    var m = /^H([1-6])$/.exec(e.tagName);
    if (m) return Number(m[1]);
    var l = Number(e.getAttribute("aria-level"));
    return l > 0 ? l : 2;
  }
  // header and footer are page chrome only outside article, aside, main, nav and section.
  function landmarkOf(e, sectioned) {
    var t = e.tagName, r = String(e.getAttribute("role") || "").toLowerCase();
    if (r === "banner" || (t === "HEADER" && !sectioned)) return "header";
    if (r === "contentinfo" || (t === "FOOTER" && !sectioned)) return "footer";
    if (t === "NAV" || r === "navigation") return "nav";
    if (t === "ASIDE" || r === "complementary") return "aside";
    return null;
  }
  function kids(e) {
    if (e.shadowRoot) return e.shadowRoot.childNodes;
    if (e.tagName === "SLOT" && e.assignedNodes) {
      var a = e.assignedNodes({ flatten: true });
      if (a.length) return a;
    }
    return e.childNodes;
  }
  function noteLoading(e, region, shown) {
    if (!shown || loading.length >= RULES.maxLoadingSigns || (region !== "main" && region !== "popup")) return;
    var r = String(e.getAttribute("role") || "").toLowerCase();
    var label = cap(clean(e.getAttribute("aria-label")) || e.tagName.toLowerCase(), 80);
    if (r === "progressbar" || e.tagName === "PROGRESS") loading.push({ kind: "progressbar", detail: label });
    else if (e.getAttribute("aria-busy") === "true") loading.push({ kind: "busy", detail: label });
  }
  function walk(e, region, sectioned, noText) {
    if (walked++ > RULES.maxElements || blocks.length >= RULES.maxBlocks) {
      truncated = true;
      return;
    }
    var tag = e.tagName;
    if (SKIP[tag]) return;
    if (region !== "popup" && popupSet.has(e)) return;
    var cs = getComputedStyle(e);
    if (cs.display === "none") return;
    var choice = tag === "INPUT" && /^(checkbox|radio)$/.test(typeOf(e));
    // A styled checkbox or radio often hides its real input; it still counts.
    if (Number(cs.opacity) === 0 && !choice) return;
    if (region === "main" || region === "header" || region === "footer" || region === "nav" || region === "aside") {
      if (isAd(e)) region = "ad";
      else if (region === "main") region = landmarkOf(e, sectioned) || "main";
    }
    var role = String(e.getAttribute("role") || "").toLowerCase();
    if (/^(ARTICLE|ASIDE|MAIN|NAV|SECTION)$/.test(tag) || role === "main" || role === "region") sectioned = true;
    var shown = cs.visibility === "visible";
    noteLoading(e, region, shown);
    var r = null;
    function hasBox() {
      if (!r) r = e.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    }
    if (e.matches(CONTROLS)) {
      if (!listed.has(e) && shown && (choice || hasBox())) {
        listed.add(e);
        push(control(e, region));
      }
      noText = true;
    } else if (isHeading(e)) {
      var ht = textOfNode(e);
      if (shown && ht && hasBox()) push({ region: region, kind: "heading", text: cap(ht, RULES.textCap), level: levelOf(e) });
      noText = true;
    }
    if (tag.toLowerCase() === "svg") noText = true;
    var isBlock = !/^(inline|contents)/.test(cs.display);
    if (isBlock) flush();
    var ch = kids(e);
    for (var i = 0; i < ch.length; i++) {
      var c = ch[i];
      if (c.nodeType === 1) walk(c, region, sectioned, noText);
      else if (c.nodeType === 3 && !noText && shown && String(c.nodeValue || "").trim() && hasBox()) {
        if (bufRegion !== null && bufRegion !== region) flush();
        bufRegion = region;
        buf.push(c.nodeValue);
      }
    }
    if (isBlock) flush();
  }
  var popups = openPopups();
  var popupSet = new Set(popups);
  for (var p = 0; p < popups.length; p++) {
    var btns = popups[p].querySelectorAll("button,[role=button],a");
    for (var q = 0; q < btns.length; q++) {
      var cn = nameOf(btns[q]);
      if (cn && CLOSE_RE.test(cn) && isShown(btns[q]) && visRect(btns[q])) {
        listed.add(btns[q]);
        push(control(btns[q], "popup"));
        break;
      }
    }
    walk(popups[p], "popup", false, false);
    flush();
  }
  if (document.body) walk(document.body, "main", false, false);
  flush();
  var errors = [];
  try {
    var entries = performance.getEntriesByType("navigation").concat(performance.getEntriesByType("resource"));
    for (var k = 0; k < entries.length && errors.length < RULES.maxErrors; k++) {
      var st = Number(entries[k].responseStatus || 0);
      if (st < 400) continue;
      try { var u = new URL(entries[k].name); errors.push(st + " " + u.host + u.pathname.slice(0, 80)); } catch (e1) { errors.push(String(st)); }
    }
  } catch (e2) { errors = []; }
  var hosts = [];
  var scripts = document.querySelectorAll("script[src]");
  for (var s = 0; s < scripts.length && hosts.length < RULES.maxScriptHosts; s++) {
    try {
      var h = new URL(scripts[s].getAttribute("src"), document.baseURI).hostname.toLowerCase();
      if (h && hosts.indexOf(h) < 0) hosts.push(h);
    } catch (e3) { /* unparsable src */ }
  }
  var counters = window[${JSON.stringify(SETTLE_GLOBAL)}];
  var open = counters && Number(counters.openRequests) > 0 ? Number(counters.openRequests) : 0;
  var money = null;
  try { money = JSON.parse(${PAGE_FACTS_PROBE}).moneyInPlay === true; } catch (e4) { money = null; }
  return JSON.stringify({
    url: String(location.href),
    title: String(document.title || ""),
    openRequests: open,
    dialogs: [],
    loadErrors: errors,
    blocks: blocks,
    scriptHosts: hosts,
    loadingSigns: loading,
    moneyInPlay: money,
    sensitive: sensitive,
    truncated: truncated,
  });
})()`;

/** Requests older than this are not waited for (long polls, slow trackers). */
export const SETTLE_FRESH_REQUEST_MS = 1500;

/**
 * The settle script (spec §6 idea 3), as one `eval` that returns a promise of JSON
 * SettleResult. On first run in a document it installs, under `window.__agentSettle`, a
 * MutationObserver that leaves out attribute and text writes that change nothing, and fetch
 * and XHR counters (fetch counts until its headers arrive, so event streams and long bodies
 * are not waited for; WebSockets, EventSource and media are not counted). Then it waits for
 * `quietMs` with no DOM change and no open request younger than 1.5 s, at most `maxMs`, or
 * `loadingMaxMs` while the document has not finished loading. `started` says whether the last
 * step began something: a new document or address since the last settle, requests started in
 * the last 1.5 s or during the wait, or a document still being parsed.
 */
export function buildSettleScript(opts: { quietMs: number; maxMs: number; loadingMaxMs: number }): string {
  return `(function () {
  var OPTS = ${JSON.stringify(opts)};
  var FRESH = ${SETTLE_FRESH_REQUEST_MS};
  var G = ${JSON.stringify(SETTLE_GLOBAL)};
  var c = window[G];
  var isNew = !c || c.v !== 1;
  if (isNew) {
    c = window[G] = { v: 1, href: String(location.href), openRequests: 0, inflight: {}, nextId: 1, starts: [], lastChange: performance.now(), mutations: 0 };
    var noted = function () { c.lastChange = performance.now(); };
    try {
      new MutationObserver(function (list) {
        var n = 0;
        for (var i = 0; i < list.length; i++) {
          var m = list[i];
          if (m.type === "attributes" && m.target.getAttribute(m.attributeName) === m.oldValue) continue;
          if (m.type === "characterData" && m.target.nodeValue === m.oldValue) continue;
          n++;
        }
        if (n) { c.mutations += n; noted(); }
      }).observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, attributeOldValue: true, characterData: true, characterDataOldValue: true });
    } catch (e0) { /* no observer: quiet is measured from requests alone */ }
    var begin = function () {
      var id = c.nextId++, t = performance.now();
      c.inflight[id] = t;
      c.openRequests++;
      c.starts.push(t);
      if (c.starts.length > 100) c.starts.splice(0, c.starts.length - 100);
      noted();
      return id;
    };
    var end = function (id) {
      if (c.inflight[id] === undefined) return;
      delete c.inflight[id];
      c.openRequests--;
      noted();
    };
    var origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function () {
        var id = begin();
        try {
          return origFetch.apply(this, arguments).then(function (r) { end(id); return r; }, function (err) { end(id); throw err; });
        } catch (err) { end(id); throw err; }
      };
    }
    var X = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (X && typeof X.send === "function") {
      var origSend = X.send;
      X.send = function () {
        var id = begin();
        try { this.addEventListener("loadend", function () { end(id); }); } catch (e1) { end(id); }
        try { return origSend.apply(this, arguments); } catch (err) { end(id); throw err; }
      };
    }
  }
  var t0 = performance.now();
  var href = String(location.href);
  var urlChanged = isNew || c.href !== href;
  c.href = href;
  var mutBase = c.mutations;
  function freshOpen(now) {
    var n = 0;
    for (var k in c.inflight) if (now - c.inflight[k] < FRESH) n++;
    return n;
  }
  return new Promise(function (resolve) {
    function tick() {
      var now = performance.now();
      var limit = document.readyState === "complete" ? OPTS.maxMs : OPTS.loadingMaxMs;
      var quiet = freshOpen(now) > 0 ? 0 : now - Math.max(c.lastChange, t0);
      if (quiet >= OPTS.quietMs || now - t0 >= limit) {
        var requests = 0;
        for (var i = 0; i < c.starts.length; i++) if (c.starts[i] >= t0 - FRESH) requests++;
        resolve(JSON.stringify({
          quietMs: Math.round(Math.max(0, quiet)),
          tookMs: Math.round(now - t0),
          started: { urlChanged: urlChanged || String(location.href) !== href, requests: requests, loading: document.readyState === "loading" },
          mutations: c.mutations - mutBase,
        }));
        c.href = String(location.href);
        return;
      }
      setTimeout(tick, 20);
    }
    tick();
  });
})()`;
}

/** Limits of the loading-signs probe. */
export const LOADING_SIGN_RULES = {
  maxSigns: 5,
  maxCandidates: 400,
  maxTextNodes: 20000,
  /** A "Loading…" text is at most this long. */
  maxText: 40,
  detailCap: 80,
} as const;

/**
 * The loading-signs probe (spec §5.4): spinners, skeleton blocks, progress bars, busy
 * elements and short "Loading…" texts that are shown, inside main content or an open pop-up
 * (plan 1's openPopups). Signs in header and footer (page-level), nav, aside and ads are left
 * out, as are lazy-loading images and frames. Returns JSON LoadingSign[], outermost sign first.
 * Disabled buttons are not a sign here: many pages keep a button disabled until a choice is
 * made, so only a pattern's move can name them.
 */
export const LOADING_SIGNS_PROBE = `(function () {
  ${AD_HELPER}
  ${POPUP_HELPER}
  var RULES = ${JSON.stringify(LOADING_SIGN_RULES)};
  var SPIN = { spinner: 1, spin: 1, spinning: 1, loader: 1, loading: 1, preloader: 1 };
  var SKEL = { skeleton: 1, shimmer: 1 };
  var TEXT_RE = /^(loading|please wait|one moment)\\b/i;
  var DONE_RE = /\\b(complete|completed|done|finished|failed|error)\\b/i;
  var popups = openPopups();
  var signs = [], found = [];
  function clean(s) { return String(s == null ? "" : s).replace(/\\s+/g, " ").trim(); }
  function cap(s) { return s.length > RULES.detailCap ? s.slice(0, RULES.detailCap - 1) + "\\u2026" : s; }
  function words(s) {
    return String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/).filter(Boolean);
  }
  function inContent(e) {
    for (var p = 0; p < popups.length; p++) if (popups[p] === e || popups[p].contains(e)) return true;
    var chrome = null;
    for (var n = e; n && n.nodeType === 1 && n !== document.body; n = n.parentElement) {
      if (isAd(n)) return false;
      var t = n.tagName, r = String(n.getAttribute("role") || "").toLowerCase();
      if (t === "NAV" || r === "navigation" || t === "ASIDE" || r === "complementary") return false;
      if (r === "banner" || r === "contentinfo") return false;
      if (t === "HEADER" || t === "FOOTER") chrome = chrome || n;
      else if (chrome && (/^(ARTICLE|MAIN|SECTION)$/.test(t) || r === "main" || r === "region")) chrome = null;
    }
    return chrome === null;
  }
  function hasBox(e) {
    var r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  }
  function inFound(e) {
    for (var i = 0; i < found.length; i++) if (found[i] === e || found[i].contains(e)) return true;
    return false;
  }
  function detailOf(e) {
    var label = clean(e.getAttribute("aria-label"));
    var cls = clean(e.getAttribute("class")).split(" ")[0];
    return cap(label || (e.tagName.toLowerCase() + (cls ? "." + cls : "")));
  }
  function add(e, kind, detail) {
    if (signs.length >= RULES.maxSigns) return;
    found.push(e);
    signs.push({ kind: kind, detail: detail });
  }
  var cands = document.querySelectorAll(
    "[class*=spin i],[class*=load i],[class*=skeleton i],[class*=shimmer i],[id*=spin i],[id*=load i],[aria-label*=loading i],[role=progressbar],progress,[aria-busy=true]"
  );
  for (var i = 0; i < cands.length && i < RULES.maxCandidates && signs.length < RULES.maxSigns; i++) {
    var e = cands[i];
    if (e === document.body || e === document.documentElement || inFound(e)) continue;
    if (/^(IMG|IFRAME|VIDEO|AUDIO|SOURCE|PICTURE|SCRIPT|LINK)$/.test(e.tagName)) continue;
    var kind = null;
    var role = String(e.getAttribute("role") || "").toLowerCase();
    if (role === "progressbar" || e.tagName === "PROGRESS") kind = "progressbar";
    else if (e.getAttribute("aria-busy") === "true") kind = "busy";
    else {
      var w = words(e.getAttribute("class")).concat(words(e.id));
      var aria = clean(e.getAttribute("aria-label"));
      if (w.indexOf("lazy") >= 0) continue;
      for (var j = 0; j < w.length && !kind; j++) {
        if (SKEL[w[j]]) kind = "skeleton";
        else if (SPIN[w[j]]) kind = "spinner";
      }
      if (!kind && TEXT_RE.test(aria) && !DONE_RE.test(aria)) kind = "spinner";
    }
    if (!kind || !isShown(e) || !hasBox(e) || !inContent(e)) continue;
    add(e, kind, detailOf(e));
  }
  if (signs.length < RULES.maxSigns && document.body) {
    var tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    var seen = 0;
    for (var tn = tw.nextNode(); tn && seen < RULES.maxTextNodes && signs.length < RULES.maxSigns; tn = tw.nextNode()) {
      seen++;
      var t = clean(tn.nodeValue);
      if (!t || t.length > RULES.maxText || !TEXT_RE.test(t) || DONE_RE.test(t)) continue;
      var host = tn.parentElement;
      if (!host || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(host.tagName) || inFound(host)) continue;
      if (!isShown(host) || !hasBox(host) || !inContent(host)) continue;
      add(host, "text", cap(t));
    }
  }
  return JSON.stringify(signs);
})()`;

/** Most visible text the progress probe hashes; past it only the length changes the fingerprint. */
const PROGRESS_TEXT_CAP = 400_000;

/**
 * The progress probe: address, loading signs, open requests (from the settle counters) and a
 * fingerprint of the visible text (its length and an FNV-1a hash), plus whether each of
 * `find` is in that text (any case). Returns JSON ProgressSnapshot; the text itself stays in the page.
 */
export function buildProgressProbe(find: readonly string[]): string {
  return `(function () {
  var signs = JSON.parse(${LOADING_SIGNS_PROBE});
  var body = document.body;
  var text = body ? String(body.innerText != null ? body.innerText : body.textContent || "") : "";
  var flat = text.replace(/\\s+/g, " ").toLowerCase();
  var h = 0x811c9dc5, n = Math.min(text.length, ${PROGRESS_TEXT_CAP});
  for (var i = 0; i < n; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  var c = window[${JSON.stringify(SETTLE_GLOBAL)}];
  var find = ${JSON.stringify(find.map((f) => f.replace(/\s+/g, " ").toLowerCase()))};
  return JSON.stringify({
    url: String(location.href),
    signs: signs,
    inflight: c && Number(c.openRequests) > 0 ? Number(c.openRequests) : 0,
    textLength: text.length,
    textHash: h.toString(16),
    found: find.map(function (f) { return flat.indexOf(f) >= 0; })
  });
})()`;
}

/** A box in viewport CSS px, as `agent-browser get box` reports it. */
export interface ViewportBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How far (px) an element's box may differ from a ref's box and still be that element. */
const SAME_BOX_SLACK = 2;

/** Longest name a check reports for the thing covering a target or an overlay input. */
const PROBE_NAME_CAP = 80;

/**
 * JS helper: `sameBox(e, B)` (e's box is B, within 2 px), `targetIn(stack, B)` (the first
 * element of an elementsFromPoint stack whose box is B), `short(s)`, `nameOf(e)` and `isControl(e)`.
 * agent-browser refs cannot be read in the page, so a ref's element is found by its box.
 */
const BOX_HELPER = `
  var SLACK = ${SAME_BOX_SLACK}, NAME_CAP = ${PROBE_NAME_CAP};
  var CONTROLS = ${JSON.stringify(CONTROL_SELECTOR)};
  function sameBox(e, B) {
    var r = e.getBoundingClientRect();
    return Math.abs(r.left - B.x) <= SLACK && Math.abs(r.top - B.y) <= SLACK &&
      Math.abs(r.width - B.width) <= SLACK && Math.abs(r.height - B.height) <= SLACK;
  }
  function targetIn(stack, B) {
    for (var i = 0; i < stack.length; i++) if (sameBox(stack[i], B)) return stack[i];
    return null;
  }
  function short(s) {
    var t = String(s || "").replace(/\\s+/g, " ").trim();
    return t.length > NAME_CAP ? t.slice(0, NAME_CAP - 3) + "..." : t;
  }
  function nameOf(e) {
    var a = (e.getAttribute("aria-label") || "").trim();
    if (a) return short(a);
    var ids = (e.getAttribute("aria-labelledby") || "").trim();
    if (ids) {
      var parts = ids.split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? short(n.innerText || n.textContent) : ""; }).filter(Boolean);
      if (parts.length) return short(parts.join(" "));
    }
    if (e.labels && e.labels.length) { var l = short(e.labels[0].innerText || e.labels[0].textContent); if (l) return l; }
    var p = e.getAttribute("placeholder") || e.getAttribute("title") || "";
    if (p.trim()) return short(p);
    if (e.tagName !== "INPUT" && e.tagName !== "TEXTAREA" && e.tagName !== "SELECT") {
      var t = short(e.innerText || e.textContent);
      if (t) return t;
    }
    return short(e.getAttribute("name") || "");
  }
  function isControl(e) { return !!(e.matches && e.matches(CONTROLS)); }
  function fieldAt(B) {
    var stack = document.elementsFromPoint(B.x + B.width / 2, B.y + B.height / 2);
    var hit = targetIn(stack, B);
    if (hit) return hit;
    // A part drawn inside a native field (the Day, Month, Year spin buttons and the picker
    // button of a date input) has its own box; the point then hits the field itself.
    for (var i = 0; i < stack.length; i++) {
      var e = stack[i];
      if (!e.matches || !e.matches("input,select,textarea")) continue;
      var r = e.getBoundingClientRect();
      if (B.x >= r.left - SLACK && B.y >= r.top - SLACK && B.x + B.width <= r.right + SLACK && B.y + B.height <= r.bottom + SLACK) return e;
    }
    return null;
  }
`;

/**
 * The click check (marker CLICKABLE_PROBE): is the element whose box is `box` the one a click at
 * its centre would hit, shown and enabled? With `centre` it first scrolls that element to the
 * middle of the viewport. Returns JSON `{ state: "ok" | "covered" | "disabled" | "hidden" |
 * "offscreen" | "unknown", coveredBy? }`; "unknown" when no element under the point has the box.
 * coveredBy names what lies on top: a control's name, else the pop-up, banner or sticky bar it
 * sits in (label, heading, first button), else its own short text, else its tag.
 */
export function buildClickableProbe(box: ViewportBox, centre: boolean): string {
  return `(function () {
  // CLICKABLE_PROBE
  var B = ${JSON.stringify(box)};
  var CENTRE = ${centre ? "true" : "false"};
  ${BOX_HELPER}
  function out(state, coveredBy) { return JSON.stringify(coveredBy ? { state: state, coveredBy: coveredBy } : { state: state }); }
  var vw = window.innerWidth || document.documentElement.clientWidth;
  var vh = window.innerHeight || document.documentElement.clientHeight;
  if (!(B.width > 0 && B.height > 0)) return out("hidden");
  function centreOf(b) { return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
  function onScreen(p) { return p.x >= 0 && p.y >= 0 && p.x < vw && p.y < vh; }
  var c = centreOf(B);
  if (CENTRE && onScreen(c)) {
    var first = targetIn(document.elementsFromPoint(c.x, c.y), B);
    if (first) {
      first.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      var r = first.getBoundingClientRect();
      B = { x: r.left, y: r.top, width: r.width, height: r.height };
      c = centreOf(B);
    }
  }
  if (!onScreen(c)) return out("offscreen");
  var stack = document.elementsFromPoint(c.x, c.y);
  var target = targetIn(stack, B);
  if (!target) return out("unknown");
  var cs = getComputedStyle(target);
  if (cs.visibility === "hidden" || cs.visibility === "collapse") return out("hidden");
  var ctl = target.closest(CONTROLS) || target;
  if ((ctl.matches && ctl.matches(":disabled")) || ctl.getAttribute("aria-disabled") === "true") return out("disabled");
  var top = stack[0];
  if (!top || top === target || target.contains(top) || top.contains(target)) return out("ok");
  var lab = top.closest("label");
  if (lab && (lab.control === target || lab.contains(target))) return out("ok");
  function coverName(e) {
    var own = e.closest(CONTROLS);
    if (own) { var on = nameOf(own); if (on) return on; }
    for (var n = e; n && n.nodeType === 1 && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      var role = (n.getAttribute("role") || "").toLowerCase();
      var pos = getComputedStyle(n).position;
      var layer = n.tagName === "DIALOG" || role === "dialog" || role === "alertdialog" ||
        n.getAttribute("aria-modal") === "true" || pos === "fixed" || pos === "sticky";
      if (!layer) continue;
      var a = (n.getAttribute("aria-label") || "").trim() || (n.getAttribute("aria-labelledby") ? nameOf(n) : "");
      if (a) return short(a);
      var h = n.querySelector("h1,h2,h3,h4,h5,h6,[role=heading]");
      if (h && short(h.innerText || h.textContent)) return short(h.innerText || h.textContent);
      var btn = n.querySelector("button,[role=button],a[href]");
      if (btn && nameOf(btn)) return nameOf(btn);
      break;
    }
    var t = short(e.innerText || e.textContent);
    if (t) return t;
    var cls = typeof e.className === "string" ? e.className.trim().split(/\\s+/)[0] : "";
    return e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") + (cls ? "." + cls : "");
  }
  return out("covered", coverName(top));
})()`;
}

/** Attribute the typing mark probe puts on the field being typed into. */
export const INPUT_MARK_ATTR = "data-agent-typing";

/**
 * Marks the element whose box is `box` (the field about to be typed into) with
 * data-agent-typing="<token>" (marker INPUT_MARK_PROBE). Returns JSON `{ marked }`.
 */
export function buildInputMarkProbe(box: ViewportBox, token: string): string {
  return `(function () {
  // INPUT_MARK_PROBE
  var B = ${JSON.stringify(box)}, TOKEN = ${JSON.stringify(token)}, ATTR = ${JSON.stringify(INPUT_MARK_ATTR)};
  ${BOX_HELPER}
  var old = document.querySelectorAll("[" + ATTR + "]");
  for (var o = 0; o < old.length; o++) old[o].removeAttribute(ATTR);
  var el = targetIn(document.elementsFromPoint(B.x + B.width / 2, B.y + B.height / 2), B);
  if (!el) {
    var a = document.activeElement;
    if (a && a !== document.body && sameBox(a, B)) el = a;
  }
  if (el) el.setAttribute(ATTR, TOKEN);
  return JSON.stringify({ marked: !!el });
})()`;
}

/**
 * Where the focus is after typing (marker INPUT_STATE_PROBE). Returns JSON `{ active: null }`
 * or `{ active: { isTarget, related, editable, name, value } }`; isTarget is true when the focused
 * element is (inside) the field marked with `token`, or, with no mark, has the box `box`. related
 * is true when it is the target, sits in an open pop-up (openPopups), shares the target's
 * combobox widget, or is linked to the target through aria-controls / aria-owns.
 */
export function buildInputStateProbe(token: string, box: ViewportBox | null): string {
  return `(function () {
  // INPUT_STATE_PROBE
  var TOKEN = ${JSON.stringify(token)}, ATTR = ${JSON.stringify(INPUT_MARK_ATTR)}, B = ${JSON.stringify(box)};
  ${BOX_HELPER}
  ${POPUP_HELPER}
  var a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a || a === document.body || a === document.documentElement) return JSON.stringify({ active: null });
  var mark = document.querySelector("[" + ATTR + '="' + TOKEN + '"]');
  var isTarget = mark ? (mark === a || mark.contains(a)) : (B ? sameBox(a, B) : false);
  if (mark) mark.removeAttribute(ATTR);
  // Typing again where the focus went is only safe when that field belongs to the target: it
  // sits in an open pop-up, is in the same combobox widget, or one names the other in
  // aria-controls / aria-owns.
  function inside(n, e) { return !!(n && (n === e || n.contains(e))); }
  function linked(from, to) {
    var ids = ((from.getAttribute("aria-controls") || "") + " " + (from.getAttribute("aria-owns") || "")).trim();
    if (!ids) return false;
    var list = ids.split(/\\s+/);
    for (var i = 0; i < list.length; i++) if (inside(document.getElementById(list[i]), to)) return true;
    return false;
  }
  var related = isTarget;
  var t = mark || (B ? fieldAt(B) : null);
  if (!related && t) {
    var widgets = [t, t.closest("[role=combobox]")];
    var aw = a.closest("[role=combobox]");
    for (var w = 0; w < widgets.length && !related; w++) {
      var x = widgets[w];
      if (!x) continue;
      if (linked(x, a) || inside(x, a)) related = true;
    }
    if (!related && (linked(a, t) || (aw && aw.contains(t)))) related = true;
  }
  if (!related) {
    try {
      var pops = openPopups();
      for (var p = 0; p < pops.length && !related; p++) if (pops[p].contains(a)) related = true;
    } catch (e) {}
  }
  var NOT_TEXT = /^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/;
  var editable = a.isContentEditable || a.tagName === "TEXTAREA" ||
    (a.tagName === "INPUT" && !NOT_TEXT.test(String(a.type || "").toLowerCase()));
  var value = a.isContentEditable ? String(a.innerText || "") : (a.value === undefined ? "" : String(a.value));
  return JSON.stringify({ active: { isTarget: isTarget, related: related, editable: !!editable, name: nameOf(a), value: value } });
})()`;
}

/**
 * The kind of input whose box is `box` (marker INPUT_KIND_PROBE): native select, native
 * date/time input, combobox (role or autocomplete), plain text field, or other. JSON `{ kind }`;
 * kind "unknown" when no element under the box's centre has that box.
 */
export function buildInputKindProbe(box: ViewportBox): string {
  return `(function () {
  // INPUT_KIND_PROBE
  var B = ${JSON.stringify(box)};
  ${BOX_HELPER}
  var el = fieldAt(B);
  // No element has the box (yet): the layout may still be moving. Not the same as a non-input.
  if (!el) return JSON.stringify({ kind: "unknown" });
  var field = el.matches("input,select,textarea,[contenteditable],[role=combobox],[role=textbox]") ? el
    : (el.querySelector("input,select,textarea") || el.closest("label") && el.closest("label").control || el);
  var tag = field.tagName, type = String(field.getAttribute("type") || "").toLowerCase();
  var role = String(field.getAttribute("role") || "").toLowerCase();
  var kind = "other";
  if (tag === "SELECT") kind = "native_select";
  else if (tag === "INPUT" && /^(date|time|datetime-local|month|week)$/.test(type)) kind = "native_date";
  else if (role === "combobox" || field.hasAttribute("aria-autocomplete") || (tag === "INPUT" && field.hasAttribute("list"))) kind = "combobox";
  else if (tag === "TEXTAREA" || field.isContentEditable || role === "textbox" ||
    (tag === "INPUT" && /^(|text|search|email|tel|url|number|password)$/.test(type))) kind = "text";
  return JSON.stringify({ kind: kind });
})()`;
}

/**
 * Sets a native date or time input to `value` (marker SET_DATE_PROBE): the field whose box is
 * `box`, or the date input a part of it (a spin button, the picker button) sits in. Uses the
 * input's own value setter, then fires input and change as a person's edit would. Returns JSON
 * `{ value }` read back afterwards, or `{ value: null }` when no date input is there.
 */
export function buildSetDateProbe(box: ViewportBox, value: string): string {
  return `(function () {
  // SET_DATE_PROBE
  var B = ${JSON.stringify(box)}, VALUE = ${JSON.stringify(value)};
  ${BOX_HELPER}
  var el = fieldAt(B);
  var type = el ? String(el.getAttribute("type") || "").toLowerCase() : "";
  if (!el || el.tagName !== "INPUT" || !/^(date|time|datetime-local|month|week)$/.test(type)) return JSON.stringify({ value: null });
  var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  el.focus();
  setter.call(el, VALUE);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return JSON.stringify({ value: String(el.value) });
})()`;
}
