/** run_script bodies the lead writes, with the primitive calls each makes and how it ends. */
export interface ScriptCall {
  /** The primitive: search, decide, read, open, act, observe, seek, note, sleep. */
  name: string;
  site?: string;
  medianMs: number;
  /** Calls with the same group number run side by side (`parallel`). */
  group?: number;
  status?: "ok" | "error" | "blocked";
  gate?: { rule: string; decision: "allowed" | "approval" | "refused" };
}

export interface ScriptTemplate {
  purpose: string;
  code: string;
  calls: ScriptCall[];
  outcome: string;
  returned: string | null;
}

export const SCRIPT_TEMPLATES: Record<string, ScriptTemplate[]> = {
  prices: [
    {
      purpose: "read the price on three stores at once",
      code: `const hits = await search([
  "PS5 Pro price Best Buy",
  "PS5 Pro price Target",
  "PS5 Pro price Walmart",
]);
const urls = hits.slice(0, 3).map((h) => h.url);
const pages = await parallel(
  () => read([urls[0]], "current price and stock for PS5 Pro"),
  () => read([urls[1]], "current price and stock for PS5 Pro"),
  () => read([urls[2]], "current price and stock for PS5 Pro"),
);
const prices = pages.map((p, i) => ({
  site: new URL(urls[i]).hostname,
  text: p[0].excerpts.join(" ").slice(0, 400),
}));
note("price on three sites", JSON.stringify(prices));
return prices;`,
      calls: [
        { name: "search", medianMs: 2100 },
        { name: "read", site: "bestbuy.com", medianMs: 3200, group: 1 },
        { name: "read", site: "target.com", medianMs: 2800, group: 1 },
        { name: "read", site: "walmart.com", medianMs: 3900, group: 1 },
        { name: "note", medianMs: 12 },
      ],
      outcome: "ok",
      returned: `[{"site":"bestbuy.com","text":"PlayStation 5 Pro Console $699.99 In stock for pickup at Emeryville"},{"site":"target.com","text":"PS5 Pro $679.99 Sold out at nearby stores; ships by Dec 12"},{"site":"walmart.com","text":"PlayStation 5 Pro $689.00 Delivery tomorrow"}]`,
    },
  ],
  showtimes: [
    {
      purpose: "count back-row seats at three theaters",
      code: `await open("https://www.fandango.com/94704_movietimes");
const page = await observe();
const theaters = page.items
  .filter((i) => i.role === "link" && /AMC|Regal|Cinemark/.test(i.name))
  .slice(0, 3);
const seats = [];
for (const t of theaters) {
  await act([{ kind: "click", ref: t.ref }]);
  const view = await observe();
  const rows = view.text.match(/Row [K-M][^\\n]*available/g) ?? [];
  seats.push({ theater: t.name, backRow: rows.length });
}
note("back-row seats per theater", JSON.stringify(seats));
return seats.sort((a, b) => b.backRow - a.backRow)[0];`,
      calls: [
        { name: "open", site: "fandango.com", medianMs: 2600, gate: { rule: "plain-navigation", decision: "allowed" } },
        { name: "observe", site: "fandango.com", medianMs: 1300 },
        { name: "act", site: "fandango.com", medianMs: 2200, gate: { rule: "buy-tickets-link", decision: "allowed" } },
        { name: "observe", site: "fandango.com", medianMs: 1400 },
        { name: "act", site: "fandango.com", medianMs: 2100, gate: { rule: "buy-tickets-link", decision: "allowed" } },
        { name: "observe", site: "fandango.com", medianMs: 1500 },
        { name: "act", site: "fandango.com", medianMs: 2300, gate: { rule: "buy-tickets-link", decision: "allowed" } },
        { name: "observe", site: "fandango.com", medianMs: 1300 },
        { name: "note", medianMs: 10 },
      ],
      outcome: "ok",
      returned: `{"theater":"AMC Bay Street 16","backRow":14}`,
    },
  ],
  fares: [
    {
      purpose: "compare fares on three sites side by side",
      code: `const sites = ["google.com/travel/flights", "kayak.com", "united.com"];
const found = await search(sites.map((s) => \`SFO to JFK Dec 20 return Dec 27 \${s}\`));
const pages = await parallel(
  ...found.slice(0, 3).map((h) => () => read([h.url], "cheapest round trip fare, airline, stops", { fresh: true })),
);
const best = await decide(
  "Which fare is cheapest for one adult, economy, at most one stop?",
  { evidence: pages.map((p) => p[0].excerpts.join(" ")) },
);
note("cheapest fare", best.answer);
return best;`,
      calls: [
        { name: "search", medianMs: 2300 },
        { name: "read", site: "google.com", medianMs: 4100, group: 1 },
        { name: "read", site: "kayak.com", medianMs: 5200, group: 1 },
        { name: "read", site: "united.com", medianMs: 3600, group: 1 },
        { name: "decide", medianMs: 3800 },
        { name: "note", medianMs: 9 },
      ],
      outcome: "ok",
      returned: `{"answer":"Alaska via Kayak, $412 round trip, nonstop both ways","confidence":"high"}`,
    },
    {
      purpose: "compare fares, retry the site that needs a browser",
      code: `const found = await search(["SFO JFK Dec 20 27 round trip cheapest"]);
const pages = await parallel(
  () => read([found[0].url], "cheapest round trip fare"),
  () => read([found[1].url], "cheapest round trip fare"),
);
if (pages.some((p) => p[0].needs_browser)) {
  await open(found[1].url);
  const view = await observe();
  note("fare from browser", view.text.slice(0, 300));
}
return pages.map((p) => p[0].excerpts[0]);`,
      calls: [
        { name: "search", medianMs: 2000 },
        { name: "read", site: "google.com", medianMs: 3900, group: 1 },
        { name: "read", site: "kayak.com", medianMs: 2100, group: 1, status: "error" },
        { name: "open", site: "kayak.com", medianMs: 3100, gate: { rule: "plain-navigation", decision: "allowed" } },
        { name: "observe", site: "kayak.com", medianMs: 1700 },
      ],
      outcome: "needs_handoff",
      returned: null,
    },
  ],
  booking: [
    {
      purpose: "fill the reservation form up to the confirm step",
      code: `await open("https://www.opentable.com/r/chez-panisse-berkeley");
await act([
  { kind: "click", text: "2 people" },
  { kind: "click", text: "Sat, Dec 13" },
  { kind: "click", text: "7:30 PM" },
]);
const form = await observe();
note("slot held", form.text.match(/held for \\d+ minutes/)?.[0] ?? "no hold");
await act([{ kind: "click", text: "Complete reservation" }]);
return "reserved";`,
      calls: [
        { name: "open", site: "opentable.com", medianMs: 2900, gate: { rule: "plain-navigation", decision: "allowed" } },
        { name: "act", site: "opentable.com", medianMs: 4100, gate: { rule: "form-fill", decision: "allowed" } },
        { name: "observe", site: "opentable.com", medianMs: 1400 },
        { name: "note", medianMs: 11 },
        { name: "act", site: "opentable.com", medianMs: 300, status: "blocked", gate: { rule: "commitment", decision: "approval" } },
      ],
      outcome: "paused_for_approval",
      returned: null,
    },
  ],
  tickets: [
    {
      purpose: "list the cheapest pairs of seats on two resale sites",
      code: `const pages = await parallel(
  () => read(["https://www.stubhub.com/golden-state-warriors-tickets"], "two adjacent seats Dec 18, price each"),
  () => read(["https://seatgeek.com/warriors-tickets"], "two adjacent seats Dec 18, price each"),
);
const listings = pages.flatMap((p) => p[0].excerpts);
const under = listings.filter((l) => Number(l.match(/\\$(\\d+)/)?.[1]) < 150);
note("pairs under $150", String(under.length));
return under.slice(0, 5);`,
      calls: [
        { name: "read", site: "stubhub.com", medianMs: 4300, group: 1 },
        { name: "read", site: "seatgeek.com", medianMs: 3500, group: 1 },
        { name: "note", medianMs: 10 },
      ],
      outcome: "ok",
      returned: `["Sec 214 Row 9, 2 seats, $138 each (SeatGeek)","Sec 222 Row 3, 2 seats, $142 each (StubHub)","Sec 210 Row 14, 2 seats, $129 each (SeatGeek)"]`,
    },
    {
      purpose: "message the seller to hold the seats",
      code: `await open("https://www.stubhub.com/event/warriors-dec-18");
await act([{ kind: "click", text: "Sec 210 Row 14" }]);
await act([{ kind: "click", text: "Message seller" }]);
return "asked";`,
      calls: [
        { name: "open", site: "stubhub.com", medianMs: 3300, gate: { rule: "plain-navigation", decision: "allowed" } },
        { name: "act", site: "stubhub.com", medianMs: 2600, gate: { rule: "buy-tickets-link", decision: "allowed" } },
        { name: "act", site: "stubhub.com", medianMs: 200, status: "blocked", gate: { rule: "send-message", decision: "refused" } },
      ],
      outcome: "blocked",
      returned: null,
    },
  ],
  scroll: [
    {
      purpose: "scroll the listing until the 6 pm slot shows",
      code: `await open("https://www.zocdoc.com/dentist/dr-amy-lin-38211");
const found = await seek("an open 6:00 pm appointment next week", 8);
if (!found.found) {
  await sleep(1500);
  return await seek("any evening appointment next week", 6);
}
return found;`,
      calls: [
        { name: "open", site: "zocdoc.com", medianMs: 3100, gate: { rule: "plain-navigation", decision: "allowed" } },
        { name: "seek", site: "zocdoc.com", medianMs: 14_000 },
        { name: "sleep", medianMs: 1500 },
        { name: "seek", site: "zocdoc.com", medianMs: 11_000 },
      ],
      outcome: "ok",
      returned: `{"found":true,"text":"Tue Dec 16, 6:10 PM available","moves":5}`,
    },
    {
      purpose: "page through results until the right clinic shows",
      code: `await open("https://www.zocdoc.com/search?dr_specialty=dentist&address=94704");
for (let page = 1; page <= 30; page++) {
  const v = await observe();
  if (/Lin Family Dental/.test(v.text)) return v.url;
  await act([{ kind: "click", text: "Next" }]);
}
return null;`,
      calls: [
        { name: "open", site: "zocdoc.com", medianMs: 3000, gate: { rule: "plain-navigation", decision: "allowed" } },
        ...Array.from({ length: 19 }, (_, i): ScriptCall =>
          i % 2 === 0 ? { name: "observe", site: "zocdoc.com", medianMs: 1300 } : { name: "act", site: "zocdoc.com", medianMs: 1900, gate: { rule: "plain-navigation", decision: "allowed" } },
        ),
      ],
      outcome: "timeout",
      returned: null,
    },
  ],
};
