/** A user's id, parsed once at a boundary (session, token, channel) and passed down as is. */
export type UserId = string & { readonly __brand: "UserId" };

/** What a `/link <code>` sent from a Telegram chat did. */
export type TelegramLinkOutcome = "linked" | "already_linked" | "invalid" | "chat_taken" | "throttled";

/** Where a link for a user goes off the panel and the call: their linked Telegram chat or confirmed email. */
export type LinkChannel = "telegram" | "email";

/** Where an invite link is sent: the requester's own linked chat or confirmed email. */
export type InviteDelivery = LinkChannel;

/** An invite asked for on a channel, as said or typed (parsed by the accounts service). `role` defaults to member; `deliver` to Telegram, then email. */
export interface InviteAsk {
  phone: string;
  role?: string;
  deliver?: InviteDelivery;
}

/** What a channel reports back about an invite it asked for. It never carries the link. */
export type InviteSent =
  | { kind: "sent"; to: InviteDelivery; phone: string; role: "member" | "admin"; expiresAt: Date }
  | { kind: "refused"; reason: string };

/**
 * What the agent expects after a step: a URL (substring, or regex in `/…/`), an element
 * or text that appears, or text on the page. Checked by code after the step settles.
 */
export type StepExpect = {
  url?: string;
  appears?: { role: string; name: string } | { text: string };
  text?: string;
};

/**
 * Core browser step primitives. Every kind takes an optional `expect`.
 * `wait_for`, `pick_date`, `dialog` and `route` are expanded by the runner, not sent
 * to the engine as one command. `wait` is legacy: parsed from old checkpoints only.
 */
export type Step = (
  | { action: "click"; role: string; name: string; nth?: number }
  | { action: "fill"; role: string; name: string; value: string; nth?: number }
  | { action: "select"; role: string; name: string; value: string; nth?: number }
  | { action: "navigate"; url: string }
  | { action: "press"; key: string }
  | { action: "scroll"; direction: "down" | "up"; target?: ScrollTarget }
  | { action: "back" }
  /** Legacy fixed sleep: parsed from old checkpoints only, not offered to the model. */
  | { action: "wait"; ms: number }
  /**
   * Click a point of the screen. x, y are page CSS px when they reach the engine
   * (the runner converts screenshot pixels); `describe` says what the agent means to hit.
   */
  | { action: "click_at"; x: number; y: number; describe: string }
  /** Wait until something appears or the URL matches; `seconds` defaults to 10, capped at 30. */
  | { action: "wait_for"; appears?: { role: string; name: string }; text?: string; url?: string; seconds?: number }
  /** Choose a date (YYYY-MM-DD) in a date field or picker. */
  | { action: "pick_date"; role: string; name: string; date: string; nth?: number }
  /** Answer a page dialog (alert, confirm, prompt). */
  | { action: "dialog"; accept: boolean; text?: string }
  /** Run a stored skill's steps, each through the gate. */
  | { action: "route"; skillId: string; params: Record<string, string> }
  /**
   * Move between the tabs this task opened: `back` to the tab this one was opened from (this
   * one stays open), `close` this tab and go back, `switch` to own tab `tab`.
   */
  | { action: "tab"; op: "back" | "close" | "switch"; tab?: number }
) & { expect?: StepExpect };

/** Why a click's new tab was closed (blank … gate_refused) or driven (the rest). */
export type NewTabReason =
  | "blank"
  | "duplicate"
  | "ad_host"
  | "gate_refused"
  | "opened_for_this"
  | "auth_popup"
  | "unclear";

/** One of the task's own tabs as the agent sees it: `n` is its number for a `tab` step. */
export interface TabView {
  n: number;
  url: string;
  title: string;
}

/** One of the task's own tabs still open. */
export interface OwnTabView extends TabView {
  /** The session works in this tab now. */
  current: boolean;
  /** The number of the tab it was opened from. */
  opener?: number;
}

/** A tab a step opened, and what the engine did with it. */
export interface NewTabReport {
  decision: "closed" | "focused";
  reason: NewTabReason;
  /** The ad host, or the gate's reason. */
  detail?: string;
  tab: TabView;
  /** The tab the step ran in, as it is now. */
  opener: TabView;
}

/** Most seconds a `wait_for` step may wait. */
export const WAIT_FOR_MAX_SECONDS = 30;

/** A sign that the page is still loading. */
export type LoadingSign = {
  kind: "spinner" | "skeleton" | "progressbar" | "busy" | "text" | "disabled_buttons";
  detail: string;
};

/** What a page looks like at one moment, for telling a page that loads from one that stalled. */
export interface ProgressSnapshot {
  url: string;
  signs: LoadingSign[];
  /** Requests the settle counters see open; 0 before the first settle in a document. */
  inflight: number;
  /** Length of the visible text. */
  textLength: number;
  /** Hash of the visible text. */
  textHash: string;
  /** Per asked text: whether it is in the visible text (any case). */
  found?: boolean[];
}

/** Where a block of the page view sits. */
export type PageRegion = "popup" | "main" | "header" | "footer" | "nav" | "aside" | "ad";

/** One heading, run of visible text, or control of the page, in reading order (pop-ups first). */
export interface PageBlock {
  region: PageRegion;
  kind: "heading" | "text" | "control";
  text?: string;
  level?: number;
  /** Snapshot ref ("@e7") of a control; absent when the snapshot had no match. */
  ref?: string;
  role?: string;
  name?: string;
  value?: string;
  /** e.g. "disabled", "expanded", "collapsed", "checked", "selected", "busy". */
  state?: string[];
}

/** Raw facts behind the compact page view: one `snapshot -i` and one page-state probe, joined by ref. */
export interface PageStateRaw {
  url: string;
  title: string;
  openRequests: number;
  dialogs: string[];
  loadErrors: string[];
  blocks: PageBlock[];
  scriptHosts: string[];
  loadingSigns: LoadingSign[];
  moneyInPlay: boolean | null;
  /** A sensitive value was redacted from the blocks (no screenshot may be kept). */
  hasSensitiveValue?: boolean;
  /** The probe stopped at its block or element limit; the page goes on past the last block. */
  truncated?: boolean;
}

/** `role|name|nth` keys of the controls seen in the last page view, kept per task. */
export interface PageViewMemory {
  keys: string[];
}

/** What one in-page settle saw: how long it waited, and whether the last step started anything. */
export interface SettleResult {
  /** Quiet time (no DOM change, no fresh request) at the end of the wait; below the asked quiet when it hit its limit. */
  quietMs: number;
  tookMs: number;
  started: {
    /** A new document, or a new address since the last settle on this page. */
    urlChanged: boolean;
    /** Requests started since the last settle, or still open and younger than 1.5 s. */
    requests: number;
    /** The document is still loading. */
    loading: boolean;
  };
  /** DOM changes during the wait, no-op attribute writes left out. */
  mutations: number;
}

/** How the wait after a step ended. */
export interface SettleRecord {
  ms: number;
  endedBy: "quiet" | "done_signal" | "limit" | "stalled" | "nothing_started";
  limitMs: number;
  /** Time waited past `limitMs` because the page kept making progress. */
  extendedMs: number;
  stillLoading: LoadingSign[];
  patternId?: string;
  move?: number;
}

/**
 * Where a scroll goes: an element by role and name, or a point in page CSS px.
 * With no target the open pop-up scrolls, else the page.
 */
export type ScrollTarget = { role: string; name: string; nth?: number } | { x: number; y: number };

/** Interactive accessibility element extracted from a page snapshot. */
export interface PageElement {
  ref: string;
  role: string;
  name: string;
  /** Set only while a pop-up is open: inside the pop-up, or on the page behind it. */
  scope?: "popup" | "behind";
}

/** Why a screenshot was added to a look. */
export type ScreenshotReason = "asked" | "popup-open" | "drawn-content" | "sparse-text" | "click-covered";

/** An open pop-up as shown to the agent. */
export interface PopupSummary {
  label: string;
  coverage: number;
  scrollable: boolean;
  closeName: string | null;
}

/** Observed page state returned by the browser engine after redaction. */
export interface Snapshot {
  url: string;
  title: string;
  elements: PageElement[];
  pageText?: string;
  screenshotPath?: string;
  screenshotBase64?: string;
  hasSensitiveValue?: boolean;
  redactedFields?: string[];
  popups?: PopupSummary[];
  screenshotReasons?: ScreenshotReason[];
  /** CSS px at snapshot time. */
  viewport?: { width: number; height: number };
  /** PNG px of the screenshot taken. */
  screenshotSize?: { width: number; height: number };
}

/** Execution result for a single browser step. */
export interface StepOutcome {
  step: Step;
  ok: boolean;
  error?: string;
  ms: number;
  status?: "ok" | "failed" | "outcome_unknown";
  /** What the step did, when it is not plain from the step: e.g. "scrolled the pop-up". */
  detail?: string;
  /** One-line result shown to the agent, e.g. `ok click "Go" → went to …`. */
  line?: string;
  /** Whether the page changed after the step. */
  changed?: boolean;
  /** How the wait after the step ended. */
  settle?: SettleRecord;
  /** A page dialog (confirm, prompt) opened by the step and still waiting for an answer. */
  dialog?: { message: string };
  /** Tabs the step opened, each closed or now driven. */
  newTabs?: NewTabReport[];
}

/** Whether a click would land on its target: checked before every click. */
export type Clickability =
  | { ok: true }
  | { ok: false; reason: "covered"; coveredBy: string }
  | { ok: false; reason: "disabled" | "hidden" | "offscreen" };

/** What kind of input a step's target is, so it can be set the sturdiest way. */
export type InputKind = "native_select" | "native_date" | "text" | "combobox" | "other";

/** The result of typing text with key events and reading the value back. */
export interface TypeTextResult {
  ok: boolean;
  /** The value read back (from the field the text went to); null when it could not be read. */
  readBack: string | null;
  /** Name of the overlay input the focus moved into while typing (an autocomplete box, say). */
  focusMovedTo?: string;
}

/** Where tasks come from and messages go. `email` only carries links out (a user's confirmed address); no task starts there. */
export type Channel = "terminal" | "telegram" | "phone" | "panel" | "email";

/** What a channel may say about one inbound event it is timing (types and ids only, never text). */
export interface ChannelEdge {
  set(attrs: Record<string, string | number | boolean | null>): void;
}

/**
 * Times one inbound event (a Telegram update, a phone webhook, a voice-assistant tool call) as a
 * CATScan `channel.edge` span. main.ts passes it into the channels; without it nothing is timed.
 */
export type ChannelTap = <T>(edge: { channel: Channel; type: string }, fn: (edge: ChannelEdge) => Promise<T>) => Promise<T>;

/** The tap a channel uses when none is given. */
export const NO_CHANNEL_TAP: ChannelTap = (_edge, fn) => fn({ set: () => undefined });

/** Full lifecycle states of a persisted task. */
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_handoff"
  | "waiting_user"
  | "done"
  | "unconfirmed"
  | "could_not"
  | "failed"
  | "cancelled";

/** Terminal states indicating a task is no longer active or waiting. */
export type TerminalTaskStatus =
  | "done"
  | "unconfirmed"
  | "could_not"
  | "failed"
  | "cancelled";

/** How a task executes: via LLM tool loop or deterministic skill replay. */
export type TaskMode = "ai" | "replay";

/** Tool names exposed to the LLM in the runner tool loop. */
export type ToolName =
  | "observe"
  | "act"
  | "reason"
  | "reinforce"
  | "recall"
  | "ask_user"
  | "hand_off"
  | "finish"
  | "web_search"
  | "web_decide"
  | "read_page"
  | "run_helpers"
  | "send_message"
  | "seek"
  | "compose"
  | "run_script"
  /** Only a script's waitFor calls it: a child row of run_script. */
  | "wait_for";

/** Tool names from before the primitives, still dispatched for old histories. */
export type LegacyToolName = "look" | "navigate" | "note" | "run_skill";

/** Append-only verified observation recorded during a task. */
export interface CheckedItem {
  item: string;
  result: string;
  addedAt: string;
}

/** A run_script call in progress, written before its first primitive runs. */
export interface InflightScript {
  toolCallId: string;
  purpose: string;
  startedAt: string;
}

/** Step currently executing or interrupted by a process crash. */
export interface InflightStep {
  step: Step;
  toolCallId: string;
  startedAt: string;
}

/** A name the owner said, and the real name the composed text uses instead. */
export interface NameCorrection {
  said: string;
  used: string;
}

/** Text written for the owner by `compose`, checked against their words and the real names. */
export interface ComposedText {
  text: string;
  corrections: NameCorrection[];
}

/** Code-owned task checkpoint persisted after every turn. */
export interface Checkpoint {
  goal: string;
  criteria: string[];
  checked: CheckedItem[];
  next: string;
  inflightStep: InflightStep | null;
  /** Present while a run_script runs; a restart that finds it records the script as outcome_unknown. */
  inflightScript?: InflightScript;
  finishRejections: number;
  /** The newest text `compose` wrote for the owner; absent until compose succeeds. */
  composed?: ComposedText;
}

/** Persisted conversation record (one active per channel, closed after idle timeout). */
export interface ConversationRecord {
  id: string;
  channel: Channel;
  startedAt: string;
  lastMessageAt: string;
  endedAt: string | null;
}

/** Author role of a persisted conversation message. */
export type MessageRole = "owner" | "agent" | "system";

/** Persisted append-only message record with idempotent external ID support. */
export interface MessageRecord {
  id: string;
  conversationId: string;
  taskId: string | null;
  channel: Channel;
  externalId: string | null;
  role: MessageRole;
  content: string;
  createdAt: string;
}

/** Persisted task record. */
export interface TaskRecord {
  id: string;
  /** Whose harness the task runs in. */
  userId: UserId;
  conversationId: string;
  channel: Channel;
  mode: TaskMode;
  goal: string;
  status: TaskStatus;
  checkpoint: Checkpoint;
  pendingQuestion: string | null;
  summary: string | null;
  turnCount: number;
  consecutiveFailedTurns: number;
  skillId: string | null;
  scope: TaskScope;
  createdAt: string;
  startedAt: string | null;
  updatedAt: string;
  finishedAt: string | null;
}

/** Purpose tag for an append-only LLM call audit row. */
export type LlmCallPurpose =
  | "loop"
  | "completion_check"
  | "episode"
  | "learning"
  | "safety_check"
  | "observe_extract"
  | "context_summary";

/** Persisted append-only LLM call accounting record. */
export interface LlmCallRecord {
  id: string;
  taskId: string;
  turn: number;
  purpose: LlmCallPurpose;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  durationMs: number;
  stopReason: string | null;
  responseText: string | null;
  createdAt: string;
}

/** Persisted append-only tool invocation record. */
export interface ToolCallRecord {
  id: string;
  taskId: string;
  llmCallId: string | null;
  turn: number;
  toolName: ToolName | string;
  args: Record<string, unknown>;
  resultText: string;
  resultJson: Record<string, unknown> | null;
  isError: boolean;
  screenshotPath: string | null;
  durationMs: number;
  createdAt: string;
  /** The run_script call this primitive ran inside; absent for a call the model made itself. */
  parentToolCallId?: string;
}

/** Security tier required to execute a gated step. */
export type ApprovalLevel = "one_tap" | "full";

/** Lifecycle state of an approval request. */
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "locked"
  | "used";

/** Owner decision submitted for an approval request. */
export type ApprovalDecision = "approve" | "deny" | "timeout";

/** Persisted single-use approval record. */
export interface ApprovalRecord {
  id: string;
  taskId: string;
  toolCallId: string | null;
  level: ApprovalLevel;
  status: ApprovalStatus;
  step: Step;
  site: string;
  summary: string;
  tokenHash: string;
  failedAttempts: number;
  expiresAt: string;
  resolvedAt: string | null;
  usedAt: string | null;
  facts: GateDecisionRecord | null;
  createdAt: string;
}

/** Lifecycle state of a human handoff session. */
export type HandoffStatus = "pending" | "resumed" | "cancelled" | "expired";

/** Outcome reported when resolving a human handoff. */
export type HandoffOutcome = "resumed" | "cancelled" | "expired";

/** Persisted human handoff portal session record. */
export interface HandoffRecord {
  id: string;
  taskId: string;
  toolCallId: string | null;
  status: HandoffStatus;
  reason: string;
  url: string;
  tokenHash: string;
  expiresAt: string;
  resolvedAt: string | null;
  createdAt: string;
}

/** Persisted phone call record (inbound or outbound Vapi call). */
export interface CallRecord {
  id: string;
  vapiCallId: string;
  conversationId: string | null;
  taskId: string | null;
  direction: "inbound" | "outbound";
  controlUrl: string | null;
  status: string;
  startedAt: string;
  endedAt: string | null;
  endedReason: string | null;
  transcript: string | null;
  /** Which voice stack carried the call, once it reported usage. */
  voiceProvider: string | null;
  /** Billed seconds talking and in standby, and their cost, as the provider reported them. */
  activeSeconds: number | null;
  standbySeconds: number | null;
  costUsd: number | null;
  createdAt: string;
  updatedAt: string;
}

/** Seconds a call spent talking and in standby, and what they cost (null when the price is unknown). */
export interface CallUsage {
  provider: string;
  activeSeconds: number;
  standbySeconds: number;
  costUsd: number | null;
}

/** Delivery state of an outbox message. */
export type OutboxStatus = "pending" | "sent" | "failed";

/** Persisted transactional outbox message for reliable delivery across restarts. */
export interface OutboxRecord {
  id: string;
  /** Whose channels the message may reach. */
  userId: UserId;
  taskId: string | null;
  conversationId: string | null;
  channel: Channel;
  kind: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

/** Episode scope: single task execution or an entire channel conversation. */
export type EpisodeKind = "task" | "conversation";

/** Persisted episodic memory summary record. */
export interface EpisodeRecord {
  id: string;
  kind: EpisodeKind;
  conversationId: string;
  taskId: string | null;
  channel: Channel;
  goal: string | null;
  sites: string[];
  status: string | null;
  turns: number | null;
  durationMs: number | null;
  whatWorked: string[];
  whatFailed: string[];
  summary: string;
  ownerFeedback: string | null;
  linkedTaskEpisodeIds: string[];
  messageIds: string[];
  createdAt: string;
}

/** Classification of typed knowledge entries. */
export type KnowledgeType = "rule" | "pitfall" | "site_fact";

/** Persisted typed knowledge entry retrieved by signature matching. */
export interface KnowledgeEntry {
  id: string;
  type: KnowledgeType;
  text: string;
  site: string | null;
  pageTypes: PageType[];
  phases: TaskPhase[];
  requiredTags: SignatureTag[];
  boostTags: SignatureTag[];
  timesRetrieved: number;
  timesUsed: number;
  timesHelped: number;
  timesFailed: number;
  confidence: number;
  lastUsedAt: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Audit log entry for knowledge entry mutations and rollbacks. */
export interface KnowledgeHistoryRecord {
  id: string;
  entryId: string;
  action: "create" | "update" | "deactivate" | "rollback";
  previousSnapshot: Record<string, unknown> | null;
  newSnapshot: Record<string, unknown>;
  reason: string;
  proposedBy: "owner" | "learner" | "system";
  taskId: string | null;
  createdAt: string;
}

/** Named parameter definition for a parameterized skill. */
export interface SkillParameter {
  name: string;
  description: string;
  required?: boolean;
}

/** Single recorded step template inside a skill, supporting {{param}} placeholders. */
export interface SkillStepTemplate {
  pathPattern: string;
  step: Step;
  description?: string;
}

/** Persisted parameterized browser procedure replayable without LLM calls. */
export interface SkillRecord {
  id: string;
  name: string;
  goalPattern: string;
  site: string;
  parameters: SkillParameter[];
  steps: SkillStepTemplate[];
  timesRetrieved: number;
  timesUsed: number;
  timesHelped: number;
  confidence: number;
  lastUsedAt: string | null;
  sourceTaskId: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Explicit fact stated by the owner (never inferred from web pages). */
export interface PersonaFact {
  key: string;
  value: string;
  source: string;
  createdAt: string;
  updatedAt: string;
}

/** Owner preference learned across multiple tasks from owner choices/corrections. */
export interface PersonaPreference {
  id: string;
  category: string;
  preference: string;
  site: string | null;
  evidenceTaskIds: string[];
  confidence: number;
  observationCount: number;
  lastSeenAt: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The owner's approval secrets (on the owner's users row): hashed passcode, encrypted TOTP secret, and email fallback hash. */
export interface AuthSecretRecord {
  passcodeHash: string | null;
  totpEncryptedSecret: string | null;
  fallbackCodeHash: string | null;
  fallbackCodeExpiresAt: string | null;
  updatedAt: string;
}

export const PAGE_TYPES = [
  "results_list",
  "item_page",
  "cart",
  "checkout",
  "login",
  "form",
  "seat_map",
  "article",
  "error",
  "other",
] as const;

/** Coarse classification of the current web page. */
export type PageType = (typeof PAGE_TYPES)[number];

export const TASK_PHASES = ["find", "compare", "fill", "pay", "verify"] as const;

/** Current phase of the task workflow. */
export type TaskPhase = (typeof TASK_PHASES)[number];

export const SIGNATURE_TAGS = [
  "cookie_banner",
  "modal_open",
  "login_form",
  "payment_fields",
  "duplicate_control_names",
  "date_picker",
  "pagination",
  "endless_scroll",
  "error_banner",
  "last_step_failed",
  "same_page_three_turns",
  "captcha_present",
  "otp_field",
  "price_visible",
  "cart_badge",
  "out_of_stock",
  "empty_results",
  "form_validation_error",
  "address_form",
  "shipping_options",
  "terms_checkbox",
  "discount_code_field",
  "external_redirect",
  "dropdown_select",
  "multi_step_wizard",
  "confirmation_number",
] as const;

/** Deterministic boolean feature tags extracted from page snapshot and task state. */
export type SignatureTag = (typeof SIGNATURE_TAGS)[number];

/** Structured page and task signature used for deterministic memory retrieval. */
export interface PageSignature {
  site: string;
  url: string;
  pageType: PageType;
  phase: TaskPhase;
  tags: SignatureTag[];
  goalWords: string[];
  signatureHash: string;
}

/** Configurable scoring weights for memory retrieval. */
export interface RetrievalWeights {
  tagMatch: number;
  goalMatch: number;
  confidence: number;
  recency: number;
  novelty: number;
  priorityRule: number;
  priorityPitfall: number;
  prioritySkill: number;
  prioritySiteFact: number;
  priorityPreference: number;
  priorityEpisode: number;
}

/** Persisted application settings singleton row. */
export interface AppSettings {
  id: number;
  maxTurns: number;
  maxConsecutiveFailedTurns: number;
  fullTurnsKept: number;
  contextTokenBudget: number;
  retrievalTokenBudget: number;
  conversationIdleHours: number;
  phoneCallbackThresholdSeconds: number;
  approvalTimeoutSeconds: number;
  handoffTimeoutSeconds: number;
  approvalMaxAttempts: number;
  memoryEnabled: boolean;
  retrievalWeights: RetrievalWeights;
  updatedAt: string;
}

/** Category of an item packed into memory retrieval context. */
export type RetrievalItemKind =
  | "rule"
  | "pitfall"
  | "skill"
  | "site_fact"
  | "preference"
  | "episode";

/** Detailed scoring breakdown for a candidate memory item. */
export interface RetrievalCandidateScore {
  itemId: string;
  kind: RetrievalItemKind;
  titleOrText: string;
  score: number;
  matchedTags: SignatureTag[];
  goalScore: number;
  confidence: number;
  recency: number;
  novelty: number;
  priority: number;
  estimatedTokens: number;
  packed: boolean;
}

/** Memory item selected and formatted within the retrieval token budget. */
export interface PackedMemoryItem {
  itemId: string;
  kind: RetrievalItemKind;
  text: string;
  score: number;
  estimatedTokens: number;
  meta?: Record<string, unknown>;
}

/** Output of a retrieval pass (either per-turn or on-demand recall). */
export interface RetrievalResult {
  signature: PageSignature;
  items: PackedMemoryItem[];
  topCandidates: RetrievalCandidateScore[];
  totalTokens: number;
  cacheHit: boolean;
}

/** Persisted append-only audit log of a memory retrieval pass. */
export interface RetrievalLogRecord {
  id: string;
  taskId: string;
  turn: number;
  mode: "turn" | "recall";
  query: string | null;
  signature: PageSignature;
  topCandidates: RetrievalCandidateScore[];
  packedItemIds: string[];
  totalTokens: number;
  createdAt: string;
}

/** Citation linking a success criterion to a stored tool call quote. */
export interface FinishEvidenceItem {
  criterion: string;
  toolCallId: string;
  quote: string;
  /**
   * "text" (default): `quote` must appear verbatim in the cited tool call's stored result.
   * "screenshot": the cited call is an observe whose screenshot showed it; `quote` is the
   * agent's description of what the screenshot shows.
   */
  source?: "text" | "screenshot";
}

/** Structured completion claim submitted by the model via the finish tool. */
export interface FinishClaim {
  status: "done" | "could_not";
  summary: string;
  evidence: FinishEvidenceItem[];
  checkedRefs?: string[];
}

/** Second-opinion verdict from the independent completion check. */
export interface CompletionVerdict {
  verdict: "met" | "not_met" | "cannot_tell";
  reason: string;
}

/** Real-time runner event emitted to subscribed channels and the web panel. */
export type TaskEvent =
  | {
      type: "task-started";
      taskId: string;
      conversationId: string;
      goal: string;
      channel: Channel;
      mode: TaskMode;
      at: number;
    }
  | {
      type: "task-queued";
      taskId: string;
      conversationId: string;
      goal: string;
      channel: Channel;
      at: number;
    }
  | {
      type: "ai-call";
      taskId: string;
      turn: number;
      model: string;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      ms: number;
      at: number;
    }
  | {
      type: "step";
      taskId: string;
      turn: number;
      index: number;
      step: Step;
      ok: boolean;
      status: "ok" | "failed" | "outcome_unknown";
      ms: number;
      error?: string;
      at: number;
    }
  | {
      type: "note-added";
      taskId: string;
      kind: "criteria" | "checked" | "next";
      text: string;
      at: number;
    }
  | {
      type: "approval-requested";
      taskId: string;
      approvalId: string;
      level: ApprovalLevel;
      summary: string;
      approvalUrl?: string;
      /** On a phone task: where the link was sent besides the call. */
      linksSentTo?: LinkChannel;
      channel: Channel;
      at: number;
    }
  | {
      type: "approval-resolved";
      taskId: string;
      approvalId: string;
      status: ApprovalStatus;
      at: number;
    }
  | {
      type: "handoff-requested";
      taskId: string;
      handoffId: string;
      reason: string;
      url: string;
      portalUrl: string;
      /** On a phone task: where the link was sent besides the call. */
      linksSentTo?: LinkChannel;
      channel: Channel;
      at: number;
    }
  | {
      type: "handoff-resolved";
      taskId: string;
      handoffId: string;
      status: HandoffStatus;
      at: number;
    }
  | {
      type: "question-asked";
      taskId: string;
      question: string;
      channel: Channel;
      at: number;
    }
  | {
      type: "question-answered";
      taskId: string;
      answer: string;
      channel: Channel;
      at: number;
    }
  | {
      type: "retrieval";
      taskId: string;
      turn: number;
      signature: PageSignature;
      packedCount: number;
      totalTokens: number;
      cacheHit: boolean;
      at: number;
    }
  | {
      type: "task-finished";
      taskId: string;
      status: TerminalTaskStatus;
      summary: string;
      turns: number;
      ms: number;
      mode: TaskMode;
      channel: Channel;
      at: number;
    };

export type SessionKind = "lead" | "helper";
export type TaskScope = "lookup" | "action";
export type TargetKind = "link" | "get_submit" | "post_submit" | "script" | "toggle" | "option" | "frame" | "unknown";
export type TargetRegion = "main" | "header" | "footer" | "nav" | "aside" | "ad";
export interface TargetFacts {
  kind: TargetKind;
  href: string | null;
  formMethod: "get" | "post" | null;
  region: TargetRegion;
  matchedName: boolean;
  containerText: string;
  /** The control's own text as the probe read it (collapsed, lower case, max 300 chars); "" when it has none. */
  label?: string;
}
export interface PageFacts {
  moneyInPlay: boolean;
  moneySignals: string[];
}
/** How a gate probe went: "skipped" when the engine has no such probe. */
export type ProbeStatus = "ok" | "timeout" | "error" | "skipped";
export interface GateProbeInfo {
  target: ProbeStatus;
  page: ProbeStatus;
  /** Wall time for both probes (they run one after the other, target first). */
  ms: number;
  /** Why the target probe gave no facts (engine reason code, or "timeout"). */
  targetReason?: string;
  /** Why the page probe gave no facts (engine reason code, or "timeout"). */
  pageReason?: string;
}
export interface GateFacts {
  session: SessionKind;
  target: TargetFacts | null;
  page: PageFacts | null;
  probes?: GateProbeInfo;
}
export type GateRule =
  | "legacy"
  | "ad-refused"
  | "non-committing-control"
  | "link-opens-page"
  | "get-form-opens-page"
  | "money-in-play"
  | "helper-send"
  | "helper-destructive"
  | "helper-moves-through-site"
  | "buy-starts-flow"
  | "lead-word-list"
  | "point-no-facts"
  | "point-unreadable-no-money"
  | "point-unreadable-no-page-facts"
  | "point-on-checkout"
  | "point-describe-word-list";
export interface GateDecisionRecord {
  session: SessionKind;
  elementKind: TargetKind;
  href: string | null;
  formMethod: "get" | "post" | null;
  region: TargetRegion | null;
  moneyInPlay: boolean | null;
  moneySignals: string[];
  rule: GateRule;
  targetProbe?: ProbeStatus;
  pageProbe?: ProbeStatus;
  probeMs?: number;
  /** Why the target probe gave no facts, e.g. "not-resolved", "no-box", "timeout". */
  targetProbeReason?: string;
  /** Why the page probe gave no facts, e.g. "eval-failed", "schema", "timeout". */
  pageProbeReason?: string;
  /** Whether the text under the target matched the step's name (click) or describe (click_at); set whenever target facts existed. */
  matchedName?: boolean;
  /** click_at only: the text of the control under the point, as the probe read it. */
  label?: string;
  /** click_at only: the page point (CSS px) and the model's description of it. */
  point?: { x: number; y: number; describe: string };
}
