import type {
  DecisionQuestion,
  ExtractInput,
  ExtractResponse,
  WebDecisionResponse,
  WebSearchResponse,
  WebTools,
} from "../../src/adapters/web/parallel";

export interface FakeWebToolsOptions {
  search?: (input: { objective?: string; queries: string[] }) => WebSearchResponse;
  /** Page text by URL; a URL missing here comes back as an Extract error. */
  pages?: Record<string, { title?: string; text: string }>;
}

/** Web tools with canned answers; every call is recorded. */
export class FakeWebTools implements WebTools {
  readonly searchCalls: Array<{ objective?: string; queries: string[] }> = [];
  readonly extractCalls: ExtractInput[] = [];
  readonly decideCalls: Array<{ state: unknown; questions: Record<string, DecisionQuestion> }> = [];

  constructor(private readonly opts: FakeWebToolsOptions = {}) {}

  async search(input: { objective?: string; queries: string[] }): Promise<WebSearchResponse> {
    this.searchCalls.push(input);
    return this.opts.search?.(input) ?? { searchId: "s1", results: [] };
  }

  async extract(input: ExtractInput): Promise<ExtractResponse> {
    this.extractCalls.push(input);
    const pages = this.opts.pages ?? {};
    return {
      extractId: `x${this.extractCalls.length}`,
      results: input.urls
        .filter((u) => pages[u])
        .map((u) => ({
          url: u,
          title: pages[u].title ?? null,
          publishDate: null,
          excerpts: [pages[u].text],
          fullContent: input.mode.kind === "full" ? pages[u].text : null,
        })),
      errors: input.urls
        .filter((u) => !pages[u])
        .map((u) => ({ url: u, errorType: "fetch_error", httpStatus: 404, content: null })),
      warnings: [],
      usage: [],
    };
  }

  async decide(input: { state: unknown; questions: Record<string, DecisionQuestion> }): Promise<WebDecisionResponse> {
    this.decideCalls.push(input);
    return { answers: {}, citations: [] };
  }
}
