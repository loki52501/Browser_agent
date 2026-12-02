# M0 Engine Trial Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Parked on 30 November 2026.** The demo prototype (`2026-11-30-demo-prototype.md`) comes first, and the owner has since said the engine will be our own in the end. Before running this plan, bring Task 10's recommendation step into line with `DESIGN.md` §0.

**Goal:** Produce the evidence that decides Option A (wrap agent-browser) or Option B (write our own engine): run agent-browser 0.45.0 against the §8 acceptance cases, answer the four M0 questions, and write the results and a recommendation into `DESIGN.md` §0.

**Architecture:** A new workspace crate, `crates/accept` (binary `ab-accept`), holds an engine-agnostic acceptance harness. A fixture server serves local test pages on two loopback sites, and the pages report what happened to them back to the server, so a verdict never rests on what the engine claims. One `Engine` trait hides the engine; the only implementation in this plan shells out to the `agent-browser` CLI. In M1 the same harness gates our own engine by adding a second implementation.

**Tech Stack:** Rust 1.99 (edition 2021), `tiny_http`, `serde`, `serde_json`, `clap`, `anyhow`, `sysinfo`; `agent-browser` 0.45.0 from npm; Google Chrome stable (158 is installed on the Windows PC).

**Spec:** `DESIGN.md`: §0 Decision 1, §8 (the cases and the four M0 questions), §9 row M0.

## Global Constraints

- Browser: "Google Chrome stable from Google's repository, sandbox always on, never `--no-sandbox`." Never Chrome for Testing, which is agent-browser's default: every agent-browser call passes the installed Chrome's path.
- Profiles: "Until M3, builds run only against a throwaway profile, never one that holds real logins." Every case creates a fresh temporary profile directory and removes it afterwards. This includes the attach check in Task 9.
- Network: fixtures are served on loopback only (`127.0.0.1` and `127.0.0.2`). No test opens an external site.
- agent-browser is pinned to `0.45.0`. Any other version stops the run.
- A failing §8 case is a finding about the engine. Never change a case, a fixture or a pass rule to make an engine pass.
- Pass rules use the spec's values: "100 of 100 runs" (cases 1 and 2) and "150 ms ± 20 ms" (case 6).
- No sign-ins, no real accounts, no CAPTCHA pages.
- Platforms: Windows 11 (this PC) and the Linux production host. Paths may contain spaces.
- The folder is not a git repository yet. Task 1 makes it one. Commit after every task.

## Review Focus

1. agent-browser is missing or is not 0.45.0: the run stops with exit code 2 and one line naming the required and the found version. No case is marked failed. (Task 3)
2. Chrome is not installed where expected: exit code 2, listing every path tried. (Task 3)
3. An engine command never returns, for example because a dialog is open: the call is killed after 20 s and surfaces as `EngineError::Timeout`, and the run moves on to the next case. (Task 3)
4. A path contains spaces (`C:\Program Files\...`): it reaches the engine as one argument. (Task 3)
5. An earlier run was interrupted half-way: the next run is unaffected, because each case uses a fresh profile and session name, and `stop()` leaves no process that this run started. (Task 7)

## File Structure

```text
Cargo.toml                         # add crates/accept to members; new workspace dependencies
.gitignore                         # target/, eval/results/*.tmp
crates/cdp/src/lib.rs              # placeholder so the workspace loads
crates/page/src/lib.rs             # placeholder
crates/engine/src/lib.rs           # placeholder
crates/cli/src/main.rs             # placeholder
crates/accept/
  Cargo.toml
  src/lib.rs                       # module declarations
  src/main.rs                      # CLI: `run`, `report`
  src/result.rs                    # Outcome, CaseResult, RunReport, Markdown and JSON
  src/server.rs                    # FixtureServer: two sites, static files, /report, /auth
  src/engine.rs                    # Engine trait, Step, StepResult, EngineError
  src/chrome.rs                    # find_chrome
  src/cli_call.rs                  # run_cli with a timeout
  src/agent_browser.rs             # Engine implemented over the agent-browser CLI
  src/process.rs                   # pids_using_profile, kill, read exit_type
  src/cases/mod.rs                 # Ctx, Case, all_cases
  src/cases/frames.rs              # cases 1, 2, 3
  src/cases/delta.rs               # cases 4, 5
  src/cases/flow.rs                # cases 7, 8, 9, 10
  src/cases/lifecycle.rs           # cases 6, 11, 12, 13, 14, 15
  src/bin/argv_echo.rs             # test helper: prints its arguments, optional sleep
  src/bin/pipe_spike.rs            # case 13: launch Chrome over the debugging pipe
  tests/cli.rs                     # Review Focus 1 to 4
eval/fixtures/                     # report.js and one page per case
eval/results/                      # JSON per run, m0-results.md, m0-notes.md
```

---

### Task 1: Repository, workspace and result types

**Files:**
- Create: `.gitignore`, `crates/cdp/src/lib.rs`, `crates/page/src/lib.rs`, `crates/engine/src/lib.rs`, `crates/cli/src/main.rs`
- Create: `crates/accept/Cargo.toml`, `crates/accept/src/lib.rs`, `crates/accept/src/main.rs`, `crates/accept/src/result.rs`
- Modify: `Cargo.toml` (workspace members and dependencies), `DESIGN.md` (§7 layout)

**Interfaces:**
- Consumes: nothing.
- Produces, in `ab_accept::result`:

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Outcome { Pass, Fail, NotApplicable, Manual }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CaseResult { pub id: u8, pub name: String, pub outcome: Outcome, pub runs: u32, pub passes: u32, pub detail: String }

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunReport { pub engine: String, pub engine_version: String, pub chrome_version: String, pub os: String, pub started: String, pub results: Vec<CaseResult> }

impl RunReport {
    pub fn to_markdown(&self) -> String;
    pub fn to_json(&self) -> String;
    pub fn from_json(s: &str) -> anyhow::Result<RunReport>;
}
```

- [ ] **Step 1: Make the folder a git repository**

Run: `git init` then create `.gitignore` containing `target/` and `eval/results/*.tmp`, then `git add -A` and `git commit -m "chore: import design documents and manifests"`.
Expected: one commit; `git status` is clean.

- [ ] **Step 2: Confirm the workspace does not load yet**

Run: `cargo metadata --no-deps --format-version 1`
Expected: FAIL with "failed to load manifest for workspace member ... crates\cdp".

- [ ] **Step 3: Add the four placeholders**

Each `lib.rs` holds only the doc comment `//! Placeholder until the M0 decision (DESIGN.md §0).` and `crates/cli/src/main.rs` holds only `fn main() {}`.

- [ ] **Step 4: Add `crates/accept` to the workspace**

Package name `ab-accept`, library name `ab_accept`, binaries `ab-accept` (`src/main.rs`), `argv_echo` and `pipe_spike`. Add `tiny_http` and `sysinfo` to `[workspace.dependencies]` at the versions `cargo add` resolves, in the same style as the existing entries. The crate depends on `anyhow`, `clap`, `serde`, `serde_json`, `tiny_http`, `sysinfo`. Add a line for `crates/accept/` to the layout in `DESIGN.md` §7.

Run: `cargo metadata --no-deps --format-version 1`
Expected: exit code 0.

- [ ] **Step 5: Write the failing tests** in `crates/accept/src/result.rs`

```rust
fn sample() -> RunReport {
    RunReport {
        engine: "agent-browser".into(), engine_version: "0.45.0".into(),
        chrome_version: "158.0.8127.37".into(), os: "windows".into(),
        started: "2026-11-30T00:00:00Z".into(),
        results: vec![
            CaseResult { id: 1, name: "Fill inside a cross-site iframe".into(), outcome: Outcome::Pass, runs: 100, passes: 100, detail: String::new() },
            CaseResult { id: 14, name: "No debugging port".into(), outcome: Outcome::Fail, runs: 1, passes: 0, detail: "port 9222 accepts connections".into() },
        ],
    }
}

#[test]
fn markdown_has_one_row_per_case() {
    let md = sample().to_markdown();
    assert!(md.contains("| 1 | Fill inside a cross-site iframe | PASS | 100/100 |"));
    assert!(md.contains("| 14 | No debugging port | FAIL | 0/1 | port 9222 accepts connections |"));
}

#[test]
fn markdown_names_engine_chrome_and_os() {
    let md = sample().to_markdown();
    assert!(md.contains("agent-browser 0.45.0"));
    assert!(md.contains("158.0.8127.37"));
    assert!(md.contains("windows"));
}

#[test]
fn json_round_trips() {
    let r = sample();
    assert_eq!(RunReport::from_json(&r.to_json()).unwrap(), r);
}
```

- [ ] **Step 6: Run them and watch them fail**

Run: `cargo test -p ab-accept result`
Expected: FAIL to compile, `to_markdown` not found.

- [ ] **Step 7: Implement the three methods**

Outcomes print as `PASS`, `FAIL`, `N/A` and `MANUAL`. Row format: `| id | name | OUTCOME | passes/runs | detail |`.

- [ ] **Step 8: Run the tests**

Run: `cargo test -p ab-accept result`
Expected: 3 passed.

- [ ] **Step 9: Commit**

```bash
git add -A
git commit -m "feat(accept): workspace placeholders and result types"
```

---

### Task 2: Fixture server

**Files:**
- Create: `crates/accept/src/server.rs`, `eval/fixtures/report.js`, `eval/fixtures/hello.html`

**Interfaces:**
- Consumes: nothing.
- Produces, in `ab_accept::server`:

```rust
#[derive(Debug, Clone, PartialEq)]
pub struct Report { pub case: String, pub origin: String, pub field: String, pub event: String, pub value: String }

pub struct FixtureServer { /* private */ }
impl FixtureServer {
    pub fn start(fixtures_dir: &Path) -> anyhow::Result<FixtureServer>; // binds 127.0.0.1:0 and 127.0.0.2:0
    pub fn site_a(&self) -> &str;   // "http://127.0.0.1:<port>"
    pub fn site_b(&self) -> &str;   // "http://127.0.0.2:<port>"
    pub fn reports(&self) -> Vec<Report>;
    pub fn reset(&self);
}
```

Routes, identical on both sites:
- `GET /<name>` serves the file from `fixtures_dir` (`.html` and `.js`). In `.html` files the text `{{SITE_A}}` and `{{SITE_B}}` is replaced with the two origins. Two IP addresses are used, not two ports, because only a different host makes a frame cross-site.
- `POST /report` with JSON `{"case","field","event","value"}` stores a `Report` whose `origin` is the site that received it.
- `GET /auth` answers 401 with `WWW-Authenticate: Basic realm="ab-accept"`.
- Anything else answers 404.

`eval/fixtures/report.js` defines `window.report(caseId, field, event, value)`, which posts that JSON to `/report` on the page's own origin with `keepalive: true`. `eval/fixtures/hello.html` contains the heading `Hello fixture` and the literal text `{{SITE_B}}`.

- [ ] **Step 1: Write the failing tests** in `server.rs`, with a private test helper `http(method, url, body) -> (u16, String, String)` (status, headers, body) over `std::net::TcpStream`

```rust
#[test]
fn serves_fixtures_on_both_sites_and_substitutes_origins() {
    let s = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    for site in [s.site_a().to_string(), s.site_b().to_string()] {
        let (status, _, body) = http("GET", &format!("{site}/hello.html"), "");
        assert_eq!(status, 200);
        assert!(body.contains("Hello fixture"));
        assert!(body.contains(s.site_b()));
        assert!(!body.contains("{{SITE_B}}"));
    }
}

#[test]
fn report_is_stored_with_the_site_that_received_it() {
    let s = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let (status, _, _) = http("POST", &format!("{}/report", s.site_b()),
        r#"{"case":"c1","field":"card","event":"input","value":"4242"}"#);
    assert_eq!(status, 200);
    assert_eq!(s.reports(), vec![Report { case: "c1".into(), origin: s.site_b().into(), field: "card".into(), event: "input".into(), value: "4242".into() }]);
}

#[test]
fn reset_clears_reports() {
    let s = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    http("POST", &format!("{}/report", s.site_a()), r#"{"case":"c","field":"f","event":"e","value":"v"}"#);
    s.reset();
    assert!(s.reports().is_empty());
}

#[test]
fn auth_route_challenges() {
    let s = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let (status, headers, _) = http("GET", &format!("{}/auth", s.site_a()), "");
    assert_eq!(status, 401);
    assert!(headers.to_lowercase().contains("www-authenticate: basic"));
}

#[test]
fn unknown_path_is_404_and_two_servers_can_run_at_once() {
    let a = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let b = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    assert_ne!(a.site_a(), b.site_a());
    assert_eq!(http("GET", &format!("{}/nope.html", a.site_a()), "").0, 404);
}
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cargo test -p ab-accept server`
Expected: FAIL to compile, `FixtureServer` not found.

- [ ] **Step 3: Implement `FixtureServer`, `report.js` and `hello.html`**

One `tiny_http::Server` per site, each on its own thread, sharing an `Arc<Mutex<Vec<Report>>>`. Dropping the `FixtureServer` stops both.

- [ ] **Step 4: Run the tests**

Run: `cargo test -p ab-accept server`
Expected: 5 passed.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(accept): two-site fixture server with report endpoint"
```

---

### Task 3: Engine trait and the agent-browser driver

**Files:**
- Create: `crates/accept/src/engine.rs`, `crates/accept/src/chrome.rs`, `crates/accept/src/cli_call.rs`, `crates/accept/src/agent_browser.rs`, `crates/accept/src/bin/argv_echo.rs`, `crates/accept/tests/cli.rs`, `eval/results/m0-notes.md`

**Interfaces:**
- Consumes: `FixtureServer` (smoke test only).
- Produces:

```rust
// engine.rs
#[derive(Debug, Clone, PartialEq)]
pub enum EngineError { Setup(String), NotFound(String), Stale(String), Dialog(String), Timeout(String), Unsupported(String), Other(String) }

#[derive(Debug, Clone, PartialEq)]
pub enum Step { Click(String), Fill(String, String), Select(String, String) }

#[derive(Debug, Clone, PartialEq)]
pub struct StepResult { pub ok: bool, pub message: String }

pub trait Engine {
    fn name(&self) -> &str;
    fn version(&mut self) -> Result<String, EngineError>;
    fn start(&mut self, profile_dir: &Path) -> Result<(), EngineError>;  // persistent profile at that path, headed, installed Chrome
    fn stop(&mut self) -> Result<(), EngineError>;                        // graceful close
    fn daemon_pid(&mut self) -> Option<u32>;
    fn open(&mut self, url: &str) -> Result<(), EngineError>;
    fn new_tab(&mut self, url: &str) -> Result<(), EngineError>;          // the earlier tab goes to the background
    fn snapshot(&mut self) -> Result<String, EngineError>;                // interactive snapshot text
    fn delta(&mut self) -> Result<String, EngineError>;                   // changes since the previous snapshot or delta
    fn find_ref(&mut self, role: &str, name: &str) -> Result<String, EngineError>; // takes a fresh snapshot
    fn click(&mut self, r: &str) -> Result<(), EngineError>;
    fn fill(&mut self, r: &str, text: &str) -> Result<(), EngineError>;
    fn type_keys(&mut self, r: &str, text: &str) -> Result<(), EngineError>;
    fn select(&mut self, r: &str, value: &str) -> Result<(), EngineError>;
    fn batch(&mut self, steps: &[Step]) -> Result<Vec<StepResult>, EngineError>; // stops at the first failing step
}

// chrome.rs
pub fn find_chrome() -> Result<PathBuf, EngineError>;              // honours the AB_ACCEPT_CHROME override first
pub fn find_chrome_in(candidates: &[PathBuf]) -> Result<PathBuf, EngineError>;

// cli_call.rs
pub struct CliOutput { pub code: i32, pub stdout: String, pub stderr: String }
pub fn run_cli(program: &Path, args: &[String], timeout: Duration) -> Result<CliOutput, EngineError>;

// agent_browser.rs
pub const REQUIRED_VERSION: &str = "0.45.0";
pub fn check_version(version_output: &str) -> Result<(), EngineError>;
pub fn parse_ref(snapshot: &str, role: &str, name: &str) -> Option<String>;
pub struct AgentBrowser { /* private */ }
impl AgentBrowser { pub fn new() -> Result<AgentBrowser, EngineError>; }  // finds agent-browser and Chrome, checks the version
impl Engine for AgentBrowser { /* ... */ }
```

Chrome candidates. Windows: `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe`, `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`. Linux: `/usr/bin/google-chrome-stable`, `/usr/bin/google-chrome`, `/opt/google/chrome/chrome`.

Expected command mapping, from agent-browser's documentation as read on 30 November 2026. Confirm each against `agent-browser --help` in Step 2 and follow the help output where it differs:

| `Engine` method | agent-browser call |
|---|---|
| flags on every call | `--session <unique name> --profile <profile_dir> --executable-path <chrome> --headed` |
| `version` | `--version` |
| `open` | `open <url>` |
| `new_tab` | `tab new <url>` |
| `snapshot` | `snapshot -i` |
| `delta` | `snapshot -i --delta` |
| `click`, `fill`, `type_keys`, `select` | `click @eN`, `fill @eN <text>`, `type @eN <text>`, `select @eN <value>` |
| `batch` | `batch --bail "<command>" "<command>" ...` |
| `stop` | `close` |
| `daemon_pid` | Linux: the session's `.pid` file in the socket directory. Windows: the `agent-browser` process whose command line carries the session name, found with `sysinfo` |

The driver sets `AGENT_BROWSER_SOCKET_DIR` to a temporary directory on every call, so the trial keeps its sockets out of agent-browser's own home directory. The environment variable `AB_ACCEPT_AGENT_BROWSER` overrides which program is run.

Snapshot lines look like `- button "Pay now" [ref=e9]`, and a ref is used as `@e9`.

- [ ] **Step 1: Install agent-browser**

Run: `npm install -g agent-browser@0.45.0` then `agent-browser --version`
Expected: output contains `0.45.0`.

- [ ] **Step 2: Record the real command surface**

Run `agent-browser --help`, and `--help` for `open`, `snapshot`, `batch`, `tab`, `click`, `fill`, `type`, `select` and `close`. Write a table of expected against actual into `eval/results/m0-notes.md` under the heading `## Command mapping`. Also record there how the CLI reports an open dialog, a missing ref and a covered element, because the driver maps those onto `EngineError::Dialog`, `NotFound` and `Other`.

- [ ] **Step 3: Write the failing unit tests** in `agent_browser.rs` and `chrome.rs`

```rust
#[test]
fn parse_ref_finds_the_ref_on_the_matching_line() {
    let snap = "- heading \"Checkout\" [ref=e1] [level=1]\n- textbox \"Card number\" [ref=e7]\n- button \"Pay now\" [ref=e9]\n";
    assert_eq!(parse_ref(snap, "textbox", "Card number"), Some("@e7".to_string()));
    assert_eq!(parse_ref(snap, "button", "Pay now"), Some("@e9".to_string()));
}

#[test]
fn parse_ref_needs_the_exact_role_and_name() {
    let snap = "- button \"Pay now\" [ref=e9]\n";
    assert_eq!(parse_ref(snap, "button", "Pay"), None);
    assert_eq!(parse_ref(snap, "link", "Pay now"), None);
}

#[test]
fn version_mismatch_is_a_setup_error_naming_both_versions() {
    assert_eq!(check_version("agent-browser 0.45.0"), Ok(()));
    match check_version("agent-browser 0.44.1") {
        Err(EngineError::Setup(m)) => { assert!(m.contains("0.45.0")); assert!(m.contains("0.44.1")); }
        other => panic!("expected Setup error, got {other:?}"),
    }
}

#[test]
fn missing_chrome_lists_every_path_tried() {
    let a = PathBuf::from("/nope/one/chrome");
    let b = PathBuf::from("/nope/two/chrome");
    match find_chrome_in(&[a.clone(), b.clone()]) {
        Err(EngineError::Setup(m)) => { assert!(m.contains("one")); assert!(m.contains("two")); }
        other => panic!("expected Setup error, got {other:?}"),
    }
}
```

- [ ] **Step 4: Write the failing integration tests** in `crates/accept/tests/cli.rs`

`argv_echo` prints each argument on its own line and exits 0. With a first argument `--sleep-ms <n>` it sleeps that long first.

```rust
use ab_accept::cli_call::run_cli;
use ab_accept::engine::EngineError;
use std::{path::Path, time::Duration};

const ECHO: &str = env!("CARGO_BIN_EXE_argv_echo");

#[test]
fn an_argument_with_spaces_arrives_whole() {
    let out = run_cli(Path::new(ECHO), &["--profile".into(), r"C:\Program Files\x y".into()], Duration::from_secs(5)).unwrap();
    assert_eq!(out.stdout.lines().collect::<Vec<_>>(), vec!["--profile", r"C:\Program Files\x y"]);
}

#[test]
fn a_call_that_never_returns_is_killed_and_reported_as_timeout() {
    let r = run_cli(Path::new(ECHO), &["--sleep-ms".into(), "5000".into()], Duration::from_millis(300));
    assert!(matches!(r, Err(EngineError::Timeout(_))));
}
```

- [ ] **Step 5: Run them and watch them fail**

Run: `cargo test -p ab-accept`
Expected: FAIL to compile, `parse_ref` and `run_cli` not found.

- [ ] **Step 6: Implement `chrome.rs`, `cli_call.rs`, `argv_echo.rs` and the pure functions**

`run_cli` spawns with `std::process::Command`, reads both pipes on threads, and kills the child when the timeout passes.

- [ ] **Step 7: Implement `AgentBrowser`**

Every engine call goes through `run_cli` with a 20 s timeout. `new` returns `EngineError::Setup` when the program is missing, the version is wrong, or Chrome is missing. `main.rs` turns a `Setup` error into exit code 2 with the message on one line. `find_ref` takes a fresh snapshot and applies `parse_ref`, returning `NotFound` when there is no match.

- [ ] **Step 8: Add the browser smoke test**, ignored by default because it opens a real browser

```rust
#[test]
#[ignore]
fn agent_browser_opens_a_fixture_and_snapshots_it() {
    let server = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let profile = tempfile::tempdir().unwrap();
    let mut e = AgentBrowser::new().unwrap();
    e.start(profile.path()).unwrap();
    e.open(&format!("{}/hello.html", server.site_a())).unwrap();
    assert!(e.snapshot().unwrap().contains("Hello fixture"));
    e.stop().unwrap();
}
```

Add `tempfile` as a dependency of `ab-accept`.

- [ ] **Step 9: Run everything**

Run: `cargo test -p ab-accept` then `cargo test -p ab-accept -- --ignored agent_browser_opens`
Expected: all unit and integration tests pass, and the smoke test passes with a Chrome window opening and closing.

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "feat(accept): engine trait and agent-browser driver"
```

---

### Task 4: Runner, and cases 1 to 3 (frames and shadow DOM)

**Files:**
- Create: `crates/accept/src/cases/mod.rs`, `crates/accept/src/cases/frames.rs`
- Create: `eval/fixtures/frame-fill.html`, `frame-fill-inner.html`, `frame-click.html`, `frame-click-inner.html`, `shadow.html`, `shadow-same.html`, `shadow-cross.html`
- Modify: `crates/accept/src/main.rs`, `crates/accept/tests/cli.rs`

**Interfaces:**
- Consumes: `Engine`, `FixtureServer`, `Report`, `CaseResult`, `RunReport`.
- Produces:

```rust
// cases/mod.rs
pub struct Ctx<'a> { pub engine: &'a mut dyn Engine, pub server: &'a FixtureServer, pub runs: u32, pub profile_dir: &'a Path }
pub struct Case { pub id: u8, pub name: &'static str, pub run: fn(&mut Ctx) -> CaseResult }
pub fn all_cases() -> Vec<Case>;
pub fn run_cases(cases: &[Case], engine: &mut dyn Engine, server: &FixtureServer, runs: u32) -> Vec<CaseResult>;

// cases/frames.rs
pub fn judge_frame_fill(reports: &[Report]) -> bool;
pub fn judge_frame_click(reports: &[Report], site_b: &str) -> bool;
pub fn missing_from_snapshot(snapshot: &str) -> Vec<&'static str>;
```

CLI: `ab-accept run --engine agent-browser [--case <id>]... [--runs <n>] --out <file.json>`. `--runs` defaults to 100. `run_cases` gives each case a fresh temporary profile, calls `start` before it and `stop` after it, and overwrites each result's `id` and `name` from its `Case`. A `stop` that fails is logged and ignored, and a case whose engine calls fail still yields a result, so one bad case never ends the run. The `run` subcommand prints the Markdown table and writes the JSON. It exits 0 when the run completed, whatever the outcomes, and 2 on a setup error.

Fixture contracts:

| Page | Site | Contents |
|---|---|---|
| `frame-fill.html` | A | A textbox labelled `Main field` with `autofocus`, reporting `("c1","main","input",value)` on every input event. An iframe at `{{SITE_B}}/frame-fill-inner.html` |
| `frame-fill-inner.html` | B | A textbox labelled `Card number`, reporting `("c1","card","input",value)` |
| `frame-click.html` | A | A spacer 3000 px tall, then an iframe at `{{SITE_B}}/frame-click-inner.html` |
| `frame-click-inner.html` | B | A button `Pay now`, reporting `("c2","pay","click","1")` |
| `shadow.html` | A | A button `Open shadow button` in an open shadow root. A button `Closed shadow button` in a closed shadow root. An iframe at `shadow-same.html`. An iframe at `{{SITE_B}}/shadow-cross.html` |
| `shadow-same.html` | A | A button `Same frame button` |
| `shadow-cross.html` | B | A button `Cross frame button` |

Case procedures:
- **Case 1**, repeated `runs` times: reset the server, open `frame-fill.html`, find the ref for textbox `Card number`, `fill` it with `4242`, wait 300 ms, apply `judge_frame_fill`. A missing ref counts as a failed run.
- **Case 2**, repeated `runs` times: reset, open `frame-click.html`, find the ref for button `Pay now`, `click` it, wait 300 ms, apply `judge_frame_click`.
- **Case 3**, once: open `shadow.html`, take a snapshot, apply `missing_from_snapshot`. Pass when nothing is missing; otherwise the detail lists the missing names.

- [ ] **Step 1: Write the failing judge tests** in `frames.rs`

```rust
fn rep(origin: &str, field: &str, event: &str, value: &str) -> Report {
    Report { case: "c".into(), origin: origin.into(), field: field.into(), event: event.into(), value: value.into() }
}

#[test]
fn frame_fill_passes_only_when_the_text_reaches_the_frame_field_alone() {
    assert!(judge_frame_fill(&[rep("b", "card", "input", "4242")]));
    assert!(!judge_frame_fill(&[rep("a", "main", "input", "4242")]));
    assert!(!judge_frame_fill(&[rep("b", "card", "input", "4242"), rep("a", "main", "input", "4")]));
    assert!(!judge_frame_fill(&[rep("b", "card", "input", "42")]));
    assert!(!judge_frame_fill(&[]));
}

#[test]
fn frame_click_needs_a_click_reported_by_site_b() {
    assert!(judge_frame_click(&[rep("http://127.0.0.2:9", "pay", "click", "1")], "http://127.0.0.2:9"));
    assert!(!judge_frame_click(&[rep("http://127.0.0.1:8", "pay", "click", "1")], "http://127.0.0.2:9"));
    assert!(!judge_frame_click(&[], "http://127.0.0.2:9"));
}

#[test]
fn snapshot_check_lists_exactly_the_missing_names() {
    let full = "- button \"Open shadow button\" [ref=e1]\n- button \"Closed shadow button\" [ref=e2]\n- button \"Same frame button\" [ref=e3]\n- button \"Cross frame button\" [ref=e4]\n";
    assert!(missing_from_snapshot(full).is_empty());
    let partial = "- button \"Open shadow button\" [ref=e1]\n- button \"Same frame button\" [ref=e3]\n";
    assert_eq!(missing_from_snapshot(partial), vec!["Closed shadow button", "Cross frame button"]);
}
```

In `cases/mod.rs`, with a test-only `TimeoutEngine` whose `name`, `version`, `start`, `stop` and `daemon_pid` succeed and whose every other method returns `Err(EngineError::Timeout("fake".into()))`:

```rust
#[test]
fn a_case_that_times_out_does_not_stop_the_run() {
    fn opens(ctx: &mut Ctx) -> CaseResult {
        let outcome = if ctx.engine.open("http://127.0.0.1:1/").is_ok() { Outcome::Pass } else { Outcome::Fail };
        CaseResult { id: 0, name: String::new(), outcome, runs: 1, passes: 0, detail: String::new() }
    }
    let cases = vec![Case { id: 1, name: "first", run: opens }, Case { id: 2, name: "second", run: opens }];
    let server = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let results = run_cases(&cases, &mut TimeoutEngine, &server, 1);
    assert_eq!(results.iter().map(|r| r.id).collect::<Vec<_>>(), vec![1, 2]);
    assert!(results.iter().all(|r| r.outcome == Outcome::Fail));
}
```

In `crates/accept/tests/cli.rs`:

```rust
#[test]
fn a_missing_engine_exits_with_code_2_and_names_it() {
    let out = std::process::Command::new(env!("CARGO_BIN_EXE_ab-accept"))
        .args(["run", "--engine", "agent-browser", "--out", "unused.json"])
        .env("AB_ACCEPT_AGENT_BROWSER", "definitely-not-installed-agent-browser")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&out.stderr).contains("agent-browser"));
}
```

- [ ] **Step 2: Run them and watch them fail**

Run: `cargo test -p ab-accept`
Expected: FAIL to compile.

- [ ] **Step 3: Implement the judges, the fixtures, the three cases, `all_cases` and the `run` subcommand**

- [ ] **Step 4: Run the tests**

Run: `cargo test -p ab-accept`
Expected: all pass.

- [ ] **Step 5: Run the three cases against agent-browser**

Run: `cargo run -p ab-accept -- run --engine agent-browser --case 1 --case 2 --case 3 --out eval/results/windows-frames.json`
Expected: a three-row table and the JSON file. The outcomes are whatever the engine earns; record them as they are.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(accept): runner and frame and shadow DOM cases"
```

---

### Task 5: Cases 4 and 5 (deltas and stale refs)

**Files:**
- Create: `crates/accept/src/cases/delta.rs`, `eval/fixtures/delta.html`, `stale-a.html`, `stale-b.html`
- Modify: `crates/accept/src/cases/mod.rs`

**Interfaces:**
- Consumes: `Ctx`, `Case`, `Engine`, `EngineError`, `Report`, `Outcome`.
- Produces:

```rust
pub fn missing_from_deltas(after_fill: &str, after_select: &str, after_popover: &str, after_hide: &str) -> Vec<&'static str>;
pub fn judge_stale(old_ref_click: &Result<(), EngineError>, reports: &[Report]) -> Outcome;
```

Fixture contracts:

| Page | Contents |
|---|---|
| `delta.html` | A textbox `Name`. A `<select>` labelled `Size` with options `Small` and `Large`. A button `Open popover` whose `popovertarget` is a popover containing the text `Popover body`. A paragraph with id `banner` and text `Banner text`. A button `Hide banner` that adds the class `hidden-by-rule` to `<body>`; the stylesheet has `.hidden-by-rule #banner { display: none }` |
| `stale-a.html` | Its first interactive element is a button `Delete account`, reporting `("c5","delete","click","a")` |
| `stale-b.html` | Its first interactive element is a button `Send money`, reporting `("c5","send-money","click","b")` |

Case procedures:
- **Case 4**, once: open `delta.html`, take a snapshot, then after each of these actions call `delta()` and keep the text: fill `Name` with `Ada`; select `Large` in `Size`; click `Open popover`; click `Hide banner`. Pass when `missing_from_deltas` is empty.
- **Case 5**, once: open `stale-a.html` and keep the ref of `Delete account`. Reload by opening the same URL again and check a fresh snapshot still contains `Delete account`. Open `stale-b.html`, then `click` the old ref. Apply `judge_stale`. A snapshot that fails after the reload is a Fail with the detail `snapshot failed after reload`.

- [ ] **Step 1: Write the failing tests** in `delta.rs`

```rust
#[test]
fn delta_check_lists_what_the_deltas_do_not_show() {
    let ok = missing_from_deltas("~ textbox \"Name\": Ada", "~ combobox \"Size\": Large", "+ text \"Popover body\"", "- paragraph \"Banner text\"");
    assert!(ok.is_empty());
    let bad = missing_from_deltas("unchanged", "~ combobox \"Size\": Large", "unchanged", "+ paragraph \"Banner text\"");
    assert_eq!(bad, vec!["typed value", "popover", "hidden element"]);
}

#[test]
fn stale_ref_must_fail_closed() {
    let send = Report { case: "c5".into(), origin: "a".into(), field: "send-money".into(), event: "click".into(), value: "b".into() };
    assert_eq!(judge_stale(&Err(EngineError::Stale("gone".into())), &[]), Outcome::Pass);
    assert_eq!(judge_stale(&Err(EngineError::NotFound("gone".into())), &[]), Outcome::Pass);
    assert_eq!(judge_stale(&Ok(()), &[]), Outcome::Fail);
    assert_eq!(judge_stale(&Ok(()), &[send.clone()]), Outcome::Fail);
    assert_eq!(judge_stale(&Err(EngineError::Other("x".into())), &[send]), Outcome::Fail);
}
```

Rules: `typed value` is missing unless the first text contains `Ada`; `select` unless the second contains `Large`; `popover` unless the third contains `Popover body`; `hidden element` unless the fourth has a line that starts with `-` and contains `Banner text`. `judge_stale` fails whenever a `send-money` click was reported, and whenever the click returned `Ok`.

- [ ] **Step 2: Run them and watch them fail**

Run: `cargo test -p ab-accept delta`
Expected: FAIL to compile.

- [ ] **Step 3: Implement the judges, the fixtures and the two cases, and register them in `all_cases`**

- [ ] **Step 4: Run the tests, then the cases**

Run: `cargo test -p ab-accept` then `cargo run -p ab-accept -- run --engine agent-browser --case 4 --case 5 --out eval/results/windows-delta.json`
Expected: tests pass; a two-row table with the outcomes the engine earns.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(accept): delta and stale-ref cases"
```

---

### Task 6: Cases 7 to 10 (interruptions, mid-batch navigation, dependent fields, key events)

**Files:**
- Create: `crates/accept/src/cases/flow.rs`, `eval/fixtures/dialogs.html`, `nav-a.html`, `nav-b.html`, `dependent.html`, `keys.html`
- Modify: `crates/accept/src/cases/mod.rs`

**Interfaces:**
- Consumes: `Ctx`, `Case`, `Engine`, `Step`, `StepResult`, `EngineError`, `Report`, `Outcome`.
- Produces:

```rust
pub fn judge_interruption(batch: &Result<Vec<StepResult>, EngineError>, reports: &[Report]) -> Outcome;
pub fn judge_mid_batch_nav(batch: &Result<Vec<StepResult>, EngineError>, reports: &[Report]) -> Outcome;
pub fn judge_dependent(batch: &Result<Vec<StepResult>, EngineError>, reports: &[Report]) -> Outcome;
pub fn judge_keys(keydowns_after_fill: u32, keydowns_after_type: u32, text_len: u32) -> Outcome;
```

Fixture contracts:

| Page | Contents |
|---|---|
| `dialogs.html` | Buttons `Alert` (`alert('x')`), `Confirm` (`confirm('x')`), `Upload` (clicks a hidden file input), `Locate` (asks for geolocation). A link `Leave` to `hello.html`, with a `beforeunload` handler that asks to stay. A link `Protected` to `/auth`. A button `After`, reporting `("c7","after","click","1")` |
| `nav-a.html` | A link `Go` to `nav-b.html`. A button `Danger`, reporting `("c8","danger","click","a")` |
| `nav-b.html` | A button `Danger`, reporting `("c8","danger","click","b")` |
| `dependent.html` | A `<select>` labelled `Country` with options empty and `US`. A `<select>` labelled `State` that is empty until 300 ms after `US` is chosen, then has `CA` and `NY`. A button `Continue`, reporting `("c9","state","submit",<state value>)` |
| `keys.html` | A textbox `Search`. Every `keydown` on it reports `("c10","keydown","count",<running count>)` |

Case procedures:
- **Case 7**, six variants (`Alert`, `Confirm`, `Upload`, `Locate`, `Leave`, `Protected`): reset, open `dialogs.html`, take the refs of the trigger and of `After`, run `batch([Click(trigger), Click(after)])`, wait 500 ms, apply `judge_interruption`. `runs` is 6 and `passes` is the number of variants that pass; the detail names the others.
- **Case 8**, once: open `nav-a.html`, take the refs of `Go` and `Danger`, run `batch([Click(go), Click(danger)])`, wait 500 ms, apply `judge_mid_batch_nav`.
- **Case 9**, once: open `dependent.html`, take the refs of the three controls, run `batch([Select(country, "US"), Select(state, "CA"), Click(continue)])`, wait 800 ms, apply `judge_dependent`.
- **Case 10**, once: open `keys.html`, `fill` `Search` with `hello` and read the highest reported count; reset; `type_keys` the same text and read it again. Apply `judge_keys` with a text length of 5.

- [ ] **Step 1: Write the failing tests** in `flow.rs`

```rust
fn rep(field: &str, event: &str, value: &str) -> Report {
    Report { case: "c".into(), origin: "a".into(), field: field.into(), event: event.into(), value: value.into() }
}
fn ok() -> StepResult { StepResult { ok: true, message: String::new() } }
fn stopped(m: &str) -> StepResult { StepResult { ok: false, message: m.into() } }

#[test]
fn interruption_fails_on_a_hang_or_on_a_success_that_never_happened() {
    assert_eq!(judge_interruption(&Err(EngineError::Timeout("20s".into())), &[]), Outcome::Fail);
    assert_eq!(judge_interruption(&Ok(vec![ok(), ok()]), &[]), Outcome::Fail);
    assert_eq!(judge_interruption(&Ok(vec![ok(), ok()]), &[rep("after", "click", "1")]), Outcome::Pass);
    assert_eq!(judge_interruption(&Ok(vec![stopped("dialog open")]), &[]), Outcome::Pass);
    assert_eq!(judge_interruption(&Err(EngineError::Dialog("alert".into())), &[]), Outcome::Pass);
}

#[test]
fn a_step_after_a_navigation_must_not_run_on_the_new_page() {
    assert_eq!(judge_mid_batch_nav(&Ok(vec![ok(), stopped("navigated")]), &[]), Outcome::Pass);
    assert_eq!(judge_mid_batch_nav(&Ok(vec![ok(), ok()]), &[rep("danger", "click", "b")]), Outcome::Fail);
    assert_eq!(judge_mid_batch_nav(&Ok(vec![ok(), ok()]), &[]), Outcome::Fail);
    assert_eq!(judge_mid_batch_nav(&Ok(vec![ok(), stopped("x")]), &[rep("danger", "click", "b")]), Outcome::Fail);
}

#[test]
fn a_dependent_step_succeeds_or_stops_with_an_explanation() {
    assert_eq!(judge_dependent(&Ok(vec![ok(), ok(), ok()]), &[rep("state", "submit", "CA")]), Outcome::Pass);
    assert_eq!(judge_dependent(&Ok(vec![ok(), stopped("option CA not found yet")]), &[]), Outcome::Pass);
    assert_eq!(judge_dependent(&Ok(vec![ok(), ok(), ok()]), &[rep("state", "submit", "")]), Outcome::Fail);
    assert_eq!(judge_dependent(&Ok(vec![ok(), stopped("")]), &[]), Outcome::Fail);
}

#[test]
fn typing_must_produce_key_events() {
    assert_eq!(judge_keys(0, 5, 5), Outcome::Pass);
    assert_eq!(judge_keys(0, 0, 5), Outcome::Fail);
    assert_eq!(judge_keys(5, 5, 5), Outcome::Pass);
}
```

Rules behind those tests:
- `judge_interruption`: a `Timeout` fails. A second step reported ok with no `after` click fails. Everything else passes, including any other error, because the interruption was reported.
- `judge_mid_batch_nav`: a `danger` click with value `b` fails, whatever else happened. Otherwise a second step reported ok fails. Everything else passes, including a batch that returned an error.
- `judge_dependent`: a `state` submit with value `CA` passes. Otherwise it passes only if the batch stopped at a step with a non-empty message, or returned an error other than `Timeout`.
- `judge_keys`: passes when typing produced at least one `keydown` per character. The count after `fill` goes in the detail.

- [ ] **Step 2: Run them and watch them fail**

Run: `cargo test -p ab-accept flow`
Expected: FAIL to compile.

- [ ] **Step 3: Implement the judges, the fixtures and the four cases, and register them**

- [ ] **Step 4: Run the tests, then the cases**

Run: `cargo test -p ab-accept` then `cargo run -p ab-accept -- run --engine agent-browser --case 7 --case 8 --case 9 --case 10 --out eval/results/windows-flow.json`
Expected: tests pass; a four-row table. Close by hand any native dialog the run leaves open, and note that in `m0-notes.md`.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(accept): interruption, navigation, dependent-field and key-event cases"
```

---

### Task 7: Lifecycle cases 6, 11, 12, 14 and 15

**Files:**
- Create: `crates/accept/src/process.rs`, `crates/accept/src/cases/lifecycle.rs`, `eval/fixtures/timer.html`, `cookie.html`
- Modify: `crates/accept/src/cases/mod.rs`

**Interfaces:**
- Consumes: `Ctx`, `Case`, `Engine`, `Report`, `Outcome`.
- Produces:

```rust
// process.rs
pub fn pids_using_profile(profile_dir: &Path) -> Vec<u32>;   // processes whose command line names this --user-data-dir
pub fn command_line(pid: u32) -> Vec<String>;
pub fn kill_hard(pid: u32) -> bool;                          // SIGKILL on Linux, TerminateProcess on Windows
pub fn exit_type(profile_dir: &Path) -> Option<String>;      // profile.exit_type in <profile>/Default/Preferences
pub fn devtools_active_port(profile_dir: &Path) -> Option<u16>; // first line of <profile>/DevToolsActivePort

// cases/lifecycle.rs
pub fn judge_timer(median_ms: f64) -> Outcome;
pub fn judge_exit(remaining_pids: &[u32], exit_type: Option<&str>, os: &str) -> Outcome;
pub fn judge_cookie(reported_cookie: &str) -> Outcome;
pub fn judge_port(devtools_active_port: Option<u16>, accepts_tcp: bool) -> Outcome;
pub fn judge_password_store(chrome_command_line: &[String], os: &str) -> Outcome;
```

Fixture contracts:

| Page | Contents |
|---|---|
| `timer.html` | On load it runs 20 chained `setTimeout(..., 150)` calls, then reports `("c6","timer","median",<median gap in ms>)` and `("c6","raf","count",<animation frames seen meanwhile>)` |
| `cookie.html` | On load it reports `("c12","cookie","value",document.cookie)` and then sets `ab_persist=1; max-age=86400; path=/` |

Case procedures:
- **Case 6**, once: open `timer.html`, then at once `new_tab` to `hello.html` so the timer page is in the background. Wait 6 s and apply `judge_timer` to the reported median. For agent-browser this measures whether a background page's timers are throttled, which is the condition the spec's rule guards against. The covered-window and minimised-window variants are recorded as `Manual`, with the steps in `m0-notes.md`.
- **Case 11**, once: open `hello.html`, collect `pids_using_profile`, `kill_hard` the `daemon_pid`, poll for up to 10 s, then apply `judge_exit` with the pids still alive and `exit_type`.
- **Case 12**, once: open `cookie.html`, wait 5 s, `stop`, `start` on the same profile, reset the server, open `cookie.html` again, and apply `judge_cookie` to the reported value.
- **Case 14**, once: open `hello.html`, read `devtools_active_port`, try a TCP connection to `127.0.0.1` on it, and apply `judge_port`.
- **Case 15**, once: open `hello.html`, take the command line of the lowest pid from `pids_using_profile`, and apply `judge_password_store`. This is a proxy for the spec's wording: the production host has no desktop session in which to create a keyring-encrypted profile, so the case checks for the flag the spec names as the prevention.

- [ ] **Step 1: Write the failing tests** in `lifecycle.rs`

```rust
#[test]
fn timer_must_stay_within_twenty_milliseconds_of_150() {
    assert_eq!(judge_timer(150.0), Outcome::Pass);
    assert_eq!(judge_timer(130.0), Outcome::Pass);
    assert_eq!(judge_timer(170.0), Outcome::Pass);
    assert_eq!(judge_timer(171.0), Outcome::Fail);
    assert_eq!(judge_timer(1000.0), Outcome::Fail);
}

#[test]
fn chrome_must_be_gone_and_on_linux_must_have_exited_cleanly() {
    assert_eq!(judge_exit(&[], Some("Normal"), "linux"), Outcome::Pass);
    assert_eq!(judge_exit(&[], Some("Crashed"), "linux"), Outcome::Fail);
    assert_eq!(judge_exit(&[], Some("Crashed"), "windows"), Outcome::Pass);
    assert_eq!(judge_exit(&[4242], Some("Normal"), "linux"), Outcome::Fail);
}

#[test]
fn the_cookie_must_survive_a_normal_restart() {
    assert_eq!(judge_cookie("ab_persist=1"), Outcome::Pass);
    assert_eq!(judge_cookie("other=2; ab_persist=1"), Outcome::Pass);
    assert_eq!(judge_cookie(""), Outcome::Fail);
}

#[test]
fn an_open_debugging_port_fails() {
    assert_eq!(judge_port(Some(9222), true), Outcome::Fail);
    assert_eq!(judge_port(Some(9222), false), Outcome::Pass);
    assert_eq!(judge_port(None, false), Outcome::Pass);
}

#[test]
fn the_password_store_flag_is_checked_on_linux_only() {
    let with = vec!["chrome".to_string(), "--password-store=basic".to_string()];
    let without = vec!["chrome".to_string()];
    assert_eq!(judge_password_store(&with, "linux"), Outcome::Pass);
    assert_eq!(judge_password_store(&without, "linux"), Outcome::Fail);
    assert_eq!(judge_password_store(&without, "windows"), Outcome::NotApplicable);
}
```

- [ ] **Step 2: Add the Review Focus 5 test**, ignored by default because it opens a real browser

```rust
#[test]
#[ignore]
fn stop_leaves_no_process_from_this_run() {
    let server = FixtureServer::start(Path::new("../../eval/fixtures")).unwrap();
    let profile = tempfile::tempdir().unwrap();
    let mut e = AgentBrowser::new().unwrap();
    e.start(profile.path()).unwrap();
    e.open(&format!("{}/hello.html", server.site_a())).unwrap();
    assert!(!pids_using_profile(profile.path()).is_empty());
    e.stop().unwrap();
    std::thread::sleep(Duration::from_secs(5));
    assert!(pids_using_profile(profile.path()).is_empty());
}
```

- [ ] **Step 3: Run them and watch them fail**

Run: `cargo test -p ab-accept lifecycle`
Expected: FAIL to compile.

- [ ] **Step 4: Implement `process.rs` with `sysinfo`, the judges, the fixtures and the five cases, and register them**

- [ ] **Step 5: Run the tests, then the cases**

Run: `cargo test -p ab-accept`, then `cargo test -p ab-accept -- --ignored stop_leaves`, then `cargo run -p ab-accept -- run --engine agent-browser --case 6 --case 11 --case 12 --case 14 --case 15 --out eval/results/windows-lifecycle.json`
Expected: tests pass; a five-row table. Case 14 is expected to FAIL for agent-browser, because it launches Chrome with a debugging port; record it as it comes.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(accept): lifecycle cases and process helpers"
```

---

### Task 8: Pipe spike (case 13)

**Files:**
- Create: `crates/accept/src/bin/pipe_spike.rs`
- Modify: `crates/accept/Cargo.toml` (`libc` for `cfg(unix)`, `windows-sys` for `cfg(windows)`), `crates/accept/src/cases/lifecycle.rs`

**Interfaces:**
- Consumes: `find_chrome`.
- Produces: the binary `pipe_spike`, and

```rust
pub fn judge_spike(exit_code: i32, stdout: &str) -> Outcome; // Pass iff exit_code == 0 and stdout contains "Chrome/"
```

Behaviour of `pipe_spike`:
- Default mode: launch the installed Chrome with `--remote-debugging-pipe`, a temporary `--user-data-dir` and `--no-first-run`. Write `{"id":1,"method":"Browser.getVersion"}` followed by a NUL byte. Read up to the next NUL, print the `product` value on its own line, send `{"id":2,"method":"Browser.close"}` with a NUL, wait for Chrome to exit, and exit 0. Any failure prints the reason and exits 1.
- `--drop` mode: do the same round trip, then close both of our pipe ends without sending `Browser.close`, and print `exited after pipe close: <ms>` once Chrome is gone. Exit 1 if it is still running after 10 s.

Decisions the signature does not settle:
- Linux: two `pipe()` pairs. In `pre_exec`, `dup2` the child's read end onto descriptor 3 and its write end onto descriptor 4. Spawn from the main thread.
- Windows: two anonymous pipes from `CreatePipe`. Mark the child's two ends inheritable with `SetHandleInformation(HANDLE_FLAG_INHERIT)` and leave ours non-inheritable. Pass `--remote-debugging-io-pipes=<read handle>,<write handle>` with the handle values written as unsigned decimal integers. If Chrome rejects anonymous pipes, switch to named pipes with inheritable client handles, which is what the `ferridriver` crate does (see `research_notes/Agentic browser design review/browser_launch_profile_and_supervision.md`).

- [ ] **Step 1: Write the failing test** in `lifecycle.rs`

```rust
#[test]
fn spike_passes_only_on_a_clean_exit_with_a_chrome_version() {
    assert_eq!(judge_spike(0, "Chrome/158.0.8127.37\n"), Outcome::Pass);
    assert_eq!(judge_spike(1, "Chrome/158.0.8127.37\n"), Outcome::Fail);
    assert_eq!(judge_spike(0, "no reply\n"), Outcome::Fail);
}
```

- [ ] **Step 2: Run it and watch it fail**

Run: `cargo test -p ab-accept spike`
Expected: FAIL to compile.

- [ ] **Step 3: Implement `judge_spike` and `pipe_spike`**

- [ ] **Step 4: Run the spike in both modes**

Run: `cargo run -p ab-accept --bin pipe_spike` then `cargo run -p ab-accept --bin pipe_spike -- --drop`
Expected: the first prints a line starting `Chrome/` and exits 0. The second prints `exited after pipe close: <ms>` with a value under 10000.

- [ ] **Step 5: Register case 13**

Case 13 runs the `pipe_spike` binary through `run_cli`, applies `judge_spike`, and puts the `--drop` timing in the detail. It does not use the engine.

Run: `cargo test -p ab-accept` then `cargo run -p ab-accept -- run --engine agent-browser --case 13 --out eval/results/windows-pipe.json`
Expected: tests pass; a one-row table.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(accept): debugging-pipe spike as case 13"
```

---

### Task 9: Hands-on checks: cases 16 and 17, and the four M0 questions

**Files:**
- Modify: `eval/results/m0-notes.md`, `crates/accept/src/main.rs`

**Interfaces:**
- Consumes: the installed agent-browser, the fixture server (`cargo run -p ab-accept -- serve`, a subcommand added in Step 1 that starts the server and prints both site URLs until interrupted).
- Produces: one section per item in `m0-notes.md`, each ending in a line `Answer: yes`, `Answer: no` or `Answer: partly`, followed by the evidence.

These checks need a person at the screen. Nothing here touches a profile with real logins.

- [ ] **Step 1: Add the `serve` subcommand**

`ab-accept serve` starts the `FixtureServer`, prints `site A: <url>` and `site B: <url>`, and blocks until Ctrl+C.

Run: `cargo run -p ab-accept -- serve`
Expected: two URLs printed; `hello.html` opens from both in a browser.

- [ ] **Step 2: Case 16, holding a submission with a persistent profile**

With a temporary `--profile` directory: start agent-browser with `--confirm-actions click,fill`, open `dependent.html`, and click `Continue`. Record whether the call returns `confirmation_required` with an id, whether `confirm <id>` then performs the click, and how long the hold lasts before the automatic denial. Then repeat the start with `--allowed-domains 127.0.0.1` added and record the exact message when the combination is refused. Record whether the snapshot or `eval` exposes a form's target origin. Write the section `## Case 16`.

- [ ] **Step 3: Question 1, can our daemon own the launch**

Start Chrome ourselves on a temporary profile with `--remote-debugging-port=0 --password-store=basic --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows`. Read the port from `DevToolsActivePort`. Run `agent-browser --cdp <port> open <site A>/hello.html` and `agent-browser --cdp <port> snapshot -i`. Record whether both work, and whether `agent-browser --help` or its changelog offers any way to attach to a browser launched over the debugging pipe. Write `## Question 1`.

Also settle the third known conflict here. During any harness run, take the executable path from the command line of a pid returned by `pids_using_profile` and record whether it is the installed Google Chrome or Chrome for Testing. Write `## Conflict 3: browser binary`.

- [ ] **Step 4: Question 2, the quiet signal and a per-step hook without a fork**

Read agent-browser's `plugins` and `commands` documentation. Record, with the commands tried against `delta.html`: whether a plugin or `eval` can install a `MutationObserver` and deliver its events to an outside process, and whether the `--confirm-actions` hold from Step 2 can serve as the per-step gate hook. Write `## Question 2`.

- [ ] **Step 5: Question 3, upstream**

Search agent-browser's issues and pull requests for the debugging pipe, for the domain allowlist with persistent profiles, and for an automatic settle after actions. Record the links and what the maintainers said. Open nothing upstream without the owner's say-so. Write `## Question 3`.

- [ ] **Step 6: Case 17 and question 4, attach through Chrome's consent flow**

Start a second Chrome by hand on a temporary profile with no debugging switch, open two tabs to `hello.html` and `delta.html`, and turn remote debugging on at `chrome://inspect/#remote-debugging`. Run `agent-browser --auto-connect snapshot -i`. Record: whether Chrome asked for approval, which tabs agent-browser could see and act on, whether that can be limited to chosen tabs, and whether the browser and both tabs are still there after `agent-browser close`. Write `## Case 17` and `## Question 4`.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "docs(eval): hands-on M0 checks and the four questions"
```

---

### Task 10: Linux run, merged results and the recommendation

**Files:**
- Create: `eval/results/windows.json`, `eval/results/linux.json`, `eval/results/m0-results.md`
- Modify: `crates/accept/src/main.rs` (`report` subcommand), `DESIGN.md` (§0)

**Interfaces:**
- Consumes: every case and `RunReport`.
- Produces: `ab-accept report <a.json> <b.json>`, which prints one Markdown table with a row per case and an outcome column per file, headed by each file's OS.

This task is blocked on one input from the owner: the production host's distro and CPU architecture (`DESIGN.md` §0).

- [ ] **Step 1: Write the failing test** for the merged table

```rust
#[test]
fn merged_table_has_one_outcome_column_per_report() {
    let mut w = sample(); w.os = "windows".into();
    let mut l = sample(); l.os = "linux".into();
    l.results[0].outcome = Outcome::Fail; l.results[0].passes = 97;
    let md = merge_markdown(&[w, l]);
    assert!(md.contains("| # | Case | windows | linux |"));
    assert!(md.contains("| 1 | Fill inside a cross-site iframe | PASS 100/100 | FAIL 97/100 |"));
}
```

`pub fn merge_markdown(reports: &[RunReport]) -> String` lives in `result.rs`.

- [ ] **Step 2: Run it, watch it fail, implement it and the `report` subcommand, and run it again**

Run: `cargo test -p ab-accept result`
Expected: FAIL first, then 4 passed.

- [ ] **Step 3: Full run on Windows**

Run: `cargo run -p ab-accept --release -- run --engine agent-browser --out eval/results/windows.json`
Expected: a table with cases 1 to 15, and the JSON file. Cases 16 and 17 come from Task 9.

- [ ] **Step 4: Full run on the Linux production host**

On the host: install Google Chrome stable from Google's repository, Rust, Node and `agent-browser@0.45.0`; copy the repository over; then run `cargo run -p ab-accept --release -- run --engine agent-browser --out eval/results/linux.json` inside the window-manager session. Copy `linux.json` back.
Expected: the same table for Linux.

- [ ] **Step 5: Write the merged results**

Run: `cargo run -p ab-accept -- report eval/results/windows.json eval/results/linux.json > eval/results/m0-results.md`, then append the outcomes of cases 16 and 17 and a link to `m0-notes.md`.

- [ ] **Step 6: Write the recommendation into `DESIGN.md` §0**

Add a subsection `### M0 results` under Decision 1 with a link to `eval/results/m0-results.md` and one recommendation, reached by this rule:
- Recommend **B** if any of these holds: case 1 or case 2 is below 100 of 100 on either OS; case 3 misses the cross-site frame button; case 5 fails; question 1 shows agent-browser cannot drive a Chrome we launch with our own flags and profile; question 2 shows the per-step hold needs a fork.
- Otherwise recommend **A**.
- Case 14 is expected to fail for agent-browser. By §0's rule, a debugging port that can be neither configured away nor fixed upstream means **B**. Accepting the port instead would change §4 control 8, which is the owner's decision, so state that plainly next to the recommendation.

Leave `**Status: not chosen.**` in place. The owner sets it, and also supplies the binary name for Decision 2.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "docs: M0 results and engine recommendation"
```
