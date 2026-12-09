import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { AgentBrowserEngine } from "./adapters/engine/agentBrowser";
import { RuleJudge } from "./adapters/judge/ruleJudge";
import { AnthropicLlm } from "./adapters/llm/anthropic";
import type { MailAdapter } from "./adapters/mail/Mail";
import { NoopMailAdapter, SmtpMailAdapter } from "./adapters/mail/smtp";
import { createAccountsHttp } from "./accounts/http";
import { createSecurityRouter } from "./accounts/security";
import { Accounts } from "./accounts/service";
import { createApprovalRouter } from "./auth/approvalPage";
import { AuthServiceImpl } from "./auth/service";
import { createPanelRouter } from "./channels/panel/server";
import {
  createTelegramSender,
  httpTelegramApi,
  startTelegram,
} from "./channels/telegram";
import { createTerminalSender, startTerminal } from "./channels/terminal";
import {
  createVapiRouter,
  createVapiSender,
  type VapiCallEvent,
} from "./channels/vapi";
import { loadConfig } from "./config";
import { webToolsFromEnv } from "./adapters/web/parallel";
import { ParallelHelperRunner } from "./runner/helpers";
import { PhoneContextService } from "./channels/phoneContext";
import { DefaultEpisodeWriter } from "./model/memory/episodes";
import { KnowledgeManager } from "./model/memory/knowledge";
import { PostTaskLearner } from "./model/memory/learning";
import { PersonaManager } from "./model/memory/persona";
import { TwoStageRetriever } from "./model/memory/retrieval";
import { DefaultSignatureBuilder } from "./model/memory/signature";
import { SkillManager } from "./model/memory/skills";
import { runMigrations } from "./model/store/migrator";
import { AccountsStore } from "./model/store/pgAccounts";
import { createPgStore } from "./model/store/pgStore";
import { createMonitor, readCodeVersion } from "./monitor";
import type { TaskEvent } from "./model/types";
import { DeterministicGate } from "./runner/gate";
import { detectVerificationGate, HandoffManager } from "./runner/handoff";
import { createMemoryGuard, watchMemory } from "./runner/memoryGuard";
import { OutboxWorker } from "./runner/outbox";
import { PhoneCallCoordinator } from "./runner/phoneCalls";
import { createPortalRouter } from "./runner/portal/router";
import type { Runner } from "./runner/Runner";
import { createSettingsRouter } from "./runner/settings/router";
import { RoutingLlm } from "./runner/settings/routingLlm";
import { ModelSettingsService } from "./runner/settings/service";
import { TaskRunner } from "./runner/taskRunner";
import { mountWebPages } from "./webPages";
import { PUBLIC_RATE_RULES, RateLimitCounter, rateLimit, securityHeaders } from "./http/guards";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");

function parseEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\r/g, "\r")
      : inner;
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function loadDotEnvIfPresent(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    return;
  }
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eqIdx = normalized.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = normalized.slice(0, eqIdx).trim();
    const val = parseEnvValue(normalized.slice(eqIdx + 1));
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function readTunnelUrl(): string | undefined {
  const tunnelPath = path.join(APP_ROOT, ".tunnel-url");
  if (!fs.existsSync(tunnelPath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(tunnelPath, "utf8").trim().replace(/\/+$/, "");
    return raw.startsWith("https://") ? raw : undefined;
  } catch {
    return undefined;
  }
}

async function seedProfileIfEmpty(persona: PersonaManager): Promise<void> {
  const existing = await persona.getStatedFacts();
  if (existing.length > 0) {
    return;
  }

  // Only the owner's own app/profile.json is imported; demo/profile.json is sample data
  // (it once filled in a Bengaluru address and a fake phone number).
  const candidates = [path.resolve(APP_ROOT, "profile.json")];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const raw = fs.readFileSync(candidate, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const count = await persona.importProfileFacts(parsed);
    console.log(`Imported ${count} profile fact(s) from ${candidate}`);
    return;
  }
}

function formatTaskEventLine(event: TaskEvent): string | null {
  switch (event.type) {
    case "task-started":
      return `[${event.channel}/${event.mode}] started: ${event.goal}`;
    case "task-queued":
      return `[${event.channel}] queued: ${event.goal}`;
    case "step":
      return `[step #${event.index + 1}] ${event.ok ? "ok" : event.status} ${event.step.action} (${event.ms}ms)`;
    case "approval-requested":
      return `[approval/${event.level}] ${event.summary}`;
    case "approval-resolved":
      return `[approval] ${event.status}`;
    case "handoff-requested":
      return `[portal] ${event.reason}`;
    case "handoff-resolved":
      return `[portal] ${event.status}`;
    case "question-asked":
      return `[question] ${event.question}`;
    case "task-finished":
      return `[done] status=${event.status} mode=${event.mode} turns=${event.turns} (${event.ms}ms) — ${event.summary}`;
    default:
      return null;
  }
}

function formatListenError(err: Error, port: number): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "EADDRINUSE") {
    return new Error(
      `Port ${port} is already in use (EADDRINUSE). Stop the process using port ${port} or change the port in .env.`
    );
  }
  return err;
}

function startHttpServer(
  app: express.Express,
  port: number
): Promise<{ url: string; close(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(formatListenError(err, port));
    };

    const server: Server = app.listen(port, "127.0.0.1", (err?: Error) => {
      if (err) {
        rejectOnce(err);
        return;
      }
      if (settled) return;

      const address = server.address();
      if (!address || typeof address === "string") {
        rejectOnce(new Error(`Server on port ${port} did not bind to an address`));
        return;
      }

      settled = true;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise<void>((res, rej) => {
            server.close((closeErr) => (closeErr ? rej(closeErr) : res()));
            server.closeAllConnections?.();
          }),
      });
    });
    server.on("error", rejectOnce);
  });
}

function createVapiRunnerProxy(
  runner: TaskRunner,
  phoneCoordinator: PhoneCallCoordinator
): Runner {
  return {
    async submitMessage(msg) {
      const res = await runner.submitMessage(msg);
      if (
        msg.callId &&
        (res.action === "started_task" ||
          res.action === "queued_task" ||
          res.action === "replayed_skill")
      ) {
        await phoneCoordinator.attachTaskToCall(
          res.taskId,
          msg.callId,
          res.conversationId
        );
      }
      return res;
    },
    startTask: (goal, channel) => runner.startTask(goal, channel),
    replayLastSkill: (channel) => runner.replayLastSkill(channel),
    cancelActive: () => runner.cancelActive(),
    answerQuestion: (taskId, answer) => runner.answerQuestion(taskId, answer),
    resolveOneTapApproval: (approvalId, decision) =>
      runner.resolveOneTapApproval(approvalId, decision),
    resolveHandoff: (handoffId, outcome) =>
      runner.resolveHandoff(handoffId, outcome),
    status: () => runner.status(),
    resumePending: () => runner.resumePending(),
    onEvent: (cb) => runner.onEvent(cb),
    setCallControlUrl: (callId, url) => runner.setCallControlUrl(callId, url),
  };
}

async function main(): Promise<void> {
  // ENV_FILE (e.g. .env.staging) replaces .env entirely, so a second instance never inherits live keys.
  const envFile = process.env.ENV_FILE?.trim();
  if (envFile) {
    loadDotEnvIfPresent(path.resolve(APP_ROOT, envFile));
  } else {
    loadDotEnvIfPresent(path.resolve(process.cwd(), ".env"));
    loadDotEnvIfPresent(path.join(APP_ROOT, ".env"));
  }

  const config = loadConfig(process.env);
  const missing: string[] = [];
  if (!config.authEncryptionKey) missing.push("AUTH_ENCRYPTION_KEY");
  if (!config.anthropicApiKey) missing.push("ANTHROPIC_API_KEY");
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}`
    );
  }

  const store = createPgStore(config.databaseUrl);
  const storePool = (
    store as unknown as { pool?: Parameters<typeof runMigrations>[0] }
  ).pool;
  if (!storePool) {
    throw new Error("PgStore did not expose a database pool for migrations.");
  }
  const applied = await runMigrations(storePool);
  if (applied.length > 0) {
    console.log(`Applied ${applied.length} migration(s): ${applied.join(", ")}`);
  }

  const persona = new PersonaManager(store);
  await seedProfileIfEmpty(persona);

  const settings = await store.settings.get();
  const shopUrl = `http://127.0.0.1:${config.shopPort}`;
  const engine = new AgentBrowserEngine({
    allowedOrigin: config.allowRealWeb ? "*" : shopUrl,
    chromePath: config.chromePath,
    profileDir: path.resolve(APP_ROOT, config.profileDir),
    session: "agent-app",
    cdp: config.browserCdp,
    headless: config.browserHeadless,
    tabGroup: "lead",
  });
  await engine.start();

  // The model per role and the limits from the settings page (§7.4), read at run time. A role with
  // nothing saved runs on the environment's model (PLANNER_MODEL, HELPER_MODEL, SEEK_MODEL) as before.
  const helperModel = process.env.HELPER_MODEL?.trim() || "claude-haiku-5-5";
  const seekModel = process.env.SEEK_MODEL?.trim() || "claude-haiku-5-5";
  const envLlm = new AnthropicLlm({
    apiKey: config.anthropicApiKey!,
    model: config.plannerModel,
  });
  const modelSettings = new ModelSettingsService({
    store,
    encryptionKey: config.authEncryptionKey!,
    builtin: { llm: envLlm, apiKey: config.anthropicApiKey!, models: [config.plannerModel, helperModel, seekModel] },
    defaultTimeZone: config.ownerTimeZone,
    log: (line) => console.warn(line),
  });
  await modelSettings.load();
  const llm = new RoutingLlm(envLlm, modelSettings);

  // CATScan: every model, browser, web, store and channel call is recorded (MONITOR=off: none).
  // The store is instrumented in place; the other adapters are wrapped where they are handed out.
  const monitor = createMonitor({
    env: process.env,
    store,
    codeVersion: readCodeVersion(APP_ROOT),
    settings: () => ({
      plannerModel: config.plannerModel,
      helperModel,
      seekModel,
      settings,
    }),
    gauges: [{ name: "memory.floor_mb", read: () => config.memoryFloorMb }],
  });
  const tracedLlm = monitor.llm(llm);
  const tracedEngine = monitor.engine(engine);
  console.log(`CATScan monitoring: ${monitor.mode} (payloads ${monitor.config.payloads})`);
  const judge = new RuleJudge();
  const mail: MailAdapter =
    config.smtpHost && config.mailFrom
      ? new SmtpMailAdapter({
          host: config.smtpHost,
          port: config.smtpPort,
          secure: config.smtpSecure,
          user: config.smtpUser,
          pass: config.smtpPass,
          from: config.mailFrom,
        })
      : new NoopMailAdapter();

  const accountsStore = new AccountsStore(storePool);
  const accounts = new Accounts({ store: accountsStore, encryptionKey: config.authEncryptionKey! });
  const owner = await accountsStore.owner();
  if (owner?.user.status !== "active") {
    console.warn("[accounts] No one can sign in to the panel yet. Run `npm run user:bootstrap` in app/ to set up the owner.");
  }
  const audit = (entry: Parameters<Accounts["audit"]>[0]) => accounts.audit(entry);

  const auth = new AuthServiceImpl({
    store,
    encryptionKey: config.authEncryptionKey!,
    audit,
    mail,
    ownerEmail: config.ownerEmail,
    maxAttempts: settings.approvalMaxAttempts,
    defaultApprovalTtlSeconds: settings.approvalTimeoutSeconds,
  });

  const skills = new SkillManager(store);
  const knowledge = new KnowledgeManager(store);
  const signatureBuilder = new DefaultSignatureBuilder({
    classifyPageType: (snapshot) => judge.classifyPageType(snapshot),
  });
  const retriever = new TwoStageRetriever(store);
  const episodes = new DefaultEpisodeWriter({
    store,
    completer: tracedLlm,
    model: config.plannerModel,
  });
  const learner = new PostTaskLearner({
    store,
    completer: tracedLlm,
    episodeWriter: episodes,
    model: config.plannerModel,
  });
  const gate = new DeterministicGate({ shopUrl });
  const handoffs = new HandoffManager(store, settings.handoffTimeoutSeconds, audit);

  const telegramApi = config.telegramBotToken
    ? httpTelegramApi(config.telegramBotToken)
    : undefined;
  const telegramConfigured = () =>
    Boolean(telegramApi && config.telegramChatId);

  const getPublicBaseUrl = () =>
    config.portalBaseUrl ??
    readTunnelUrl() ??
    `http://127.0.0.1:${config.panelPort}`;

  const webTools = monitor.web(webToolsFromEnv());
  // read_page never reads the app's own pages (the panel, the phone webhook, the public base URL).
  const readOwnHosts = () => {
    const hosts = [`:${config.panelPort}`, `:${config.vapiPort}`];
    try {
      hosts.push(new URL(getPublicBaseUrl()).hostname);
    } catch {
      /* no usable public base URL */
    }
    return hosts;
  };
  const memory = createMemoryGuard({ floorMb: config.memoryFloorMb, tabMb: config.memoryTabMb });
  watchMemory(memory);
  const helpers = new ParallelHelperRunner({
    llm: tracedLlm,
    gate,
    webTools,
    readOwnHosts,
    memory,
    makeEngine: (session, profileDir, tabGroup) =>
      // With BROWSER_CDP: a tab of its own in the one shared browser (shared cookies, so a bot
      // check solved once helps every helper). Without: agent-browser's own Chromium per helper.
      monitor.engine(new AgentBrowserEngine({ allowedOrigin: "*", chromePath: "", profileDir, session, cdp: config.browserCdp, headless: config.browserHeadless, tabGroup })),
    model: helperModel,
    seekModel,
    screenshotDir: path.resolve(APP_ROOT, config.screenshotDir),
    telemetry: monitor.telemetry,
    limits: () => modelSettings.limits(),
  });
  console.log(`Web tools (Parallel): ${webTools ? "enabled" : "disabled (no PARALLEL_API_KEY)"}; helpers: up to ${modelSettings.limits().maxHelpers} in parallel, each when a tab fits above ${config.memoryFloorMb} MB free (now ${memory.freeMb()} MB)`);
  console.log(
    config.browserCdp
      ? `Browser: one shared browser at CDP ${config.browserCdp}; the orchestrator and each helper work in their own tab`
      : "Browser: agent-browser's own Chromium (one per helper)",
  );

  const runner = new TaskRunner({
    store,
    engine: tracedEngine,
    llm: tracedLlm,
    webTools,
    readOwnHosts,
    helpers,
    shopUrl,
    allowRealWeb: config.allowRealWeb,
    gate,
    auth,
    detectVerificationGate,
    getPortalBaseUrl: getPublicBaseUrl,
    getApprovalBaseUrl: getPublicBaseUrl,
    screenshotDir: path.resolve(APP_ROOT, config.screenshotDir),
    signatureBuilder,
    retriever,
    persona,
    skills,
    episodes,
    learner,
    telegramConfigured,
    scopeModel: config.plannerModel,
    log: (line) => console.warn(line),
    telemetry: monitor.telemetry,
    limits: () => modelSettings.limits(),
    timeZone: () => modelSettings.timeZone(),
  });

  const unsubscribeLogs = runner.onEvent((event) => {
    const line = formatTaskEventLine(event);
    if (line) {
      console.log(line);
    }
  });

  const phoneCoordinator = new PhoneCallCoordinator({ store, runner, telegramConfigured, telemetry: monitor.telemetry });

  const approvalRouter = createApprovalRouter({ auth, store });
  const portalRouter = createPortalRouter({ handoffs, engine });

  let panelServer: { url: string; close(): Promise<void> } | undefined;
  let vapiServer: { url: string; close(): Promise<void> } | undefined;
  const publicRateHits = new RateLimitCounter();
  try {
    const panelApp = express();
    // Behind `tailscale serve` or an SSH tunnel every request arrives from loopback; the client is in X-Forwarded-For.
    panelApp.set("trust proxy", "loopback");
    panelApp.use("/approve", approvalRouter);
    panelApp.use("/portal", portalRouter);
    const accountsHttp = createAccountsHttp(accounts, (line) => console.warn(line));
    panelApp.use(accountsHttp.sameOrigin, accountsHttp.router, accountsHttp.guard);
    panelApp.use("/monitor/api/security", createSecurityRouter({ accounts, store: accountsStore, rateLimits: () => publicRateHits.snapshot() }));
    // CATScan's read API: the private panel port only, never the public phone app.
    panelApp.use("/monitor/api", monitor.router({ status: () => runner.status(), screenshotDir: path.resolve(APP_ROOT, config.screenshotDir) }));
    // Private port only: the settings API never goes on the public app below.
    panelApp.use("/settings/api", createSettingsRouter(modelSettings, (line) => console.warn(line)));
    mountWebPages(panelApp, (line) => console.warn(line));
    panelApp.use("/", createPanelRouter(runner));
    panelServer = await startHttpServer(panelApp, config.panelPort);

    const vapiApp = express();
    vapiApp.set("trust proxy", "loopback");
    vapiApp.use(securityHeaders(), rateLimit(PUBLIC_RATE_RULES, Date.now, publicRateHits));
    vapiApp.use("/approve", approvalRouter);
    vapiApp.use("/portal", portalRouter);
    if (config.vapiWebhookSecret) {
      const vapiRunner = createVapiRunnerProxy(runner, phoneCoordinator);
      vapiApp.use(
        createVapiRouter({
          secret: config.vapiWebhookSecret,
          runner: vapiRunner,
          tap: monitor.channelTap,
          context: new PhoneContextService({
            listFacts: () => store.persona.listFacts(),
            setFact: async (key, value) => {
              await persona.setStatedFact(key, value, "phone");
            },
            recentEpisodes: (limit) => store.episodes.listRecent(limit),
            currentActivity: async () => {
              const st = await runner.status();
              if (st.status === "idle" || !st.goal) return "idle";
              return `${st.status.replace(/_/g, " ")}: ${st.goal}${st.pendingQuestion ? ` (waiting for your answer: ${st.pendingQuestion})` : ""}`;
            },
          }),
          onCallEvent: async (ev: VapiCallEvent) => {
            if (ev.type === "status-update") {
              await phoneCoordinator.handleCallEvent({
                kind: "status-update",
                callId: ev.vapiCallId,
                status: ev.status,
                controlUrl: ev.controlUrl,
              });
            } else {
              await phoneCoordinator.handleCallEvent({
                kind: "end-of-call-report",
                callId: ev.vapiCallId,
                endedReason: ev.endedReason,
                transcript: ev.transcript,
              });
            }
          },
        })
      );
    }
    vapiServer = await startHttpServer(vapiApp, config.vapiPort);
  } catch (err) {
    unsubscribeLogs();
    phoneCoordinator.dispose();
    await vapiServer?.close().catch(() => {});
    await panelServer?.close().catch(() => {});
    await engine.stop().catch(() => {});
    await store.close?.().catch(() => {});
    throw err;
  }

  const outbox = new OutboxWorker({
    store,
    telemetry: monitor.telemetry,
    onError: (err, row) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[outbox] delivery error${row ? ` (${row.channel}/${row.kind})` : ""}: ${msg}`
      );
    },
  });
  outbox.registerSender(createTerminalSender());
  // The panel shows results on its live dashboard; its outbox messages are logged, not retried.
  outbox.registerSender({
    channel: "panel",
    isConfigured: () => true,
    sendText: async (text: string) => {
      console.log(`[panel] ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`);
    },
  });
  outbox.registerSender(
    createTelegramSender({
      api: telegramApi,
      ownerChatId: config.telegramChatId,
    })
  );
  outbox.registerSender(
    createVapiSender({
      getControlUrl: () => phoneCoordinator.getActiveControlUrl(),
      vapiApiKey: config.vapiApiKey,
      vapiAssistantId: config.vapiAssistantId,
      vapiPhoneNumberId: config.vapiPhoneNumberId,
      ownerPhoneNumber: config.ownerPhoneNumber,
    })
  );
  outbox.start();

  const telegramHandle = telegramApi
    ? startTelegram({
        api: telegramApi,
        ownerChatId: config.telegramChatId,
        runner,
        tap: monitor.channelTap,
      })
    : undefined;

  const terminalHandle = startTerminal({ runner, showEvents: true });

  await runner.resumePending();

  console.log(`Panel + Approve + Portal: ${panelServer.url}`);
  console.log(
    `Vapi + Approve + Portal:  ${vapiServer.url}${config.vapiWebhookSecret ? "/vapi" : " (webhook disabled: VAPI_WEBHOOK_SECRET unset)"}`
  );
  console.log(
    `Telegram: ${telegramHandle ? (config.telegramChatId ? "listening" : "listening (TELEGRAM_CHAT_ID unset)") : "disabled"}`
  );
  console.log(
    `Memory: ${settings.memoryEnabled ? "enabled" : "disabled"} (knowledge entries loaded dynamically)`
  );
  void knowledge;

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    unsubscribeLogs();
    terminalHandle.stop();
    telegramHandle?.stop();
    phoneCoordinator.dispose();
    await outbox.stop().catch(() => {});
    await vapiServer.close().catch(() => {});
    await panelServer.close().catch(() => {});
    await engine.stop().catch(() => {});
    await monitor.stop().catch(() => {});
    await store.close?.().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
