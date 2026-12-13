import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { idleEngine } from "./adapters/engine/idleEngine";
import { AgentBrowserEngine } from "./adapters/engine/agentBrowser";
import { RuleJudge } from "./adapters/judge/ruleJudge";
import { AnthropicLlm } from "./adapters/llm/anthropic";
import type { MailAdapter } from "./adapters/mail/Mail";
import { NoopMailAdapter, SmtpMailAdapter } from "./adapters/mail/smtp";
import { ChannelAccounts } from "./accounts/channels";
import { createAccountsHttp, signedInUser } from "./accounts/http";
import { createSecurityRouter } from "./accounts/security";
import { InviteLinks } from "./accounts/invites";
import { Accounts } from "./accounts/service";
import { createApprovalRouter } from "./auth/approvalPage";
import { AuthServiceImpl } from "./auth/service";
import { createPanelRouter } from "./channels/panel/server";
import { phoneCallers, telegramChats } from "./channelRouting";
import {
  createTelegramSender,
  httpTelegramApi,
  startTelegram,
} from "./channels/telegram";
import { createEmailSender } from "./channels/email";
import { createTerminalSender, startTerminal } from "./channels/terminal";
import {
  createVapiCodeCaller,
  vapiCanCall,
  VapiVoiceProvider,
  type VapiCaller,
  type VapiCallEvent,
} from "./channels/vapi";
import { OpenAiLiveVoiceProvider } from "./channels/voice/openaiLive";
import { createVoiceSender } from "./channels/voice/sender";
import { effectiveVoiceProvider, vapiAssistantRunsLive } from "./channels/voice/vapiAssistant";
import type { VoiceProvider } from "./channels/voice/VoiceProvider";
import { loadConfig } from "./config";
import { publicBaseUrl } from "./publicBaseUrl";
import { webToolsFromEnv } from "./adapters/web/parallel";
import { ParallelHelperRunner } from "./runner/helpers";
import { PhoneContextService } from "./channels/phoneContext";
import { DefaultEpisodeWriter } from "./model/memory/episodes";
import { PostTaskLearner } from "./model/memory/learning";
import { PersonaManager } from "./model/memory/persona";
import { TwoStageRetriever } from "./model/memory/retrieval";
import { DefaultSignatureBuilder } from "./model/memory/signature";
import { SkillManager } from "./model/memory/skills";
import { migrateDatabase } from "./model/store/migrator";
import { AccountsStore } from "./model/store/pgAccounts";
import { createPgStores } from "./model/store/pgStore";
import { roleAtLeast, type AuditEntry, type UserId } from "./model/accounts";
import { Harnesses, type Harness, type HarnessKind } from "./harness";
import type { TaskQueue } from "./runner/taskQueue";
import { createMonitor, readCodeVersion } from "./monitor";
import type { Channel, LinkChannel, TaskEvent } from "./model/types";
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
import { RateLimitCounter } from "./http/guards";
import { createPublicApp } from "./http/publicApp";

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

  // Migrations run as the superuser; everything after runs as the RLS role (migration 010).
  const applied = await migrateDatabase(config.databaseUrl);
  if (applied.length > 0) {
    console.log(`Applied ${applied.length} migration(s): ${applied.join(", ")}`);
  }
  const stores = createPgStores({ connectionString: config.databaseUrl });
  // Every user's rows: the task queue, token pages, the outbox worker and the admin monitor.
  const store = stores.all;

  const accountsStore = new AccountsStore(stores.allPool);
  const accounts = new Accounts({ store: accountsStore, encryptionKey: config.authEncryptionKey! });
  const owner = await accountsStore.owner();
  if (!owner) throw new Error("No owner user: migration 009 makes one.");
  if (owner.user.status !== "active") {
    console.warn("[accounts] No one can sign in to the panel yet. Run `npm run user:bootstrap` in app/ to set up the owner.");
  }
  const vapiOutbound = {
    vapiApiKey: config.vapiApiKey,
    vapiAssistantId: config.vapiAssistantId,
    vapiPhoneNumberId: config.vapiPhoneNumberId,
  };
  // The phone voice (VOICE_PROVIDER). The Vapi webhook stays up whatever runs: number checks call
  // through Vapi, and a switch back needs no new wiring.
  const vapiVoice = new VapiVoiceProvider({ ...vapiOutbound, secret: config.vapiWebhookSecret });
  const voiceName = await effectiveVoiceProvider({
    requested: config.voiceProvider,
    openaiConfigured: Boolean(config.openaiApiKey),
    assistantRunsLive: () => vapiAssistantRunsLive({ apiKey: config.vapiApiKey, assistantId: config.vapiAssistantId }),
    log: (line) => console.warn(line),
  });
  const voice: VoiceProvider =
    voiceName === "openai_live"
      ? new OpenAiLiveVoiceProvider({
          apiKey: config.openaiApiKey,
          webhookSecret: config.openaiWebhookSecret,
          model: config.openaiLiveModel,
          voice: config.openaiLiveVoice,
          delegateModel: config.openaiLiveDelegateModel,
          trunk: {
            url: config.openaiSipTrunkUrl,
            username: config.openaiSipTrunkUsername,
            password: config.openaiSipTrunkPassword,
            callerNumber: config.openaiSipCallerNumber,
          },
        })
      : voiceName === "vapi_live"
        ? new VapiVoiceProvider({ ...vapiOutbound, secret: config.vapiWebhookSecret }, "vapi_live")
        : vapiVoice;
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
  // The base of every link sent out (approval, portal, invite, email confirm): the public app.
  const getPublicBaseUrl = () => publicBaseUrl(config, APP_ROOT);
  // Telegram chats, phone numbers and email addresses name users (P4). The owner's chat and
  // number from .env were theirs before accounts existed, so they stay theirs.
  const channelAccounts = new ChannelAccounts({
    store: accountsStore,
    audit: (entry) => accounts.audit(entry),
    callCode: vapiCanCall(vapiOutbound) ? createVapiCodeCaller(vapiOutbound) : null,
    mail,
    publicBaseUrl: getPublicBaseUrl,
  });
  const telegramApi = config.telegramBotToken
    ? httpTelegramApi(config.telegramBotToken)
    : undefined;
  /** A user's confirmed email; the owner's falls back to OWNER_EMAIL. */
  const emailOf = async (userId: UserId): Promise<string | null> =>
    (await channelAccounts.reachOf(userId)).email ?? (userId === owner.user.id ? config.ownerEmail?.trim() || null : null);
  /** Where a phone task's approval and portal links go: Telegram, else email, else nowhere. */
  const linksGoTo = async (userId: UserId): Promise<LinkChannel | null> => {
    if (telegramApi && (await channelAccounts.reachOf(userId)).telegramChatId) return "telegram";
    return mail.isConfigured() && (await emailOf(userId)) ? "email" : null;
  };
  // Invites asked for by call, Telegram or the panel; the link goes to the requester's own chat or email.
  const inviteLinks = new InviteLinks({
    accounts,
    userOf: async (id) => (await accountsStore.credentials(id))?.user ?? null,
    publicBaseUrl: getPublicBaseUrl,
    telegram: telegramApi ? async (chatId, text) => void (await telegramApi.sendMessage(chatId, text)) : undefined,
    mail,
    ownerEmail: config.ownerEmail,
  });
  for (const line of await channelAccounts.adoptOwnerChannels({ telegramChatId: config.telegramChatId, phone: config.ownerPhoneNumber })) {
    console.log(`[accounts] ${line}`);
  }

  const settings = await store.settings.get();
  const shopUrl = `http://127.0.0.1:${config.shopPort}`;
  const gate = new DeterministicGate({ shopUrl });
  /** A tab a click opened is closed when the gate would refuse to navigate there. */
  const refuseNewTab = (allowRealWeb: boolean) => (url: string) => {
    const check = gate.checkOrigin(url, allowRealWeb);
    return check.allowed ? null : (check.reason ?? `${url} blocked`);
  };
  // The owner's browser: the one shared visible Chromium (BROWSER_CDP) with the owner's logins.
  const ownerEngine = new AgentBrowserEngine({
    allowedOrigin: config.allowRealWeb ? "*" : shopUrl,
    chromePath: config.chromePath,
    profileDir: path.resolve(APP_ROOT, config.profileDir),
    session: "agent-app",
    cdp: config.browserCdp,
    headless: config.browserHeadless,
    tabGroup: "lead",
    refuseNewTab: refuseNewTab(config.allowRealWeb),
  });
  await ownerEngine.start();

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
  // The stores are instrumented in place; the other adapters are wrapped where they are handed out.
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
  console.log(`CATScan monitoring: ${monitor.mode} (payloads ${monitor.config.payloads})`);
  if (monitor.traceroot) console.log(`TraceRoot export: on (${monitor.traceroot})`);
  const judge = new RuleJudge();

  const signatureBuilder = new DefaultSignatureBuilder({
    classifyPageType: (snapshot) => judge.classifyPageType(snapshot),
  });

  /** Telegram reaches a user when a bot is set up and they linked a chat. */
  const telegramReaches = async (userId: UserId) =>
    Boolean(telegramApi) && (await channelAccounts.reachOf(userId)).telegramChatId !== null;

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
  const screenshotRoot = path.resolve(APP_ROOT, config.screenshotDir);
  const profilesRoot = path.resolve(APP_ROOT, config.profilesDir);
  fs.mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
  console.log(`Web tools (Parallel): ${webTools ? "enabled" : "disabled (no PARALLEL_API_KEY)"}; helpers: up to ${modelSettings.limits().maxHelpers} in parallel, each when a tab fits above ${config.memoryFloorMb} MB free (now ${memory.freeMb()} MB)`);
  console.log(
    config.browserCdp
      ? `Browser: the owner's tasks share the browser at CDP ${config.browserCdp} (a tab each); members' tasks run their own ${config.browserHeadless ? "headless " : ""}Chromium on profiles/<user>, closed after ${config.memberBrowserIdleMinutes} idle min`
      : "Browser: agent-browser's own Chromium (one per helper)",
  );

  /**
   * One user's harness. The owner keeps the shared browser and the terminal; a member's tasks run
   * in their own Chromium and profile (never the CDP browser with the owner's logins), launched on
   * use and closed when idle. Everyone is reached on the panel, their linked Telegram chat and their verified phone.
   */
  const buildHarness = async (userId: UserId, kind: HarnessKind, queue: TaskQueue): Promise<Harness> => {
    const isOwner = kind === "owner";
    const userStore = monitor.store(stores.forUser(userId));
    const telemetry = monitor.telemetry.forUser(userId);
    const audit = (entry: AuditEntry) => accounts.audit({ ...entry, userId: entry.userId ?? userId });
    const screenshotDir = isOwner ? screenshotRoot : path.join(screenshotRoot, "users", userId);
    fs.mkdirSync(screenshotDir, { recursive: true });
    // A member's own Chromium profile: their cookies and logins survive restarts, and no other
    // user's browser opens it. Chromium runs only while they use it (idleEngine).
    const profileDir = isOwner ? null : path.join(profilesRoot, userId);
    if (profileDir) fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const engine = isOwner
      ? ownerEngine
      : idleEngine({
          make: () =>
            new AgentBrowserEngine({
              allowedOrigin: config.allowRealWeb ? "*" : shopUrl,
              chromePath: config.chromePath,
              profileDir: profileDir!,
              session: `member-${userId}`,
              headless: config.browserHeadless,
              tabGroup: "lead",
              refuseNewTab: refuseNewTab(config.allowRealWeb),
            }),
          idleMs: config.memberBrowserIdleMinutes * 60_000,
          hasActiveTask: async () => (await userStore.tasks.getActive()) !== null,
          log: (line) => console.log(`[browser ${userId}] ${line}`),
        });
    await engine.start();
    const tracedEngine = monitor.engine(engine);
    const auth = new AuthServiceImpl({
      store: userStore,
      encryptionKey: config.authEncryptionKey!,
      audit,
      mail,
      // The email fallback code goes to the owner's address only.
      ownerEmail: isOwner ? config.ownerEmail : undefined,
      maxAttempts: settings.approvalMaxAttempts,
      defaultApprovalTtlSeconds: settings.approvalTimeoutSeconds,
    });
    const episodes = new DefaultEpisodeWriter({ store: userStore, completer: tracedLlm, model: config.plannerModel });
    const helpers = new ParallelHelperRunner({
      llm: tracedLlm,
      gate,
      webTools,
      readOwnHosts,
      memory,
      makeEngine: (session, helperProfileDir, tabGroup) =>
        // The owner's helpers: a tab each in the shared browser (a bot check solved once helps every
        // helper). A member's, and everyone's without BROWSER_CDP: agent-browser's own Chromium each.
        monitor.engine(new AgentBrowserEngine({ allowedOrigin: "*", chromePath: "", profileDir: helperProfileDir, session, cdp: isOwner ? config.browserCdp : undefined, headless: config.browserHeadless, tabGroup, refuseNewTab: refuseNewTab(true) })),
      model: helperModel,
      seekModel,
      screenshotDir,
      telemetry,
      limits: () => modelSettings.limits(),
    });
    const channels: ReadonlySet<Channel> | "all" = isOwner ? "all" : new Set<Channel>(["panel", "telegram", "phone", "email"]);
    const runner = new TaskRunner({
      store: userStore,
      queue,
      channels: channels === "all" ? undefined : channels,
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
      screenshotDir,
      signatureBuilder,
      retriever: new TwoStageRetriever(userStore),
      persona: new PersonaManager(userStore),
      skills: new SkillManager(userStore),
      episodes,
      learner: new PostTaskLearner({ store: userStore, completer: tracedLlm, episodeWriter: episodes, model: config.plannerModel }),
      telegramConfigured: () => telegramReaches(userId),
      linksGoTo: () => linksGoTo(userId),
      scopeModel: config.plannerModel,
      log: (line) => console.warn(line),
      telemetry,
      limits: () => modelSettings.limits(),
      timeZone: () => modelSettings.timeZone(),
    });
    // This user's calls: the live call's control URL, the call-back promise, and call-backs.
    const phoneCalls = new PhoneCallCoordinator({
      store: userStore,
      runner,
      voice,
      telegramConfigured: () => telegramReaches(userId),
      telemetry,
    });
    const persona = new PersonaManager(userStore);
    const caller: Extract<VapiCaller, { kind: "user" }> = {
      kind: "user",
      runner: createVapiRunnerProxy(runner, phoneCalls),
      context: new PhoneContextService({
        listFacts: () => userStore.persona.listFacts(),
        setFact: async (key, value) => {
          await persona.setStatedFact(key, value, "phone");
        },
        recentEpisodes: (limit) => userStore.episodes.listRecent(limit),
        currentActivity: async () => {
          const st = await runner.status();
          if (st.status === "idle" || !st.goal) return "idle";
          return `${st.status.replace(/_/g, " ")}: ${st.goal}${st.pendingQuestion ? ` (waiting for your answer: ${st.pendingQuestion})` : ""}`;
        },
      }),
      // invite_user on this user's calls: deterministic, never a planner tool.
      invite: (ask) => inviteLinks.send(userId, ask, "phone", { ip: null, userAgent: "vapi" }),
      onCallEvent: (ev: VapiCallEvent) =>
        phoneCalls.handleCallEvent(
          ev.type === "status-update"
            ? { kind: "status-update", callId: ev.vapiCallId, status: ev.status, controlUrl: ev.controlUrl }
            : { kind: "end-of-call-report", callId: ev.vapiCallId, endedReason: ev.endedReason, transcript: ev.transcript, usage: ev.usage },
        ),
    };
    return {
      userId,
      kind,
      store: userStore,
      runner,
      auth,
      handoffs: new HandoffManager(userStore, settings.handoffTimeoutSeconds, audit),
      engine: tracedEngine,
      screenshotDir,
      channels,
      phone: { caller, liveControlUrl: () => phoneCalls.getActiveControlUrl() },
      close: async () => {
        phoneCalls.dispose();
        if (isOwner) return;
        // The profile stays: it is the user's, like their memory.
        await engine.stop().catch(() => {});
      },
    };
  };

  const harnesses = new Harnesses({ all: store, ownerId: owner.user.id, build: buildHarness });
  const ownerHarness = await harnesses.owner();
  await seedProfileIfEmpty(new PersonaManager(ownerHarness.store));

  const unsubscribeLogs = harnesses.onEvent((event, userId) => {
    const line = formatTaskEventLine(event);
    if (line) {
      console.log(userId === owner.user.id ? line : `[user ${userId.slice(0, 8)}] ${line}`);
    }
  });

  // A verified number reaches its user's harness, and a linked chat its user's runner.
  const harnessOf = (userId: UserId) => harnesses.for(userId);

  // The approval and portal pages have no session: the token names the task, the task its user.
  const approvalRouter = createApprovalRouter({ forToken: (token) => harnesses.forApprovalToken(token) });
  const portalRouter = createPortalRouter({ forToken: (token) => harnesses.forHandoffToken(token) });

  const perUser = (make: (harness: Harness) => express.RequestHandler) => harnesses.perUser((res) => signedInUser(res).id, make);
  const everyoneStatus = async () => {
    const active = await store.tasks.getActive();
    const queued = (await store.tasks.listRecoverable()).filter((t) => t.status === "queued").length;
    return { activeTaskId: active?.id ?? null, queuedCount: queued };
  };
  const adminMonitor = monitor.router({ status: everyoneStatus, screenshotDir: screenshotRoot });
  const memberMonitor = perUser((h) =>
    monitor.router({ status: () => h.runner.status(), screenshotDir: h.screenshotDir, user: { id: h.userId, store: h.store } }),
  );

  let panelServer: { url: string; close(): Promise<void> } | undefined;
  let vapiServer: { url: string; close(): Promise<void> } | undefined;
  const publicRateHits = new RateLimitCounter();
  try {
    const panelApp = express();
    // Behind `tailscale serve` or an SSH tunnel every request arrives from loopback; the client is in X-Forwarded-For.
    panelApp.set("trust proxy", "loopback");
    panelApp.use("/approve", approvalRouter);
    panelApp.use("/portal", portalRouter);
    const accountsLog = (line: string) => console.warn(line);
    const accountsHttp = createAccountsHttp(accounts, { invites: inviteLinks, channels: channelAccounts, log: accountsLog });
    panelApp.use(accountsHttp.sameOrigin, accountsHttp.router, accountsHttp.guard);
    panelApp.use("/monitor/api/security", createSecurityRouter({ accounts, store: accountsStore, rateLimits: () => publicRateHits.snapshot() }));
    // CATScan's read API: the private panel port only, never the public phone app. Admins see
    // every user's runs; a member sees their own.
    panelApp.use("/monitor/api", (req, res, next) =>
      roleAtLeast(signedInUser(res).role, "admin") ? adminMonitor(req, res, next) : memberMonitor(req, res, next),
    );
    // Private port only: the settings API never goes on the public app below.
    panelApp.use("/settings/api", createSettingsRouter(modelSettings, (line) => console.warn(line)));
    mountWebPages(panelApp, (line) => console.warn(line));
    panelApp.use("/", perUser((h) => createPanelRouter(h.runner)));
    panelServer = await startHttpServer(panelApp, config.panelPort);

    const phoneInbound = { callerOf: phoneCallers(channelAccounts, harnessOf), tap: monitor.channelTap };
    const vapiApp = createPublicApp({
      rateHits: publicRateHits,
      approvals: approvalRouter,
      portal: portalRouter,
      accounts: createAccountsHttp(accounts, {
        invites: inviteLinks,
        channels: channelAccounts,
        log: accountsLog,
        surface: "public",
        trustedOrigins: () => [getPublicBaseUrl()],
      }),
      vapi: (voice.name === "openai_live" ? vapiVoice : voice).inbound(phoneInbound),
      voice: voice.name === "openai_live" ? voice.inbound(phoneInbound) : undefined,
    });
    vapiServer = await startHttpServer(vapiApp, config.vapiPort);
  } catch (err) {
    unsubscribeLogs();
    await vapiServer?.close().catch(() => {});
    await panelServer?.close().catch(() => {});
    await harnesses.close().catch(() => {});
    await ownerEngine.stop().catch(() => {});
    await stores.close().catch(() => {});
    throw err;
  }

  const outbox = new OutboxWorker({
    store,
    telemetry: monitor.telemetry,
    userOf: async (userId) => {
      const harness = await harnesses.for(userId);
      return { channels: harness.channels, store: harness.store };
    },
    onError: (err, row) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(
        `[outbox] delivery error${row ? ` (${row.channel}/${row.kind})` : ""}: ${msg}`
      );
    },
  });
  outbox.registerSender(createTerminalSender());
  // Approval and portal links for a user Telegram does not reach: their own confirmed address.
  outbox.registerSender(
    createEmailSender({
      send: mail.isConfigured() ? (message) => mail.send(message) : undefined,
      addressOf: emailOf,
    })
  );
  // The panel shows results on its live dashboard; its outbox messages are logged, not retried.
  outbox.registerSender({
    channel: "panel",
    isConfigured: () => true,
    sendText: async (text: string) => {
      console.log(`[panel] ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`);
    },
  });
  // Each message goes to its own user's linked chat, live call or verified number.
  outbox.registerSender(
    createTelegramSender({
      api: telegramApi,
      chatOf: async (userId) => (await channelAccounts.reachOf(userId)).telegramChatId,
    })
  );
  outbox.registerSender(
    createVoiceSender(voice, {
      getControlUrl: async (userId) => (await harnesses.for(userId)).phone.liveControlUrl(),
      phoneOf: async (userId) => (await channelAccounts.reachOf(userId)).phone,
    })
  );
  outbox.start();

  const telegramHandle = telegramApi
    ? startTelegram({
        api: telegramApi,
        chats: telegramChats(channelAccounts, harnessOf, inviteLinks),
        tap: monitor.channelTap,
      })
    : undefined;

  const terminalHandle = startTerminal({ runner: ownerHarness.runner, userId: owner.user.id, showEvents: true });

  await harnesses.resumePending();

  console.log(`Panel + Approve + Portal: ${panelServer.url}`);
  console.log(
    `Vapi + Approve + Portal:  ${vapiServer.url}${config.vapiWebhookSecret ? "/vapi" : " (webhook disabled: VAPI_WEBHOOK_SECRET unset)"}`
  );
  console.log(
    `Phone voice: ${voice.name}${voice.name === "openai_live" ? (config.openaiWebhookSecret ? " (webhook /openai/voice)" : " (webhook disabled: OPENAI_WEBHOOK_SECRET unset)") : ""}`
  );
  console.log(
    `Telegram: ${telegramHandle ? "listening (chats linked with /link reach their users)" : "disabled"}`
  );
  console.log(
    `Phone: ${channelAccounts.canCallCodes ? "verified numbers reach their users; /account checks a number by call" : "verified numbers reach their users; number checks off (Vapi outbound not configured)"}`
  );
  console.log(
    `Memory: ${settings.memoryEnabled ? "enabled" : "disabled"} (knowledge entries loaded dynamically)`
  );

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    unsubscribeLogs();
    terminalHandle.stop();
    telegramHandle?.stop();
    await outbox.stop().catch(() => {});
    await vapiServer.close().catch(() => {});
    await panelServer.close().catch(() => {});
    await harnesses.close().catch(() => {});
    await ownerEngine.stop().catch(() => {});
    await monitor.stop().catch(() => {});
    await stores.close().catch(() => {});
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
