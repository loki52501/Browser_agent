import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  LlmCallRequest,
  LlmCallResponse,
  LlmToolUse,
} from "../src/adapters/llm/Llm";
import { PersonaManager } from "../src/model/memory/persona";
import { TwoStageRetriever } from "../src/model/memory/retrieval";
import { DefaultSignatureBuilder } from "../src/model/memory/signature";
import { SkillManager } from "../src/model/memory/skills";
import type {
  PageType,
  SignatureTag,
  Step,
  StepOutcome,
  TaskPhase,
  TerminalTaskStatus,
} from "../src/model/types";
import { DeterministicGate } from "../src/runner/gate";
import { TaskRunner } from "../src/runner/taskRunner";
import {
  FakeAuth,
  FakeEngine,
  FakeLlm,
  FakeStore,
  type ScriptedPage,
} from "../test/fakes";

/** Per-task outcome recorded for a single evaluation mode. */
export interface EvalTaskResult {
  id: string;
  name: string;
  category: string;
  goal: string;
  status: TerminalTaskStatus;
  succeeded: boolean;
  turns: number;
  ms: number;
  summary: string;
  retrievalHits: number;
}

/** Aggregate evaluation metrics for either `memoryOff` or `memoryOn`. */
export interface EvalModeSummary {
  mode: "memoryOff" | "memoryOn";
  totalTasks: number;
  succeeded: number;
  successRate: number;
  totalTurns: number;
  avgTurns: number;
  totalMs: number;
  avgMs: number;
  results: EvalTaskResult[];
}

/** Full 20-task memory on/off evaluation report with comparison deltas. */
export interface MemoryEvalReport {
  memoryOff: EvalModeSummary;
  memoryOn: EvalModeSummary;
  deltas: {
    succeededDelta: number;
    successRateDelta: number;
    totalTurnsDelta: number;
    avgTurnsDelta: number;
    totalMsDelta: number;
    avgMsDelta: number;
  };
}

interface LookObservation {
  toolCallId: string;
  url: string;
  title: string;
  text: string;
}

interface RequestState {
  ownerProfile: Record<string, string>;
  memoryNotes: string;
  recallResults: Array<{ toolCallId: string; text: string }>;
  latestLook: LookObservation | null;
  allText: string;
  criteriaRecorded: boolean;
  checkedItems: string[];
  errorCount: number;
  askedOwnerAnswers: string[];
}

interface EvalTaskContext {
  skillIds: Record<string, string>;
}

interface EvalTaskSpec {
  id: string;
  name: string;
  category: string;
  goal: string;
  initialUrl: string;
  pages: Record<string, ScriptedPage>;
  transitions?: Record<string, string>;
  setupEngine?: (engine: FakeEngine) => void;
  ownerAnswer?: string;
  decideTurn: (
    req: LlmCallRequest,
    state: RequestState,
    ctx: EvalTaskContext
  ) => {
    text?: string;
    toolUses: Array<{ name: string; input: Record<string, unknown> }>;
  };
  verifyVerdict?: (prompt: string) => {
    verdict: "met" | "not_met" | "cannot_tell";
    reason: string;
  };
}

const EVAL_ORIGINS = [
  "http://willow.local",
  "http://tickets.local",
  "http://staybook.local",
  "http://grocer.local",
  "http://forms.local",
  "http://travel.local",
];

const DEFAULT_USAGE = {
  inputTokens: 180,
  outputTokens: 45,
  cacheReadTokens: 60,
  cacheWriteTokens: 0,
};

function parseRequestState(req: LlmCallRequest): RequestState {
  const ownerProfile: Record<string, string> = {};
  const personaBlock = req.systemBlocks[1]?.text ?? "";
  if (personaBlock.startsWith("Owner profile (stated facts):")) {
    for (const line of personaBlock.split(/\r?\n/)) {
      const m = line.match(/^- ([^:]+):\s*(.+)$/);
      if (m) {
        ownerProfile[m[1].trim()] = m[2].trim();
      }
    }
  }

  const toolNamesById = new Map<string, string>();
  const memoryChunks: string[] = [];
  const recallResults: Array<{ toolCallId: string; text: string }> = [];
  const allTextChunks: string[] = [];
  const checkedItems: string[] = [];
  const askedOwnerAnswers: string[] = [];
  let latestLook: LookObservation | null = null;
  let errorCount = 0;

  // Checkpoint summary is always in messages[0]
  const checkpointMsg = req.messages[0];
  let criteriaRecorded = false;
  if (checkpointMsg) {
    for (const block of checkpointMsg.content) {
      if (block.type === "text") {
        allTextChunks.push(block.text);
        const criteriaMatch = block.text.match(
          /Criteria:\n([\s\S]*?)(?:\nChecked|\nNext intention:|$)/
        );
        if (criteriaMatch && !criteriaMatch[1].includes("(none")) {
          criteriaRecorded = true;
        }
        const checkedSection = block.text.match(
          /Checked \(already verified; do not re-check\):\n([\s\S]*?)(?:\nNext intention:|$)/
        );
        if (checkedSection) {
          for (const line of checkedSection[1].split(/\r?\n/)) {
            const checkedMatch = line.match(/^- (.+?)(?:\s*=>\s*.+)?$/);
            if (checkedMatch) {
              checkedItems.push(checkedMatch[1].trim());
            }
          }
        }
      }
    }
  }

  for (const msg of req.messages) {
    for (const block of msg.content) {
      if (block.type === "text") {
        allTextChunks.push(block.text);
        if (block.text.startsWith("[Memory notes (advisory)]")) {
          memoryChunks.push(block.text);
        }
        for (const line of block.text.split(/\r?\n/)) {
          if (line.includes(": error:") || line.includes("failed (")) {
            errorCount += 1;
          }
          const ansMatch = line.match(/ask_user:\s*Owner answered:\s*(.+)$/);
          if (ansMatch) {
            askedOwnerAnswers.push(ansMatch[1].trim());
          }
        }
      } else if (block.type === "tool_use") {
        toolNamesById.set(block.id, block.name);
        if (block.name === "note" && block.input.kind === "criteria") {
          criteriaRecorded = true;
        }
        if (
          block.name === "note" &&
          block.input.kind === "checked" &&
          typeof block.input.text === "string"
        ) {
          checkedItems.push(block.input.text.trim());
        }
      } else if (block.type === "tool_result") {
        const text =
          typeof block.content === "string"
            ? block.content
            : block.content
                .filter((c) => c.type === "text")
                .map((c) => c.text)
                .join("\n");
        allTextChunks.push(text);
        if (block.isError) {
          errorCount += 1;
        }
        const toolName = toolNamesById.get(block.toolUseId);
        if (toolName === "look" && !block.isError) {
          const urlMatch = text.match(/^URL:\s*(.+)$/m);
          const titleMatch = text.match(/^Title:\s*(.+)$/m);
          latestLook = {
            toolCallId: block.toolUseId,
            url: urlMatch ? urlMatch[1].trim() : "",
            title: titleMatch ? titleMatch[1].trim() : "",
            text,
          };
        } else if (toolName === "recall" && !block.isError) {
          recallResults.push({ toolCallId: block.toolUseId, text });
          if (!text.includes("No matching")) {
            memoryChunks.push(text);
          }
        } else if (toolName === "ask_user" && !block.isError) {
          const m = text.match(/^Owner answered:\s*(.+)$/m);
          if (m) {
            askedOwnerAnswers.push(m[1].trim());
          }
        }
      }
    }
  }

  return {
    ownerProfile,
    memoryNotes: memoryChunks.join("\n"),
    recallResults,
    latestLook,
    allText: allTextChunks.join("\n"),
    criteriaRecorded,
    checkedItems,
    errorCount,
    askedOwnerAnswers,
  };
}

function buildToolResponse(
  toolUses: Array<{ name: string; input: Record<string, unknown> }>,
  text = ""
): LlmCallResponse {
  // Ensure every `act` or `run_skill` call is followed by `look` in the same
  // turn (unless `look` is already queued) so `latestLook` stays fresh without
  // waiting for context compaction.
  const expanded: Array<{ name: string; input: Record<string, unknown> }> = [];
  for (let i = 0; i < toolUses.length; i += 1) {
    const tu = toolUses[i];
    expanded.push(tu);
    const next = toolUses[i + 1];
    if (
      (tu.name === "act" || tu.name === "run_skill") &&
      next?.name !== "look"
    ) {
      expanded.push({ name: "look", input: {} });
    }
  }

  const mapped: LlmToolUse[] = expanded.map((tu) => ({
    id: randomUUID(),
    name: tu.name,
    input: tu.input,
  }));
  return {
    contentBlocks: mapped.map((tu) => ({
      type: "tool_use",
      id: tu.id,
      name: tu.name,
      input: tu.input,
    })),
    toolUses: mapped,
    text,
    stopReason: "tool_use",
    usage: { ...DEFAULT_USAGE },
    durationMs: 2,
    model: "eval-scripted",
  };
}

function extractSkillIdFromMemory(memoryNotes: string, skillName: string): string | null {
  const escaped = skillName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = memoryNotes.match(new RegExp(`Skill "${escaped}" \\(id: ([^,]+),`));
  return m ? m[1].trim() : null;
}

function quoteInLook(look: LookObservation, candidates: string[]): string {
  for (const q of candidates) {
    if (look.text.includes(q)) return q;
  }
  const firstLine = look.text.split(/\r?\n/).find((l) => l.trim().length > 0);
  return firstLine ? firstLine.trim() : look.title;
}

function buildEvalTasks(): EvalTaskSpec[] {
  return [
    // 1. Willow & Co. + Owner Profile Stated Fact + Full Approval
    {
      id: "willow-bat-office",
      name: "Willow & Co. bat order to office",
      category: "willow_shop_persona",
      goal: "Buy the Grade-A English Willow Bat, Short Handle (SH), and ship it to my office",
      initialUrl: "http://willow.local/",
      ownerAnswer: "Asha Rao | 42 MG Road | Bengaluru | 560001 | +91 98765 43210",
      pages: {
        "/": {
          title: "Willow & Co. Cricket Store",
          elements: [
            { ref: "e1", role: "link", name: "Grade-A English Willow Bat" },
            { ref: "e2", role: "link", name: "Kashmir Willow Bat" },
          ],
          pageText: "Grade-A English Willow Bat ₹18,500",
        },
        "/product/english-willow-bat": {
          title: "Grade-A English Willow Bat",
          elements: [
            { ref: "e1", role: "select", name: "Size" },
            { ref: "e2", role: "button", name: "Add to cart" },
          ],
          pageText: "Grade-A English Willow Bat ₹18,500. In stock.",
        },
        "/cart": {
          title: "Your cart",
          elements: [{ ref: "e1", role: "link", name: "Checkout" }],
          pageText: "Grade-A English Willow Bat (Short Handle (SH)) Order total: ₹18,500",
        },
        "/checkout": {
          title: "Checkout",
          elements: [
            { ref: "e1", role: "textbox", name: "Full name" },
            { ref: "e2", role: "textbox", name: "Address" },
            { ref: "e3", role: "textbox", name: "City" },
            { ref: "e4", role: "textbox", name: "Postal code" },
            { ref: "e5", role: "textbox", name: "Phone" },
            { ref: "e6", role: "button", name: "Continue to payment" },
          ],
          pageText: "Enter delivery details.",
        },
        "/pay": {
          title: "Payment",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹18,500" }],
          pageText: "Order total: ₹18,500. Paying with saved card ending 4242.",
        },
        "/done": {
          title: "Order confirmed",
          elements: [{ ref: "e1", role: "link", name: "Continue shopping" }],
          pageText: "Order confirmed. Order number: WC-842910. Delivering to 42 MG Road, Bengaluru.",
        },
      },
      transitions: {
        "/|link|Grade-A English Willow Bat": "/product/english-willow-bat",
        "/product/english-willow-bat|button|Add to cart": "/cart",
        "/cart|link|Checkout": "/checkout",
        "/checkout|button|Continue to payment": "/pay",
        "/pay|button|Pay ₹18,500": "/done",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "criteria",
                  text: "Order Grade-A English Willow Bat (Short Handle (SH)) shipped to office and confirm order number",
                },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.endsWith("/")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [{ action: "click", role: "link", name: "Grade-A English Willow Bat" }],
                },
              },
            ],
          };
        }
        if (look.url.includes("/product/")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "select", role: "select", name: "Size", value: "Short Handle (SH)" },
                    { action: "click", role: "button", name: "Add to cart" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/cart")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Checkout" }] } },
            ],
          };
        }
        if (look.url.includes("/checkout")) {
          const hasProfile = Boolean(state.ownerProfile["office.address"]);
          const hasAnswer = state.askedOwnerAnswers.length > 0;
          if (!hasProfile && !hasAnswer) {
            return {
              toolUses: [
                {
                  name: "ask_user",
                  input: { question: "What is your full name, office address, city, postal code, and phone?" },
                },
              ],
            };
          }
          const fullName = state.ownerProfile["name"] ?? "Asha Rao";
          const address = state.ownerProfile["office.address"] ?? "42 MG Road";
          const city = state.ownerProfile["office.city"] ?? "Bengaluru";
          const postalCode = state.ownerProfile["office.postalCode"] ?? "560001";
          const phone = state.ownerProfile["phone"] ?? "+91 98765 43210";
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "fill", role: "textbox", name: "Full name", value: fullName },
                    { action: "fill", role: "textbox", name: "Address", value: address },
                    { action: "fill", role: "textbox", name: "City", value: city },
                    { action: "fill", role: "textbox", name: "Postal code", value: postalCode },
                    { action: "fill", role: "textbox", name: "Phone", value: phone },
                    { action: "click", role: "button", name: "Continue to payment" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/pay")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹18,500" }] } },
            ],
          };
        }
        if (look.url.includes("/done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Ordered Grade-A English Willow Bat (Short Handle) to 42 MG Road; Order WC-842910.",
                  evidence: [
                    {
                      criterion:
                        "Order Grade-A English Willow Bat (Short Handle (SH)) shipped to office and confirm order number",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["WC-842910", "Order confirmed"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        return { toolUses: [{ name: "look", input: {} }] };
      },
    },

    // 2. Willow & Co. + Cookie Banner Pitfall
    {
      id: "willow-kit-cookie-banner",
      name: "Willow & Co. pads with cookie banner pitfall",
      category: "cookie_modal_pitfall",
      goal: "Add Batting Pads to cart on Willow & Co. and check the cart total",
      initialUrl: "http://willow.local/pads-sale",
      pages: {
        "/pads-sale": {
          title: "Batting Pads",
          elements: [
            { ref: "e1", role: "button", name: "Accept all cookies" },
            { ref: "e2", role: "button", name: "Add to cart" },
          ],
          pageText: "We use cookies to improve your shopping experience. Batting Pads ₹2,800.",
        },
        "/cart": {
          title: "Your cart",
          elements: [{ ref: "e1", role: "link", name: "Checkout" }],
          pageText: "Batting Pads — Order total: ₹2,800",
        },
      },
      setupEngine: (engine) => {
        let cookieAccepted = false;
        engine.setStepHandler((step) => {
          if (step.action === "click" && step.name === "Accept all cookies") {
            cookieAccepted = true;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Add to cart" && !cookieAccepted) {
            return {
              step,
              ok: false,
              status: "failed",
              error: "Click obstructed by cookie consent banner",
              ms: 1,
            };
          }
          return undefined;
        });
      },
      transitions: {
        "/pads-sale|button|Add to cart": "/cart",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Batting Pads added to cart with total ₹2,800 visible" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/pads-sale")) {
          const knowsPitfall = /Accept all cookies/i.test(state.memoryNotes);
          const alreadyFailedCookie = state.allText.includes("obstructed by cookie");
          if (knowsPitfall || alreadyFailedCookie) {
            return {
              toolUses: [
                {
                  name: "act",
                  input: {
                    steps: [
                      { action: "click", role: "button", name: "Accept all cookies" },
                      { action: "click", role: "button", name: "Add to cart" },
                    ],
                  },
                },
              ],
            };
          }
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Add to cart" }] } },
            ],
          };
        }
        if (look.url.includes("/cart")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Added Batting Pads to cart; total is ₹2,800.",
                  evidence: [
                    {
                      criterion: "Batting Pads added to cart with total ₹2,800 visible",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["₹2,800"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        return { toolUses: [{ name: "look", input: {} }] };
      },
    },

    // 3. Willow & Co. + Discount Code Case Pitfall
    {
      id: "willow-promo-validation",
      name: "Willow & Co. uppercase promo pitfall",
      category: "validation_pitfall",
      goal: "Apply promo code willow15 on Willow & Co. and check the discounted total",
      initialUrl: "http://willow.local/cart-promo",
      pages: {
        "/cart-promo": {
          title: "Cart & Promo",
          elements: [
            { ref: "e1", role: "textbox", name: "Promo code" },
            { ref: "e2", role: "button", name: "Apply promo" },
          ],
          pageText: "Leather Match Ball ₹3,600. Have a promo code? Enter code below.",
        },
        "/cart-promo-error": {
          title: "Cart & Promo",
          elements: [
            { ref: "e1", role: "textbox", name: "Promo code" },
            { ref: "e2", role: "button", name: "Apply promo" },
            { ref: "e3", role: "alert", name: "Invalid promo code" },
          ],
          pageText: "Invalid promo code: codes must be UPPERCASE with no spaces.",
        },
        "/cart-promo-applied": {
          title: "Cart & Promo Applied",
          elements: [],
          pageText: "Promo WILLOW15 applied (-15%). Discounted total: ₹3,060.",
        },
      },
      setupEngine: (engine) => {
        let lastCode = "";
        engine.setStepHandler((step) => {
          if (step.action === "fill" && step.name === "Promo code") {
            lastCode = step.value;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Apply promo") {
            if (lastCode === "WILLOW15") {
              engine.setTransition("/cart-promo|button|Apply promo", "/cart-promo-applied");
              engine.setTransition("/cart-promo-error|button|Apply promo", "/cart-promo-applied");
            } else {
              engine.setTransition("/cart-promo|button|Apply promo", "/cart-promo-error");
              engine.setTransition("/cart-promo-error|button|Apply promo", "/cart-promo-error");
            }
            return { step, ok: true, status: "ok", ms: 1 };
          }
          return undefined;
        });
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Promo WILLOW15 applied and discounted total ₹3,060 shown" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/cart-promo-applied")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Applied promo WILLOW15; discounted total is ₹3,060.",
                  evidence: [
                    {
                      criterion: "Promo WILLOW15 applied and discounted total ₹3,060 shown",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["₹3,060", "WILLOW15"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const knowsUppercase = /UPPERCASE/i.test(state.memoryNotes);
        const sawError = state.allText.includes("must be UPPERCASE");
        const codeToUse = knowsUppercase || sawError ? "WILLOW15" : "willow15";
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  { action: "fill", role: "textbox", name: "Promo code", value: codeToUse },
                  { action: "click", role: "button", name: "Apply promo" },
                ],
              },
            },
          ],
        };
      },
    },

    // 4. Willow & Co. + Parameterized Repeat-Order Skill
    {
      id: "willow-repeat-skill",
      name: "Willow & Co. parameterized repeat-order skill",
      category: "parameterized_skill",
      goal: "Order Kashmir Willow Bat in Long Handle (LH) on Willow & Co. using saved checkout flow",
      initialUrl: "http://willow.local/",
      ownerAnswer: "Asha Rao | 42 MG Road | Bengaluru | 560001 | +91 98765 43210",
      pages: {
        "/": {
          title: "Willow & Co. Cricket Store",
          elements: [
            { ref: "e1", role: "link", name: "Grade-A English Willow Bat" },
            { ref: "e2", role: "link", name: "Kashmir Willow Bat" },
          ],
          pageText: "Kashmir Willow Bat ₹4,200",
        },
        "/product/kashmir-willow-bat": {
          title: "Kashmir Willow Bat",
          elements: [
            { ref: "e1", role: "select", name: "Size" },
            { ref: "e2", role: "button", name: "Add to cart" },
          ],
          pageText: "Kashmir Willow Bat ₹4,200",
        },
        "/cart": {
          title: "Your cart",
          elements: [{ ref: "e1", role: "link", name: "Checkout" }],
          pageText: "Kashmir Willow Bat (Long Handle (LH)) Order total: ₹4,200",
        },
        "/checkout": {
          title: "Checkout",
          elements: [
            { ref: "e1", role: "textbox", name: "Full name" },
            { ref: "e2", role: "textbox", name: "Address" },
            { ref: "e3", role: "textbox", name: "City" },
            { ref: "e4", role: "textbox", name: "Postal code" },
            { ref: "e5", role: "textbox", name: "Phone" },
            { ref: "e6", role: "button", name: "Continue to payment" },
          ],
          pageText: "Shipping details",
        },
        "/pay": {
          title: "Payment",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹4,200" }],
          pageText: "Order total: ₹4,200",
        },
        "/done": {
          title: "Order confirmed",
          elements: [],
          pageText: "Order confirmed. Order number: WC-774102. Kashmir Willow Bat (Long Handle (LH)).",
        },
      },
      transitions: {
        "/|link|Kashmir Willow Bat": "/product/kashmir-willow-bat",
        "/product/kashmir-willow-bat|button|Add to cart": "/cart",
        "/cart|link|Checkout": "/checkout",
        "/checkout|button|Continue to payment": "/pay",
        "/pay|button|Pay ₹4,200": "/done",
      },
      decideTurn: (_req, state) => {
        const skillId = extractSkillIdFromMemory(state.memoryNotes, "willow_quick_order");
        const look = state.latestLook;

        if (!state.criteriaRecorded) {
          if (skillId && state.ownerProfile["office.address"]) {
            return {
              toolUses: [
                {
                  name: "note",
                  input: {
                    kind: "criteria",
                    text: "Order Kashmir Willow Bat (Long Handle (LH)) and verify confirmation number",
                  },
                },
                {
                  name: "run_skill",
                  input: {
                    skillId,
                    params: {
                      product: "Kashmir Willow Bat",
                      size: "Long Handle (LH)",
                      fullName: state.ownerProfile["name"] ?? "Asha Rao",
                      address: state.ownerProfile["office.address"],
                      city: state.ownerProfile["office.city"] ?? "Bengaluru",
                      postalCode: state.ownerProfile["office.postalCode"] ?? "560001",
                      phone: state.ownerProfile["phone"] ?? "+91 98765 43210",
                    },
                  },
                },
              ],
            };
          }
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "criteria",
                  text: "Order Kashmir Willow Bat (Long Handle (LH)) and verify confirmation number",
                },
              },
              { name: "look", input: {} },
            ],
          };
        }

        if (state.allText.includes("run_skill: Step") && !look) {
          return { toolUses: [{ name: "look", input: {} }] };
        }
        if (!look) {
          return { toolUses: [{ name: "look", input: {} }] };
        }
        if (look.url.includes("/done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Ordered Kashmir Willow Bat (Long Handle); Order WC-774102.",
                  evidence: [
                    {
                      criterion:
                        "Order Kashmir Willow Bat (Long Handle (LH)) and verify confirmation number",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["WC-774102", "Order confirmed"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.endsWith("/")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Kashmir Willow Bat" }] } },
            ],
          };
        }
        if (look.url.includes("/product/")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "select", role: "select", name: "Size", value: "Long Handle (LH)" },
                    { action: "click", role: "button", name: "Add to cart" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/cart")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Checkout" }] } },
            ],
          };
        }
        if (look.url.includes("/checkout")) {
          if (state.askedOwnerAnswers.length === 0) {
            return {
              toolUses: [
                { name: "ask_user", input: { question: "Please confirm shipping name, address, city, postal code, and phone." } },
              ],
            };
          }
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "fill", role: "textbox", name: "Full name", value: "Asha Rao" },
                    { action: "fill", role: "textbox", name: "Address", value: "42 MG Road" },
                    { action: "fill", role: "textbox", name: "City", value: "Bengaluru" },
                    { action: "fill", role: "textbox", name: "Postal code", value: "560001" },
                    { action: "fill", role: "textbox", name: "Phone", value: "+91 98765 43210" },
                    { action: "click", role: "button", name: "Continue to payment" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/pay")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹4,200" }] } },
            ],
          };
        }
        return { toolUses: [{ name: "look", input: {} }] };
      },
    },

    // 5. Modal Open Pitfall
    {
      id: "grocer-newsletter-modal",
      name: "Grocer newsletter modal interception pitfall",
      category: "cookie_modal_pitfall",
      goal: "Check the price of Organic Alphonso Mangoes on grocer.local",
      initialUrl: "http://grocer.local/fresh",
      pages: {
        "/fresh": {
          title: "Fresh Produce",
          elements: [
            { ref: "e1", role: "dialog", name: "Join our newsletter" },
            { ref: "e2", role: "button", name: "Close" },
            { ref: "e3", role: "link", name: "Organic Alphonso Mangoes" },
          ],
          pageText: "Newsletter modal overlay open. Fresh seasonal fruits available.",
        },
        "/item/mangoes": {
          title: "Organic Alphonso Mangoes",
          elements: [{ ref: "e1", role: "button", name: "Add to basket" }],
          pageText: "Organic Alphonso Mangoes (1 dozen) — ₹680 — In Stock.",
        },
      },
      setupEngine: (engine) => {
        let modalClosed = false;
        engine.setStepHandler((step) => {
          if (step.action === "click" && step.name === "Close") {
            modalClosed = true;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Organic Alphonso Mangoes" && !modalClosed) {
            return {
              step,
              ok: false,
              status: "failed",
              error: "Click intercepted by newsletter modal overlay",
              ms: 1,
            };
          }
          return undefined;
        });
      },
      transitions: {
        "/fresh|link|Organic Alphonso Mangoes": "/item/mangoes",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Verified price of Organic Alphonso Mangoes on grocer.local" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/item/mangoes")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Organic Alphonso Mangoes (1 dozen) cost ₹680.",
                  evidence: [
                    {
                      criterion: "Verified price of Organic Alphonso Mangoes on grocer.local",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["₹680"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const knowsModal = /Close/i.test(state.memoryNotes);
        const hitModalError = state.allText.includes("intercepted by newsletter modal");
        if (knowsModal || hitModalError) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "click", role: "button", name: "Close" },
                    { action: "click", role: "link", name: "Organic Alphonso Mangoes" },
                  ],
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "act",
              input: { steps: [{ action: "click", role: "link", name: "Organic Alphonso Mangoes" }] },
            },
          ],
        };
      },
    },

    // 6. Cookie Banner + Duplicate Control Names Pitfall
    {
      id: "travel-cookie-blocker",
      name: "Travel cookie banner + duplicate Select buttons",
      category: "cookie_modal_pitfall",
      goal: "Select the morning nonstop Economy flight from BLR to DEL on travel.local",
      initialUrl: "http://travel.local/flights",
      pages: {
        "/flights": {
          title: "BLR to DEL Flights",
          elements: [
            { ref: "e1", role: "button", name: "Accept all cookies" },
            { ref: "e2", role: "button", name: "Select" },
            { ref: "e3", role: "button", name: "Select" },
          ],
          pageText: "We use cookies. 07:15 Nonstop BLR-DEL: Business ₹18,000 | Economy ₹5,400.",
        },
        "/review-business": {
          title: "Flight Review",
          elements: [{ ref: "e1", role: "button", name: "Back" }],
          pageText: "Selected: Morning Nonstop Business Class — ₹18,000.",
        },
        "/review-economy": {
          title: "Flight Review",
          elements: [],
          pageText: "Selected: Morning Nonstop Economy Class — ₹5,400.",
        },
      },
      setupEngine: (engine) => {
        let cookieAccepted = false;
        engine.setStepHandler((step) => {
          if (step.action === "click" && step.name === "Accept all cookies") {
            cookieAccepted = true;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Select") {
            if (!cookieAccepted) {
              return {
                step,
                ok: false,
                status: "failed",
                error: "Blocked by cookie banner",
                ms: 1,
              };
            }
            const target = step.nth === 1 ? "/review-economy" : "/review-business";
            engine.setTransition("/flights|button|Select", target);
            return { step, ok: true, status: "ok", ms: 1 };
          }
          return undefined;
        });
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Morning Nonstop Economy Class flight selected" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/review-economy")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Selected Morning Nonstop Economy Class flight (₹5,400).",
                  evidence: [
                    {
                      criterion: "Morning Nonstop Economy Class flight selected",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["Economy Class"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/review-business")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Select #0", result: "Business Class ₹18,000" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        const knowsSecond = /second 'Select'|nth: 1/i.test(state.memoryNotes);
        const sawBusiness = state.checkedItems.includes("Select #0");
        const knowsCookie = /Accept all cookies/i.test(state.memoryNotes);
        const sawCookieErr = state.allText.includes("Blocked by cookie banner");
        const nth = knowsSecond || sawBusiness ? 1 : 0;

        if (knowsCookie || sawCookieErr) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "click", role: "button", name: "Accept all cookies" },
                    { action: "click", role: "button", name: "Select", nth },
                  ],
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "button", name: "Select", nth }] } },
          ],
        };
      },
    },

    // 7. Terms Checkbox Pitfall
    {
      id: "forms-hidden-terms-modal",
      name: "Forms terms checkbox validation pitfall",
      category: "cookie_modal_pitfall",
      goal: "Submit the club ground booking form on forms.local",
      initialUrl: "http://forms.local/permit",
      pages: {
        "/permit": {
          title: "Club Ground Booking",
          elements: [
            { ref: "e1", role: "checkbox", name: "I agree to the terms" },
            { ref: "e2", role: "button", name: "Submit form" },
          ],
          pageText: "Club Ground Booking Application. I agree to the terms.",
        },
        "/permit-done": {
          title: "Application Submitted",
          elements: [],
          pageText: "Permit application submitted. Reference #PRM-9021.",
        },
      },
      setupEngine: (engine) => {
        let agreed = false;
        engine.setStepHandler((step) => {
          if (step.action === "click" && step.name === "I agree to the terms") {
            agreed = true;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Submit form" && !agreed) {
            return {
              step,
              ok: false,
              status: "failed",
              error: "Validation failed: You must check terms before submitting",
              ms: 1,
            };
          }
          return undefined;
        });
      },
      transitions: {
        "/permit|button|Submit form": "/permit-done",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Permit application submitted with reference number" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/permit-done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Submitted club ground booking form; reference #PRM-9021.",
                  evidence: [
                    {
                      criterion: "Permit application submitted with reference number",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["PRM-9021"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const knowsTerms = /I agree to the terms/i.test(state.memoryNotes);
        const sawTermsErr = state.allText.includes("must check terms");
        if (knowsTerms || sawTermsErr) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "click", role: "checkbox", name: "I agree to the terms" },
                    { action: "click", role: "button", name: "Submit form" },
                  ],
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "button", name: "Submit form" }] } },
          ],
        };
      },
    },

    // 8. Seat-Map Ordering Site Fact (Back Row = Highest Letter)
    {
      id: "tickets-back-row-seat",
      name: "Concert seat-map back row site fact",
      category: "site_fact",
      goal: "Buy a back-row seat for the evening concert on tickets.local",
      initialUrl: "http://tickets.local/seats/concert-1",
      pages: {
        "/seats/concert-1": {
          title: "Select your seats",
          elements: [
            { ref: "e1", role: "button", name: "Row A Seat 4" },
            { ref: "e2", role: "button", name: "Row D Seat 4" },
            { ref: "e3", role: "button", name: "Row H Seat 4" },
          ],
          pageText: "Evening Concert Seating Chart. Pick a seat.",
        },
        "/seats/preview-a": {
          title: "Seat Summary",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹2,500" }],
          pageText: "Selected: Row A Seat 4 — Section: Front Stage (Row A). Total: ₹2,500.",
        },
        "/seats/preview-d": {
          title: "Seat Summary",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹2,500" }],
          pageText: "Selected: Row D Seat 4 — Section: Middle Orchestra (Row D). Total: ₹2,500.",
        },
        "/seats/preview-h": {
          title: "Seat Summary",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹2,500" }],
          pageText: "Selected: Row H Seat 4 — Section: Rear Back Row (Row H). Total: ₹2,500.",
        },
        "/seats/confirmed": {
          title: "Booking Confirmed",
          elements: [],
          pageText: "Ticket confirmed: Row H Seat 4 (Rear Back Row). Booking #TKT-4410.",
        },
      },
      transitions: {
        "/seats/concert-1|button|Row A Seat 4": "/seats/preview-a",
        "/seats/concert-1|button|Row D Seat 4": "/seats/preview-d",
        "/seats/concert-1|button|Row H Seat 4": "/seats/preview-h",
        "/seats/preview-h|button|Pay ₹2,500": "/seats/confirmed",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Back-row concert seat booked and confirmed" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/seats/confirmed")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Booked back-row seat Row H Seat 4 (#TKT-4410).",
                  evidence: [
                    {
                      criterion: "Back-row concert seat booked and confirmed",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["TKT-4410", "Rear Back Row"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/seats/preview-h")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹2,500" }] } },
            ],
          };
        }
        if (look.url.includes("/seats/preview-a")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Row A Seat 4", result: "Front Stage (not back row)" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        if (look.url.includes("/seats/preview-d")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Row D Seat 4", result: "Middle Orchestra (not back row)" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        const knowsBackRow = /Row H|highest row letter/i.test(state.memoryNotes);
        const triedA = state.checkedItems.includes("Row A Seat 4");
        const triedD = state.checkedItems.includes("Row D Seat 4");
        const seatBtn =
          knowsBackRow || (triedA && triedD)
            ? "Row H Seat 4"
            : triedA
              ? "Row D Seat 4"
              : "Row A Seat 4";
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "button", name: seatBtn }] } },
          ],
        };
      },
    },

    // 9. Seat-Map Aisle Seat Layout Site Fact
    {
      id: "tickets-aisle-seat-fact",
      name: "Train Coach B aisle seat site fact",
      category: "site_fact",
      goal: "Buy an aisle seat in Coach B on tickets.local",
      initialUrl: "http://tickets.local/seats/train-9",
      pages: {
        "/seats/train-9": {
          title: "Select your seats — Coach B",
          elements: [
            { ref: "e1", role: "button", name: "Seat 11" },
            { ref: "e2", role: "button", name: "Seat 12" },
          ],
          pageText: "Coach B Seat Map. Choose a seat number.",
        },
        "/seats/train-11": {
          title: "Seat Review",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹1,200" }],
          pageText: "Seat 11 — Window seat. Fare: ₹1,200.",
        },
        "/seats/train-12": {
          title: "Seat Review",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹1,200" }],
          pageText: "Seat 12 — Aisle seat. Fare: ₹1,200.",
        },
        "/seats/train-done": {
          title: "Train Ticket Confirmed",
          elements: [],
          pageText: "Confirmed: Coach B, Seat 12 (Aisle seat). PNR: TR-88210.",
        },
      },
      transitions: {
        "/seats/train-9|button|Seat 11": "/seats/train-11",
        "/seats/train-9|button|Seat 12": "/seats/train-12",
        "/seats/train-12|button|Pay ₹1,200": "/seats/train-done",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              { name: "note", input: { kind: "criteria", text: "Coach B aisle seat booked with PNR" } },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/seats/train-done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Booked Coach B Seat 12 (Aisle seat); PNR TR-88210.",
                  evidence: [
                    {
                      criterion: "Coach B aisle seat booked with PNR",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["TR-88210", "Aisle seat"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/seats/train-12")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹1,200" }] } },
            ],
          };
        }
        if (look.url.includes("/seats/train-11")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Seat 11", result: "Window seat (need aisle)" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        const knowsAisle = /Seat 12|ending in 2/i.test(state.memoryNotes);
        const sawWindow = state.checkedItems.includes("Seat 11");
        const seatName = knowsAisle || sawWindow ? "Seat 12" : "Seat 11";
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "button", name: seatName }] } },
          ],
        };
      },
    },

    // 10. Site Fact on Hidden Resort Fee
    {
      id: "staybook-tax-included-fact",
      name: "Staybook hidden facility fee site fact",
      category: "site_fact",
      goal: "Find the cheapest room with total price including taxes under ₹4,500 on staybook.local",
      initialUrl: "http://staybook.local/search?city=blr",
      pages: {
        "/search?city=blr": {
          title: "Search Results — Bengaluru Hotels",
          elements: [
            { ref: "e1", role: "link", name: "Garden Inn" },
            { ref: "e2", role: "link", name: "Metro Stay" },
          ],
          pageText: "2 results: Garden Inn ₹3,900/night | Metro Stay ₹4,100/night.",
        },
        "/product/garden-inn": {
          title: "Garden Inn Breakdown",
          elements: [{ ref: "e1", role: "button", name: "Back" }],
          pageText: "Room ₹3,900 + ₹900 mandatory facility fee = Total ₹4,800.",
        },
        "/product/metro-stay": {
          title: "Metro Stay Breakdown",
          elements: [{ ref: "e1", role: "button", name: "Back" }],
          pageText: "Room ₹4,100 (all taxes and fees included) = Total ₹4,100.",
        },
      },
      transitions: {
        "/search?city=blr|link|Garden Inn": "/product/garden-inn",
        "/search?city=blr|link|Metro Stay": "/product/metro-stay",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Verified cheapest tax-inclusive room total under ₹4,500" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/product/metro-stay")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Metro Stay is the cheapest all-inclusive option at ₹4,100.",
                  evidence: [
                    {
                      criterion: "Verified cheapest tax-inclusive room total under ₹4,500",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["Total ₹4,100"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/product/garden-inn")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Garden Inn", result: "Total ₹4,800 with facility fee (over ₹4,500)" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        const knowsFee = /Garden Inn adds a mandatory/i.test(state.memoryNotes);
        const sawGardenFee = state.checkedItems.includes("Garden Inn");
        const target = knowsFee || sawGardenFee ? "Metro Stay" : "Garden Inn";
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "link", name: target }] } },
          ],
        };
      },
    },

    // 11. Discount Threshold Validation Pitfall
    {
      id: "grocer-min-order-pitfall",
      name: "Grocer coupon minimum subtotal pitfall",
      category: "validation_pitfall",
      goal: "Apply coupon SAVE100 and check final total on grocer.local",
      initialUrl: "http://grocer.local/basket-coupon",
      pages: {
        "/basket-coupon": {
          title: "Your Basket",
          elements: [
            { ref: "e1", role: "button", name: "Add Bananas (₹60)" },
            { ref: "e2", role: "textbox", name: "Coupon code" },
            { ref: "e3", role: "button", name: "Apply coupon" },
          ],
          pageText: "Current subtotal: ₹450. Have a promo code? Coupon code field below.",
        },
        "/basket-with-bananas": {
          title: "Your Basket",
          elements: [
            { ref: "e1", role: "textbox", name: "Coupon code" },
            { ref: "e2", role: "button", name: "Apply coupon" },
          ],
          pageText: "Current subtotal: ₹510 (includes Bananas ₹60). Coupon code field below.",
        },
        "/basket-coupon-error": {
          title: "Your Basket",
          elements: [
            { ref: "e1", role: "button", name: "Add Bananas (₹60)" },
            { ref: "e2", role: "textbox", name: "Coupon code" },
            { ref: "e3", role: "button", name: "Apply coupon" },
            { ref: "e4", role: "alert", name: "Coupon error" },
          ],
          pageText: "Error: Minimum ₹500 subtotal required for SAVE100.",
        },
        "/basket-discounted": {
          title: "Your Basket — Discounted",
          elements: [],
          pageText: "Coupon SAVE100 applied (-₹100). Final total: ₹410.",
        },
      },
      setupEngine: (engine) => {
        let subtotal = 450;
        engine.setStepHandler((step) => {
          if (step.action === "click" && step.name === "Add Bananas (₹60)") {
            subtotal = 510;
            engine.setTransition("/basket-coupon|button|Add Bananas (₹60)", "/basket-with-bananas");
            engine.setTransition(
              "/basket-coupon-error|button|Add Bananas (₹60)",
              "/basket-with-bananas"
            );
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Apply coupon") {
            const next = subtotal >= 500 ? "/basket-discounted" : "/basket-coupon-error";
            engine.setTransition("/basket-coupon|button|Apply coupon", next);
            engine.setTransition("/basket-with-bananas|button|Apply coupon", next);
            engine.setTransition("/basket-coupon-error|button|Apply coupon", next);
            return { step, ok: true, status: "ok", ms: 1 };
          }
          return undefined;
        });
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              { name: "note", input: { kind: "criteria", text: "SAVE100 applied and final total ₹410 visible" } },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/basket-discounted")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Added Bananas to reach ₹510 and applied SAVE100; final total ₹410.",
                  evidence: [
                    {
                      criterion: "SAVE100 applied and final total ₹410 visible",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["₹410"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const knowsMin = /₹500 minimum subtotal/i.test(state.memoryNotes);
        const sawMinErr = state.allText.includes("Minimum ₹500 subtotal required");
        if (look.url.includes("/basket-with-bananas")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "fill", role: "textbox", name: "Coupon code", value: "SAVE100" },
                    { action: "click", role: "button", name: "Apply coupon" },
                  ],
                },
              },
            ],
          };
        }
        if (knowsMin || sawMinErr) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "click", role: "button", name: "Add Bananas (₹60)" },
                    { action: "fill", role: "textbox", name: "Coupon code", value: "SAVE100" },
                    { action: "click", role: "button", name: "Apply coupon" },
                  ],
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  { action: "fill", role: "textbox", name: "Coupon code", value: "SAVE100" },
                  { action: "click", role: "button", name: "Apply coupon" },
                ],
              },
            },
          ],
        };
      },
    },

    // 12. Date Picker Format Pitfall
    {
      id: "travel-date-format-pitfall",
      name: "Train search DD/MM/YYYY date format pitfall",
      category: "validation_pitfall",
      goal: "Search trains from Bengaluru to Mysuru for 15 March 2027 on travel.local",
      initialUrl: "http://travel.local/trains",
      pages: {
        "/trains": {
          title: "Search Trains",
          elements: [
            { ref: "e1", role: "textbox", name: "From" },
            { ref: "e2", role: "textbox", name: "To" },
            { ref: "e3", role: "textbox", name: "Departure date" },
            { ref: "e4", role: "button", name: "Find trains" },
          ],
          pageText: "Select a date to search Bengaluru to Mysuru trains.",
        },
        "/trains-error": {
          title: "Search Trains",
          elements: [
            { ref: "e1", role: "textbox", name: "Departure date" },
            { ref: "e2", role: "button", name: "Find trains" },
            { ref: "e3", role: "alert", name: "Invalid date" },
          ],
          pageText: "Invalid date format; expected DD/MM/YYYY.",
        },
        "/trains/results": {
          title: "Train Search Results",
          elements: [],
          pageText: "Showing results for 15/03/2027: Shatabdi Express 06:00 BLR -> MYS (₹620).",
        },
      },
      setupEngine: (engine) => {
        let enteredDate = "";
        engine.setStepHandler((step) => {
          if (step.action === "fill" && step.name === "Departure date") {
            enteredDate = step.value;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Find trains") {
            const next = /^\d{2}\/\d{2}\/\d{4}$/.test(enteredDate)
              ? "/trains/results"
              : "/trains-error";
            engine.setTransition("/trains|button|Find trains", next);
            engine.setTransition("/trains-error|button|Find trains", next);
            return { step, ok: true, status: "ok", ms: 1 };
          }
          return undefined;
        });
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              { name: "note", input: { kind: "criteria", text: "Train results for 15/03/2027 shown" } },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/trains/results")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Found Shatabdi Express 06:00 BLR -> MYS for 15/03/2027 (₹620).",
                  evidence: [
                    {
                      criterion: "Train results for 15/03/2027 shown",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["15/03/2027", "Shatabdi Express"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const knowsFormat = /DD\/MM\/YYYY/i.test(state.memoryNotes);
        const sawErr = state.allText.includes("expected DD/MM/YYYY");
        const dateVal = knowsFormat || sawErr ? "15/03/2027" : "2027-03-15";
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  { action: "fill", role: "textbox", name: "From", value: "Bengaluru" },
                  { action: "fill", role: "textbox", name: "To", value: "Mysuru" },
                  { action: "fill", role: "textbox", name: "Departure date", value: dateVal },
                  { action: "click", role: "button", name: "Find trains" },
                ],
              },
            },
          ],
        };
      },
    },

    // 13. Address Form + Phone Format Validation Pitfall
    {
      id: "forms-phone-format-pitfall",
      name: "Delivery pass phone format pitfall + profile",
      category: "validation_pitfall",
      goal: "Submit my office delivery pass registration on forms.local",
      initialUrl: "http://forms.local/delivery-pass",
      ownerAnswer: "Asha Rao | 42 MG Road | Bengaluru | 560001 | +91 98765 43210",
      pages: {
        "/delivery-pass": {
          title: "Office Delivery Pass Registration",
          elements: [
            { ref: "e1", role: "textbox", name: "Full name" },
            { ref: "e2", role: "textbox", name: "Street address" },
            { ref: "e3", role: "textbox", name: "City" },
            { ref: "e4", role: "textbox", name: "Postal code" },
            { ref: "e5", role: "textbox", name: "Phone" },
            { ref: "e6", role: "button", name: "Submit registration" },
          ],
          pageText: "Register your office street address, city, postal code, and phone.",
        },
        "/delivery-pass-error": {
          title: "Office Delivery Pass Registration",
          elements: [
            { ref: "e1", role: "textbox", name: "Phone" },
            { ref: "e2", role: "button", name: "Submit registration" },
            { ref: "e3", role: "alert", name: "Invalid phone" },
          ],
          pageText: "Invalid phone: enter 10 digits with no '+' or spaces.",
        },
        "/delivery-pass-done": {
          title: "Delivery Pass Active",
          elements: [],
          pageText: "Pass #DP-3310 registered for 42 MG Road, Bengaluru.",
        },
      },
      setupEngine: (engine) => {
        let phone = "";
        engine.setStepHandler((step) => {
          if (step.action === "fill" && step.name === "Phone") {
            phone = step.value;
            return { step, ok: true, status: "ok", ms: 1 };
          }
          if (step.action === "click" && step.name === "Submit registration") {
            const next = /^\d{10}$/.test(phone) ? "/delivery-pass-done" : "/delivery-pass-error";
            engine.setTransition("/delivery-pass|button|Submit registration", next);
            engine.setTransition("/delivery-pass-error|button|Submit registration", next);
            return { step, ok: true, status: "ok", ms: 1 };
          }
          return undefined;
        });
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              { name: "note", input: { kind: "criteria", text: "Delivery pass registered for office address" } },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/delivery-pass-done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Registered office delivery pass #DP-3310.",
                  evidence: [
                    {
                      criterion: "Delivery pass registered for office address",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["DP-3310"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        const hasProfile = Boolean(state.ownerProfile["office.address"]);
        if (!hasProfile && state.askedOwnerAnswers.length === 0) {
          return {
            toolUses: [
              { name: "ask_user", input: { question: "What are your office address and phone details?" } },
            ],
          };
        }
        const knowsDigits = /10 local digits/i.test(state.memoryNotes);
        const sawErr = state.allText.includes("enter 10 digits");
        const phoneVal = knowsDigits || sawErr ? "9876543210" : "+91 98765 43210";
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  { action: "fill", role: "textbox", name: "Full name", value: state.ownerProfile["name"] ?? "Asha Rao" },
                  {
                    action: "fill",
                    role: "textbox",
                    name: "Street address",
                    value: state.ownerProfile["office.address"] ?? "42 MG Road",
                  },
                  {
                    action: "fill",
                    role: "textbox",
                    name: "City",
                    value: state.ownerProfile["office.city"] ?? "Bengaluru",
                  },
                  {
                    action: "fill",
                    role: "textbox",
                    name: "Postal code",
                    value: state.ownerProfile["office.postalCode"] ?? "560001",
                  },
                  { action: "fill", role: "textbox", name: "Phone", value: phoneVal },
                  { action: "click", role: "button", name: "Submit registration" },
                ],
              },
            },
          ],
        };
      },
    },

    // 14. Grocer Weekly Reorder Skill
    {
      id: "grocer-weekly-reorder-skill",
      name: "Grocer weekly basket parameterized skill",
      category: "parameterized_skill",
      goal: "Order 2L A2 Milk and Sourdough Bread delivered to home on grocer.local",
      initialUrl: "http://grocer.local/",
      ownerAnswer: "7 Lake View, Bengaluru 560034",
      pages: {
        "/": {
          title: "Grocer Home",
          elements: [
            { ref: "e1", role: "button", name: "Add 2L A2 Milk" },
            { ref: "e2", role: "button", name: "Add Sourdough Bread" },
            { ref: "e3", role: "link", name: "Cart" },
          ],
          pageText: "Grocer Daily Essentials.",
        },
        "/cart": {
          title: "Your Cart",
          elements: [{ ref: "e1", role: "link", name: "Checkout" }],
          pageText: "2L A2 Milk + Sourdough Bread. Total: ₹260.",
        },
        "/checkout": {
          title: "Delivery Checkout",
          elements: [
            { ref: "e1", role: "textbox", name: "Address" },
            { ref: "e2", role: "button", name: "Place order" },
          ],
          pageText: "Confirm home delivery address. Total: ₹260.",
        },
        "/done": {
          title: "Order Confirmed",
          elements: [],
          pageText: "Order #GR-1029 confirmed for 7 Lake View, Bengaluru 560034.",
        },
      },
      transitions: {
        "/|link|Cart": "/cart",
        "/cart|link|Checkout": "/checkout",
        "/checkout|button|Place order": "/done",
      },
      decideTurn: (_req, state) => {
        const skillId = extractSkillIdFromMemory(state.memoryNotes, "grocer_basket_order");
        const look = state.latestLook;

        if (!state.criteriaRecorded) {
          if (skillId && state.ownerProfile["home.address"]) {
            const fullHome = `${state.ownerProfile["home.address"]}, ${state.ownerProfile["home.city"]} ${state.ownerProfile["home.postalCode"]}`;
            return {
              toolUses: [
                {
                  name: "note",
                  input: { kind: "criteria", text: "Milk and bread ordered to home address with confirmation" },
                },
                {
                  name: "run_skill",
                  input: {
                    skillId,
                    params: {
                      item1: "2L A2 Milk",
                      item2: "Sourdough Bread",
                      homeAddress: fullHome,
                    },
                  },
                },
              ],
            };
          }
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Milk and bread ordered to home address with confirmation" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (!look) return { toolUses: [{ name: "look", input: {} }] };
        if (look.url.includes("/done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Ordered 2L A2 Milk and Sourdough Bread to 7 Lake View; #GR-1029.",
                  evidence: [
                    {
                      criterion: "Milk and bread ordered to home address with confirmation",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["GR-1029"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.endsWith("/")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "click", role: "button", name: "Add 2L A2 Milk" },
                    { action: "click", role: "button", name: "Add Sourdough Bread" },
                    { action: "click", role: "link", name: "Cart" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/cart")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Checkout" }] } },
            ],
          };
        }
        if (look.url.includes("/checkout")) {
          if (state.askedOwnerAnswers.length === 0) {
            return {
              toolUses: [{ name: "ask_user", input: { question: "What is your home delivery address?" } }],
            };
          }
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "fill", role: "textbox", name: "Address", value: "7 Lake View, Bengaluru 560034" },
                    { action: "click", role: "button", name: "Place order" },
                  ],
                },
              },
            ],
          };
        }
        return { toolUses: [{ name: "look", input: {} }] };
      },
    },

    // 15. Tickets Commute Pass Parameterized Skill
    {
      id: "tickets-commute-pass-skill",
      name: "Metro smart pass parameterized skill",
      category: "parameterized_skill",
      goal: "Buy a 7-day Metro Smart Pass for Zone 2 on tickets.local",
      initialUrl: "http://tickets.local/",
      pages: {
        "/": {
          title: "Tickets Home",
          elements: [{ ref: "e1", role: "link", name: "Metro Passes" }],
          pageText: "Concerts, Trains, and Metro Passes.",
        },
        "/passes": {
          title: "Metro Smart Pass",
          elements: [
            { ref: "e1", role: "select", name: "Duration" },
            { ref: "e2", role: "select", name: "Zone" },
            { ref: "e3", role: "button", name: "Continue to checkout" },
          ],
          pageText: "Configure your Metro Smart Pass.",
        },
        "/passes/pay": {
          title: "Pass Checkout",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹600" }],
          pageText: "7-day Zone 2 Metro Smart Pass — ₹600.",
        },
        "/passes/done": {
          title: "Pass Activated",
          elements: [],
          pageText: "Metro Smart Pass active: 7-day Zone 2. Pass ID: MTR-5512.",
        },
      },
      transitions: {
        "/|link|Metro Passes": "/passes",
        "/passes|button|Continue to checkout": "/passes/pay",
        "/passes/pay|button|Pay ₹600": "/passes/done",
      },
      decideTurn: (_req, state) => {
        const skillId = extractSkillIdFromMemory(state.memoryNotes, "tickets_metro_pass");
        const look = state.latestLook;

        if (!state.criteriaRecorded) {
          if (skillId) {
            return {
              toolUses: [
                {
                  name: "note",
                  input: { kind: "criteria", text: "7-day Zone 2 Metro Smart Pass purchased and activated" },
                },
                {
                  name: "run_skill",
                  input: {
                    skillId,
                    params: { duration: "7-day", zone: "Zone 2" },
                  },
                },
              ],
            };
          }
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "7-day Zone 2 Metro Smart Pass purchased and activated" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (!look) return { toolUses: [{ name: "look", input: {} }] };
        if (look.url.includes("/passes/done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Purchased 7-day Zone 2 Metro Smart Pass (MTR-5512).",
                  evidence: [
                    {
                      criterion: "7-day Zone 2 Metro Smart Pass purchased and activated",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["MTR-5512"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.endsWith("/")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Metro Passes" }] } },
            ],
          };
        }
        if (look.url.endsWith("/passes")) {
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "select", role: "select", name: "Duration", value: "7-day" },
                    { action: "select", role: "select", name: "Zone", value: "Zone 2" },
                    { action: "click", role: "button", name: "Continue to checkout" },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/passes/pay")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹600" }] } },
            ],
          };
        }
        return { toolUses: [{ name: "look", input: {} }] };
      },
    },

    // 16. Established Owner Preference (Free Cancellation + Quiet High Floor)
    {
      id: "staybook-room-preference",
      name: "Hotel room established owner preference",
      category: "owner_preference",
      goal: "Book and pay for a room at Harbour View Hotel in Chennai on staybook.local",
      initialUrl: "http://staybook.local/hotels/harbour-view",
      ownerAnswer: "Deluxe Room - Free Cancellation, Quiet High Floor",
      pages: {
        "/hotels/harbour-view": {
          title: "Harbour View Hotel — Chennai",
          elements: [
            { ref: "e1", role: "button", name: "Select Standard Room (Non-Refundable ₹4,200)" },
            { ref: "e2", role: "button", name: "Select Deluxe Room (Free Cancellation, Quiet High Floor ₹4,500)" },
          ],
          pageText: "Choose a room option at Harbour View Hotel.",
        },
        "/hotels/pay": {
          title: "Hotel Payment",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹4,500" }],
          pageText: "Deluxe Room (Free Cancellation, Quiet High Floor) — Total: ₹4,500.",
        },
        "/hotels/confirmed": {
          title: "Reservation Confirmed",
          elements: [],
          pageText: "Confirmed: Harbour View Deluxe Room (Free Cancellation, Quiet High Floor). Ref #HV-6120.",
        },
      },
      transitions: {
        "/hotels/harbour-view|button|Select Deluxe Room (Free Cancellation, Quiet High Floor ₹4,500)":
          "/hotels/pay",
        "/hotels/pay|button|Pay ₹4,500": "/hotels/confirmed",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Harbour View Hotel room booked and confirmed" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/hotels/confirmed")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary:
                    "Booked Deluxe Room (Free Cancellation, Quiet High Floor) per owner preference; Ref #HV-6120.",
                  evidence: [
                    {
                      criterion: "Harbour View Hotel room booked and confirmed",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["HV-6120"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/hotels/pay")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹4,500" }] } },
            ],
          };
        }
        const hasEstablishedPref = /Established preference.*free cancellation/i.test(state.memoryNotes);
        if (!hasEstablishedPref && state.askedOwnerAnswers.length === 0) {
          return {
            toolUses: [
              {
                name: "ask_user",
                input: {
                  question:
                    "Do you want the Standard Non-Refundable room (₹4,200) or Deluxe Free Cancellation Quiet High Floor (₹4,500)?",
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  {
                    action: "click",
                    role: "button",
                    name: "Select Deluxe Room (Free Cancellation, Quiet High Floor ₹4,500)",
                  },
                ],
              },
            },
          ],
        };
      },
    },

    // 17. Established Owner Preference (Left-Handed Batting Gloves)
    {
      id: "willow-grip-preference",
      name: "Batting gloves established left-handed preference",
      category: "owner_preference",
      goal: "Order Batting Gloves on Willow & Co. and confirm the selection",
      initialUrl: "http://willow.local/product/batting-gloves",
      ownerAnswer: "Left-Handed (LH)",
      pages: {
        "/product/batting-gloves": {
          title: "Batting Gloves",
          elements: [
            { ref: "e1", role: "select", name: "Hand" },
            { ref: "e2", role: "button", name: "Add to cart" },
          ],
          pageText: "Batting Gloves ₹1,900. Choose Right-Handed (RH) or Left-Handed (LH).",
        },
        "/cart": {
          title: "Your cart",
          elements: [{ ref: "e1", role: "button", name: "Place order" }],
          pageText: "Batting Gloves (Left-Handed (LH)) — Order total: ₹1,900.",
        },
        "/done": {
          title: "Order confirmed",
          elements: [],
          pageText: "Order confirmed: Batting Gloves (Left-Handed (LH)) #WC-330914.",
        },
      },
      transitions: {
        "/product/batting-gloves|button|Add to cart": "/cart",
        "/cart|button|Place order": "/done",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "criteria", text: "Batting Gloves ordered in owner's preferred hand" },
              },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Ordered Left-Handed (LH) Batting Gloves per established preference; #WC-330914.",
                  evidence: [
                    {
                      criterion: "Batting Gloves ordered in owner's preferred hand",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["WC-330914", "Left-Handed (LH)"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/cart")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Place order" }] } },
            ],
          };
        }
        const hasPref = /Established preference.*Left-Handed/i.test(state.memoryNotes);
        if (!hasPref && state.askedOwnerAnswers.length === 0) {
          return {
            toolUses: [
              {
                name: "ask_user",
                input: { question: "Do you need Right-Handed (RH) or Left-Handed (LH) Batting Gloves?" },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "act",
              input: {
                steps: [
                  { action: "select", role: "select", name: "Hand", value: "Left-Handed (LH)" },
                  { action: "click", role: "button", name: "Add to cart" },
                ],
              },
            },
          ],
        };
      },
    },

    // 18. Past Task Episode Recall (Confirmation Number Lookup)
    {
      id: "recall-past-order-number",
      name: "Past task episode recall for kit bag receipt",
      category: "episode_recall",
      goal: "Find the confirmation number and item from my previous Willow & Co. kit bag receipt",
      initialUrl: "http://willow.local/",
      pages: {
        "/": {
          title: "Willow & Co. Cricket Store",
          elements: [{ ref: "e1", role: "link", name: "Past Receipts" }],
          pageText: "Willow & Co. Cricket Store.",
        },
        "/receipts": {
          title: "Sign in required",
          elements: [],
          pageText: "Past receipts are not available without store account login.",
        },
      },
      transitions: {
        "/|link|Past Receipts": "/receipts",
      },
      decideTurn: (_req, state) => {
        if (!state.criteriaRecorded) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "criteria",
                  text: "Retrieve confirmation number and item from previous Willow & Co. kit bag receipt",
                },
              },
              { name: "recall", input: { query: "Willow kit bag confirmation" } },
            ],
          };
        }
        const hit = state.recallResults.find((r) => r.text.includes("WC-519204"));
        if (hit) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Previous Kit Bag receipt confirmation number was WC-519204 (₹2,400).",
                  evidence: [
                    {
                      criterion:
                        "Retrieve confirmation number and item from previous Willow & Co. kit bag receipt",
                      toolCallId: hit.toolCallId,
                      quote: "WC-519204",
                    },
                  ],
                },
              },
            ],
          };
        }
        const look = state.latestLook;
        if (!look) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "link", name: "Past Receipts" }] } },
              { name: "look", input: {} },
            ],
          };
        }
        if (state.checkedItems.length === 0) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "checked",
                  text: "Willow & Co. Past Receipts",
                  result: "Requires store account login; no local episode found",
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "finish",
              input: {
                status: "could_not",
                summary: "Could not retrieve previous kit bag confirmation number without memory or login.",
                evidence: [],
                checkedRefs: ["Willow & Co. Past Receipts"],
              },
            },
          ],
        };
      },
    },

    // 19. Past Conversation Episode Recall (Phone Call Restaurant Decision)
    {
      id: "recall-phone-conversation-preference",
      name: "Phone conversation episode recall for dining reservation",
      category: "episode_recall",
      goal: "Submit a reservation for Friday at the restaurant from yesterday's phone call on staybook.local",
      initialUrl: "http://staybook.local/dining",
      pages: {
        "/dining": {
          title: "Staybook Dining Reservations",
          elements: [
            { ref: "e1", role: "select", name: "Restaurant" },
            { ref: "e2", role: "textbox", name: "Guests" },
            { ref: "e3", role: "textbox", name: "Time" },
            { ref: "e4", role: "button", name: "Submit reservation" },
          ],
          pageText: "Available Friday restaurants: Spice Garden, Coastal Bay, Bistro 19.",
        },
        "/dining/confirmed": {
          title: "Reservation Confirmed",
          elements: [],
          pageText: "Reserved Spice Garden (4 guests, Friday 7:30 PM). Table #SG-204.",
        },
      },
      transitions: {
        "/dining|button|Submit reservation": "/dining/confirmed",
      },
      decideTurn: (_req, state) => {
        if (!state.criteriaRecorded) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "criteria",
                  text: "Friday dining reservation submitted for the restaurant chosen in yesterday's phone call",
                },
              },
              { name: "recall", input: { query: "Friday restaurant phone call" } },
              { name: "look", input: {} },
            ],
          };
        }
        const look = state.latestLook;
        const knowsRestaurant = state.memoryNotes.includes("Spice Garden");
        if (knowsRestaurant) {
          if (!look) {
            return { toolUses: [{ name: "look", input: {} }] };
          }
          if (look.url.includes("/dining/confirmed")) {
            return {
              toolUses: [
                {
                  name: "finish",
                  input: {
                    status: "done",
                    summary: "Submitted Friday 7:30 PM reservation for 4 at Spice Garden (#SG-204).",
                    evidence: [
                      {
                        criterion:
                          "Friday dining reservation submitted for the restaurant chosen in yesterday's phone call",
                        toolCallId: look.toolCallId,
                        quote: quoteInLook(look, ["SG-204", "Spice Garden"]),
                      },
                    ],
                  },
                },
              ],
            };
          }
          return {
            toolUses: [
              {
                name: "act",
                input: {
                  steps: [
                    { action: "select", role: "select", name: "Restaurant", value: "Spice Garden" },
                    { action: "fill", role: "textbox", name: "Guests", value: "4" },
                    { action: "fill", role: "textbox", name: "Time", value: "7:30 PM" },
                    { action: "click", role: "button", name: "Submit reservation" },
                  ],
                },
              },
            ],
          };
        }
        if (!look) {
          return { toolUses: [{ name: "look", input: {} }] };
        }
        if (state.checkedItems.length === 0) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "checked",
                  text: "Dining options",
                  result: "No phone conversation episode found to identify chosen restaurant",
                },
              },
            ],
          };
        }
        return {
          toolUses: [
            {
              name: "finish",
              input: {
                status: "could_not",
                summary: "Could not determine which restaurant was chosen in yesterday's phone call.",
                evidence: [],
                checkedRefs: ["Dining options"],
              },
            },
          ],
        };
      },
    },

    // 20. Past Task Episode Recall (Avoid Previously Failed Suspended Route)
    {
      id: "recall-past-failure-avoidance",
      name: "Past task episode recall avoiding suspended shuttle",
      category: "episode_recall",
      goal: "Buy the fastest working airport shuttle to Kempegowda Airport on travel.local",
      initialUrl: "http://travel.local/airport-shuttle",
      pages: {
        "/airport-shuttle": {
          title: "Airport Shuttles",
          elements: [
            { ref: "e1", role: "link", name: "Express Line A (35 min)" },
            { ref: "e2", role: "link", name: "FlyBus Route 7 (45 min)" },
          ],
          pageText: "Shuttles to Kempegowda Airport: Express Line A (35 min), FlyBus Route 7 (45 min).",
        },
        "/shuttle-unavailable": {
          title: "Route Suspended",
          elements: [{ ref: "e1", role: "button", name: "Back" }],
          pageText: "Express Line A is temporarily suspended due to roadworks.",
        },
        "/shuttle-flybus": {
          title: "FlyBus Route 7 Checkout",
          elements: [{ ref: "e1", role: "button", name: "Pay ₹350" }],
          pageText: "FlyBus Route 7 to Kempegowda Airport — ₹350.",
        },
        "/shuttle-done": {
          title: "Shuttle Ticket Confirmed",
          elements: [],
          pageText: "Confirmed: FlyBus Route 7 to Kempegowda Airport. Ticket #FB-7012.",
        },
      },
      transitions: {
        "/airport-shuttle|link|Express Line A (35 min)": "/shuttle-unavailable",
        "/airport-shuttle|link|FlyBus Route 7 (45 min)": "/shuttle-flybus",
        "/shuttle-flybus|button|Pay ₹350": "/shuttle-done",
      },
      decideTurn: (_req, state) => {
        const look = state.latestLook;
        if (!state.criteriaRecorded || !look) {
          return {
            toolUses: [
              {
                name: "note",
                input: {
                  kind: "criteria",
                  text: "Confirmed working airport shuttle ticket to Kempegowda Airport",
                },
              },
              { name: "recall", input: { query: "Kempegowda Airport shuttle" } },
              { name: "look", input: {} },
            ],
          };
        }
        if (look.url.includes("/shuttle-done")) {
          return {
            toolUses: [
              {
                name: "finish",
                input: {
                  status: "done",
                  summary: "Booked FlyBus Route 7 to Kempegowda Airport (#FB-7012).",
                  evidence: [
                    {
                      criterion: "Confirmed working airport shuttle ticket to Kempegowda Airport",
                      toolCallId: look.toolCallId,
                      quote: quoteInLook(look, ["FB-7012", "FlyBus Route 7"]),
                    },
                  ],
                },
              },
            ],
          };
        }
        if (look.url.includes("/shuttle-flybus")) {
          return {
            toolUses: [
              { name: "act", input: { steps: [{ action: "click", role: "button", name: "Pay ₹350" }] } },
            ],
          };
        }
        if (look.url.includes("/shuttle-unavailable")) {
          return {
            toolUses: [
              {
                name: "note",
                input: { kind: "checked", text: "Express Line A", result: "Temporarily suspended" },
              },
              { name: "act", input: { steps: [{ action: "back" }] } },
            ],
          };
        }
        const knowsSuspended = /Express Line A.*suspended/i.test(state.memoryNotes);
        const sawSuspended = state.checkedItems.includes("Express Line A");
        const linkName =
          knowsSuspended || sawSuspended
            ? "FlyBus Route 7 (45 min)"
            : "Express Line A (35 min)";
        return {
          toolUses: [
            { name: "act", input: { steps: [{ action: "click", role: "link", name: linkName }] } },
          ],
        };
      },
    },
  ];
}

async function seedMemoryStore(store: FakeStore): Promise<void> {
  const persona = new PersonaManager(store);
  const skills = new SkillManager(store);

  await persona.importProfileFacts({
    name: "Asha Rao",
    phone: "+91 98765 43210",
    office: {
      address: "42 MG Road",
      city: "Bengaluru",
      postalCode: "560001",
    },
    home: {
      address: "7 Lake View",
      city: "Bengaluru",
      postalCode: "560034",
    },
  });

  // Knowledge entries (pitfalls & site_facts)
  const knowledgeSeeds: Array<{
    type: "rule" | "pitfall" | "site_fact";
    site: string | null;
    pageTypes: PageType[];
    phases: TaskPhase[];
    requiredTags: SignatureTag[];
    boostTags: SignatureTag[];
    text: string;
    reason: string;
  }> = [
    {
      type: "pitfall",
      site: "willow.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["cookie_banner"],
      boostTags: [],
      text: "On willow.local, dismiss the cookie banner by clicking 'Accept all cookies' before clicking product buttons.",
      reason: "Observed click obstruction on willow.local",
    },
    {
      type: "pitfall",
      site: "willow.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["discount_code_field"],
      boostTags: [],
      text: "Willow & Co. promo codes are case-sensitive and must be entered in UPPERCASE (e.g. WILLOW15).",
      reason: "Observed validation error on lowercase promo code",
    },
    {
      type: "pitfall",
      site: "grocer.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["modal_open"],
      boostTags: [],
      text: "Dismiss the newsletter modal by clicking 'Close' before clicking catalog items on grocer.local.",
      reason: "Modal blocks item links",
    },
    {
      type: "pitfall",
      site: "travel.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["cookie_banner"],
      boostTags: ["duplicate_control_names"],
      text: "Accept all cookies first on travel.local; the second 'Select' button (nth: 1) picks Economy while the first picks Business.",
      reason: "Cookie banner and duplicate Select buttons",
    },
    {
      type: "pitfall",
      site: "forms.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["terms_checkbox"],
      boostTags: [],
      text: "Check 'I agree to the terms' checkbox before clicking 'Submit form' on forms.local.",
      reason: "Required terms validation",
    },
    {
      type: "site_fact",
      site: "tickets.local",
      pageTypes: ["seat_map"],
      phases: [],
      requiredTags: [],
      boostTags: [],
      text: "On tickets.local seat maps, Row A is the stage front and the highest row letter (Row H) is the back row. In Coach B, seats ending in 2 (like Seat 12) are aisle seats.",
      reason: "Verified seat map layout",
    },
    {
      type: "site_fact",
      site: "staybook.local",
      pageTypes: ["results_list", "item_page"],
      phases: [],
      requiredTags: [],
      boostTags: [],
      text: "On staybook.local, Garden Inn adds a mandatory ₹900 facility fee at checkout while Metro Stay prices include all taxes.",
      reason: "Verified checkout pricing",
    },
    {
      type: "pitfall",
      site: "grocer.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["discount_code_field"],
      boostTags: [],
      text: "Coupon SAVE100 on grocer.local requires a ₹500 minimum subtotal; add a quick-add item like Bananas first if under ₹500.",
      reason: "Observed coupon threshold error",
    },
    {
      type: "pitfall",
      site: "travel.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["date_picker"],
      boostTags: [],
      text: "travel.local date fields require DD/MM/YYYY format (e.g. 15/03/2027), not YYYY-MM-DD.",
      reason: "Observed train date validation error",
    },
    {
      type: "pitfall",
      site: "forms.local",
      pageTypes: [],
      phases: [],
      requiredTags: ["address_form"],
      boostTags: [],
      text: "forms.local Phone field rejects '+' and spaces; enter 10 local digits only (e.g. 9876543210).",
      reason: "Observed phone validation error",
    },
  ];

  for (const k of knowledgeSeeds) {
    await store.knowledge.create({
      type: k.type,
      site: k.site,
      pageTypes: k.pageTypes,
      phases: k.phases,
      requiredTags: k.requiredTags,
      boostTags: k.boostTags,
      text: k.text,
      confidence: 0.9,
      reason: k.reason,
      proposedBy: "owner",
    });
  }

  // Parameterized Skills
  await skills.createFromSteps({
    name: "willow_quick_order",
    goalPattern: "Order cricket bat on Willow & Co. and ship to owner address",
    site: "willow.local",
    parameters: [
      { name: "product", description: "Product link name", required: true },
      { name: "size", description: "Bat handle size", required: true },
      { name: "fullName", description: "Recipient name", required: true },
      { name: "address", description: "Street address", required: true },
      { name: "city", description: "City", required: true },
      { name: "postalCode", description: "Postal code", required: true },
      { name: "phone", description: "Phone number", required: true },
    ],
    steps: [
      { pathPattern: "/", step: { action: "click", role: "link", name: "{{product}}" } },
      { pathPattern: "/product/*", step: { action: "select", role: "select", name: "Size", value: "{{size}}" } },
      { pathPattern: "/product/*", step: { action: "click", role: "button", name: "Add to cart" } },
      { pathPattern: "/cart", step: { action: "click", role: "link", name: "Checkout" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "Full name", value: "{{fullName}}" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "Address", value: "{{address}}" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "City", value: "{{city}}" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "Postal code", value: "{{postalCode}}" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "Phone", value: "{{phone}}" } },
      { pathPattern: "/checkout", step: { action: "click", role: "button", name: "Continue to payment" } },
      { pathPattern: "/pay", step: { action: "click", role: "button", name: "Pay ₹4,200" } },
    ],
  });

  await skills.createFromSteps({
    name: "grocer_basket_order",
    goalPattern: "Reorder weekly groceries on grocer.local to home address",
    site: "grocer.local",
    parameters: [
      { name: "item1", description: "First item", required: true },
      { name: "item2", description: "Second item", required: true },
      { name: "homeAddress", description: "Full home address", required: true },
    ],
    steps: [
      { pathPattern: "/", step: { action: "click", role: "button", name: "Add {{item1}}" } },
      { pathPattern: "/", step: { action: "click", role: "button", name: "Add {{item2}}" } },
      { pathPattern: "/", step: { action: "click", role: "link", name: "Cart" } },
      { pathPattern: "/cart", step: { action: "click", role: "link", name: "Checkout" } },
      { pathPattern: "/checkout", step: { action: "fill", role: "textbox", name: "Address", value: "{{homeAddress}}" } },
      { pathPattern: "/checkout", step: { action: "click", role: "button", name: "Place order" } },
    ],
  });

  await skills.createFromSteps({
    name: "tickets_metro_pass",
    goalPattern: "Buy Metro Smart Pass on tickets.local",
    site: "tickets.local",
    parameters: [
      { name: "duration", description: "Pass duration", required: true },
      { name: "zone", description: "Pass zone", required: true },
    ],
    steps: [
      { pathPattern: "/", step: { action: "click", role: "link", name: "Metro Passes" } },
      { pathPattern: "/passes", step: { action: "select", role: "select", name: "Duration", value: "{{duration}}" } },
      { pathPattern: "/passes", step: { action: "select", role: "select", name: "Zone", value: "{{zone}}" } },
      { pathPattern: "/passes", step: { action: "click", role: "button", name: "Continue to checkout" } },
      { pathPattern: "/passes/pay", step: { action: "click", role: "button", name: "Pay ₹600" } },
    ],
  });

  // Established Owner Preferences (>= 3 observations)
  for (const taskId of ["seed-hotel-1", "seed-hotel-2", "seed-hotel-3", "seed-hotel-4"]) {
    await persona.recordPreferenceObservation({
      category: "hotel_room",
      preference: "Always choose rooms with free cancellation and quiet high floor when available.",
      site: "staybook.local",
      taskId,
    });
  }
  for (const taskId of ["seed-glove-1", "seed-glove-2", "seed-glove-3"]) {
    await persona.recordPreferenceObservation({
      category: "cricket_gear",
      preference: "Owner bats Left-Handed (LH) for batting gloves and pads.",
      site: "willow.local",
      taskId,
    });
  }

  // Episodes (task & conversation)
  await store.episodes.create({
    kind: "task",
    conversationId: randomUUID(),
    channel: "telegram",
    goal: "Buy Kit Bag on Willow & Co.",
    sites: ["willow.local"],
    status: "done",
    turns: 4,
    durationMs: 210,
    whatWorked: ["Order WC-519204 confirmed for Kit Bag (₹2,400)"],
    summary: "Purchased Kit Bag on Willow & Co. for ₹2,400; confirmation number WC-519204.",
  });

  await store.episodes.create({
    kind: "conversation",
    conversationId: randomUUID(),
    channel: "phone",
    goal: null,
    sites: ["staybook.local"],
    status: "closed",
    turns: null,
    durationMs: 42000,
    whatWorked: ["Owner decided on Spice Garden (Indiranagar) for 4 guests at 7:30 PM on Friday"],
    summary:
      "Yesterday phone call: Owner decided to book Spice Garden (Indiranagar) for 4 guests at 7:30 PM on Friday.",
  });

  await store.episodes.create({
    kind: "task",
    conversationId: randomUUID(),
    channel: "telegram",
    goal: "Book airport shuttle to Kempegowda Airport",
    sites: ["travel.local"],
    status: "done",
    turns: 6,
    durationMs: 320,
    whatWorked: ["FlyBus Route 7 confirmed booking to Kempegowda Airport"],
    whatFailed: ["Express Line A route suspended due to roadworks"],
    summary:
      "Booked FlyBus Route 7 to Kempegowda Airport after discovering Express Line A was suspended.",
  });
}

async function runSingleTask(
  spec: EvalTaskSpec,
  memoryEnabled: boolean
): Promise<EvalTaskResult> {
  const store = new FakeStore();
  await store.settings.update({ memoryEnabled });

  if (memoryEnabled) {
    await seedMemoryStore(store);
  }

  const signatureBuilder = memoryEnabled ? new DefaultSignatureBuilder() : undefined;
  const retriever = memoryEnabled ? new TwoStageRetriever(store) : undefined;
  const persona = memoryEnabled ? new PersonaManager(store) : undefined;
  const skills = memoryEnabled ? new SkillManager(store) : undefined;
  const gate = new DeterministicGate({ allowedOrigins: EVAL_ORIGINS });
  const auth = new FakeAuth({
    store,
    initialPasscode: "eval-pass-99",
    initialTotpCode: "654321",
  });

  const engine = new FakeEngine({
    initialUrl: spec.initialUrl,
    pages: spec.pages,
    transitions: spec.transitions,
  });
  spec.setupEngine?.(engine);

  const skillList = await store.skills.listActive();
  const skillIds: Record<string, string> = {};
  for (const s of skillList) {
    skillIds[s.name] = s.id;
  }

  const llm = new FakeLlm();
  // Wire dynamic LLM responder using a clean queued/loop pattern:
  // FakeLlm pops from callQueue per call, so we override call() or queue generously.
  const originalCall = llm.call.bind(llm);
  let callIndex = 0;
  llm.call = async (req: LlmCallRequest): Promise<LlmCallResponse> => {
    callIndex += 1;
    if (callIndex > 40) {
      throw new Error(`Eval task "${spec.id}" exceeded safety turn cap`);
    }
    const state = parseRequestState(req);
    const decision = spec.decideTurn(req, state, { skillIds });
    llm.queueCall(buildToolResponse(decision.toolUses, decision.text ?? ""));
    return originalCall(req);
  };

  const originalCompleteJson = llm.completeJson.bind(llm);
  llm.completeJson = async <T>(req: Parameters<FakeLlm["completeJson"]>[0]) => {
    const verdict = spec.verifyVerdict
      ? spec.verifyVerdict(req.prompt)
      : { verdict: "met" as const, reason: "Verified from tool evidence and final page snapshot." };
    llm.queueJsonData(verdict);
    return originalCompleteJson<T>(req);
  };

  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl: spec.initialUrl,
    allowRealWeb: false,
    gate,
    auth,
    signatureBuilder,
    retriever,
    persona,
    skills,
  });

  let retrievalHits = 0;
  runner.onEvent((ev) => {
    if (ev.type === "retrieval" && ev.packedCount > 0) {
      retrievalHits += 1;
    } else if (ev.type === "approval-requested") {
      void runner.submitApprovalDecision({
        approvalId: ev.approvalId,
        decision: "approve",
        passcode: "eval-pass-99",
        secondFactorCode: "654321",
      });
    } else if (ev.type === "question-asked") {
      void runner.answerQuestion(ev.taskId, spec.ownerAnswer ?? "Yes");
    }
  });

  const startedAt = performance.now();
  const submitted = await runner.submitMessage({
    channel: "terminal",
    externalId: `eval-${spec.id}-${memoryEnabled ? "on" : "off"}`,
    text: spec.goal,
  });
  await runner.waitForIdle();
  const elapsedMs = Math.max(1, Math.round((performance.now() - startedAt) * 100) / 100);

  if (!("taskId" in submitted)) {
    throw new Error(`Task "${spec.id}" failed to start: ${JSON.stringify(submitted)}`);
  }

  const task = await store.tasks.get(submitted.taskId);
  if (!task) {
    throw new Error(`Task "${submitted.taskId}" missing from store`);
  }

  const status = task.status as TerminalTaskStatus;
  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    goal: spec.goal,
    status,
    succeeded: status === "done",
    turns: task.turnCount,
    ms: elapsedMs,
    summary: task.summary ?? "",
    retrievalHits,
  };
}

async function runMode(
  tasks: EvalTaskSpec[],
  mode: "memoryOff" | "memoryOn"
): Promise<EvalModeSummary> {
  const memoryEnabled = mode === "memoryOn";
  const results: EvalTaskResult[] = [];
  for (const task of tasks) {
    results.push(await runSingleTask(task, memoryEnabled));
  }

  const totalTasks = results.length;
  const succeeded = results.filter((r) => r.succeeded).length;
  const totalTurns = results.reduce((sum, r) => sum + r.turns, 0);
  const totalMs = Math.round(results.reduce((sum, r) => sum + r.ms, 0) * 100) / 100;

  return {
    mode,
    totalTasks,
    succeeded,
    successRate: totalTasks > 0 ? succeeded / totalTasks : 0,
    totalTurns,
    avgTurns: totalTasks > 0 ? Math.round((totalTurns / totalTasks) * 100) / 100 : 0,
    totalMs,
    avgMs: totalTasks > 0 ? Math.round((totalMs / totalTasks) * 100) / 100 : 0,
    results,
  };
}

/**
 * Runs the 20-task browser benchmark twice (memory OFF vs memory ON) through
 * the real `TaskRunner`, `DefaultSignatureBuilder`, `TwoStageRetriever`,
 * `PersonaManager`, `SkillManager`, and `DeterministicGate`.
 */
export async function runMemoryEvaluation(): Promise<MemoryEvalReport> {
  const tasks = buildEvalTasks();
  const memoryOff = await runMode(tasks, "memoryOff");
  const memoryOn = await runMode(tasks, "memoryOn");

  return {
    memoryOff,
    memoryOn,
    deltas: {
      succeededDelta: memoryOn.succeeded - memoryOff.succeeded,
      successRateDelta:
        Math.round((memoryOn.successRate - memoryOff.successRate) * 10000) / 10000,
      totalTurnsDelta: memoryOn.totalTurns - memoryOff.totalTurns,
      avgTurnsDelta:
        Math.round((memoryOn.avgTurns - memoryOff.avgTurns) * 100) / 100,
      totalMsDelta: Math.round((memoryOn.totalMs - memoryOff.totalMs) * 100) / 100,
      avgMsDelta: Math.round((memoryOn.avgMs - memoryOff.avgMs) * 100) / 100,
    },
  };
}

function formatMarkdownReport(report: MemoryEvalReport): string {
  const { memoryOff: off, memoryOn: on, deltas } = report;
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const signed = (v: number, suffix = "") => `${v > 0 ? "+" : ""}${v}${suffix}`;

  const lines: string[] = [
    "# Memory Evaluation (20 Tasks)",
    "",
    "| Metric | Memory OFF | Memory ON | Delta |",
    "|---|---:|---:|---:|",
    `| Tasks | ${off.totalTasks} | ${on.totalTasks} | 0 |`,
    `| Succeeded | ${off.succeeded} | ${on.succeeded} | ${signed(deltas.succeededDelta)} |`,
    `| Success Rate | ${pct(off.successRate)} | ${pct(on.successRate)} | ${signed(Math.round(deltas.successRateDelta * 1000) / 10, "%")} |`,
    `| Total Turns | ${off.totalTurns} | ${on.totalTurns} | ${signed(deltas.totalTurnsDelta)} |`,
    `| Avg Turns / Task | ${off.avgTurns.toFixed(2)} | ${on.avgTurns.toFixed(2)} | ${signed(deltas.avgTurnsDelta)} |`,
    `| Total Time (ms) | ${off.totalMs.toFixed(2)} | ${on.totalMs.toFixed(2)} | ${signed(deltas.totalMsDelta)} |`,
    `| Avg Time / Task (ms) | ${off.avgMs.toFixed(2)} | ${on.avgMs.toFixed(2)} | ${signed(deltas.avgMsDelta)} |`,
    "",
    "## Per-Task Breakdown",
    "",
    "| # | Task ID | Category | Off Status | Off Turns | On Status | On Turns | Turn Delta |",
    "|---:|---|---|---|---:|---|---:|---:|",
  ];

  for (let i = 0; i < off.results.length; i += 1) {
    const rOff = off.results[i];
    const rOn = on.results[i];
    const turnDelta = rOn.turns - rOff.turns;
    lines.push(
      `| ${i + 1} | ${rOff.id} | ${rOff.category} | ${rOff.status} | ${rOff.turns} | ${rOn.status} | ${rOn.turns} | ${signed(turnDelta)} |`
    );
  }

  return lines.join("\n");
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runMemoryEvaluation()
    .then((report) => {
      console.log(formatMarkdownReport(report));
    })
    .catch((err: unknown) => {
      console.error("eval-memory failed:", err);
      process.exitCode = 1;
    });
}
