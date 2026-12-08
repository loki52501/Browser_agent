import http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedModelRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export interface FakeModelReply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
}

export type FakeModelHandler = (req: RecordedModelRequest, index: number) => FakeModelReply | Promise<FakeModelReply>;

export interface FakeModelServer {
  /** e.g. http://127.0.0.1:41234/v1 */
  baseUrl: string;
  requests: RecordedModelRequest[];
  close(): Promise<void>;
}

/** A local HTTP server standing in for a model provider. Each request is recorded and answered by `handler`. */
export async function startFakeModelServer(handler: FakeModelHandler): Promise<FakeModelServer> {
  const requests: RecordedModelRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const recorded: RecordedModelRequest = {
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      requests.push(recorded);
      try {
        const reply = await handler(recorded, requests.length - 1);
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        if (res.destroyed) return;
        res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...reply.headers });
        res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An OpenAI chat completions reply with one choice. */
export function chatReply(
  message: { content?: string | null; tool_calls?: Array<{ id: string; name: string; arguments: string }>; refusal?: string },
  opts: { finishReason?: string; model?: string; promptTokens?: number; completionTokens?: number; cachedTokens?: number } = {},
): FakeModelReply {
  return {
    body: {
      id: "chatcmpl-1",
      object: "chat.completion",
      model: opts.model ?? "fake-model",
      choices: [
        {
          index: 0,
          finish_reason: opts.finishReason ?? (message.tool_calls?.length ? "tool_calls" : "stop"),
          message: {
            role: "assistant",
            content: message.content ?? null,
            ...(message.refusal ? { refusal: message.refusal } : {}),
            ...(message.tool_calls
              ? {
                  tool_calls: message.tool_calls.map((t) => ({
                    id: t.id,
                    type: "function",
                    function: { name: t.name, arguments: t.arguments },
                  })),
                }
              : {}),
          },
        },
      ],
      usage: {
        prompt_tokens: opts.promptTokens ?? 10,
        completion_tokens: opts.completionTokens ?? 5,
        prompt_tokens_details: { cached_tokens: opts.cachedTokens ?? 0 },
      },
    },
  };
}
