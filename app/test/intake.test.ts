import { describe, expect, it } from "vitest";
import { PhoneContextService } from "../src/channels/phoneContext";
import { CHECKLISTS, fillChecklist, findChecklist, NO_CHECKLIST, prepareRequest } from "../src/channels/voice/intake";
import { voiceSystemPrompt } from "../src/channels/voice/prompt";
import { runVoiceTool } from "../src/channels/voice/tools";
import { VOICE_PROVIDERS } from "../src/channels/voice/VoiceProvider";
import type { PersonaFact } from "../src/model/types";
import { DEFAULT_SYSTEM_PROMPT } from "../src/runner/tools";

const fact = (key: string, value: string): PersonaFact => ({ key, value, source: "phone", createdAt: "", updatedAt: "" });

describe("intake checklists", () => {
  it("matches a request by keyword and fills remembered items from saved facts", () => {
    const flight = findChecklist("book a flight to Chennai");
    expect(flight?.name).toBe("flight");
    const filled = fillChecklist(flight!, [fact("stops", "nonstop only")]);
    expect(filled.find((i) => i.key === "stops")?.saved).toBe("nonstop only");
    expect(filled.find((i) => i.key === "bags")?.saved).toBeUndefined();
  });

  it("picks each checklist from plain words, and none for a lookup", () => {
    expect(findChecklist("get us a table for four on Friday")?.name).toBe("restaurant");
    expect(findChecklist("two seats for Dune at the IMAX")?.name).toBe("movie tickets");
    expect(findChecklist("order milk and eggs from Safeway")?.name).toBe("store order");
    expect(findChecklist("what's the weather in Edison")).toBeUndefined();
  });

  it("never fills one-off details or trip type and dates from saved facts, and never marks them remember", () => {
    const flight = findChecklist("fly to Chennai")!;
    const filled = fillChecklist(flight, [fact("trip_type", "round trip"), fact("dates", "Dec 20"), fact("travellers", "3")]);
    expect(filled.every((i) => i.saved === undefined)).toBe(true);
    for (const list of CHECKLISTS) {
      for (const item of list.items.filter((i) => i.key === "trip_type" || i.key === "dates")) expect(item.remember).toBe(false);
    }
  });

  it("lists known items, then required items before preferences", () => {
    const text = prepareRequest("book a flight to Chennai", [fact("stops", "nonstop only")]);
    expect(text).toContain("Known from saved details (do not ask; put them in the goal): stops: nonstop only.");
    const asked = [...text.matchAll(/^\d+\. (\w+) \((required|preference)/gm)].map((m) => [m[1], m[2]]);
    expect(asked).toEqual([
      ["trip_type", "required"],
      ["dates", "required"],
      ["travellers", "required"],
      ["bags", "preference"],
      ["time_of_day", "preference"],
    ]);
    expect(text).toContain("bags (preference, default carry-on only, remember): Carry-on only, or a checked bag?");
  });

  it("says there is no checklist when nothing matches", () => {
    expect(prepareRequest("what time does Costco close", [fact("stops", "nonstop only")])).toBe(NO_CHECKLIST);
    expect(NO_CHECKLIST).toBe("No checklist. Ask only for a detail the request cannot run without.");
  });

  it("tells every provider's voice to prepare a request and say what it assumed, not to ask one short question", () => {
    for (const provider of VOICE_PROVIDERS) {
      const prompt = voiceSystemPrompt(provider);
      expect(prompt).toContain("Before start_task for anything to be booked, bought or reserved, call prepare_request");
      expect(prompt).toContain("Ask at most two preference items, highest first");
      expect(prompt).toContain("Ask one question per turn, and offer the default");
      expect(prompt).toContain("For a plain lookup (weather, a price, opening hours) ask nothing");
      expect(prompt).toContain("with the defaults as 'Assumed: ...'");
      expect(prompt).toContain("never save trip_type or dates");
      expect(prompt).toContain("In group mode, ask these questions only to the person who made the request.");
      expect(prompt).not.toContain("ask one short question first");
    }
  });

  it("tells the lead to repeat the assumptions in finish", () => {
    expect(DEFAULT_SYSTEM_PROMPT).toContain('When the request says "Assumed: ...", those are defaults the owner did not choose.');
    expect(DEFAULT_SYSTEM_PROMPT).toContain('list them in the `finish` summary ("I assumed carry-on only")');
  });

  it("answers the prepare_request voice tool from the caller's own saved facts", async () => {
    const context = new PhoneContextService({
      listFacts: async () => [fact("bags", "one checked bag")],
      setFact: async () => undefined,
      recentEpisodes: async () => [],
      currentActivity: async () => "idle",
    });
    const caller = { kind: "user" as const, runner: {} as never, context };
    expect(await runVoiceTool("prepare_request", { request: "find me a flight to Austin" }, caller, "c1")).toContain("bags: one checked bag");
    expect(await runVoiceTool("prepare_request", { request: "  " }, caller, "c1")).toBe("Tell me the caller's request first.");
  });
});
