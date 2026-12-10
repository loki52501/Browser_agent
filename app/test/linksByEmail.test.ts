import { afterEach, describe, expect, it } from "vitest";
import { createEmailSender } from "../src/channels/email";
import { createVapiSender } from "../src/channels/vapi";
import { OutboxWorker } from "../src/runner/outbox";
import { PhoneCallCoordinator, type VapiControlPayload } from "../src/runner/phoneCalls";
import { TaskRunner } from "../src/runner/taskRunner";
import type { LinkChannel } from "../src/model/types";
import { FakeAuth, FakeEngine, FakeLlm, FakeStore } from "./fakes";
import { FakeMail } from "./fakes/mail";

const SHOP = "http://127.0.0.1:4100";

async function until(predicate: () => Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}

/** A phone task on a live call whose user Telegram does not reach: links go to their confirmed email. */
async function phoneTask(linksGoTo: () => Promise<LinkChannel | null>, queue: (llm: FakeLlm) => void, waitFor: string) {
  const store = new FakeStore();
  const engine = new FakeEngine({
    initialUrl: `${SHOP}/checkout`,
    pages: { "/checkout": { title: "Checkout", elements: [{ ref: "e1", role: "button", name: "Place order" }], pageText: "Total: ₹18,500" } },
  });
  const llm = new FakeLlm();
  queue(llm);
  const runner = new TaskRunner({
    store,
    engine,
    llm,
    shopUrl: SHOP,
    allowRealWeb: false,
    auth: new FakeAuth({ store }),
    telegramConfigured: () => false,
    linksGoTo,
    getApprovalBaseUrl: () => "https://tunnel.example",
    getPortalBaseUrl: () => "https://tunnel.example",
  });
  const spoken: VapiControlPayload[] = [];
  const coordinator = new PhoneCallCoordinator({ store, runner, thresholdMs: 5_000, postControl: async (_url, payload) => void spoken.push(payload) });
  await coordinator.handleCallEvent({ kind: "status-update", callId: "call-1", status: "in-progress", controlUrl: "https://control.vapi/1" });
  const res = (await runner.submitMessage({ channel: "phone", callId: "call-1", text: "Place the order" })) as { taskId: string; conversationId: string };
  await coordinator.attachTaskToCall(res.taskId, "call-1", res.conversationId);
  await until(async () => (await store.tasks.get(res.taskId))?.status === waitFor || (await store.tasks.get(res.taskId))?.status === "cancelled");
  await coordinator.waitForPending();
  const mail = new FakeMail();
  const outbox = new OutboxWorker({ store });
  outbox.registerSender(createEmailSender({ send: (m) => mail.send(m), addressOf: async () => "mia@example.com" }));
  outbox.registerSender(createVapiSender({ getControlUrl: () => undefined, phoneOf: async () => null }));
  return { store, runner, coordinator, spoken, mail, outbox, taskId: res.taskId };
}

describe("approval and verification links for a user with no Telegram go to their confirmed email", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  it("emails a phone task's approval link, and the call says it went to email without reading it", async () => {
    const t = await phoneTask(async () => "email", (llm) => llm.queueToolCall("act", { steps: [{ action: "click", role: "button", name: "Place order" }] }), "waiting_approval");
    stops.push(async () => {
      await t.runner.cancelActive();
      await t.runner.waitForIdle();
      t.coordinator.dispose();
    });
    expect((await t.store.tasks.get(t.taskId))?.status).toBe("waiting_approval");
    const said = JSON.stringify(t.spoken);
    expect(said).toContain("your email");
    expect(said).not.toContain("https://tunnel.example");
    await t.outbox.dispatchOnce();
    expect(t.mail.messages).toHaveLength(1);
    expect(t.mail.messages[0]).toMatchObject({ to: "mia@example.com", subject: "Approval needed" });
    expect(t.mail.messages[0].text).toContain("https://tunnel.example/approve/");
  });

  it("emails a phone task's Verification Portal link, and the call says it went to email", async () => {
    const t = await phoneTask(async () => "email", (llm) => llm.queueToolCall("hand_off", { reason: "CAPTCHA check required" }), "waiting_handoff");
    stops.push(async () => {
      await t.runner.cancelActive();
      await t.runner.waitForIdle();
      t.coordinator.dispose();
    });
    expect((await t.store.tasks.get(t.taskId))?.status).toBe("waiting_handoff");
    const said = JSON.stringify(t.spoken);
    expect(said).toContain("I sent the link to your email");
    expect(said).not.toContain("https://tunnel.example/portal/");
    await t.outbox.dispatchOnce();
    expect(t.mail.messages.map((m) => m.subject)).toEqual(["Verification needed"]);
    expect(t.mail.messages[0].text).toContain("https://tunnel.example/portal/");
  });

  it("cancels the task when neither Telegram nor email reaches the user", async () => {
    const t = await phoneTask(async () => null, (llm) => llm.queueToolCall("hand_off", { reason: "CAPTCHA check required" }), "waiting_handoff");
    stops.push(async () => {
      await t.runner.waitForIdle();
      t.coordinator.dispose();
    });
    const task = await t.store.tasks.get(t.taskId);
    expect(task?.status).toBe("cancelled");
    expect(task?.summary).toContain("confirmed email");
  });
});
