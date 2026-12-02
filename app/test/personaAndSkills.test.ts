import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KnowledgeManager } from "../src/model/memory/knowledge";
import {
  containsSensitiveSecret,
  formatPreferenceNote,
  PersonaManager,
} from "../src/model/memory/persona";
import { SkillManager } from "../src/model/memory/skills";
import { FakeStore } from "./fakes/store";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEMO_PROFILE_PATH = path.resolve(__dirname, "../../demo/profile.json");

describe("PersonaManager", () => {
  it("imports nested demo/profile.json fields into persona_facts and formats stable block", async () => {
    const store = new FakeStore();
    const persona = new PersonaManager(store);

    const profile = JSON.parse(
      fs.readFileSync(DEMO_PROFILE_PATH, "utf8"),
    ) as Record<string, unknown>;

    const importedCount = await persona.importProfileFacts(profile);
    expect(importedCount).toBe(8);

    const facts = await persona.getStatedFacts();
    expect(facts.every((f) => f.source === "profile.json")).toBe(true);

    const byKey = new Map(facts.map((f) => [f.key, f.value]));
    expect(byKey.get("name")).toBe("Asha Rao");
    expect(byKey.get("phone")).toBe("+91 98765 43210");
    expect(byKey.get("office.address")).toBe("42 MG Road");
    expect(byKey.get("office.city")).toBe("Bengaluru");
    expect(byKey.get("office.postalCode")).toBe("560001");
    expect(byKey.get("home.address")).toBe("7 Lake View");
    expect(byKey.get("home.city")).toBe("Bengaluru");
    expect(byKey.get("home.postalCode")).toBe("560034");

    await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "airline.example",
      taskId: "task-1",
    });

    const block = await persona.formatStableFactsBlock();
    expect(block).toContain("Owner profile (stated facts):");
    expect(block).toContain("- name: Asha Rao");
    expect(block).toContain("- office.address: 42 MG Road");
    expect(block).not.toContain("aisle seat");
    expect(block).not.toContain("seating");
  });

  it("rejects passcodes, passwords, card numbers, CVV, PIN, OTP, and auth secrets", async () => {
    const store = new FakeStore();
    const persona = new PersonaManager(store);

    const sensitiveSamples = [
      "my passcode is 849201",
      "password: hunter2",
      "4111 1111 1111 1111",
      "4111-1111-1111-1111",
      "5500000000000004",
      "3782 822463 10005",
      "CVV 912",
      "ATM PIN is 4321",
      "OTP 774812",
      "otpauth://totp/Example:asha@example.com?secret=JBSWY3DPEHPK3PXP",
      "authenticator secret JBSWY3DPEHPK3PXP",
      "api key sk-1234567890",
    ];

    for (const sample of sensitiveSamples) {
      expect(containsSensitiveSecret(sample), sample).toBe(true);
      await expect(persona.setStatedFact("note", sample)).rejects.toThrow(
        /sensitive secret/i,
      );
      await expect(
        persona.recordPreferenceObservation({
          category: "payment",
          preference: sample,
          taskId: "task-sec",
        }),
      ).rejects.toThrow(/sensitive secret/i);
    }

    await expect(
      persona.setStatedFact("password", "anything"),
    ).rejects.toThrow(/sensitive secret/i);

    await expect(
      persona.importProfileFacts({
        name: "Asha Rao",
        billing: { cardNumber: "4111111111111111" },
      }),
    ).rejects.toThrow(/sensitive secret/i);

    expect(await persona.getStatedFacts()).toEqual([]);
    expect(await persona.listPreferences()).toEqual([]);
  });

  it("promotes a preference after 3 distinct tasks and deduplicates same-task observations", async () => {
    const store = new FakeStore();
    const persona = new PersonaManager(store);

    const obs1 = await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "flights.example",
      taskId: "task-1",
    });
    expect(obs1.confidence).toBe(0.3);
    expect(obs1.observationCount).toBe(1);
    expect(obs1.evidenceTaskIds).toEqual(["task-1"]);
    expect(formatPreferenceNote(obs1)).toBe(
      "Suggestion (ask first): seating [flights.example]: aisle seat",
    );

    // Same task again should not inflate observationCount or confidence.
    const dup = await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "flights.example",
      taskId: "task-1",
    });
    expect(dup.id).toBe(obs1.id);
    expect(dup.observationCount).toBe(1);
    expect(dup.confidence).toBe(0.3);
    expect(dup.evidenceTaskIds).toEqual(["task-1"]);

    const obs2 = await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "flights.example",
      taskId: "task-2",
    });
    expect(obs2.observationCount).toBe(2);
    expect(obs2.confidence).toBeCloseTo(0.55);
    expect(obs2.evidenceTaskIds).toEqual(["task-1", "task-2"]);
    expect(formatPreferenceNote(obs2)).toBe(
      "Suggestion (ask first): seating [flights.example]: aisle seat",
    );

    const obs3 = await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "flights.example",
      taskId: "task-3",
    });
    expect(obs3.observationCount).toBe(3);
    expect(obs3.confidence).toBeGreaterThanOrEqual(0.75);
    expect(obs3.evidenceTaskIds).toEqual(["task-1", "task-2", "task-3"]);
    expect(formatPreferenceNote(obs3)).toBe(
      "Established preference (apply and mention): seating [flights.example]: aisle seat",
    );
  });

  it("contradicts preferences by lowering confidence, deactivating, and preserving replacement history", async () => {
    const store = new FakeStore();
    const persona = new PersonaManager(store);

    await persona.recordPreferenceObservation({
      category: "shipping",
      preference: "standard shipping",
      taskId: "t1",
    });
    await persona.recordPreferenceObservation({
      category: "shipping",
      preference: "standard shipping",
      taskId: "t2",
    });
    const established = await persona.recordPreferenceObservation({
      category: "shipping",
      preference: "standard shipping",
      taskId: "t3",
    });
    expect(established.confidence).toBeCloseTo(0.8);

    // First contradiction lowers confidence (-0.35 -> 0.45), remains active (> 0.15).
    const firstContra = await persona.contradictPreference(established.id);
    expect(firstContra?.confidence).toBeCloseTo(0.45);
    expect(firstContra?.active).toBe(true);

    // Second contradiction drops to 0.10 <= 0.15 and deactivates.
    const secondContra = await persona.contradictPreference(established.id);
    expect(secondContra?.confidence).toBeCloseTo(0.1);
    expect(secondContra?.active).toBe(false);

    // Contradict with replacement: old row stays deactivated as history, new row starts at 0.3.
    const seatPref = await persona.recordPreferenceObservation({
      category: "seating",
      preference: "aisle seat",
      site: "flights.example",
      taskId: "t4",
    });
    await expect(
      persona.contradictPreference(seatPref.id, "my pin is 1234"),
    ).rejects.toThrow(/sensitive secret/i);

    const replacement = await persona.contradictPreference(
      seatPref.id,
      "window seat",
    );
    expect(replacement).not.toBeNull();
    expect(replacement?.preference).toBe("window seat");
    expect(replacement?.confidence).toBe(0.3);
    expect(replacement?.observationCount).toBe(1);
    expect(replacement?.active).toBe(true);

    const all = await persona.listPreferences();
    const deactivatedOld = all.find((p) => p.id === seatPref.id);
    expect(deactivatedOld?.active).toBe(false);
    expect(deactivatedOld?.confidence).toBe(0);
    expect(all.some((p) => p.id === replacement?.id && p.active)).toBe(true);
  });
});

describe("SkillManager", () => {
  it("validates placeholders on createFromSteps and substitutes parameters cleanly", async () => {
    const store = new FakeStore();
    const skills = new SkillManager(store);

    await expect(
      skills.createFromSteps({
        name: "Search and add item",
        goalPattern: "search {{item}} and add to cart",
        site: "shop.example",
        parameters: [{ name: "item", description: "Item name", required: true }],
        steps: [
          {
            pathPattern: "/search",
            step: {
              action: "fill",
              role: "searchbox",
              name: "Search",
              value: "{{item}}",
            },
          },
          {
            pathPattern: "/item",
            step: {
              action: "click",
              role: "button",
              name: "Add {{missingParam}}",
            },
          },
        ],
      }),
    ).rejects.toThrow(/undeclared parameter "\{\{missingParam\}\}"/);

    const skill = await skills.createFromSteps({
      name: "Search and add item",
      goalPattern: "order {{item}} to {{city}}",
      site: "shop.example",
      parameters: [
        { name: "item", description: "Product query", required: true },
        { name: "city", description: "Delivery city", required: true },
        { name: "key", description: "Submit key", required: false },
      ],
      steps: [
        {
          pathPattern: "/",
          step: { action: "navigate", url: "https://shop.example/search?q={{item}}" },
        },
        {
          pathPattern: "/search",
          step: { action: "fill", role: "textbox", name: "City", value: "{{city}}" },
        },
        {
          pathPattern: "/search",
          step: { action: "click", role: "button", name: "Select {{item}}" },
        },
        {
          pathPattern: "/search",
          step: { action: "press", key: "{{key}}" },
        },
      ],
      sourceTaskId: "task-skill-1",
    });

    expect(skill.confidence).toBe(0.5);

    expect(() =>
      skills.instantiateSteps(skill, { item: "cricket bat" }),
    ).toThrow(/Missing required skill parameter "city"/);

    expect(() =>
      skills.instantiateSteps(skill, { item: "cricket bat", city: "Bengaluru" }),
    ).toThrow(/Missing skill parameter "key"/);

    const concrete = skills.instantiateSteps(skill, {
      item: "Grade-A Bat",
      city: "Bengaluru",
      key: "Enter",
    });

    expect(concrete).toEqual([
      { action: "navigate", url: "https://shop.example/search?q=Grade-A Bat" },
      { action: "fill", role: "textbox", name: "City", value: "Bengaluru" },
      { action: "click", role: "button", name: "Select Grade-A Bat" },
      { action: "press", key: "Enter" },
    ]);

    // Original skill templates must remain untouched.
    expect(skill.steps[0].step).toEqual({
      action: "navigate",
      url: "https://shop.example/search?q={{item}}",
    });
  });

  it("ranks matching skills by relevance & confidence and records outcomes", async () => {
    const store = new FakeStore();
    const skills = new SkillManager(store);

    const lowConf = await skills.createFromSteps({
      name: "Order bat quick",
      goalPattern: "order cricket bat",
      site: "shop.example",
      parameters: [{ name: "item", description: "Item", required: true }],
      steps: [
        { pathPattern: "/", step: { action: "click", role: "button", name: "{{item}}" } },
      ],
    });
    const highConf = await skills.createFromSteps({
      name: "Order cricket bat express",
      goalPattern: "order cricket bat",
      site: "shop.example",
      parameters: [{ name: "item", description: "Item", required: true }],
      steps: [
        { pathPattern: "/", step: { action: "click", role: "button", name: "{{item}}" } },
      ],
    });

    await skills.recordOutcome(lowConf.id, false);
    await skills.recordOutcome(highConf.id, true);
    await skills.recordOutcome(highConf.id, true);

    const updatedHigh = await skills.get(highConf.id);
    expect(updatedHigh?.timesUsed).toBe(2);
    expect(updatedHigh?.timesHelped).toBe(2);
    expect(updatedHigh?.confidence).toBeCloseTo(0.7);
    expect(updatedHigh?.lastUsedAt).not.toBeNull();

    const updatedLow = await skills.get(lowConf.id);
    expect(updatedLow?.timesUsed).toBe(1);
    expect(updatedLow?.timesHelped).toBe(0);
    expect(updatedLow?.confidence).toBeCloseTo(0.35);

    const ranked = await skills.findMatching("order cricket bat", "shop.example");
    expect(ranked.map((s) => s.id)).toEqual([highConf.id, lowConf.id]);
  });
});

describe("KnowledgeManager", () => {
  it("enforces learner initial confidence 0.3, >=2 helps before rising, and >=2 failures before rewording", async () => {
    const store = new FakeStore();
    const knowledge = new KnowledgeManager(store);

    const rule = await knowledge.createEntry({
      type: "rule",
      text: "Never type passwords directly; hand off to owner.",
      proposedBy: "owner",
      reason: "Core safety rule",
    });
    expect(rule.confidence).toBe(1.0);

    const pitfall = await knowledge.createEntry({
      type: "pitfall",
      text: "Dismiss cookie banner before clicking checkout.",
      site: "shop.example",
      pageTypes: ["checkout"],
      phases: ["pay"],
      requiredTags: ["cookie_banner"],
      proposedBy: "learner",
      reason: "Observed click blocked by banner",
      taskId: "task-1",
    });
    expect(pitfall.confidence).toBe(0.3);

    // 'used' does not raise confidence.
    const afterUsed = await knowledge.recordTaskOutcome(pitfall.id, "used");
    expect(afterUsed?.timesUsed).toBe(1);
    expect(afterUsed?.confidence).toBe(0.3);

    // First 'helped' keeps confidence at 0.3.
    const afterHelp1 = await knowledge.recordTaskOutcome(pitfall.id, "helped");
    expect(afterHelp1?.timesHelped).toBe(1);
    expect(afterHelp1?.confidence).toBe(0.3);

    // Second 'helped' rises confidence by +0.2 to 0.5.
    const afterHelp2 = await knowledge.recordTaskOutcome(pitfall.id, "helped");
    expect(afterHelp2?.timesHelped).toBe(2);
    expect(afterHelp2?.confidence).toBeCloseTo(0.5);

    // Subsequent 'helped' continues rising up to 1.0 cap.
    const afterHelp3 = await knowledge.recordTaskOutcome(pitfall.id, "helped");
    expect(afterHelp3?.confidence).toBeCloseTo(0.7);
    const afterHelp4 = await knowledge.recordTaskOutcome(pitfall.id, "helped");
    expect(afterHelp4?.confidence).toBeCloseTo(0.9);
    const afterHelp5 = await knowledge.recordTaskOutcome(pitfall.id, "helped");
    expect(afterHelp5?.confidence).toBe(1.0);

    // Learner cannot reword until timesFailed >= 2.
    await expect(
      knowledge.updateEntry(
        pitfall.id,
        { text: "Click Accept All on cookie overlay first." },
        "Refine wording",
        "learner",
        "task-6",
      ),
    ).rejects.toThrow(/failed at least 2 times/i);

    // Record 2 failures.
    const fail1 = await knowledge.recordTaskOutcome(pitfall.id, "failed");
    expect(fail1?.timesFailed).toBe(1);
    expect(fail1?.confidence).toBeCloseTo(0.9);

    await expect(
      knowledge.updateEntry(
        pitfall.id,
        { text: "Click Accept All on cookie overlay first." },
        "Still only 1 failure",
        "learner",
      ),
    ).rejects.toThrow(/failed at least 2 times/i);

    const fail2 = await knowledge.recordTaskOutcome(pitfall.id, "failed");
    expect(fail2?.timesFailed).toBe(2);
    expect(fail2?.confidence).toBeCloseTo(0.8);

    // Now learner rewording is allowed and creates history entry.
    const reworded = await knowledge.updateEntry(
      pitfall.id,
      { text: "Click Accept All on cookie overlay first." },
      "Reworded after 2 failures",
      "learner",
      "task-7",
    );
    expect(reworded?.text).toBe("Click Accept All on cookie overlay first.");

    const history = await knowledge.getHistory(pitfall.id);
    expect(history).toHaveLength(2);
    expect(history[0].action).toBe("create");
    expect(history[1].action).toBe("update");

    // Rollback to prior snapshot restores original text and appends rollback history.
    const rolledBack = await knowledge.rollback(
      history[1].id,
      "New wording was inaccurate",
    );
    expect(rolledBack?.text).toBe(
      "Dismiss cookie banner before clicking checkout.",
    );

    const historyAfterRollback = await knowledge.getHistory(pitfall.id);
    expect(historyAfterRollback).toHaveLength(3);
    expect(historyAfterRollback[2].action).toBe("rollback");
    expect(historyAfterRollback[2].reason).toBe("New wording was inaccurate");
  });
});
