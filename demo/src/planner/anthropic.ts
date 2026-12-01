import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import {
  buildPrompt,
  SYSTEM_PROMPT,
  toPlan,
  type PlanInput,
  type Planner,
  type PlanOutput,
} from "./Planner";

const AnthropicPlanSchema = z.object({
  done: z.boolean(),
  summary: z.string(),
  memory: z.string(),
  needsHuman: z.boolean(),
  humanReason: z.string(),
  steps: z.array(
    z.object({
      action: z.enum(["click", "fill", "select", "navigate", "press", "scroll", "back", "wait"]),
      role: z.string(),
      name: z.string(),
      value: z.string(),
      nth: z.number().int().min(0),
    }),
  ),
});

export class AnthropicPlanner implements Planner {
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(opts: { apiKey: string; model: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model;
  }

  async plan(input: PlanInput): Promise<PlanOutput> {
    const promptText = buildPrompt(input);
    const content = input.snapshot.screenshotBase64
      ? [
          {
            type: "image" as const,
            source: {
              type: "base64" as const,
              media_type: "image/png" as const,
              data: input.snapshot.screenshotBase64,
            },
          },
          { type: "text" as const, text: promptText },
        ]
      : promptText;

    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 4000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content }],
      output_config: { effort: "low", format: zodOutputFormat(AnthropicPlanSchema) },
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      throw new Error("planner returned no plan");
    }
    return toPlan(response.parsed_output);
  }
}
