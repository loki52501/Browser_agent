import type {
  JudgeAdapter,
  JudgeStepOutcomeInput,
} from "../../src/adapters/judge/Judge";
import type { PageType, Snapshot, Step } from "../../src/model/types";

/** Configurable rule overrides for `FakeJudge`. */
export interface FakeJudgeOptions {
  classifyPageType?: (snapshot: Snapshot) => PageType | Promise<PageType>;
  doesStepPay?: (step: Step, snapshot: Snapshot) => boolean | Promise<boolean>;
  didStepSucceed?: (
    input: JudgeStepOutcomeInput
  ) =>
    | { succeeded: boolean; reason: string }
    | Promise<{ succeeded: boolean; reason: string }>;
  defaultStepSuccess?: boolean;
}

const PAY_PATTERN =
  /\b(pay|purchase|buy now|place order|confirm order|complete payment|submit payment|checkout)\b/i;

function defaultClassifyPageType(snapshot: Snapshot): PageType {
  const haystack = `${snapshot.url} ${snapshot.title} ${snapshot.pageText ?? ""}`.toLowerCase();
  if (haystack.includes("checkout")) return "checkout";
  if (haystack.includes("cart") || haystack.includes("basket")) return "cart";
  if (haystack.includes("login") || haystack.includes("sign in")) return "login";
  if (haystack.includes("seat")) return "seat_map";
  if (haystack.includes("error") || haystack.includes("404")) return "error";
  if (haystack.includes("results") || haystack.includes("search")) return "results_list";
  if (haystack.includes("form")) return "form";
  if (haystack.includes("item") || haystack.includes("product")) return "item_page";
  return "other";
}

function defaultDoesStepPay(step: Step, snapshot: Snapshot): boolean {
  if (step.action === "click") {
    if (PAY_PATTERN.test(step.name)) {
      return true;
    }
    if (
      snapshot.url.toLowerCase().includes("checkout") &&
      /\b(confirm|submit|complete|order)\b/i.test(step.name)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * In-memory `JudgeAdapter` supporting queued scripted responses,
 * custom rule callbacks, and deterministic fallback heuristics.
 */
export class FakeJudge implements JudgeAdapter {
  public readonly classifyCalls: Snapshot[] = [];
  public readonly payCalls: Array<{ step: Step; snapshot: Snapshot }> = [];
  public readonly outcomeCalls: JudgeStepOutcomeInput[] = [];

  private readonly pageTypeQueue: PageType[] = [];
  private readonly payQueue: boolean[] = [];
  private readonly outcomeQueue: Array<{ succeeded: boolean; reason: string }> = [];
  private options: FakeJudgeOptions;

  constructor(options: FakeJudgeOptions = {}) {
    this.options = options;
  }

  queuePageType(pageType: PageType): this {
    this.pageTypeQueue.push(pageType);
    return this;
  }

  queueDoesStepPay(pays: boolean): this {
    this.payQueue.push(pays);
    return this;
  }

  queueDidStepSucceed(succeeded: boolean, reason = "scripted"): this {
    this.outcomeQueue.push({ succeeded, reason });
    return this;
  }

  async classifyPageType(snapshot: Snapshot): Promise<PageType> {
    this.classifyCalls.push(structuredClone(snapshot));
    const queued = this.pageTypeQueue.shift();
    if (queued !== undefined) {
      return queued;
    }
    if (this.options.classifyPageType) {
      return this.options.classifyPageType(snapshot);
    }
    return defaultClassifyPageType(snapshot);
  }

  async doesStepPay(step: Step, snapshot: Snapshot): Promise<boolean> {
    this.payCalls.push({
      step: structuredClone(step),
      snapshot: structuredClone(snapshot),
    });
    const queued = this.payQueue.shift();
    if (queued !== undefined) {
      return queued;
    }
    if (this.options.doesStepPay) {
      return this.options.doesStepPay(step, snapshot);
    }
    return defaultDoesStepPay(step, snapshot);
  }

  async didStepSucceed(
    input: JudgeStepOutcomeInput
  ): Promise<{ succeeded: boolean; reason: string }> {
    this.outcomeCalls.push(structuredClone(input));
    const queued = this.outcomeQueue.shift();
    if (queued !== undefined) {
      return { ...queued };
    }
    if (this.options.didStepSucceed) {
      return this.options.didStepSucceed(input);
    }
    const succeeded = this.options.defaultStepSuccess ?? true;
    return {
      succeeded,
      reason: succeeded ? "fake judge ok" : "fake judge failed",
    };
  }
}
