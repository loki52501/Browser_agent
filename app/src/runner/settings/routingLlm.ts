import type {
  LlmAdapter,
  LlmCallRequest,
  LlmCallResponse,
  LlmJsonRequest,
  LlmJsonResponse,
} from "../../adapters/llm/Llm";
import type { Effort } from "../../model/providers";

/** Where a role's calls go: the adapter for its provider, the model, and the owner's overrides. */
export interface LlmRoute {
  llm: LlmAdapter;
  model: string;
  /** Null = the call site's own effort. */
  effort: Effort | null;
  /** Null = the call site's own limit. */
  maxTokens: number | null;
}

export interface LlmRouter {
  /** The route for a call's purpose tag, or null to leave the call as it is. */
  route(purpose: string | undefined): LlmRoute | null;
}

/**
 * Sends each model call to the model the owner chose for its role on the settings page. A call
 * whose role has no choice goes to `fallback` untouched, so with nothing saved the app runs on
 * the environment's models exactly as before.
 */
export class RoutingLlm implements LlmAdapter {
  constructor(
    private readonly fallback: LlmAdapter,
    private readonly router: LlmRouter,
  ) {}

  call(req: LlmCallRequest): Promise<LlmCallResponse> {
    const route = this.router.route(req.purpose);
    return route ? route.llm.call(routed(req, route)) : this.fallback.call(req);
  }

  completeJson<T>(req: LlmJsonRequest): Promise<LlmJsonResponse<T>> {
    const route = this.router.route(req.purpose ?? req.schemaName);
    return route ? route.llm.completeJson<T>(routed(req, route)) : this.fallback.completeJson<T>(req);
  }
}

function routed<R extends LlmCallRequest | LlmJsonRequest>(req: R, route: LlmRoute): R {
  return {
    ...req,
    model: route.model,
    ...(route.effort !== null ? { effort: route.effort } : {}),
    ...(route.maxTokens !== null ? { maxTokens: route.maxTokens } : {}),
  };
}
