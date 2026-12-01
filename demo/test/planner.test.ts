import { describe, expect, it } from "vitest";
import { buildPrompt, PlanSchema, toPlan } from "../src/planner/Planner";

const input = {
  goal: "Buy the Grade-A English Willow bat, short handle, ship to my office",
  profile: { name: "Asha Rao", office: { address: "42 MG Road", city: "Bengaluru", postalCode: "560001" } },
  snapshot: { url: "http://127.0.0.1:4100/product/english-willow-bat", title: "Grade-A English Willow Bat", elements: [
    { ref: "@e1", role: "combobox", name: "Size" }, { ref: "@e2", role: "button", name: "Add to cart" } ] },
  done: [{ action: "click" as const, role: "link", name: "Grade-A English Willow Bat" }],
};

describe("buildPrompt", () => {
  const p = buildPrompt(input);
  it("lists the controls by role and quoted name, without refs", () => {
    expect(p).toContain('combobox "Size"');
    expect(p).toContain('button "Add to cart"');
    expect(p).not.toContain("@e1");
  });
  it("includes the goal, the saved details, the page and what was done", () => {
    expect(p).toContain("short handle");
    expect(p).toContain("42 MG Road");
    expect(p).toContain("/product/english-willow-bat");
    expect(p).toContain('click link "Grade-A English Willow Bat"');
  });
  it("formats options as indented choices rather than clickable controls", () => {
    const withOpts = buildPrompt({
      ...input,
      snapshot: {
        ...input.snapshot,
        elements: [
          { ref: "@e1", role: "combobox", name: "Size" },
          { ref: "@e7", role: "option", name: "Short Handle (SH)" },
          { ref: "@e2", role: "button", name: "Add to cart" },
        ],
      },
    });
    expect(withOpts).toContain('combobox "Size"\n  (option: "Short Handle (SH)")');
    expect(withOpts).not.toContain('\noption "Short Handle (SH)"');
  });
});

describe("PlanSchema and toPlan", () => {
  const wire = { done: false, summary: "", steps: [
    { action: "select" as const, role: "combobox", name: "Size", value: "Short Handle (SH)" },
    { action: "click" as const, role: "button", name: "Add to cart", value: "" } ] };
  it("accepts a valid wire plan and converts it to steps", () => {
    expect(PlanSchema.parse(wire)).toEqual(wire);
    expect(toPlan(wire).steps).toEqual([
      { action: "select", role: "combobox", name: "Size", value: "Short Handle (SH)" },
      { action: "click", role: "button", name: "Add to cart" } ]);
  });
  it("rejects an unknown action and a step with no value field", () => {
    expect(() => PlanSchema.parse({ done: false, summary: "", steps: [{ action: "hover", role: "button", name: "x", value: "" }] })).toThrow();
    expect(() => PlanSchema.parse({ done: false, summary: "", steps: [{ action: "fill", role: "textbox", name: "City" }] })).toThrow();
  });
  it("refuses a fill or select with an empty value", () => {
    expect(() => toPlan({ done: false, summary: "", steps: [{ action: "fill", role: "textbox", name: "City", value: "" }] })).toThrow(/City/);
  });
});
