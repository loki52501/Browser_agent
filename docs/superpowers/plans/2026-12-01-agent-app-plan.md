# Agent App Implementation Plan

Spec: [2026-12-01-agent-app-design.md](../specs/2026-12-01-agent-app-design.md)
Target directory: `app/` (`demo/` and `crates/` remain untouched).

## Global Decisions (§15)
- **Concurrency**: FIFO task queue in Postgres (`tasks.status = 'queued'`) per browser profile.
- **Layer boundaries (§5)**: Verified automatically by `app/test/architecture.test.ts`.
- **Context & Budgets**: `full_turns_in_context=4`, `max_prompt_tokens=24000`, `retrieval_token_budget=800`, `max_turns=120`, `max_consecutive_failed_turns=4`, `max_finish_rejections=2`, `conversation_idle_hours=6`, `phone_callback_threshold_sec=45`, `phone_callback_max_retries=1`, `approval_timeout_ms=300000`, `handoff_timeout_ms=300000`, `approval_max_attempts=5`.
- **Crash-safe mid-step execution**: `checkpoint.inflightStep` persisted before mutating engine calls; cleared atomically with `tool_calls` append; marked `outcome_unknown` on startup recovery so steps are never blindly re-run.
- **Database**: 18 Postgres tables across 3 numbered migrations (`001_core.sql`, `002_memory.sql`, `003_auth_channels.sql`) with UTC `TIMESTAMPTZ`, `task_id` on task-scoped tables, and append-only triggers on `llm_calls`, `tool_calls`, `retrieval_logs`, and `knowledge_history`.

## Phases (§14)
- **Phase 0**: Shared types, layer interfaces (`Store`, `Engine`, `LlmAdapter`, `MailAdapter`, `JudgeAdapter`, `Runner`, `AuthService`, `Memory`), migrations, in-memory fakes, and import-boundary guard (`architecture.test.ts`).
- **Phase 1**: `PgStore` + migrator CLI, `AgentBrowserEngine` + redaction, `AnthropicLlm` with prompt caching & tool calling, Telegram/Terminal/Vapi/Panel channel adapters refactored to call `Runner` only.
- **Phase 2**: `TaskRunner` tool loop (9 tools, no `pay`/`approve`), checkpoint invariants, 4-part context builder with prefix caching, `OutboxWorker`, startup recovery, and two-stage completion verification.
- **Phase 3**: Two-level `Gate` (monotonic upgrade from page facts), Argon2id passcode + AES-256-GCM TOTP + email fallback + 5-attempt lockout + single-use transactional approval consumption, `/approve/:id` page, DB-backed `Handoffs` + verification portal (tests written first).
- **Phase 4**: `RuleJudge`, `PageSignature` (26 tags), knowledge/skills/persona management, two-stage retrieval + token-budget packing + `retrieval_logs`, task & conversation episodes, two-part prompt-injection safety filter + post-task learning, `memory-tool` CLI.
- **Phase 5**: Vapi 45s phone call-back & outbound retry/Telegram fallback, `main.ts` wiring, Windows supervisor script + `RUNBOOK.md`, kill-and-resume suite, 100+ option long-task test, completion fixture test, 20-task memory on/off evaluation, and demo-shop smoke test.
