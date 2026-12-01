import { beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals } from "../src/approvals";
import {
  VAPI_FIRST_MESSAGE,
  VAPI_SYSTEM_PROMPT,
  VAPI_TOOLS,
  eventToCallMessage,
  handleVapiWebhook,
  type VapiDeps,
} from "../src/channels/vapi";
import type { Runner } from "../src/runner";

const body = (calls: { id: string; name: string; args?: object }[]) => ({
  message: {
    type: "tool-calls",
    call: { id: "c1", monitor: { controlUrl: "https://control.example/c1" } },
    toolCallList: calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: c.args ?? {} },
    })),
  },
});

describe("vapi channel", () => {
  let runner: {
    start: ReturnType<typeof vi.fn>;
    replay: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
  };
  let approvals: Approvals;
  let controlUrl: string | undefined;
  let deps: VapiDeps;

  beforeEach(() => {
    runner = {
      start: vi.fn().mockReturnValue({ taskId: "t1" }),
      replay: vi.fn().mockReturnValue({ taskId: "t2" }),
      status: vi.fn().mockReturnValue({ state: "idle" }),
    };
    approvals = new Approvals(60_000);
    controlUrl = undefined;
    deps = {
      secret: "s3cret",
      runner: runner as unknown as Runner,
      approvals,
      setControlUrl(url: string) {
        controlUrl = url;
      },
    };
  });

  it("rejects a request without the secret and starts nothing", async () => {
    const res = await handleVapiWebhook(
      body([{ id: "1", name: "start_task", args: { goal: "buy the bat" } }]),
      undefined,
      deps,
    );
    expect(res).toEqual({ status: 401, json: {} });
    expect(runner.start).not.toHaveBeenCalled();
  });

  it("ignores messages that are not tool calls", async () => {
    expect(await handleVapiWebhook({ message: { type: "status-update" } }, "s3cret", deps)).toEqual({
      status: 200,
      json: {},
    });
    expect(await handleVapiWebhook("not json", "s3cret", deps)).toEqual({ status: 200, json: {} });
    expect(runner.start).not.toHaveBeenCalled();
  });

  it("starts a task and remembers the control URL", async () => {
    const res = await handleVapiWebhook(
      body([{ id: "1", name: "start_task", args: { goal: "buy the bat" } }]),
      "s3cret",
      deps,
    );
    expect(runner.start).toHaveBeenCalledWith("buy the bat", "phone");
    expect(res).toEqual({ status: 200, json: { results: [{ toolCallId: "1", result: "Started." }] } });
    expect(controlUrl).toBe("https://control.example/c1");
  });

  it("answers every call in the list, including unknown tools and busy", async () => {
    runner.start.mockReturnValue({ busy: true });
    const res = await handleVapiWebhook(
      body([
        { id: "1", name: "start_task", args: { goal: "x" } },
        { id: "2", name: "nope" },
      ]),
      "s3cret",
      deps,
    );
    expect(res.json).toEqual({
      results: [
        { toolCallId: "1", result: "Busy with another task." },
        { toolCallId: "2", result: "Unknown tool." },
      ],
    });
  });

  it("resolves the pending approval through decide", async () => {
    const { decision } = approvals.request("t1", "About to pay");
    const res = await handleVapiWebhook(
      body([{ id: "1", name: "decide", args: { decision: "approve" } }]),
      "s3cret",
      deps,
    );
    expect(res.json).toEqual({ results: [{ toolCallId: "1", result: "Approved." }] });
    expect(await decision).toBe("approve");
    const again = await handleVapiWebhook(
      body([{ id: "2", name: "decide", args: { decision: "approve" } }]),
      "s3cret",
      deps,
    );
    expect(again.json).toEqual({
      results: [{ toolCallId: "2", result: "Nothing is waiting for a decision." }],
    });
  });

  it("tells the call about approvals and results for phone tasks only", () => {
    expect(
      eventToCallMessage({
        type: "approval-requested",
        taskId: "t",
        approvalId: "a",
        summary: 'About to click "Pay ₹18,500" on 127.0.0.1:4100',
        channel: "phone",
        at: 1,
      }),
    ).toBe(
      'The browser is ready for the next step: About to click "Pay ₹18,500" on 127.0.0.1:4100. Ask the caller whether to go ahead, then call decide with their answer.',
    );
    expect(
      eventToCallMessage({
        type: "task-finished",
        taskId: "t",
        status: "done",
        summary: "Order WC-123456 placed",
        aiCalls: 0,
        ms: 2100,
        mode: "replay",
        channel: "phone",
        at: 2,
      }),
    ).toBe("The task finished with status done: Order WC-123456 placed. It took 2.1 seconds and used 0 AI calls. Tell the caller.");
    expect(
      eventToCallMessage({
        type: "approval-requested",
        taskId: "t",
        approvalId: "a",
        summary: "x",
        channel: "telegram",
        at: 1,
      }),
    ).toBeNull();
    expect(eventToCallMessage({ type: "ai-call", taskId: "t", count: 1, ms: 5, at: 1 })).toBeNull();
  });

  it("handles run_again, decide cancel, and task_status", async () => {
    const replayOk = await handleVapiWebhook(body([{ id: "1", name: "run_again" }]), "s3cret", deps);
    expect(runner.replay).toHaveBeenCalledWith("phone");
    expect(replayOk.json).toEqual({ results: [{ toolCallId: "1", result: "Replaying the last order." }] });

    runner.replay.mockReturnValueOnce({ busy: true });
    const replayBusy = await handleVapiWebhook(body([{ id: "2", name: "run_again" }]), "s3cret", deps);
    expect(replayBusy.json).toEqual({ results: [{ toolCallId: "2", result: "Busy with another task." }] });

    runner.replay.mockReturnValueOnce({ none: true });
    const replayNone = await handleVapiWebhook(body([{ id: "3", name: "run_again" }]), "s3cret", deps);
    expect(replayNone.json).toEqual({ results: [{ toolCallId: "3", result: "Nothing to replay yet." }] });

    const { decision } = approvals.request("t1", "About to pay");
    const cancelled = await handleVapiWebhook(
      body([{ id: "4", name: "decide", args: { decision: "cancel" } }]),
      "s3cret",
      deps,
    );
    expect(cancelled.json).toEqual({ results: [{ toolCallId: "4", result: "Cancelled." }] });
    expect(await decision).toBe("cancel");

    runner.status.mockReturnValueOnce({ state: "running", goal: "buy the bat" });
    const statusRes = await handleVapiWebhook(body([{ id: "5", name: "task_status" }]), "s3cret", deps);
    expect(statusRes.status).toBe(200);
    const statusText = (statusRes.json as { results: { toolCallId: string; result: string }[] }).results[0].result;
    expect(statusText).toContain("buy the bat");
    expect(statusText).not.toContain("\n");
  });

  it("defines the four Vapi tools, system prompt, and first message", () => {
    expect(VAPI_TOOLS).toHaveLength(4);
    expect(VAPI_FIRST_MESSAGE).toBe("Hi, your browser is ready. What should I do?");
    expect(VAPI_SYSTEM_PROMPT).toContain("start_task");
    expect(VAPI_SYSTEM_PROMPT).toContain("decide");
    expect(VAPI_SYSTEM_PROMPT).toContain("run_again");
    expect(VAPI_SYSTEM_PROMPT).toContain("task_status");
  });
});
