import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import {
  buildPrompt,
  PlanSchema,
  SYSTEM_PROMPT,
  toPlan,
  type PlanInput,
  type Planner,
  type PlanOutput,
} from "./Planner";

const AnthropicPlanSchema = PlanSchema.extend({
  needsHuman: z.boolean(),
  humanReason: z.string(),
});

export class AnthropicPlanner implements Planner {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(opts: { apiKey: string; model: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model;
  }

  async plan(input: PlanInput): Promise<PlanOutput> {
    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 4000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildPrompt(input) }],
      output_config: { effort: "low", format: zodOutputFormat(AnthropicPlanSchema) },
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      throw new Error("planner returned no plan");
    }
    return toPlan(response.parsed_output);
  }
}
