# PRD: DALANG

Nov 18, 2026 · @Fauzan · Updated through v0.15.1, Nov 30, 2026

## Summary

Dalang is a local terminal and browser workbench for Claude Code, Codex CLI, and Antigravity CLI. Every project opens into a chat. Auto chooses between answering, discussing, planning, and starting work; Ask answers repository questions, Quick runs one reviewed task, and Full coordinates larger changes through a brief and task plan. [Current user guide](USAGE.md)

All four modes save their conversation per project. Quick and Full run tasks in isolated Git worktrees with verification, automated review, and explicit merge approval. The dispatcher uses routing rules to select providers and models by role and task complexity.

Dalang runs on the user's machine and uses the official CLI logins. The name comes from the original workflow: **Discuss · Agree · List · Assign · Navigate · Guard**.

## Background and problem

Linux and WSL 2 use bubblewrap, macOS uses sandbox-exec, and native Windows can use Codex's MXC launcher after passing confinement checks on the host. When confinement is unavailable, execution requires explicit consent. Windows verification and integration commands use `cmd.exe`. Instruction pointers replace symlinks on Windows when symlink privileges are unavailable. [Platform setup](INSTALL.md)

Developers who have several coding-agent subscriptions currently run them by hand, one after another. Planning happens in one tool, coding in another, then testing and review in a third, all in the same workspace.

This manual flow causes four problems:

- **Manual handoffs.** The plan and context have to be moved from one tool to the next by hand.
- **Serial and needs babysitting.** The developer watches every stage and can only start the next one after the previous one finishes.
- **Uneven quota use.** One subscription can hit its limit while another sits idle.
- **No trail.** Decisions, plans, and review results are scattered across each tool's chat history.

Similar tools already exist: Agentty, ordewell, Orchestrator.inc, and Vibe Kanban. None of them combines a local web UI, an interview phase before planning, per-agent subscription and model settings, and Antigravity CLI support in one product.

## Goals, non-goals, and metrics

**v1 goals**

1. One goal in the chat produces a running application. A human is involved only at two gates: brief approval and merge approval.
2. Each agent role can be configured with a provider (subscription) and a model.
3. All artifacts are stored and traceable: brief, plan, tasks, logs, and reviews.
4. Quota usage is spread across subscriptions, with automatic fallback when a provider hits its limit.

**v1 non-goals**

- Not a SaaS, not multi-user, does not run in the cloud.
- Does not call model APIs directly and does not reuse the CLIs' OAuth tokens. It only runs the official CLI binaries.
- Not an IDE or code editor.
- Does not deploy to production.

**Success metrics** (proposed targets, recalibrated after the first 10 projects)

| Metric | v1 target |
| --- | --- |
| Tasks that pass review within at most 2 rounds with no manual intervention | ≥ 70% |
| Time from first goal to approved plan | ≤ 15 minutes |
| Runs that fail because of an orchestrator error (not an agent error) | < 5% |
| Tasks that fail from quota limits even though a backup provider exists | 0 |

## Users and main scenarios

**Primary user:** a solo builder or senior developer with two to three coding-agent subscriptions who builds their own products. **Secondary user:** a tech lead on a small team who uses agents for prototyping and feature work.

| Scenario | User input | Expected result |
| --- | --- | --- |
| New application from scratch | A general goal, e.g. "barcode-based attendance app with WhatsApp notifications" | A new repo with a running application, tests, and a README |
| New feature in an existing repo | Repo path + feature description | A branch with the feature that passes both existing and new tests |
| Targeted bugfix or refactor | Bug description or refactor target | A small, reviewed change with a regression test |
| Resuming a project after a break | Opening an old project in DALANG | State, plan, and remaining tasks are restored, then work continues |

## Product flow: D-A-L-A-N-G

In Full, the current UI labels are **Discuss**, **Brief**, **Plan**, **Work**, and **Review & merge**. The user approves the brief and plan, starts work, and decides which tasks to merge. Quick starts from a single task plan and uses the same execution and merge safeguards. Ask is read-only for project files and creates no tasks. The table below records the original workflow requirements and their priorities.

## Functional requirements

P0 = required in v1, P1 = should be in v1, P2 = after v1.

| ID | Module | Requirement | Priority |
| --- | --- | --- | --- |
| F-01 | Project | Create a new project (empty folder + `git init`) or open an existing repo | P0 |
| F-02 | Project | Store `PROJECT.md` (stack, conventions, folder structure) and symlink it to `CLAUDE.md` and `AGENTS.md` | P0 |
| F-03 | Discuss | Chat with the Lead agent, with the CLI session staying connected across turns (resume session id) | P0 |
| F-04 | Discuss | The Lead sends structured questions, and the UI shows them as cards with choice options and free-text input | P0 |
| F-05 | Discuss | The user can press "enough, write the brief" at any time to end the Q&A session | P1 |
| F-06 | Agree | The Lead writes a brief: scope, features, stack, constraints, and out-of-scope items. The brief is shown as an editable document. | P0 |
| F-07 | Agree | Revise button (with a note for the Lead) and Approve button. An approved brief is locked and given a version number. | P0 |
| F-08 | List | The Lead splits the brief into milestones and tasks. Each task contains a goal, allowed files, reference files, acceptance criteria, a verify command, a role, and a complexity. | P0 |
| F-09 | List | Tasks marked `needs_split` are automatically re-split by the Lead, up to 2 levels | P1 |
| F-10 | List | Kanban board: edit, delete, add, reorder, change dependencies, and change the agent profile per task before approval | P0 |
| F-11 | Assign | The dispatcher picks up approved tasks whose dependencies are all done, and chooses a profile via routing rules | P0 |
| F-12 | Assign | Limit on the number of parallel runs per provider | P0 |
| F-13 | Assign | Fall back to another CLI, model, and effort (or a second account) when a provider hits a limit, errors, or times out; the fallback keeps the profile's role instructions | P1 |
| F-14 | Navigate | Run the CLI headless, with logs streamed live to the task card | P0 |
| F-15 | Navigate | Git checkpoint commits before and after every run, so rollback is one click | P0 |
| F-16 | Navigate | One git worktree per task for tasks whose files do not overlap | P1 |
| F-17 | Navigate | Stop, retry, and resume buttons for every run | P0 |
| F-18 | Guard | The reviewer runs the verify command and writes `review.json`. On failure, findings are sent back to the coder (at most 2 rounds). | P0 |
| F-19 | Guard | Per-task diff view with a review summary, and approve-merge or reject buttons | P0 |
| F-20 | Guard | Post-merge integration step: run the whole test suite on the main branch | P1 |
| F-21 | Settings | CRUD for agent profiles: provider, model, effort, role prompt, permission mode, timeout | P0 |
| F-22 | Settings | Provider status page with CLI installation, version, and login status. From v0.7.2 it also runs the official CLI updaters. | P0 |
| F-23 | History | Archive of all runs: prompt, output, duration, profile used, and result | P0 |
| F-24 | History | Usage statistics per provider (number of runs, duration, limit events) | P1 |
| F-25 | Notifications | Browser notification when a human gate is waiting for a decision or when the pipeline fails | P2 |

## Agent profiles, providers, and routing

**Provider** (which subscription/CLI is used) and **model** are two separate settings. One provider can offer several models. For example, Antigravity also offers non-Gemini models through its model flag, so it can serve as a cross-subscription backup.

**Agent profile fields**

| Field | Example | Notes |
| --- | --- | --- |
| `name` | `executor-light` | Unique profile name |
| `provider` | `codex` | One of `claude-code`, `codex`, `antigravity` |
| `model` | free text + suggestions | Not hardcoded, because the model list changes and depends on subscription tier |
| `effort` | `low` / `medium` / `high` | Translated to each CLI's flag where supported |
| `role_prompt` | file `prompts/coder.md` | Role instructions appended to every task brief |
| `permission_mode` | `workspace-write` | Permission limit: may only write inside the workspace |
| `timeout` / `idle_timeout` | 30 minutes / 3 minutes | The process is killed if it exceeds the limit |
| `max_parallel` | 2 | Limit on concurrent runs for this profile |

**Example routing rules** (the first matching rule wins)

```yaml
routing:
  - { role: lead,                        profile: lead }
  - { role: engineer, complexity: low,   profile: executor-light, fallback: executor-heavy }
  - { role: engineer, complexity: high,  profile: executor-heavy, fallback: lead }
  - { role: qa,                          profile: reviewer,    fallback: planner }
```

**Adapter per provider** (exact flags are verified against `--help` at implementation time)

| Provider | Headless command | Model selection | Notes |
| --- | --- | --- | --- |
| Claude Code | `claude -p --output-format stream-json` | `--model` | The Lead conversation continues via `--resume <session_id>` |
| Codex | `codex exec --json` | `-m`, `-c model_reasoning_effort=…` | Permissions via `--sandbox workspace-write` or `--full-auto` |
| Antigravity | `agy --output-format stream-json --mode accept-edits -p='<prompt>'` | `--model` | Works normally without a PTY (tested on v1.5.10). The prompt must be attached to the flag (`-p='...'`), because `-p` takes the next argument as the prompt. **Does not restrict writes outside the workspace**, so it must be wrapped in a sandbox (see CLI validation results). |

**Resume, session ID, and structured output** (tested)

| Provider | Session ID taken from | Resume | Schema-conforming output |
| --- | --- | --- | --- |
| Claude Code | `session_id` on every event | `--resume <id>` | `--json-schema '<json>'` → `structured_output` |
| Codex | `thread_id` in the `thread.started` event | `codex exec resume <id> --json` | `--output-schema file.json -o out.json` |
| Antigravity | `conversation_id` in the `result` event | `--conversation <id>` | `--json-schema file.json` → `result.structured_output` |

DALANG does not pass these schema flags. They constrain the final chat message, not the file the agent writes, and real contracts break them: Claude rejects Zod's draft 2020-12 `$schema`, and Codex's strict mode requires every property to be listed as required, which fails any optional or defaulted field. The contract is enforced by Zod on the written file, with up to two retries.

Every adapter must close stdin (`/dev/null`). Without that, Codex waits for input and hangs. Parsers ignore unknown events.

Design rule: use the strongest model for the Lead and the reviewer, and a lighter model for small coding tasks. The reviewer should preferably use a different provider from the coder on the same task (cross-model review).

## Agent output contract

All orchestrator decisions come from JSON files the agent writes to `.dalang/`, not from free text on stdout. Each file is validated with a Zod schema. If it is invalid, the agent is asked to redo it up to 2 times, with the validation error message included.

| Type | Written by | File | Main content |
| --- | --- | --- | --- |
| `questions` | Lead | `.dalang/discuss/round-N.json` | List of questions, answer options, and the reason for each question |
| `brief` | Lead | `.dalang/brief.v{n}.json` | Summary, features, stack, constraints, out of scope, assumptions |
| `plan` | Lead | `.dalang/plan.json` | Milestones and the task list (schema below) |
| `task_result` | Coder | `.dalang/tasks/{id}/result.json` | Status, changed files, notes, blockers |
| `review` | Reviewer | `.dalang/tasks/{id}/review.json` | `pass`/`fail`, verify command result, findings by severity |

**Task schema** (part of `plan`)

```json
{
  "id": "T-007",
  "title": "POST /attendance/scan endpoint",
  "milestone": "M2",
  "role": "engineer",
  "complexity": "low",
  "depends_on": ["T-003", "T-005"],
  "goal": "Record attendance from a barcode scan result",
  "files_allowed": ["src/attendance/**"],
  "files_reference": ["src/db/schema.ts", "PROJECT.md"],
  "acceptance_criteria": [
    "A valid barcode returns 201 and creates one attendance row",
    "A duplicate scan on the same day returns 409"
  ],
  "verify": "pnpm test src/attendance",
  "needs_split": false
}
```

**Review schema**

```json
{
  "task_id": "T-007",
  "status": "fail",
  "verify_exit_code": 1,
  "findings": [
    { "severity": "critical", "file": "src/attendance/scan.ts", "note": "Duplicate scan is not checked" }
  ]
}
```

## Non-functional requirements and security

| Area | Requirement |
| --- | --- |
| Network access | Standard installs bind to `127.0.0.1`. Docker publishes on host loopback. The server checks `Host` and `Origin` for loopback names to prevent DNS rebinding. |
| Credentials | Provider authentication stays with the official CLIs. Optional DALANG login stores a salted app-password hash and uses process-local browser sessions. |
| Isolation | On Linux `bwrap` provides a project workspace, a read-only filesystem outside its writable mounts, and a separate `/tmp`. macOS uses `sandbox-exec`. The Docker setup preserves the per-project bubblewrap sandbox. |
| Reliability | Pipeline state is saved to SQLite on every step transition. After a crash or restart, the pipeline resumes from the last completed step. |
| Timeouts | Each run has a total timeout and an idle timeout. A stuck process is killed and the task is marked failed with the reason. |
| Observability | The stdout/stderr of every run is saved to `.dalang/logs/` and can be replayed in the UI. |
| Responsiveness | Logs appear in the UI less than 1 second after the CLI writes them. |
| Platform | Linux and macOS (P0), Windows via ConPTY (P1). |
| Compliance | Only runs official CLI binaries. Does not extract OAuth tokens and does not call provider backends directly. |
| Installation | `npx dalang-cli` opens the terminal team room (since v0.12); `npx dalang-cli web` starts the server and opens the browser. `docker compose up --build -d` starts a local container from the source checkout. |

## Architecture and technology stack

**Decision: one global DALANG instance for many projects**, not one instance per project. Subscription quota is shared across projects, so the per-provider parallel limit (F-12), limit fallback (F-13), and statistics (F-24) must see all projects at once. CLI login is also per user, not per project.

| Location | Contents |
| --- | --- |
| `~/.dalang/` (global) | SQLite: project index, sessions, agent profiles, routing, `provider_event`, statistics |
| `<repo>/.dalang/` (per project) | Brief, plan, tasks, logs, reviews, kept on disk and ignored by git since v0.14.12 (B31; before that, task results and reviews were committed into the user's branch). The project stays portable and can be opened without DALANG |

One server process serves all projects. Each run is wrapped in a sandbox bound to its own project folder. Per-project routing or profile overrides are stored in `<repo>/.dalang/config` and win over global settings.

The browser talks only to the local server. The server runs the official CLIs, and the CLIs are what write to the workspace. The stack choice follows the tool's core needs: subprocesses, streaming, and JSON validation.

| Layer | Choice (latest stable, 18 Nov 2026) | Reason |
| --- | --- | --- |
| Language | TypeScript 7.0 end to end | Task and agent output schemas are written once and shared by the UI and the server |
| Runtime | Node.js 26 LTS ("Lithium", 26.13) | Active LTS since 28 Oct 2026, supported until Apr 2029. Node 22 is already in maintenance (ends Apr 2027). Mature subprocess and streaming support. `node-pty` (1.1) is optional only (live terminal view), because all three CLIs run without a TTY |
| Server | Fastify 5.12 + @fastify/websocket 11 | Lightweight, suits long-running processes and log streaming |
| Frontend | React 19.3 + Vite 8.3 + shadcn/ui (Base UI primitives, Tailwind 4.3) + TanStack Query 5.108 | Chat, kanban, and dialogs are quick to assemble. The shadcn components are copied into `packages/web/src/components/ui` and restyled to `docs/DESIGN.md` (its palette, 4/6/8px radii, 44px targets, no blur or entrance animation); no icon library or web font is added. Vite 8 needs Node 20.19+ or 22.12+ |
| Database | SQLite via better-sqlite3 13 + Drizzle ORM 0.45 | A single file, no database server. Drizzle 1.0 is at release candidate (rc.5); stay on 0.45 until 1.0 is stable. Node's built-in `node:sqlite` works on 26 but has no stable Drizzle driver yet |
| Validation | Zod 4.6 | Agent output is validated before it is used for decisions |
| Queue | p-queue 10 (in-process) | Per-provider parallel limits without needing Redis |
| Git | simple-git 4.1 + `git worktree` | Checkpoint commits and per-task isolation |
| Distribution | pnpm 12 monorepo, released to npm | `npx dalang-cli` opens the terminal team room; `npx dalang-cli web` starts the server and opens the browser |

Versions are the latest stable releases found on the npm registry and nodejs.org on 18 Nov 2026. The lockfile pins them at implementation time.

Verified on Node 26.13.1 (Linux x64, clean install): better-sqlite3 13.2 (in-memory insert and select), node-pty 1.1 (spawned a process and read its output), Fastify 5.12 with @fastify/websocket 11 (served a request on `127.0.0.1`), and Zod 4.6 (validated a schema). Drizzle 1.0 rc.5 with the built-in `node:sqlite` driver also worked (insert and select). The front end also built: Vite 8.3 + React 19.3 + `@vitejs/plugin-react` 6.3 + TypeScript 7.0 + Tailwind 4.3 + TanStack Query 5.108 + a shadcn/ui button (`shadcn init` 4.23), with `tsc --noEmit` and `vite build` passing. TypeScript 7 removed `baseUrl` (use `paths` with `./` prefixes) and needs `"vite/client"` in `types` for CSS imports. `npm audit` reports a high-severity picomatch ReDoS reached through the shadcn CLI's dev dependencies; it does not ship in the built bundle. The built UI was also opened in a browser (Playwright, `vite preview`): React mounted, TanStack Query resolved its query, and the shadcn button rendered with Tailwind styling; the only console error was a missing `favicon.ico` in the test page. Not verified: macOS and Windows builds.

Two findings that affect installation:

- npm now blocks dependency install scripts until they are approved (`npm install-scripts approve`). better-sqlite3 and node-pty both declare install scripts, so `npx dalang-cli` must either ship an `allowScripts` approval or avoid native modules. better-sqlite3 13 bundles prebuilt binaries for Linux, macOS, and Windows, so no compiler should be needed once approved. `node-pty` stays optional.
- Open decision: Drizzle 0.45 (stable) with better-sqlite3 needs that native module, while Drizzle 1.0 (rc.5, not stable yet) works with the built-in `node:sqlite` and removes the native dependency. The PRD picks stable now and revisits when Drizzle 1.0 is released.

## CLI validation results (Nov 18, 2026)

Tested on Linux with Claude Code (logged in), Codex 0.169.0, and agy 1.5.10, all headless without a TTY.

| Test | Claude | Codex | agy |
| --- | --- | --- | --- |
| Headless with JSON return | ✅ | ✅ | ✅ (±3–17 s/turn) |
| Write files to `.dalang/` | ✅ | ✅ | ✅ |
| Resume across turns | ✅ | ✅ | ✅ |
| Output conforming to a JSON schema (simple all-required schema; not used by DALANG) | ✅ | ✅ | ✅ |
| Refuses writes outside the project folder | ✅ | ✅ (but `/tmp` is writable) | ❌ |
| Refuses outside writes when wrapped in `bwrap` (run through the DALANG adapters) | ✅ | ✅ | ✅ |
| Usage/limits readable before a run | ✅ `claude -p "/usage"` (text: 5-hour session and weekly % + reset time) | ✅ JSON-RPC `account/rateLimits/read` to `codex app-server` over stdio (`usedPercent`, `windowDurationMins`, `resetsAt`, `rateLimitReachedType`, `planType`) | ✅ `agy -p="/usage"` (text table: remaining 5-hour and weekly % per model group + reset time) |
| Usage/limits readable during a run | ✅ `rate_limit_event` in the stream | ⚠️ only in the session file `~/.codex/sessions/**/*.jsonl` | ❌ not in the stream |

Implementation notes:

- Tested `bwrap` command: `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --bind $PROJECT $PROJECT --bind $HOME/.gemini $HOME/.gemini --chdir $PROJECT <cli> ...`. Writes outside are denied, writes inside the project still work. Reading other files stays open (only the credential files and folders listed under Decisions are masked), and so does the network; closing those needs an explicit list of read-only binds and a filtering proxy, which is not done in v0.1.
- Claude: `--bare` is not used because it skips the keychain login. Use `--setting-sources project --strict-mcp-config --disable-slash-commands` (context cache drops from about 121k to about 28k tokens).
- The agy user settings (`~/.gemini/antigravity-cli/settings.json`) contain `allowNonWorkspaceAccess: true`; overriding it via `--settings` did not change the behavior.
- The agy model list comes from `agy models`, and the Codex list from `codex debug models` (JSON, `visibility: list`). Claude's list comes from an `initialize` control request over `--input-format stream-json` (the same list as its `/model` picker, no API call; updated 19 Nov 2026, earlier versions used the aliases `sonnet`, `opus`, and `haiku`).
- Codex's own sandbox cannot start inside `bwrap` ("No permissions to create a new namespace"), so a Codex run inside `bwrap` silently fails to write files. The adapter therefore sets `sandbox_mode="danger-full-access"` when `bwrap` is the boundary and `workspace-write` otherwise. `codex exec resume` has no `--sandbox` flag, so the mode is passed with `-c` on both paths.
- The spawn environment keeps the user's `PATH` first so CLI shebangs (`env node`) resolve to the installed Node. `bwrap` runs with `--die-with-parent`, `--new-session`, `--unshare-pid`, and `--unshare-ipc`, hides `/run/user` and `/run/docker.sock`, and keeps the network open for the CLIs. For opted-in Antigravity runs, DALANG mounts a proxy socket that exposes only the Secret Service. [Antigravity keyring](SANDBOX.md#antigravity-keyring-exposure-opt-in)
- Not yet tested: behavior when a limit is actually hit (error message and exit code in all three CLIs), agy interactive questions (`ask_question`) in headless mode, prompt-injection attacks on the restrictive prompt, and macOS (no `bwrap`, so agent writes are not confined there).

## Data model

SQLite stores state and indexes, while the full content of artifacts (brief, plan, logs, review) stays as files in `.dalang/` on disk; since v0.14.12 DALANG does not commit them.

| Entity | Main fields | Relations |
| --- | --- | --- |
| `project` | id, name, path, main branch, created | has many `session`, `task` |
| `session` | id, project\_id, mode (ask/quick/full, v0.7), work\_state (idle/working, v0.7), title (v0.7), phase (discuss/agree/list/run), cli\_session\_id | has many `message`; one `working` per project (v0.7) |
| `message` | id, session\_id, role, type, content, time | has many `message_images` (v0.7.2) |
| `message_images` | id, message\_id, MIME type, image bytes | Deletion cascades from its message |
| `brief` | id, project\_id, session\_id (v0.7), version, status (draft/approved), file path | one approved `brief` → one `plan` |
| `plan` | id, brief\_id, version, file path | has many `task` |
| `task` | id, plan\_id, title, role, complexity, status, profile\_override, review\_rounds | `task_dependency`, many `run` |
| `task_dependency` | task\_id, depends\_on\_id | none |
| `run` | id, task\_id, profile\_id, provider, model, started, finished, exit\_code, failure\_reason, commit\_before, commit\_after, log path | one `review` (for coder runs) |
| `review` | id, run\_id, status, file path | none |
| `agent_profile` | id, name, provider, model, effort, role\_prompt, permission\_mode, timeout, max\_parallel, fallback\_profile\_id | used by `routing_rule` and `run` |
| `routing_rule` | id, order, role, complexity, profile\_id, fallback\_profile\_id | none |
| `provider_event` | id, provider, type (rate\_limit/error/login\_expired), time | for statistics and fallback |

## Phased release plan

Each phase must be useful on its own before the next one starts.

| Phase | Scope | Done when | Status |
| --- | --- | --- | --- |
| v0.1 Rembuk | Project, Lead chat (Discuss), brief (Agree), plan generation and kanban (List), provider status page. No execution yet. | One goal yields a valid brief and plan that pass the schema, for 3 sample projects | Met on 18 Nov 2026 (3 of 3 projects, real models) |
| v0.2 Jalan | Sequential execution, one task at a time, adapters for all three CLIs, live logs, checkpoint commits, stop/retry | A small CRUD application is finished end to end without opening a CLI manually | Met on 18 Nov 2026 (Notes API, 6 tasks, real models) |
| v0.3 Kawal | Reviewer and fix loop, diff view, approve merge, integration tests, agent profiles and routing in the UI | ≥ 70% of tasks pass review within at most 2 rounds across 5 test projects | Met on 19 Nov 2026 (5 real-model projects, 15 of 15 tasks passed review, 13 on round 1 and 2 on round 2) |
| v0.4 Paralel | Worktree per task, dependency graph, per-provider parallel limits, quota fallback, usage statistics | Two independent tasks run at the same time without conflict; a quota limit automatically reroutes to a backup profile | Parallel half met on 19 Nov 2026 (one real-model run, 2 independent tasks ran at the same time and merged cleanly); quota reroute verified with scripted tests only |
| v0.5 | Polish and distribution: npm package with `npx dalang-cli` and `dalang doctor`, several accounts per provider, token and cost statistics, replay tests, macOS sandbox, push and pull request after merge, documentation | `npx dalang-cli` starts on a clean Linux and macOS machine, and replay scenarios cover quota reroute, review fix round, and parallel merge | Released on 19 Nov 2026 as `dalang-cli@0.5.0` on npm (Linux verified: replay scenarios, headless Chromium browser E2E, `dalang doctor`, `pnpm pack` bundle; macOS `sandbox-exec` unit-tested for parity, clean macOS host install not yet run) |
| v0.6 | UI revamp: first-run wizard, five-step guided project flow, wayang stage with activity feed during work, Config page with sidebar tabs, theme toggle, Indonesian and English (UI and agent output), redrawn gunungan logo, new-version notice | A new user reaches the Discuss step of a first project through the wizard without reading docs, and no action of the v0.5 UI is lost | Released on 19 Nov 2026 as `dalang-cli@0.6.0` on npm. Verified on Linux with unit tests, server API tests, CLI doctor tests, and headless Chromium CDP E2E for fresh-install wizard, upgrade path, 6 Config tabs, Statistics, Work stage pause/visibility, ID/EN i18n with a no-English-leak scan of every step and Config tab, light/dark theme, update notice, and 390px mobile drawer) |
| v0.7 | Ask, Quick, and Full in a shared chat, saved sessions, one working session per project, and a provider limits bar | Read-only Q&A, a one-task fix from request to merge in one chat, and a five-step Full flow | Linux verification covers typecheck, build, database upgrades, CLI diagnostics, and all three modes in Chromium with replayed agents. [GitHub release](https://github.com/azmifauzan/dalang/releases/tag/v0.7.0) · [npm package](https://www.npmjs.com/package/dalang-cli/v/0.7.0) |
| v0.7.2 | Chat image attachments, optional local login, Docker Compose, and provider CLI updates | Upload and reopen a chat image, protect app APIs and live connections when login is enabled, and launch the Docker image with all three updaters available | Implemented and covered by API, Chromium replay, and Linux Docker checks |
| v0.7.3 | Native Windows execution, instruction pointers, platform shell commands, and review artifact scope | Install the tarball and complete a live Quick plan, code, verify, read-only review, merge, and integration on Windows; retain Linux regression coverage | Verified on Windows with Codex and Edge; 104 applicable Windows tests and 107 Linux tests passed. GitHub release and tarball distribution; npm publication is separate. |
| v0.8 | Agent delegation: a running agent splits its own task into subtasks on other profiles through a DALANG MCP server | One task is split by its agent into at least two subtasks on two providers, and all of them pass review and merge | Implemented. Verified on 23 Nov 2026 with replay providers in the core delegation tests and over real HTTP in the loopback `/mcp` server test; a run on live provider CLIs is not yet done |
| v0.9 | Workspace projects: one project for a root folder whose top-level folders are their own git repositories, with worktrees, review, merge, and rollback per repo | A Quick task in a workspace edits a nested repo, passes review, and merges into that repo's branch | Implemented. Verified on 23 Nov 2026 with a schema v12 to v13 upgrade test, core nested-repo lifecycle, merge, push, rollback, and delegation tests, and a Chromium replay E2E Quick task touching a nested repo; a live Quick task on the `sei-office` workspace (copy of app data, Claude coder, Antigravity review) changed `frontend/` and `scheduling-service/`, merged one commit into each repo's checked-out branch, left `backend/` untouched, and was then reverted. that run also found Antigravity coder runs failing on `agy` 1.5.15, fixed in 0.9.1 |
| v0.10 | Session protocols (Claude Code stream-json sessions, `codex app-server`, ACP), steering a running task, context handoff on fallback, native Windows confinement | A fallback mid-task continues from the handoff instead of starting over, on all three providers | Released in 0.10.0. Linux regression and live provider checks passed. Native Windows verification pending. |
| v0.11 | Scheduled and webhook-triggered runs, outside agents over MCP | A scheduled run and a run started from a terminal agent both finish without opening the UI | Released in 0.11.0. Schema v14 adds `automations`, `automation_runs`, and `mcp_tokens`. Verified on 24 Nov 2026 with core cron, webhook, and MCP tests, a real-HTTP server test, a v13 to v14 upgrade test, and the Chromium Config check. A live check on a copy of the app data ran a real Claude Code client against `/mcp`: the read-only token saw 7 tools and only its project, and the full-access token's `start_task` finished, passed review, and auto-merged. A live every-minute schedule and a signed webhook each completed and merged; an unsigned webhook got 401. Codex accepted the generated config but was not run against `/mcp`. 0.11.1 adds signed timestamps and replay refusal for webhooks, and passes the webhook body to the coder only through `{{payload}}`, fenced as data. |
| v0.12.0 | Terminal team room (`dalang`), `dalang web` rename, role reports & schema v15, `@<profile>` mention routing | In a TTY, `dalang` runs a Quick task from plan to merge with no browser; `dalang web` behaves like v0.11; routing tests cover Lead, idle Ask, and running coder steering | Released in v0.12.0. Schema v15 adds `author_profile_id` and `kind` on `messages`. Verified on Linux (Node 26, Ink 8, React 19.3) with v14 to v15 upgrade tests, core mention-routing and report tests, CLI routing and compatibility tests, and an Ink E2E Quick task from plan to merge with `/diff`, `/web`, and y/n gates. On 24 Nov 2026 a live run in a real pseudo-terminal, on a copy of the app data upgraded from v13 to v15, ran a Quick task from the Lead's plan (Claude) through the coder and review (Antigravity) to merge with no browser, and `@reviewer` answered in Ask mode. A second live run with empty app data and the real provider CLIs went through the first-run wizard to a first project, `/model` listed the Claude and Codex models, `/config` opened, the mouse wheel scrolled a long session, and the layout held at 80 by 24 and 110 by 38. macOS Terminal, WSL 2, and Windows Terminal rendering checks remain open. |
| v0.14.0 | General tasks: Executor and Checker names, neutral prompts, optional verify, answer tasks, schema v16 | A non-code goal runs from plan to an accepted answer and a merged file without verify commands; a code Quick task behaves as in v0.13 | Released in v0.14.0. Schema v16 adds `output_kind` on tasks and automations and makes verify nullable. Two live terminal-room runs on 25 Nov 2026 (Claude Lead and reviewer, Antigravity executor) on a copy of real v15 app data. See [v0.14](#v014-general-tasks-released-in-v0140). |
| v0.14.1 | Security fix for the `/tmp` git mount in the Linux sandbox | A forged `.git` link no longer mounts a host `/tmp` path | Released in v0.14.1. A git directory is mounted back only when git's worktree back-link matches; a regression test fails on 0.14.0. |
| v0.14.2 | Second security fix for the `/tmp` git mount | A worktree admin folder planted inside the workspace no longer mounts another `/tmp` repository | Released in v0.14.2. The admin folder must be git's own `<repository>/worktrees/<name>` outside the workspace; a regression test fails on 0.14.1. |
| v0.14.4 | Dependencies installed in task worktrees, provider CLI recording | A JavaScript project's verify command finds its tools in a fresh task worktree without the agent installing anything | Released in v0.14.4 (the `v0.14.3` tag was not released). |
| v0.14.5 | Closing note when a run stops, terminal room layout fixes, schema v17 | A run that finishes, or stops because failed tasks block the rest of the plan, ends with one note that names what is done, what failed, and what to do next | Released in v0.14.5. Also ships two v0.15 tasks that DALANG merged while running v0.15 itself: R8 (progress separated from the streamed JSON answer) and the schema v17 part of R7. |
| v0.14.6 | Clearer approval prompts | A merge or Auto replace question says what it needs, why the task is ready, and what y and n each do | Released in v0.14.6. Also ships `replay-matching`, a v0.15 task DALANG merged while running v0.15. |
| v0.14.7 | Plans wait for approval, merge conflicts and scope requests go back to the task, restarts continue work | A phase asked for in one Auto message shows its plan and executors before anything runs, and a conflict, a missing file, or a restart no longer stops the run | Released in v0.14.7. Closes B2, B9, B10, B13 (R3, R9, R10) before the v0.15 run continues; the v0.15 section names the T3 Code design to follow for each remaining item. |
| v0.14.8 | Security fixes for the 0.14.7 merge conflict and scope request paths | A tampered task worktree runs no git outside the sandbox, and a scope request can add only the literal files it names | Released in v0.14.8. Use it instead of v0.14.7. |
| v0.14.9 | Continue work that stopped short, up to 6 review rounds, seeded profiles named after their role (schema v18), test suite passes inside the sandbox | A task stopped after its last review continues on its branch with all findings and reaches the merge gate, and the final v0.15 verify command passes inside the DALANG sandbox | Released in v0.14.9. Closes B19 apart from the Retry and reject warnings, and ships U6. |
| v0.14.10 | Project worktree setup with approval, local files, snapshots, and visible results; live activity for Antigravity agents | A PHP project's approved setup prepares each task worktree, the next task starts from a snapshot, and a failed setup is shown in the room | Shipped in v0.14.11 (0.14.10 was not published on its own). Schema v19. Ships U11 and closes B23 and B24. Internet only during setup was dropped: the agent CLI needs the network in the same sandbox |
| v0.14.11 | Fewer fix rounds for medium and high tasks, no verify rerun by the reviewer, time split per run | A medium or high task's executor checks its work as the reviewer will, and every executor run logs where its time went | Released in v0.14.11. Starts P1 and P4. The first-review pass rate is not measured yet |
| v0.14.12 | Background server, DALANG files kept out of user history, project check before merge, reference images and unchecked items, fixes for the terminal room and worktree setup | Closing any terminal stops nothing; no `.dalang/` file reaches the user's branch; the approved project check must pass before review | Released in v0.14.12. Closes B26 to B33. Needs live confirmation of the project check and references with real agents |
| v0.15 | Reliability and parity: fatal provider errors fail fast, restart recovery, session protocol replay, waiting view, room and web parity, merge conflicts handled, structured questions, commands while busy, result summary, continue fixing after a failed review | B1, B6 to B8, B12, and B16 to B22 are closed with tests that failed before the fix, R1 follows the T3 Code design, and typecheck, tests, and build pass | Released in v0.15.1 (0.15.0 was not published on its own). Reviewed 30 Nov 2026; see the review under v0.15.1 |
| v0.15.1 | Context between tasks: shared decisions and findings, research before editing for medium and high tasks, handoff notes when a task stops | Later tasks receive the earlier tasks' decisions; fewer fix rounds and file re-reads than the v0.15 baseline, measured with P4 | Released in v0.15.1. Works with live agents. The comparison with the v0.15 baseline is the evaluation after the v0.16 run (decided 30 Nov 2026) |
| v0.16 | Speed: per-project events, output hub, paged history, block-wise streaming | Recordings show improvement over the baseline; render and payload budgets pass | Planned |
| v0.16.1 | Question queue and prompt answers: one queue in order of arrival, a response as soon as a decision is stored, no silently replaced question; and no idle timeout while an agent waits for its command, and a proposed project check that builds first | With two questions waiting while an integration check runs, the second can be answered, in the room and the web UI; an answer never applies to another question; a run is not stopped as idle while its command is running | Planned |
| v0.16.2 | One executor with slots: each slot has its own provider and model, one can be marked for heavy tasks, slots back each other up; the three executors and the checker become `executor` | Three ready tasks run at once on three providers, a `high` task takes the marked slot, old names still resolve, and the upgrade keeps at least the same number of parallel tasks | Planned |
| v0.17 | Agent tools: DALANG browser, browser evidence at the gate, per-project MCP allowlist | An executor tests a dev server in the browser on all three providers, and Gate 2 shows the evidence | Planned |
| v0.18, v0.19 | Telegram bridge, then Slack bridge | See [the chat app plan](#v012-v013-v018-v019-terminal-room-auto-and-chat-apps) | Planned |

See [Roadmap after v0.4](#roadmap-after-v04) for the detail and the research behind it.

### v0.1 implementation notes

Decisions made while building v0.1 (Rembuk):

- Agent profiles are seeded and read-only. Creating and editing them, and the routing UI, were left for v0.3 (done). The kanban still lets a task pick a seeded profile (F-10).
- Plan task roles are `engineer` or `qa`, matching the routing rules. Milestones, task ids, and dependencies are validated (unknown references, duplicates, and cycles are sent back to the agent like any other contract error).
- The Lead drafts a plan into `.dalang/tmp/` and DALANG writes `.dalang/plan.json` only after validation, so a failed run never overwrites the current plan. `.dalang/tmp/` is git-ignored.
- One Lead turn runs per project at a time. A second request while a turn is running is refused.
- A task's `needs_split` flag and its kanban column always agree. A plan cannot be approved while a task still needs a split, and an approved plan cannot be regenerated.
- `PROJECT.md` is symlinked to `CLAUDE.md` and `AGENTS.md` only when those names are free. An existing regular file is never replaced.
- DALANG runs outside the sandbox, so every read, write, or delete of a file the agent can reach (`.dalang/` artifacts, `PROJECT.md`, logs) refuses symlinks and folders that resolve outside the project, reads through a single descriptor opened with `O_NOFOLLOW`, writes through a temp file and rename after re-checking the folder, deletes only through a folder verified to be inside the project, and never echoes parser errors back into an agent prompt. Task ids are limited to letters, digits, `-`, and `_` because they become file names.
- The UI uses shadcn/ui components copied into `packages/web/src/components/ui` and restyled to `docs/DESIGN.md`.
- "Enough, write the brief" (F-05) is available at any time, including before the first message.
- The v0.1 completion criterion (a valid brief and plan from one goal, for 3 sample projects) was met on 18 Nov 2026 with real models, through the HTTP API and the real sandbox: one project per Lead provider, one run each, a Discuss round, a second round with scripted answers, then brief, approval, and plan.

  | Project | Lead | Time to approved plan input | Result |
  | --- | --- | --- | --- |
  | Barcode attendance app with WhatsApp alerts | Claude Code | 117 s | 4 milestones, 14 tasks, 18 dependencies |
  | JSON to PDF invoice CLI | Codex | 361 s | 4 milestones, 10 tasks, 13 dependencies |
  | Local bookmark manager | Antigravity | 136 s | 4 milestones, 5 tasks, 4 dependencies |

  Every brief and plan passed the Zod contract on the first attempt, every task had its own verify command, and the dependency graphs were acyclic. This is one run per provider, so it shows the flow works, not how often it works. The success metric of 15 minutes from goal to plan was met (all three under 6.5 minutes, including scripted answers). The first real run found two bugs that scripted agents could not: Claude rejected the draft 2020-12 `$schema` and Codex rejected schemas with optional fields. Both came from passing the CLIs' own schema flags, which constrain the final chat message rather than the file, so DALANG no longer passes them and relies on its own Zod validation.

### v0.2 implementation notes

Decisions made while building v0.2 (Jalan):

- Execution runs one task per project at a time, in dependency order. Starting a run reserves the project before any await, so two quick requests cannot both start.
- Every run must write `.dalang/tasks/{id}/result.json` (the `task_result` contract), validated with Zod, with one repair turn when it is missing or invalid. A task the agent reports as `blocked` or `failed` is a real outcome: the task is marked failed and no other provider is tried.
- Fallback to the backup profile and the per-profile parallel limit were pulled forward from v0.4. Fallback fires only on provider-level failures (rate limit, expired login, timeout, or a CLI error), never on an agent-reported failure or an invalid result.
- Routing uses the first matching rule in order; a rule with no complexity matches any complexity.
- Antigravity in the sandbox needs the keyring opt-in (see Decisions). The setting lives in a new global `settings` table (schema v3), and the routing preview shows the profile a task will really use.
- A `read-only` profile still runs with write access, because the run has to write `result.json`. Reviews honor `read-only` since v0.3.
- Checkpoints commit everything before and after each run (`git add -A`). A new project gets a root `.gitignore` (dependencies, `.env`, build output) so a checkpoint never commits them.
- DALANG runs git outside the sandbox on a repo the agent can edit. A clean filter in `.git/config` would run on the host at `git add` (confirmed by a test), so DALANG reads every config scope git will use (`git config --list --show-scope`, which includes worktree config and included files) and refuses to run git when the repo, worktree, or command scope defines `filter.*`, `include.path`, or `core.worktree`, when `extensions.worktreeConfig` is set, when `.git/config.worktree` exists, when `.git` is not a plain folder, or when the config cannot be read. System and global config stay allowed because Git LFS defines filters there. Hooks are disabled (`core.hooksPath=/dev/null`, `--no-verify`) and `.git/hooks` is read-only inside the sandbox.
- Rollback runs `git reset --hard` and is refused when the repo has commits after the last run that DALANG did not create, or uncommitted changes outside `.dalang/`. Runs after the rolled-back one are marked rolled back too.
- Without `bwrap`, execution needs an explicit opt-in per request. `sandbox-exec` for macOS is not built yet.
- `files_allowed` violations are recorded as warnings on the run. Since v0.3 they also fail the review (see the v0.3 notes).
- Live logs show the CLI's raw event lines (JSON for Claude, Codex, and agy). `node-pty` is not used.
- Verified with real models on 18 Nov 2026 through the HTTP API and the real sandbox: a Lead plan for a tiny Node module (greeter function plus a `node:test` file), trimmed to 3 tasks, then executed in order on three providers (T-001 Codex 45 s, T-002 Claude Code 9 s, T-003 Antigravity 36 s). All three runs completed on the first attempt with no fallback and no scope warnings, each wrote a valid `result.json`, the repo ended with a before checkpoint and one commit per task, a clean working tree, and `node --test` passing 2 of 2.
  The v0.2 criterion was then run at the intended size: a Notes REST API (Node.js, `node:http`, in memory, with tests and a README) planned by the Lead as 6 tasks and executed through default routing without opening a CLI by hand. Result: all 6 tasks done in about 9.5 minutes including planning, 27 of 27 tests passing, and a live check of every endpoint (201, 200, 400 for a missing title and for invalid JSON, 404 for an unknown or deleted note). Task T-006 ran on Codex, which hung for 3 minutes on "Selected model is at capacity", hit the idle timeout, and was completed by the backup profile on Claude Code: fallback was exercised by a real provider outage, not a script. One run per scenario, so this shows the flow works, not how often. The v0.2 criterion is met.

### v0.3 implementation notes

Decisions made while building v0.3 (Kawal):

- Each task runs on its own branch `dalang/{id}`. After the coder finishes, DALANG runs the task's `verify` command in the sandbox, then a reviewer reads the diff and the verify output. A failed review sends the findings back to the coder as a fix round, up to `maxReviewRounds` per profile (default 2, at most 3). A task that passes waits in `awaiting_merge` until you approve it in Guard (gate 2). Dependent tasks unlock only after the merge.
- Reviews always run read-only, whatever the profile says. DALANG writes `review.json` itself from the validated reply. A verify exit code other than 0 forces `fail`, and so does any edit outside `files_allowed` (`.dalang/` excluded). Both are enforced by DALANG, not left to the reviewer.
- The reviewer prefers a different provider than the coder. If the configured reviewer is blocked (for example agy with the keyring switch off), a usable backup takes over with a visible note.
- A merge is refused when the working tree is dirty, aborts and leaves the repo clean on conflict, and runs with hooks disabled. After a merge DALANG runs the integration command (set per project or detected from `package.json`) on the main branch, in the sandbox. Without `bwrap` the integration run is skipped unless you confirm unconfined execution.
- Rejecting a task deletes its unmerged branch, keeps its logs, and either sends it back to the queue with your note or marks it failed.
- Profiles and routing rules are editable in the UI. A profile cannot be deleted while a routing rule (as primary or fallback), a task, or a run refers to it. The agy keyring switch now sits in the profile editor as well as on the Providers page.
- Verified with real models on 18 Nov 2026 and 19 Nov 2026, through the HTTP API and the real sandbox, with agy off. A first project (greeter, 3 tasks) passed on round 1. The v0.3 criterion was then run at the intended size: five projects, planned by Claude Code with at most 3 tasks each, every task executed, verified, reviewed, diffed, and merged by script with no override.

  | Project | Tasks | Review rounds per task | Tests after merge |
  | --- | --- | --- | --- |
  | slugify module | 3 | 1, 1, 1 | 11 of 11 |
  | stack CLI | 3 | 1, 1, 1 | 28 of 28 |
  | CSV parse and sum | 3 | 2, 1, 1 | 22 of 22 |
  | todo HTTP API | 3 | 2, 1, 1 | 29 of 29 |
  | Roman numerals | 3 | 1, 1, 1 | 6 of 6 |

  All 15 tasks passed review within 2 rounds (13 on round 1, 2 on round 2), against a target of 70%. In the two round-2 cases Codex failed the first review, the coder fixed the findings, and the second review passed, so the fix loop ran for real. Reviews came from Claude Code and Codex, always a different provider from the coder when one was usable. Fifteen tasks in five small projects shows the flow works, not how often it works on larger code. The reviewer (agy) was not tried, because the keyring switch stays off by default.


### v0.4 implementation notes

- Each task runs in its own git worktree at `<data dir>/worktrees/<projectId>/<taskId>` on branch `dalang/{taskId}`. Tasks whose `files_allowed` globs overlap (an empty list overlaps everything) never run at the same time. DALANG checks every worktree before running git on it: `.git` must be a plain file pointing inside the main repo's `.git/worktrees/`, with no `config.worktree`, and the same config denylist as the main repo applies. The sandbox mounts that `.git` file read-only.
- A global in-process limiter enforces each profile's `max_parallel` per provider across all projects, for coder and reviewer turns alike.
- Quota fallback is proactive (a cached usage reading shows 0% remaining, or a recent rate-limit or login event puts the provider in cooldown) and reactive (provider failure mid-run). A cached exhausted reading expires at its reset time, or after 15 minutes when no reset time is known, so a provider is not skipped forever.
- Usage statistics (F-24) count runs, durations, and limit events per provider and per project. Events carry no project id, so the per-project filter applies to runs only.
- Trial on 19 Nov 2026, real Claude Code, through the HTTP API: a plan of two independent tasks (`upper.js`, `rev.js`) ran at the same time (two tasks active together), both passed review on round 1, both merged with `--no-ff`, the worktrees were removed, main stayed clean, and the 6 tests in the result passed. This is one run. The quota reroute with a real provider limit was not triggered; it is covered by scripted tests only.

### v0.5 implementation notes

Decisions made while building v0.5 (Polish and distribution):

- **Packaging:** `shared`, `core` and `server` stay private workspace packages. `pnpm --filter dalang-cli build` inlines them into `packages/cli/bundle/cli.js` with rolldown; third-party packages stay external and are listed in the `dalang` package's `dependencies`. Checked on 19 Nov 2026 by installing the packed tarball into an empty directory with npm on Node 26 and Node 24: `dalang --version`, `dalang doctor`, and the server (`/api/health` and the UI) all worked. Minimum Node is 24 (22 was not tested).
- **Checkpoints (hybrid hidden refs):** Pre-run baselines (`ensureMainBaseline` on existing repos) and failed/stopped run snapshots are written into hidden refs under `refs/dalang/checkpoints/*` via a temporary `GIT_INDEX_FILE` (`write-tree` + `commit-tree` + `update-ref`), keeping `mainBranch` free of noise commits while preserving rollback. Completed task work still commits on `dalang/{id}` so the reviewer diff, Gate 2 diff inspector, and `git merge --no-ff` keep working cleanly.
- **Several accounts per provider (schema v7):** `agent_profiles.config_dir` maps to `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `AGY_CONFIG_DIR` / `XDG_CONFIG_HOME` and is mounted writable inside the sandbox (`bwrap` and `sandbox-exec`). Usage caches, cooldown windows, and `ProviderLimiter` concurrency slots are keyed per account (`buildAccountKey(provider, configDir)`), allowing a fallback profile on the same provider with a different account.
- **Model details from the CLIs:** `ProviderModelInfo` carries `id`, `value`, `resolvedModel`, `displayName`, `description`, `supportedEffortLevels` (including `max`), `defaultEffort`, `supportsFastMode`, `supportsThinking`, and `variants` (for example Claude's `[1m]` 1M context option attached to its base model). The profile editor displays names, descriptions, variant toggles, and model-scoped effort options, and marks unavailable saved models instead of silently dropping them.
- **Side-effect-free health checks:** Verified against the real host `claude` CLI on 19 Nov 2026 that `--bare --no-session-persistence` skips `.claude/settings.json` `SessionStart` hooks during model discovery. All adapter health checks execute with `cwd: os.tmpdir()` and stay cached until Refresh CLI status.
- **Token and cost statistics:** Stream-json usage events are extracted per turn across Claude, Codex, and Antigravity, persisted on `runs` (schema v7), and aggregated per model, per provider, per project, and overall in `GET /api/statistics` and Providers. When a CLI omits `total_cost_usd`, DALANG computes an estimate labeled explicitly as API-equivalent cost, not the subscription bill.
- **Push and pull request:** Per-project `pushAfterMerge`, `createPrAfterMerge`, and `gitRemote` settings plus manual `POST /api/projects/:id/tasks/:taskId/push-pr` run `git push` and `gh pr create` with the task brief and review summary as the PR body.
- **macOS `sandbox-exec`:** Seatbelt SBPL generation (`wrapWithSandboxExec`) mirrors Linux `bwrap` (read-only workspace for reviews, `.git/hooks` write denial, `/tmp` isolation, writable account config dir) and is covered by parity unit tests. Live macOS host execution remains to be verified on Apple hardware; Windows runs via WSL 2 as documented in `docs/SANDBOX.md`.
- **Verification on 19 Nov 2026 (Linux):** Process-level `ReplayCliRunner` tests pass for all three required replay scenarios (quota reroute to a backup account, failed review + fix round + merge + push/PR, and two parallel tasks merging), plus a headless Chromium browser scenario against a real DALANG server verifying Providers model/variant/token UI, Guard push/PR controls, dark mode toggle, and mobile 390px layout overflow. `dalang doctor` and `pnpm pack --dry-run` verified locally.

## Roadmap after v0.4

### Research: T3 Code (19 Nov 2026)

[T3 Code](https://github.com/pingdotgg/t3code) (MIT, about 65k stars) is the closest open project: one local server that drives Claude Code, Codex, Antigravity and about eight other agent CLIs from a desktop, web, or phone client. Its docs (`docs/user`, `docs/internals`, `docs/orchestration-v2`) were read for this comparison (user guides, the orchestration-v2 design, provider and testing notes). What it does that DALANG does not yet do:

| Area | T3 Code | DALANG today |
| --- | --- | --- |
| Driving the agent | Long-lived sessions: Claude Agent SDK, `codex app-server` (JSON-RPC), ACP for other agents. Each adapter reports capabilities (resume, steer, fork, subagents, rollback); missing ones fall back by policy, not by provider-name checks | One process per turn (`claude -p`, `codex exec`, `agy`), output parsed from event lines |
| Subtasks | An agent calls `delegate_task` on T3's own MCP server (`127.0.0.1:<port>/mcp`, bearer token scoped to one provider session, expires when idle or when the session ends). The child runs on any provider and model, in the parent checkout or its own worktree, gets only the task prompt (no parent history), and its result returns to the parent. `task_status`, `task_cancel`, `wait` and `async` modes. Stopping a parent stops its children. Native subagents (Claude Task, Antigravity batches, Cursor) are shown read-only | Only the Lead splits work, at plan time. A running coder cannot split its task |
| Switching provider | A portable handoff: a budgeted selection of the conversation (default 16k tokens, first request plus recent turns plus command results, never an agent-written summary), with a tool to read what was left out | Fallback restarts the task from its brief |
| Accounts | Several instances of one provider, each with its own `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, so a second account can take over | One account per provider |
| Usage | Tokens, cache hits, and estimated cost per model, read from each CLI's local history | Runs, durations, and limit events |
| Checkpoints | Hidden git refs, no commits on the user's branch | Commits before and after each run |
| Model list | Claude: a bundled model manifest (refreshed from their repo) merged with the models Claude Code reports through the Agent SDK, each with its effort levels. Codex: `model/list` on `codex app-server`. Antigravity: the models its ACP session advertises, with thinking levels per model | Since 19 Nov 2026, Claude's list comes from the same source (the `initialize` control request, one process, no API call). Codex uses `codex debug models`, agy uses `agy models`. Per-model effort levels (including `max`) are not used yet |
| Health checks | Must not start hooks, MCP servers, or a login as a side effect | Model discovery runs Claude with `--bare`, which is meant to skip hooks and MCP; not yet verified |
| Tests | Replay transcripts replace only the provider process; orchestrator, adapter, normalizer, and database run for real. Browser scenarios on a real server with a replay agent, free and repeatable | Unit tests with fake runners; real-model trials by hand |
| Distribution | `npx t3@latest`, install script, `t3 doctor`, `t3 update`, `t3 service install`, desktop and phone apps | Run from source |
| Git hosting | Push, open a pull request, watch checks | Local merge only |
| Other | Scheduled and webhook runs, outside agents over MCP with read-only to full-access levels, remote access, phone app, per-project provider switch | None of these |

What DALANG has that T3 Code does not: a brief agreed before any code, a plan with milestones and dependencies, routing by role and complexity, a reviewer on a different provider with a fix loop, `files_allowed` enforced on the diff, and a merge gate. T3 Code is a control plane for chat threads; DALANG stays a pipeline from goal to merged code. The items below borrow T3 Code's mechanisms where they make that pipeline stronger.

### Research: terminal clients and similar tools (20 Nov 2026)

Question: should DALANG offer a terminal UI (TUI) next to the web UI? This is a research note and an open question, not a decision. No roadmap item depends on it. Figures come from web search results (blogs and vendor posts, not the primary reports) and were not cross-checked.

**Similar tools**

| Tool | Shape | Note |
| --- | --- | --- |
| T3 Code | Desktop, web server, and mobile GUI over Claude Code, Codex, and OpenCode | Alpha. Started with `npx` or a desktop app. No TUI |
| Claude Squad | Go TUI, one tmux session and one git worktree per agent | Works over SSH. Runs agents in parallel but has no brief, plan, review, or merge gate |
| Conductor | macOS app, parallel agents in worktrees | Closed source |
| Crystal | Desktop app | Retired in Feb 2026 for a paid successor |
| Vibe Kanban | Kanban board for agents | Company closed in Apr 2026, now community maintained |
| OpenCode | One server with a TUI, a web UI, a desktop app, and an SDK attached to it | Per its docs the web UI lacks some TUI features (custom keybinds, custom themes). Docs suggest the TUI for keyboard work and the web UI for file trees and diff review |

- **Orchestration in OpenCode** is one primary agent with subagents (each with its own model, permissions, and prompt), plus community plugins for background and parallel agents. It is not a pipeline with a brief, a reviewer on another provider, and a merge gate. DALANG orchestrates other CLIs, OpenCode orchestrates models inside its own harness.
- **Subscriptions**: OpenCode can use a ChatGPT Plus or Pro login and GitHub Copilot without an API key. Using a Claude Pro or Max login there is not supported by Anthropic (the OpenCode docs say so, and one review reports a block on third-party OAuth since 9 Jan 2026), so Claude needs an API key. DALANG drives the official CLIs, which log in themselves, so a Claude subscription works through Claude Code. Worth stating in the README. The status of that policy was not checked against Anthropic directly.

**Terminal or web?** No survey found splits developers by terminal, IDE, or web client. Surveys measure which tool is used, not through what surface. Signals:

- Stack Overflow 2025: Claude Code about 10% of all respondents, Cursor 18%, agents used by 31%. Stack Overflow 2026: coding assistants 66%, agents 26%.
- JetBrains 2026 (via a secondary summary): 90% of professional developers use AI agents weekly, Claude Code 39% at work, then Copilot 21%, Codex 16%, Cursor 12%.
- Pragmatic Engineer 2026 (via a secondary summary): 70% of engineers use two to four AI tools at once.
- Terminal-first tools now ship IDE, desktop, and web surfaces too (Claude Code, and the Codex desktop app in 2026). No source shows a TUI would add DALANG users.

**What a TUI would involve** (if it is ever built)

- Every PRD feature can run in a terminal. Easy: chat, the question cards, run logs and controls, settings, history, statistics, the Ask, Quick, and Full composer. Needs extra work: the editable brief (open `$EDITOR`), the task board (keyboard reordering instead of drag and drop), and the diff and merge gate (a scrollable diff, with the browser as fallback for large diffs). Changes: browser notifications become a terminal bell or an OS notification, and the wayang artwork is not carried over.
- The workable shape is the OpenCode pattern: the server keeps all session, mode, and gate logic and the TUI is a thin client of the same API, so the two UIs cannot drift. Ink (React for the terminal) would reuse the TypeScript and React stack and the `shared` types.
- Cost: a second frontend to maintain for a small project, and OpenCode itself shows the two UIs still diverge in features. It is best started after the v0.7 session API is stable.
- Cheaper first step if wanted: non-interactive commands against the running server (`ask`, `quick`, `sessions`, `status`, `approve`), which can grow into a TUI.

### v0.5: polish and distribution

- **npm package.** Publish `dalang-cli` (the name `dalang` is taken on npm by an unrelated package; the installed command stays `dalang`); `npx dalang-cli` starts the server and opens the browser. `dalang doctor` checks Node, git, `bwrap` (or `sandbox-exec`), each CLI's install and login, and the data directory, and prints a fix for each failure.
- **Several accounts per provider.** A profile gets an optional config directory, passed as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or the agy profile directory, and mounted writable in the sandbox. A fallback profile can then be the same provider on a second account. Usage readings and cooldowns are kept per account, not per provider.
- **Token and cost statistics.** Read token counts from the events DALANG already captures (Claude's `result` event carries usage and cost; Codex and agy are read where their events carry token counts; to be checked per CLI) and show tokens per model, cache hits, and estimated cost next to the existing run statistics. The estimate is labelled as API-equivalent, not the subscription bill.
- **Replay tests.** Record real CLI event streams and the files a run wrote into transcripts, and add a replay runner that replaces only the process. Scenarios: quota reroute to a backup profile (the open half of the v0.4 criterion), a failed review followed by a fix round, and two parallel tasks merging. Add one browser scenario on a real server with the replay runner.
- **Side-effect-free health checks.** Verify that `--bare` stops hooks and MCP servers during Claude model discovery, cache the result until "Refresh CLI status", and document the same rule for every adapter.
- **Model details from the CLIs.** The model list becomes a list of objects instead of plain ids, still read from the CLIs at startup and on Refresh CLI status, with nothing hardcoded:
  - Claude's `initialize` reply gives, per model, the accepted value, the resolved versioned id, a display name, a description (with price), `supportedEffortLevels`, and flags for fast mode and thinking. Variants such as `claude-fable-5-2[1m]` (1M context) are shown as an option of their model, not as a separate model.
  - Codex's `debug models` gives a display name, a description, `default_reasoning_level`, and `supported_reasoning_levels` per model.
  - Antigravity's `agy models` gives a display name per id; the level stays in the id, as since v0.4.
  - The profile editor shows display names, offers only the effort levels the chosen model has (including `max`, which DALANG does not accept yet), and preselects the model's default level. A saved model the CLI no longer lists is shown as unavailable, not silently dropped.
- **Checkpoints.** Evaluate hidden refs (`refs/dalang/...`) in place of checkpoint commits on the user's branch, keeping rollback working. Open question: whether reviewers and the merge still need the commits.
- **Push and pull request.** Optional per project: after the merge gate, push the branch and open a pull request with `gh`, using the task brief and review as its body.
- **macOS sandbox** with `sandbox-exec`, held to the same tests as `bwrap`. Windows runs through WSL in v0.5 and is documented as such.
- **Documentation:** install, providers, sandbox, and a troubleshooting page.

### v0.6: UI revamp

Agreed in a design discussion on 19 Nov 2026 (mockups were throwaway and are not kept).

#### Intent

The current UI confuses people new to DALANG. It shows six tabs named after internal stage names (Discuss, Agree, List, Assign, Navigate, Guard), a Providers page that mixes CLI status, profiles, routing, and statistics, and no guidance about what to do next. The revamp makes the first visit simple and fully guided, makes the running pipeline feel like a team at work, and adds Indonesian next to English.

**Target user:** someone who already uses Claude Code, Codex, or Antigravity from the terminal but does not yet know how DALANG works. They do not need to be taught what an agent CLI is; they need to learn DALANG's flow (goal, brief, plan, work, review and merge) and where they must decide.

#### Goals

- A first-run wizard that gets a new user from an empty install to the Discuss step of a first project.
- Every project screen states the next action in plain words.
- During execution, an animated wayang stage shows which agent does what, backed by a factual activity feed.
- Settings move to a Config page with tabs in the sidebar.
- UI in Indonesian and English; the Lead and reviewer write in the chosen language.
- A light/dark toggle instead of the "Dark mode" button.
- A gunungan logo that looks like a real kayon.

#### Non-goals

- No change to the pipeline itself (routing, review loop, merge gate, sandbox). Logic in `packages/core` stays; the UI talks to the same API.
- No languages beyond `id` and `en` in v0.6.
- No mobile app, no remote access.
- No new state management or animation library.

#### Anti-goals (a failure even if it works)

- Any loss of what the current UI can do: every action available today (answer the Lead, approve brief and plan, edit tasks, start, stop, retry, rollback, review diff, approve or reject merge, integration command, profile and routing editing, statistics) must still be reachable.
- Animation that hides facts. The stage is decoration on top of the feed and kanban; status must never be readable only from the animation.
- Animation that costs a busy machine: it must stop when the tab is hidden or the OS asks for reduced motion.
- Mixed languages on one screen (an untranslated string in the `id` UI).

#### Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| A. Incremental: wrap the current views in a new shell, translate gradually | Lowest risk, but keeps today's confusing content inside each tab | Rejected |
| B. Rewrite `packages/web` | Most consistent, but rewrites about 7,200 tested lines (Guard, diff, kanban, profile editor) and risks regressions in working flows | Rejected |
| C. Hybrid: new shell, new pages for wizard, Config, and the stage; existing views moved into steps, tidied, and moved to the translation dictionary | Keeps tested logic, changes the layout and flow fully | **Chosen** |

#### Decisions (made with the user)

##### Layout

- Left sidebar (after T3 Code): "+ New project", the project list, then Statistics and Config, and at the bottom the language switch (`ID | EN`) and the theme toggle (sun/moon switch).
- Inside a project, a five-step stepper at the top replaces the six tabs:

  | Step | Replaces |
  | --- | --- |
  | 1 Discuss (Diskusi) | Discuss |
  | 2 Brief | Agree |
  | 3 Plan (Rencana) | List |
  | 4 Work (Pengerjaan) | Assign + Navigate |
  | 5 Review and merge | Guard |

  Done steps show a check, the current step is highlighted, later steps are visible but not active. The D-A-L-A-N-G letters may stay as a small label; they are not the navigation.
- Under the stepper, a "Next step" card said what to do now in one sentence with one primary button. v0.7 removed it, because its button repeated an action that already sits in the step.

##### First-run wizard

Shown when there is no project yet. Four screens with a progress bar, Back, Next, and "Skip wizard". It can be reopened from Config → About.

1. **How DALANG works:** a short animation with the wayang cast: you give a goal, the Lead plans, agents work, you approve at two gates (brief and merge).
2. **Agents:** detected CLIs with version, login, model count, and sandbox state. Anything not ready shows the exact fix command to copy (for example `claude auth login`). Antigravity's keyring permission is asked here with its risk explained. At least one ready agent is required to continue.
3. **Team:** one card per role (Lead, a coder for simple tasks, a coder for complex tasks, Reviewer), each with a CLI choice (Claude, Codex, or Antigravity), a model, and a reasoning effort, plus a fallback card that picks which team member steps in. The defaults come from the seeded profiles and the ready CLIs (a role whose seeded CLI is not ready starts on a ready one). Accepting writes the choices into the role's seeded profile and the routing rules; model details, limits, extra profiles, and accounts stay in Config → Team.
4. **First project:** pick a folder (new or an existing repo), write the goal in one sentence, and land in step 1 Discuss.

##### Work stage (step 4)

- A wayang stage (kelir lit by a blencong lamp, banana-trunk base) above the kanban, with the activity feed below it.
- Characters by role: **Semar** = Lead, **Bima** = Coder for simple tasks, **Kresna** = Coder for complex tasks, **Arjuna** = Reviewer, **Gatotkaca** = fallback. The provider shows as the colour of the character's label (Claude orange, Codex green, agy blue). Several coders in parallel appear as several Bima figures.
- Active agents move (body sway, arms worked from shoulder and elbow like a dalang playing them); waiting agents are dimmed (for example "quota, resumes 14:05"). Clicking a figure opens that task's log.
- Feed lines are factual and come from run events: "Bima (Codex) is writing `src/routes.ts`", "Arjuna (Claude) ran `npm test`: 12/12 passed", "T-001 passed review round 1, waiting for merge approval".
- Style: shadow (dark silhouettes on the lit screen). The coloured (sungging) version of the same figures is used in the wizard and on Config → Team cards.

##### Wayang and gunungan artwork

- Source: photographs of real wayang kulit (Tropenmuseum collection on Wikimedia Commons, CC BY-SA 3.0) for Semar, Bima, Kresna, Arjuna, and Gatotkaca, and a CC0 kayon photograph for the gunungan.
- Method: cut each figure out of its photo, split it at the real joints (wayang kulit arms are separate pieces pinned at shoulder and elbow), and trace each piece to SVG. Pivot points sit on the pins.
- The derived artwork stays CC BY-SA 3.0 with attribution in `packages/web/src/assets/wayang/CREDITS.md` and in Config → About. The code stays MIT.
- Gunungan: a detailed version (tree of life, gate, guardians) for the wizard and About, and a simplified silhouette for the sidebar logo and favicon (fine carving is invisible at 16 to 24 px).

##### Config page

Opening Config swaps the sidebar for Config tabs with "← Back".

| Tab | Content |
| --- | --- |
| General | Language, theme (light, dark, follow system), reopen the wizard, check for new versions (on or off) |
| Agents | CLI status, login, version, models, quota, cooldown, and CLI updates (v0.7.2) |
| Team | Agent profiles as wayang cards: character by role, provider, model, effort, fallback |
| Task routing | Routing rules shown as sentences ("Complex engineer tasks → Kresna (Codex), fallback Gatotkaca (Claude)") with the editor behind them |
| Security | Optional DALANG login (v0.7.2), sandbox state, Antigravity keyring permission, and unconfined execution settings |
| About | Version and update status, licence, wayang artwork credits, documentation links |

Statistics move to their own sidebar entry.

##### Theme

- A toggle switch replaces the "Dark mode" button. Default follows the system (`prefers-color-scheme`); a manual choice is remembered.

##### Languages

- UI strings in `id` and `en`. Default from the browser language (`id*` → Indonesian, anything else → English); a manual choice is remembered.
- The chosen language also goes to the agents: the Lead writes its questions, brief, and plan in it, and the reviewer writes its findings in it. Code, file names, commit messages, and the JSON contract keys stay English.

#### Technical calls (builder's choices, stated for review)

- **i18n:** typed dictionaries (`packages/web/src/i18n/en.ts`, `id.ts`) with a small `t()` and `Intl` for dates and numbers; no library for two languages. A missing key in either dictionary fails the typecheck.
- **Language to agents:** the language is a global setting stored server side (the `settings` table), so the Lead and reviewer prompts can read it; the UI language and agent language are the same setting.
- **Animation:** SVG and CSS transforms only; pivots per limb. Paused with `document.visibilityState` and `prefers-reduced-motion`.
- **Design tokens:** `docs/DESIGN.md` must be updated: its MOTION 1 dial forbids infinite loops, which the stage needs. The new rule: MOTION 1 everywhere except the wayang stage and the wizard intro, which may loop and must pause as above. The six-stage rail section is replaced by the five-step stepper.
- **Update notice:** the server asks the npm registry (`https://registry.npmjs.org/dalang-cli/latest`) for the newest version at most once per 24 hours and caches the answer in the `settings` table. The request carries no project, account, or usage data. It is on by default and can be switched off in Config → General (the owner's call to confirm: an unattended outgoing request from a local-first tool). When a newer version exists, the sidebar footer shows "Version X is available" and Config → About shows the command to copy (`npx dalang-cli@latest` or `npm install -g dalang-cli@latest`, with a link to the release notes). DALANG never installs or restarts itself. `dalang doctor` prints the same hint. A failed check (offline, registry down) counts as the day's attempt, keeps the last known answer, and shows nothing when there is none.
- **State:** keep TanStack Query and the existing API client.
- **Which step is current:** steps 1 to 3 are sequential. Once execution starts, steps 4 and 5 are both open (some tasks run while others wait for merge). The "Next step" card picks the action that blocks progress first: a merge or reject decision, then a failed task needing retry, then "agents are working, nothing to do".
- **Fallback is a target, not a profile (schema v8):** a fallback is a CLI, model, effort, and an optional account directory, stored on routing rules and on profiles (`fallback_provider`, `fallback_model`, `fallback_effort`, `fallback_config_dir`). The fallback run is the primary profile started on that target, so the role instructions, limits, and permissions stay the same. A target identical to the primary route is ignored. Upgrading copies each old fallback profile's CLI, model, effort, and account into a target, and puts the engineer tiers back in low, medium, high order.
- **Wizard team step:** it edits the provider, model, and effort of the four seeded role profiles (lead, coder-small, coder-heavy, reviewer) and sets the routing rules' primary profiles and fallback targets; the light and heavy coder tiers stay separate. It never deletes profiles or rules. Skipping the wizard leaves the seeded defaults.
- **Wizard folder step:** a path field with validation, as the current project form does (a browser page cannot open a native folder picker on the local disk).
- **Language change mid-project:** applies to the next agent turn; text already written stays in its language.
- **Upgrade path:** existing installs with projects skip the wizard and open the most recent project.

#### Build order

Each step leaves the app usable, so the work can stop or ship at any step.

1. **i18n and theme first:** the `t()` dictionaries, the language setting (server side, `settings` table), the theme toggle with "follow system", and every existing string moved to `en` and `id`. The UI looks the same but speaks both languages. Pass the language to the Lead and reviewer prompts.
2. **Shell:** the sidebar (projects, Statistics, Config, language, theme), the five-step stepper, and the "Next step" card, with the existing views mounted inside the steps unchanged.
3. **Config:** move the Providers page content into the six tabs; Statistics gets its own page. Add the update notice here (server check, sidebar hint, About command, General toggle, `doctor` hint).
4. **Tidy the steps:** go through each step's view, simplify its layout and wording for the target user, and check the anti-goal list (no action lost).
5. **Artwork:** trace the four wayang figures (split at shoulder and elbow) and the gunungan (detailed and simplified) to SVG, with `CREDITS.md`. Replace the logo and favicon.
6. **Wizard:** the four screens, shown on an empty install, reopenable from Config → About.
7. **Work stage:** the kelir with figures driven by run events, the activity feed, pausing on hidden tab and reduced motion.
8. **Docs and checks:** update `docs/DESIGN.md` (motion rule, stepper), README screenshots, and run the "done when" checks in both languages.

#### Left to the builder

- Exact copy for each step card and wizard screen (in both languages), within the rules above.
- How the feed derives its sentences from run events.
- Which existing view fragments are reused as is and which are rewritten.
- Layout at phone width (the sidebar becomes a drawer).

#### Done when

- A new user on a fresh install reaches step 1 Discuss of a first project through the wizard without reading docs.
- Every action listed under anti-goals is reachable in the new layout.
- No untranslated string in either language (typecheck plus a scan of rendered pages).
- The stage pauses on a hidden tab and under reduced motion.
- With a newer version on the registry, the sidebar and Config → About show it; with the check off or the network down, nothing is shown and nothing breaks.
- Lead output (questions, brief, plan) arrives in the chosen language for both `id` and `en`.

### v0.7: session modes

#### Intent

The v0.6 flow always runs `Discuss → Brief → Plan → Work → Review & merge`. That is right for a feature and heavy for "explain this module" or "change the button colour". Users should pick how much process a piece of work needs, without losing the merge gate that keeps the repo safe.

#### Decisions (made with the user)

- **Sessions are saved per project and can be reopened, like a normal AI chat.** Each project keeps a list of its sessions (title, mode, last activity). Opening one restores the full conversation, the brief, the plan, and the task board of that session. A session is never "closed": it can be renamed, archived, or deleted (deleting asks for confirmation and never touches merged code).
- **One session at a time may hold unfinished work.** Sessions are free to pile up, but while a session has running tasks, a task awaiting review, or an unmerged branch (state `working`), no other session in that project can start work. The others stay readable and can still chat in Ask mode. When the work merges or is discarded, the session returns to `idle`. Parallel working sessions are not planned: they would need per-session worktrees and quota arbitration across sessions (revisit after v0.8).
- **Reopening and continuing.** The Lead's context is restored through the saved CLI session id when the CLI can resume it; otherwise the saved messages are handed back to it as context. A finished Quick or Full session reopens as a chat: new messages are Ask-style questions about what was done, and the composer can start a new Quick or Full cycle in the same session (when no other session is `working`).
- **A project opens straight into a chat with Ask selected.** The first message creates a session in the selected mode. An empty chat centers its composer and moves it to the bottom after the first message.
- **The mode lives in the composer.** A small segmented control beside the send button reads `Ask | Quick | Full`, with Ask selected. Switching it changes what sending does: Ask sends a message, Quick asks the Lead for a mini plan, Full starts the Discuss step with the Brief gate. The sidebar lists projects, and a project expands to its sessions (newest first, each with a small mode mark and a dot when it is `working`); `New chat` sits at the top of that list. The mode is never picked in the sidebar.
- **Switching up is promotion, and it happens on send.** Choosing a mode in the control only decides what the next message does, so looking at Quick or Full changes nothing. When a message is sent in a higher mode, the session moves up and carries the conversation over (the Lead's earlier answers become context for the brief or the mini plan). A question (Ask) can be sent in any session at any time and never changes its mode, so a Full session can still be asked something. Quick is not offered inside a Full session until its work is finished, because a Full session already holds a brief and a plan. Switching down is disabled while the session is `working`, with a short reason, because work that changed files cannot become read-only. The Lead may suggest a switch in the chat ("this looks like a small fix, switch to Quick?") with a one-click button; it never switches on its own.
- **The stepper and timeline appear only after a switch.** Ask shows no steps. Quick shows a short timeline (Request → Work → Review → Merge). Full shows the five-step stepper. A strip above the chat shows the mode badge and the session title (click to rename).
- **Ask** (the default in v0.7): a chat with the Lead about the repository. Read-only: no tasks, no worktree, nothing written outside `.dalang/` chat logs. Switching to Full from here is the "turn this talk into a brief" path.
- **Quick**: for a bug fix or small feature. The user writes the request; the Lead returns one mini plan card (a single task with `files_allowed`, no brief) in the chat; one click on `Run` starts it; the usual verify, review (with the fix loop), and merge gate follow. If the Lead judges the work to need more than one task or touches many areas, it says so and offers a switch to Full, which keeps the request and the Lead's findings as the start of the Discuss step.
- **Full**: Discuss, Brief, Plan, Work, and Review & merge. The composer supplies the Lead model and each step holds its own controls.
- **The merge gate applies in every mode that changes files.** Lighter modes skip planning ceremony, not safety: sandbox, `files_allowed`, verify, review, and the approval to merge stay.
- **Promotion is explicit.** A session moves up (Ask → Quick, Ask → Full, Quick → Full) when a message is sent in the higher mode. Nothing is promoted by a guess; the Lead may suggest it with a button. A question (Ask) is allowed in any session and never changes its mode.

#### Data model change (schema v9)

- `session` gains `title`, `mode` (`ask`, `quick`, `full`), `work_state` (`idle`, `working`), `updated_at`, and `archived_at`. A partial unique index allows one `working` session per project.
- `brief` and `plan` move from the project to the session (`session_id`), so each session carries its own brief, plan, and task board. Tasks keep their plan.
- The stage a project holds today moves onto a session. Migration: each project that has a brief, plan, or messages gets one Full session carrying them (`working` if its work is unfinished, otherwise `idle`), titled from the brief or the first message; every other project starts with no session and its chat opens empty.
- Artifact files move from `.dalang/` to `.dalang/sessions/<session id>/` (brief, plan, review, logs), so sessions do not overwrite each other; the migration moves the existing files.
- `plan.brief_id` becomes nullable: a Quick plan has no brief. Tasks, runs, reviews, and the merge gate are unchanged.

#### Goals and non-goals

- Goal: opening a project and asking a question needs no choice at all; a small fix needs one input, one click to run, one click to merge.
- Non-goal: automatic mode detection, several `working` sessions in one project, per-session profiles, full-text search across sessions, and a new Config tab.
- Anti-goal: a mode that can change files without the merge gate, or a Quick session that silently grows into a large unreviewed change.

#### Done when

- An Ask session on a real repository answers questions and leaves `git status` clean.
- A Quick session fixes a seeded small bug, passes verify and review, and merges after one approval, with no brief written.
- Opening a project shows the chat with the composer ready and creates no session until the first message.
- Switching an Ask session to Quick or Full keeps the conversation; a question can still be asked in a Full session, and Quick is not offered inside a Full session until its work is finished.
- A Quick request the Lead judges too big offers a switch to Full, and the Full session starts with that request already in Discuss.
- Sessions of a project are listed in the sidebar and reopening one restores its conversation, brief, plan, and board; the Lead answers a follow-up in a reopened session with the earlier context.
- Starting work in a second session while another is `working` is refused with a clear message naming the first; after it merges or is discarded, the second can start.
- A v0.6 database upgrades to schema v9 with every project's stage, brief, plan, tasks, and messages intact in its session.
- The i18n leak scan passes for the new screens in Indonesian, and the browser E2E covers all three modes.

#### Implementation notes (shipped in v0.7.0)

- **Schema v9 and artifact migration**: `sessions` gained `title`, `mode`, `work_state`, `archived_at`, and the partial unique index `idx_sessions_one_working_per_project ON sessions(project_id) WHERE work_state = 'working'`. `briefs` and `plans` gained `session_id`, and `plans.brief_id` became nullable. `migrateToV9` turns each active v0.6 project into one Full session (`working` when unfinished work exists, else `idle`), deletes empty orphan sessions, moves `.dalang/` artifacts into `.dalang/sessions/<sessionId>/`, rewrites the stored paths, and adds the session ignore lines to `.dalang/.gitignore`.
- **Ask**: Ask turns run with `permissionMode: 'read-only'` and write raw CLI logs into `.dalang/tmp/`, so `git status` stays clean even on upgraded repos.
- **Quick**: a Quick turn validates a single-task `QuickPlanContractSchema` (`verdict: 'ready' | 'too_large'`), stores `plans.brief_id = null`, and runs the same sandbox, `files_allowed`, verify, review loop, and merge approval inline.
- **Mode choice**: the composer buttons are local state. The chat endpoint takes the requested `mode` and promotes the session when that mode is higher. `POST /api/projects/:id/chat` also accepts `provider`, `model`, and `effort` for the turn.
- **Running turn**: `LeadService` keeps the Lead turns running now, by session, from the `lead.turn_started` and `lead.turn_finished` events, and reports one as `turn` on the session summary (in memory, with a one hour stale guard). Pages show the running panel from that, so it survives switching chats. Live log lines are kept per session in the page.
- **One chat surface**: Ask, Quick, and the Full discuss step share `ChatTranscript`, `RunningTurn`, `ComposerDock`, `useChatScroll`, and `useComposerChoice` under `packages/web/src/components/chat/`. Replies render through `react-markdown` and `remark-gfm`. The model picker lists Claude models by their resolved version.
- **Provider limits**: `ProviderUsageBar` reads the provider status and refreshes it on the `usageRefreshMinutes` setting (3, 5, or 10, default 5) while the page is visible, and when a run finishes.
- **Lead usage statistics**. The `lead_turns` table records Lead calls and reported usage. Statistics combines those records with execution, fix, and review runs. Upgrades can recover historical usage from existing Lead logs on disk.
- **Removed**: the "Next step" card, the Lead CLI and model fields of the Discuss step, and the duplicate plan buttons.
- **Reopening and context**: a reopened session restores its conversation, brief, plan, and board. Follow-up turns resume the saved CLI session when it can, and otherwise hand the saved messages and a summary of completed work back as context.

#### Chat images, local sign-in, and Docker (v0.7.2)

- The shared composer accepts up to three PNG, JPEG, or WebP images per turn, each up to 4 MiB. Claude Code receives image blocks on stream-JSON stdin. Codex reads temporary image files through `--image`, including on resumed turns. Schema v10 stores image bytes separately from the transcript and removes them with their messages. [Attachment guide](USAGE.md#attach-images)
- Local sign-in is off by default. The Security tab can require one app password for the workspace APIs, image downloads, and live WebSocket connections. The password hash persists and browser sessions expire on restart. [Security model](SANDBOX.md#optional-app-login)
- Docker Compose provisions the three CLIs, bubblewrap, and a container-local Secret Service. The app stores its database and the providers' sign-ins and updated binaries in a persistent home volume. Each provider's **Update CLI** action runs its native updater and refreshes the status in Config. [Docker setup](INSTALL.md#run-with-docker)

#### Native Windows compatibility (v0.7.3)

- The runner uses the platform PATH delimiter, discovers native Windows executables, and preserves quoting for verification commands and executable paths containing spaces. Relative artifact paths in planning, execution, review, and JSON repair prompts use forward slashes on every platform.
- Windows instruction pointers are recognized as configured while user-owned instruction files are preserved. Required task result metadata is exempt from application scope in the reviewer prompt, matching the existing scope checker.
- Merge integration accepts `allowUnconfined: false` by default; the Quick and Full views forward explicit consent. Linux and macOS keep their existing sandbox engines and shells.
- A live Codex Quick task on Windows completed plan, code, verification, read-only review, merge, and integration. Staged Windows runs passed 104 applicable tests with 5 unavailable symlink/FIFO cases skipped; Linux passed 107 with 2 Windows-only cases skipped. Edge exercised the browser flows. macOS parity tests passed; native Apple hardware verification remains open.
- v0.7.3 ships as a GitHub release tarball with checksums. npm publication is separate from the GitHub release. [Release procedure](RELEASING.md)

### v0.8: agent delegation

- DALANG serves an MCP endpoint on loopback (`/mcp`). Each depth-0 coder run gets a bearer token scoped to that run, which expires when the run ends; the token is redacted before writing logs or emitting events so it never enters logs.
- Claude Code and Codex coders receive the MCP config; Antigravity coders do not, because `agy` accepts MCP servers only from its saved config and rejects them in `--settings`.
- Tools: `delegate_task` (prompt, optional title, profile or provider/model/effort, `files_allowed` validated as a subset of the parent's, optional acceptance criteria and verify command, `wait` and `async` modes), `task_status`, and `task_cancel`.
- A subtask is a real DALANG task (schema v12: `delegated_by_run_id`, `delegation_depth`, `merge_target_branch`): its own worktree branched from the parent task branch, the same verify and automated review loop, and automatic merge back into the parent branch (inside the parent worktree), never directly into main. The parent's own review sees the combined diff before Gate 2 merge to main.
- Limits: depth 1 (subtasks receive no MCP config and depth >= 1 delegation is refused server-side), a configurable cap on subtasks per task (default 6), subtasks count against the global `ProviderLimiter` (with deadlock-safe slot yielding for same-account `wait` calls), overlapping sibling subtasks serialize automatically, and stopping the parent stops its subtasks.
- Native subagents (Claude's `Task`/`Agent` tool calls and Antigravity subagent/batch events) are parsed from run logs and shown read-only in the Work view run inspector and activity feed.

### v0.9: workspace projects with nested repositories (released, 23 Nov 2026)

Goal: open a workspace folder such as `sei-office` as one project, where the root repo ignores `frontend/`, `backend/`, and `scheduling-service/` and each of those is its own git repository. This is how the owner already works with Claude Code, Codex, and Antigravity from the root folder. Today a Quick or Full task fails there because the task worktree only contains the root repo, so files under a nested repo are missing (seen on T-001, two failed runs on 23 Nov).

Probes done on 23 Nov 2026 (clones of the real repos, git 2.53):

- `git worktree add` of a nested repo inside the root task worktree works, and `git status` stays separate: the root worktree sees no change when a nested file is edited.
- A `--no-ff` merge into a nested repo succeeds while unrelated files there have uncommitted changes. Git refuses only when an uncommitted file would be overwritten.
- Sizes: `frontend` 4,001 tracked files, `backend` 1,695, `scheduling-service` 136. Ignored folders (logs, cache, `target/`, `secrets/`) are not in a worktree, as with the root today.
- All three nested repos and the root have uncommitted changes, and `scheduling-service` is on a feature branch, not `dev`. The current Gate 2 rule refuses a merge when any file is dirty, so merging in `sei-office` fails today even for root-only tasks.

Design:

- At task start DALANG finds the top-level folders that contain their own `.git` (top level only). It creates the root worktree as now, then one worktree per nested repo at the same relative path, on branch `dalang/<task>` from that repo's checked-out branch.
- Paths stay root-relative (`frontend/application/...`), so the Lead's plan, `files_allowed`, overlap checks, verify commands, and agent prompts need no change.
- Checkpoints, changed files, scope checks, review diffs, and rollback run per repo and are joined with the repo prefix. The diff view labels each repo.
- Gate 2 merges each changed repo into its base branch, one commit per repo, matching the workspace rule "one commit per repo". When a later repo fails, repos already merged return to their pre-merge commit with `git reset --keep`, which keeps uncommitted work.
- The sandbox mounts each nested worktree's `.git` link file read-only, as it does for the root.
- Delegated subtasks get nested worktrees from the parent task's branches and merge back per repo.
- Out of scope: git submodules and nested repos below the top level.

| Phase | Name | Scope | Depends on | Size |
| --- | --- | --- | --- | --- |
| 1 | Data model | Schema v13 table `task_repos` (task, repo path, base branch, base SHA, branch, worktree path) and per-run checkpoint SHAs per repo | none | M |
| 2 | Worktree lifecycle | Detect nested repos, create and remove nested worktrees on start, stop, retry, cancel, merge, and cleanup; sandbox read-only binds | 1 | M |
| 3 | Checkpoints and scope | Per-repo checkpoint commits and hidden refs, joined changed-file list, scope check | 2 | M |
| 4 | Review and diff | Joined diff for the reviewer and the Work and Quick diff views, with repo labels | 3 | M |
| 5 | Merge gate | Per-repo dirty-overlap check, merge, push and pull request per repo remote, all-or-nothing return | 4 | L |
| 6 | Rollback and delegation | Rollback per repo, subtask worktrees and merges per repo | 5 | M |
| 7 | Proof and docs | Replay E2E with a nested-repo fixture, a live Quick task on `sei-office` touching `frontend/`, docs | 6 | M |

Milestones: phases 1 to 4 let a task edit and get reviewed across repos; phase 5 makes it mergeable; phases 6 and 7 complete the release.

Decided 23 Nov 2026: this ships as v0.9, before session protocols (now v0.10) and automation (now v0.11).

Decided 23 Nov 2026 by the owner:

- Base branch: each nested repo uses the branch checked out when the task starts, and the task merges back into that branch. This matches how the owner works with other CLIs, which edit whatever branch is checked out.
- Uncommitted changes at merge: a merge is refused only when an uncommitted file in the target repo is also changed by the task. Other uncommitted work stays in place. This applies to the root repo too.

Interim: v0.8.0 failed a task at start when its `files_allowed` pointed into a nested repo. Phase 2 removed that check now that nested worktrees are managed end to end.

### v0.10: session protocols and handoff

- Adapters move to the session protocols (Claude Code's stream-json session, `codex app-server`, ACP where agy supports it) behind a capability shape, keeping the one-shot CLI path as a fallback for any capability a provider lacks.
- Steer a running task with a message, and interrupt without losing the session.
- Context handoff on fallback: the next provider gets the brief plus a budgeted selection of the previous run (its requests, command results, and partial diff) instead of starting over.
- Native Windows OS confinement with a sandbox that meets the same tests; unconfined native execution is available in v0.7.3.

Scripted runs cover handoff from each of the three providers, including recent command output and the partial diff. Live sessions on Linux verified resume and interrupt for all three providers. Claude and Codex also passed live steering checks. The Windows MXC implementation runs local confinement checks before enabling the backend. It still needs a run on native Windows.

### v0.11: automation

- Scheduled and webhook-triggered runs (for example a nightly dependency update task), with HMAC-SHA256 signature verification (`X-Dalang-Signature-256` or `X-Hub-Signature-256`) on `/api/webhooks/:token` and optional per-automation auto-merge.
- Outside agents over MCP: Claude Code or Codex in a terminal can read projects, sessions, tasks, logs, and automations (`read-only`) or start/stop tasks, merge, reject, and trigger automations (`full-access`) through persistent hashed bearer tokens on the loopback-only `/mcp` endpoint, optionally scoped to one project.
- Managed in **Config → Automation** and over REST (`/api/automations`, `/api/mcp-tokens`), on schema v14. Automated and MCP-started runs each create a Quick session, so they go through the worktree, verify, review, and Gate 2 steps and stay visible in the UI. A trigger that arrives while another session has unfinished work is recorded as skipped.

### v0.14: general tasks (released in v0.14.0)

Status: released in v0.14.0 on schema v16 (phases 1 to 5). Unit, v15 to v16 upgrade, replay E2E (a `files` task without verify, and an `answer` task with a scope violation, accept, and reject), browser replay, and terminal room tests pass. Two live terminal-room runs on 25 Nov 2026 met every Done-when item; see the review table below. Not run: the web UI live, Codex as executor, macOS, and Windows.

Note on schema v16 columns: in the actual SQLite schema, `verify_command` and `verify_exit_code` live on `reviews` (not `runs`), and `automations` also stores `output_kind` and nullable `verify`. Migration v16 rebuilds `tasks`, `reviews`, and `automations` safely while preserving every existing row as a `files` task with its existing verify values.

#### Intent

DALANG should run work that is not code: writing and editing documents, research written up as a report, data clean-up, or a plan for an event. The team flow stays the same (the Lead plans, executors do the tasks, a checker and the reviewer judge the result, the user accepts). Users who do not write code should not meet coding words in the room, the web UI, or the wizard.

#### Where DALANG assumes code today

Read from source on 25 Nov 2026:

- Role names. The plan task role is `engineer` or `qa` (`PlanTaskRoleSchema`, `packages/shared/src/schemas.ts`). The seeded profiles are `coder-small`, `coder-medium`, and `coder-heavy`. The wizard, Config, and the terminal show "Coder, simple tasks (Bima)" and similar labels (`packages/web/src/i18n/*.ts`, `ROLE_LABEL` in `packages/cli/src/tui/team.ts`).
- Prompts. The Lead is told it is the "Lead architect" in Ask, Quick, and Discuss, and in Auto it may "delegate coding tasks" (`packages/core/src/services/lead.ts`). The seeded Lead role prompt says "the architect and planner of this project, not its coder" and asks for "a verify command that fails when the work is wrong" (`DEFAULT_ROLE_PROMPTS`, `packages/core/src/db/client.ts`).
- Verify is required. The plan task schema requires a non-empty `verify` command, and `tasks.verify` and `runs.verify_command` are `NOT NULL` in the database.
- Git is required. A project folder must be a git repository, or DALANG runs `git init` when the user ticks "Initialize git if missing" (`packages/core/src/services/project.ts`).
- Output is a diff. Every task runs in a git worktree, and the reviewer, the diff view, and Gate 2 all work on the task branch's diff.

A task whose result is a file (a report in Markdown, an edited CSV) already fits this flow in a git folder, apart from the required verify command and the coding words. A task whose result is only an answer, such as "compare these three suppliers", has no file to diff and nothing to merge.

#### Goals

- Neutral names in every user-facing surface, with stored ids unchanged.
- A plan task may have no verify command. The checker and the reviewer then judge the result against the acceptance criteria.
- A plan task may produce an answer instead of files. The answer is shown in the room and the web chat and saved in the project, and accepting it replaces the merge.
- Code projects behave as in v0.13: the same prompts for code work, the same verify, review, and merge.

#### Non-goals

- No project folder without git. DALANG keeps using git for checkpoints, rollback, and history of document work; "Initialize git if missing" stays the way in.
- No new tools for agents (web search, browsers, office files). Agents use what their CLI already offers.
- No renamed ids, profile names, routing keys, or API fields. Renaming stored values needs a migration and breaks saved automations and MCP clients for no user gain.
- No separate "general" product mode. The Lead decides per task.

#### Design

1. **Names (display only).** Labels (decided 25 Nov 2026):

   | Stored id | Label today | New label |
   | --- | --- | --- |
   | role `engineer`, profiles `coder-small`, `coder-medium`, `coder-heavy` | Coder (simple, medium, complex tasks) | Executor (light, medium, heavy tasks) |
   | role `qa`, profile `qa` | QA | Checker |
   | `lead`, `reviewer` | Lead, Reviewer | unchanged |

   The wayang names (Semar, Bima, Gatotkaca, Kresna, Srikandi, Arjuna) stay. Labels change in the web dictionaries (English and Indonesian), the terminal room and wizard, room report lines, `/help`, and the docs. The word "code" stays only where the action is about code, for example the diff of a code change.

2. **Neutral prompts.** The Lead prompts in `lead.ts` stop calling the Lead an architect and stop assuming a repository: Ask answers questions about "this project", Auto may "start tasks". The seeded role prompts are rewritten without coding words. `refreshDefaultRolePrompts` already replaces only prompts still equal to an earlier seed, so prompts the user edited are left alone.

3. **Optional verify.** `verify` becomes optional in the plan task schema and nullable in `tasks.verify` and `runs.verify_command`. With no command, the verify step is recorded as skipped (not passed), and the review prompt tells the checker and the reviewer to judge every acceptance criterion from the result itself. The Lead prompt keeps asking for a verify command whenever the work can be checked by a command, so code tasks keep one.

4. **Answer tasks.** A new plan task field `output`: `files` (default, today's behavior) or `answer`. An answer task:
   - runs in a worktree as now, so it can read the project files;
   - writes its answer to `.dalang/tasks/{id}/answer.md` and reports it in `task_result`;
   - must leave project files unchanged; a change is reported as a scope violation, as for `files_allowed` today;
   - is reviewed on `answer.md` instead of a diff;
   - at Gate 2 asks "accept" instead of "merge". Accepting copies the answer into the session history and to `.dalang/answers/{task-id}.md` in the main checkout, and removes the worktree. Rejecting works as today.
   The room, the web chat, and `/diff` show the answer text for answer tasks.

5. **Data model (schema v16).** `tasks.output_kind` (`files` or `answer`, default `files`); `tasks.verify` and `runs.verify_command` become nullable. Upgrade from v15 keeps every row as a `files` task with its command.

6. **Interfaces.** REST, MCP `start_task`, and automations accept the optional `verify` and `output` fields; omitting both keeps today's behavior.

#### Phases

| Phase | Name | Scope | Depends on | Size |
| --- | --- | --- | --- | --- |
| 1 | Names | Labels in web i18n (EN, ID), terminal room, wizard, Config, room reports, `/help`, docs | none | S |
| 2 | Prompts | Neutral Lead prompts and seeded role prompts, seed refresh for untouched profiles | none | S |
| 3 | Optional verify | Schema v16 nullable verify, skipped verify step, review prompt from acceptance criteria | none | M |
| 4 | Answer tasks | `output` field, `answer.md`, scope check, review on the answer, accept gate, room and web display | 3 | L |
| 5 | Proof and docs | Upgrade test v15 to v16, replay E2E for a no-verify files task and an answer task, live run, docs | 1 to 4 | M |

Milestones: phases 1 and 2 can ship alone as a patch release (names and prompts, no schema change). Phases 3 to 5 complete v0.14.

#### Done when

- A non-code goal in a new git folder (for example "write a two-page summary of these three PDFs, with a short comparison table") runs from plan to accepted result in the terminal room, with at least one answer task and one files task without a verify command.
- A code Quick task from plan to merge behaves as in v0.13, with verify and diff review.
- A search of the web dictionaries and the terminal labels finds no "Coder" or "QA" label.
- An app database upgraded from schema v15 keeps every task and run.

#### Decisions (made with the owner, 25 Nov 2026)

- Labels: Executor for the three task roles and Checker for QA, as in the table above. Lead and Reviewer keep their names.
- Phases 1 and 2 (names and prompts) ship first as a patch release on v0.13, before the schema work.
- Accepted answers live in `.dalang/answers/{task-id}.md` and in the session history, outside the user's files. A result the user wants as a project file is planned as a `files` task (for example `docs/report.md`), so it goes through review and merge like any other change.
- Scope line (25 Nov 2026, review): `{task-id}` is the task's database id, not its external id. External ids such as `T-001` repeat in every Quick, automation, and MCP session, so a file named by external id was overwritten by the next session, and the next `T-001` answer task was shown and reviewed against the old accepted answer.

#### Review against this plan (25 Nov 2026)

Gate after the fixes below: typecheck, tests, and build pass. Two live runs on 25 Nov 2026 are described in the Done-when rows; every Done-when item is met. Not run: the web UI live, Codex as executor, macOS, and Windows.

| Plan item | Result |
| --- | --- |
| 1. Names: Executor and Checker in web EN/ID, wizard, Config, terminal room, `/help`, room reports, docs; ids unchanged | Met. A grep of the web dictionaries and terminal labels finds no `Coder` or `QA` label. Fixed: five `coder` words left in `docs/USAGE.md`. |
| `@executor` and `@checker` aliases | Met, with `@coder`, `@engineer`, and `@qa` kept. |
| 2. Neutral Lead and seeded role prompts; refresh only untouched seeds | Met. `PREVIOUS_ROLE_PROMPTS` now holds a list per profile, so both older seeds refresh and edited prompts stay. |
| 3. Optional verify, recorded as skipped, review from acceptance criteria | Met. A null exit code no longer forces a failed review; room, web, and Guard show "skipped". |
| 4. Answer tasks: worktree, `answer.md`, scope check outside `.dalang/`, review on the answer, accept gate, room/web/`/diff` display | Met, with one deviation kept: `answer.md` sits in the session task folder (`.dalang/sessions/{session}/tasks/{id}/`) like `result.json`, with `.dalang/tasks/{id}/` used when there is no session. Fixed: accepted-answer file collision (scope line above), with a regression test that fails on the old code. |
| 5. Schema v16 | Met. `tasks.output_kind` and `automations.output_kind` added; `tasks.verify`, `reviews.verify_command`, `reviews.verify_exit_code`, and `automations.verify` nullable (the plan named `runs.verify_command`; the column lives on `reviews`). The upgrade test keeps every v15 row. |
| 6. REST, MCP `start_task`, automations accept optional `verify` and `output` | Met. MCP `start_task` without `verify` still falls back to the project integration command for `files` tasks. |
| Done when: non-code goal run live in the terminal room | Met on 25 Nov 2026, one run. The built CLI ran in a pseudo-terminal (150×45) with a scratch `DALANG_HOME` on port 4199, in a new git folder holding three supplier notes. The Lead (Claude Opus, Auto mode) planned one `answer` task and one `files` task, both without verify. Executor: Antigravity `gemini-4-hydrogen`; reviewer: Claude Sonnet. Both reviews recorded verify as skipped and passed. `y` at Gate 2 accepted the answer: saved to `.dalang/answers/{task-id}.md` and the session history, no commit on `main`, branch and worktree removed. `y` merged `docs/supplier-summary.md`. Both reviewers said they could not run `git status` in the worktree. Cause: the project sat under `/tmp`, and the bwrap sandbox mounts an empty `/tmp`, which hid the main repository's `.git` that the worktree link points to. Fixed: the sandbox mounts that directory back read-only (`sandbox.ts`), with a test that runs `git status` through real bwrap and fails without the fix. Projects outside `/tmp` were not affected. |
| Done when: code Quick task behaves as in v0.13 | Met on 25 Nov 2026, one live run in the terminal room (same setup, project under `/tmp` with a failing `node --test`). The Quick plan showed `executor · low` and `Verify: node --test`. Antigravity fixed `add()`, verify exited 0, and the Claude Sonnet review passed after its own read-only `git status` and `git diff` in the worktree (the `/tmp` fix above, now proven live). `/diff` showed the code diff, `y` merged, and both tests pass on `main`. |
| Done when: database upgraded from v15 keeps every task and run | Met. Unit upgrade test, plus a copy of a real v15 app database opened by the live run: tasks 15, runs 4, sessions 13, messages 62 equal before and after, task rows identical, all `files`. The original database stayed on v15 with an unchanged hash. |
| Outside this plan | Kept and tested (`v07-sessions.test.ts`): an Auto approval that discards a blocking session's unfinished work only after the user replies yes, and asks again when that work changed (`lead.ts`); and `recoverEmptyFailedWork`, which unlocks a failed task whose branch is gone and whose runs changed nothing (`executor.ts`). Fixed: the empty-work check allowed only `result.json`, so a failed answer task (which also writes `answer.md`) stayed locked; it now allows any file in the task's own artifact folder, with a test case that fails on the old rule. |

### v0.12, v0.13, v0.18, v0.19: terminal room, Auto, and chat apps

The terminal team room shipped in v0.12.0. The Telegram and Slack bridges remain draft plans. [Terminal user guide](USAGE.md#terminal-team-room)

#### Intent

`dalang` opens a chat room in the terminal where the user and every agent profile talk in one timeline, like a team thread. Each profile reports in its own role. The web UI moves to `dalang web`. The same room can then be joined from Telegram and later Slack, with one bot per role.

#### Decisions (made with the user, 24 Nov 2026)

- `dalang` with no subcommand starts the terminal room. The current web server becomes `dalang web`.
- The room is a team discussion: the Lead, coders, and reviewer post their own messages (brief and plan, task start, task finish with diff stats, verify result, review verdict).
- Chat apps: Telegram first (v0.18), Slack after it (v0.19), on one shared bridge core. Renumbered on 25 Nov 2026 when general tasks took v0.14, and again on 26 Nov 2026 when the v0.15 to v0.17 hardening phases came first.
- One bot per role on each chat app. Group chats are supported.
- Starting coders and merging are allowed from Telegram and Slack. The user accepted that an allowlisted chat account can run and merge code on the machine.

#### Terminal team room (shipped in v0.12.0)

Implementation:

- The terminal client is a thin client of the server API, as the terminal research above recommends, so session and gate logic stays in core and the two UIs cannot drift. `dalang` checks `/api/health` on its port: it attaches when a server is running and otherwise starts the server in the same process. One server writes the database. **Replaced in v0.14.12 (B30):** a server inside a room tied every other room and all running work to that terminal. The server now runs as its own background process.
- Ink (React for the terminal) renders the room, reusing the TypeScript stack and the `shared` types.
- Routing: a message without a tag goes to the Lead. `@<profile>` sends it to that profile: an idle profile answers in Ask mode (read-only), and a running coder receives it as a steering message (v0.10).
- Slash commands: `/mode`, `/model`, `/project`, `/resume`, `/new`, `/config`, `/wizard`, `/diff` (opens `$PAGER`), `/merge`, `/reject`, `/stop`, `/run`, `/finish`, `/web` (opens the browser on the same session), `/help`, and `/exit`. Gates are answered with a y/n prompt in the room.
- Compatibility for one release: `dalang --port N` or `dalang --no-open` without a subcommand still starts the web server and prints a deprecation line. When stdin is not a TTY, `dalang` runs `dalang web`. The Docker `CMD` changes to `dalang web --no-open`.
- Schema v15: `messages` gains `author_profile_id` and `kind` (`chat`, `report`, `question`, `gate`, `status`). The web chat shows the same feed.

Done when:

- In a TTY, `dalang` runs a Quick task from plan to merge with no browser.
- `dalang web` behaves like `dalang` in v0.11.
- Tests cover routing: untagged to the Lead, `@reviewer` while idle to Ask mode, `@coder` while running to steering.
- The room renders on Linux, WSL 2, macOS Terminal, and Windows Terminal.

Review against this plan (24 Nov 2026):

- Met: the first three criteria, on Linux. Rendering on WSL 2, macOS Terminal, and Windows Terminal is not yet verified.
- Added beyond the defaults: `dalang room --port <number>` opens the room against a server on another port, since `dalang --port` keeps starting the web server for one release. `/run`, `/finish`, `/help`, and `/exit` join the slash commands. Requested after the first build (24 Nov 2026) and added: the header shows the Dalang mark, the 5 hour and weekly limits per provider, the active Lead model, and the agents running now; the room opens on a new session, and `/resume` and `/new` replace `/sessions`; the first-run wizard, `/wizard`, `/config`, and `/model` work in the terminal; the mouse wheel scrolls the timeline.
- v0.12.0 adds live elapsed time and activity summaries, Markdown replies, keyboard prompt recall, and a configured Lead fallback for Claude quota errors in Ask.
- v0.12.1 streams Ask replies into the room as they are written (`lead.text` events, 50 ms batches), loads React's production build with incremental Ink rendering at 60 fps, and makes new chats follow the Lead set in Config instead of the provider and model copied onto the project. Stack decision and render budgets: [TUI_PERFORMANCE.md](TUI_PERFORMANCE.md).
- Gate answers: `n` leaves the item waiting. For a task waiting for merge, `n` does not reject it; discarding the work takes `/reject`.
- Steering a coder whose CLI session cannot take messages is refused with 409 before anything is written to the room.
- Not yet verified: turning on the Antigravity keyring consent from the wizard, and the braille mark on terminals other than the one used. Editing a role's backup CLI is not in the terminal wizard: it keeps the saved backup, or suggests another ready CLI, and the web Config changes it.
- `/model` applies to the Lead's messages only, not to `@profile` questions or to running coders.
- Seen in the live run, not part of this phase: the Antigravity reviewer could not run `git status` in the task worktree because the worktree's `.git` link pointed to a gitdir it could not see; the review still passed by comparing files. Whether earlier releases show the same is not yet verified.

#### v0.13: Auto mode and terminal improvements

- Auto is the default for new chats. The Lead chooses whether to answer, discuss, plan, or start a validated task plan, and may request approval for sensitive actions. The sensitive-action decision is model-driven, not a deterministic production or data access control.
- Independent tasks can run in parallel. Dependent tasks wait for prerequisite merges, and Auto resumes eligible tasks after a merge. Guard still requires the user's merge decision.
- Auto can commit explicitly selected files in the active checkout after a user request. It preserves unrelated staging and refuses partially staged selected files. Git hooks and commit signing are disabled by DALANG's safe Git configuration.
- Shift+Tab cycles composer modes, `/restart` restores the selected room, and `/mouse` toggles mouse capture. Team fallback targets are editable per role in terminal Config. The terminal and browser render streamed JSON answers as readable text.
- v0.13.2 adds terminal title status: a spinner while the selected session works and `*` while input is needed. Free-form question detection is heuristic; restoration of the previous title depends on terminal support.
- v0.13.3 adds `Esc` in the terminal room to stop all running agents, tasks, subtasks, and Lead turns, enables `auto_stop` in Auto mode, allows `/stop` while a Lead turn is in flight, hardens process-exit settlement on abort/timeout, and adds `/update [check|clis|all]` (plus `dalang update --clis|--all` and `POST /api/providers/update-all`) with a persistent restart notification after Dalang updates. The terminal room header, running-agent row, `/model`, `/config`, and setup wizard show resolved model names (for example `Claude Opus 5.5`) instead of CLI aliases.
- v0.13.4 runs the terminal title spinner at the room spinner's 120 ms pace and includes the v0.13.3 changes; v0.13.3 was published to npm without a GitHub release.
- v0.13.5 sets the process name to `dalang`, so terminals that append the running command to the tab title no longer show the full `node` path.
- v0.13.6 shows the chat title and project in the terminal title (`Fix login · shop`) without the `DALANG ·` prefix, since such terminals already append `dalang`.
- This release does not add a database migration. Live provider behavior and non-Linux terminals still require separate verification.

#### v0.18: Telegram bridge

Checked against the Telegram Bot FAQ and Bot API pages on 24 Nov 2026 (Bot API changelog dated 22 Nov 2026). Items marked "not yet verified" need the probe phase.

- Delivery: long polling with `getUpdates`, so the server stays loopback-only and needs no public URL. `getUpdates` does not work while a webhook is set, so the bridge calls `deleteWebhook` on start. Updates wait at most 24 hours. Two processes polling one token confirm each other's updates; Dalang warns when a second poller is seen (detection method not yet verified).
- One bot per role, each with its own BotFather token, stored in the database like automation secrets (SANDBOX documents this).
- Receiving in groups: a bot in privacy mode receives only commands addressed to it, replies to its messages, and messages sent through it, and bots never see other bots' messages (Bot FAQ). A plain `@lead_bot ...` message may therefore not reach a privacy-mode bot. Default: each role bot is a group admin or has privacy mode turned off (BotFather, or `setMySettings` with `can_read_all_group_messages` since Bot API 10.5; the bot is re-added to the group). Every poller then receives the same message; the server keeps one copy per chat id and message id and routes it by the mention entities and `reply_to_message`. The opt-in bot-to-bot mode is not needed, since the server sends every bot's messages itself.
- Group rules: a message without a tag gets no reply. A tag or a reply to a role bot's message goes to that role. A direct message to a role bot goes to that role.
- Sessions: in a forum supergroup each session gets its own topic (`createForumTopic` needs the bot to be an admin with `can_manage_topics`). In other chats one session is active per chat, switched with `/session`.
- Gates: inline keyboard buttons. `callback_data` holds 1 to 64 bytes, so buttons carry short ids. Merge and coder start are allowed.
- Access: pairing with a one-time code shown in the terminal room or the web UI, then an allowlist of Telegram user ids per chat. Messages and button presses from other users are ignored.
- Limits (Bot FAQ): about one message per second per chat and 20 messages per minute per bot in a group. Each bot gets a send queue, and coder progress edits one status message instead of posting new ones. Long diffs go as a document (uploads up to 50 MB).
- Not yet verified: whether typing `@` in a group suggests bot usernames.

#### v0.19: Slack bridge

Checked against Slack developer docs and Slack help articles on 24 Nov 2026.

- Socket Mode: the app connects out over a WebSocket and needs no public request URL. Each app needs an app-level `xapp-` token and a bot `xoxb-` token. Socket Mode apps cannot be listed in the Slack Marketplace, so each user creates the role apps in their own workspace.
- One Slack app per role, so each role is a real bot user that can be mentioned. Rejected: one app posting under custom names with `chat:write.customize`, because those names cannot be mentioned and Slack limits that scope to user-approved use.
- Sessions map to threads (`thread_ts`). Mentions arrive as `app_mention` events; whether a mention inside a thread fires that event is not stated in the docs (not yet verified).
- Gates: Block Kit buttons. Merge and coder start are allowed, with the same user allowlist as Telegram.
- Limits: about one message per second per channel for `chat.postMessage`. Free workspaces allow up to 10 apps (the role apps use three or four) and show 90 days of history; Dalang keeps its own history.
- Install: by default members can install apps. Workspaces with app approval turned on need an owner to approve each role app.

#### Phases

| Phase | Name                                                                                                             | Depends On | Size |
| ----- | ---------------------------------------------------------------------------------------------------------------- | ---------- | ---- |
| 0     | Probe: Ink rendering per platform; Telegram group delivery to admin bots; `@` suggestions; Slack thread mentions | none       | S    |
| 1     | Room feed in core: author and kind on messages, role reports, schema v15                                         | none       | M    |
| 2     | Mention routing: untagged to Lead, idle profile to Ask, running coder to steering                                | 1          | M    |
| 3     | Terminal client: timeline, composer with `@` completion, slash commands, y/n gates, `$PAGER` diff                | 0, 2       | L    |
| 4     | Command rename: `dalang web`, compatibility alias, Docker `CMD`, `doctor`                                        | 3          | S    |
| 5     | Bridge core and Telegram adapter: pairing, allowlist, dedupe, topics, buttons, send queue                        | 0, 2       | L    |
| 6     | Slack adapter on the bridge core                                                                                 | 5          | M    |
| 7     | Docs and release for each milestone                                                                              | 4, 5, 6    | S    |

Milestones: v0.12 is phases 0 to 4 (the terminal room), v0.13 is Auto mode, v0.18 is phase 5 (Telegram), and v0.19 is phase 6 (Slack). Phases 3 and 5 can run in parallel after phase 2.

### v0.15 to v0.17: reliability, speed, and agent tools (planned 26 Nov 2026)

Status: planned with the user on 26 Nov 2026. v0.15 and v0.15.1 are released in v0.15.1 (see the review under v0.15.1); v0.16 and v0.17 are not started. These phases come before the chat app bridges, which move to v0.18 and v0.19.

#### Intent

DALANG must be reliable and fast before other people use it, with the same experience in the terminal room (developers) and the web UI (less technical users). Bugs should be found by tests and recordings, not by user reports. Priority order: reliability, then speed, then new tools for agents (browser and connectors).

Not a goal: copying T3 Code as a whole (its workflow engine, remote access, phone apps, HTML visual replies, per-thread permission modes). See "Taken from T3 Code, and not" below.

#### Research: T3 Code, second pass (26 Nov 2026)

The 19 Nov research (above) compared features; most of them shipped in v0.8 to v0.14. This pass read the code at commit `be5b14d8` for performance patterns, per-CLI streaming, and cross-provider work.

| Area | T3 Code | DALANG today |
| --- | --- | --- |
| Live output | Command output bypasses the event store through a hub; clients subscribe only while a row is open, frames are coalesced every 100 ms, and a subscriber that falls behind gets the tail (`CommandOutputHub.ts`) | Every log line is broadcast to every socket for every project (`server/src/app.ts` `/ws`) |
| Payloads | Cold opens, history pages, and resumes are bounded in bytes and rows; raw tool bodies are left out; a CI test enforces budgets | Session detail returns the whole message history and is refetched on every `room.message` |
| Logs | Asynchronous, serialized writes | Run log lines are opened, written synchronously, and closed one line at a time (`executor.ts` `appendDalangLog`) |
| Database | Cursors and recovery queries must use indexes | No indexes on `messages.session_id`, `sessions.project_id`, `tasks.plan_id`, `runs.task_id`, or `reviews.task_id`; the session summary loads every message id to count them |
| Connections | A 20 s heartbeat (proxies close idle sockets at 60 s); clients reconnect | No heartbeat; the web UI does not reconnect after a server restart |
| Rendering | Fast-changing state lives outside large components; React Compiler everywhere; Markdown is split into blocks and only the last block re-parses while streaming; virtual lists | Web `App` calls `setState` per log line, so the whole tree re-renders; the room's `RoomApp` does the same for activity previews; the web Markdown re-parses the whole reply |
| Provider processes | One long-lived process per session: Claude Agent SDK, `codex app-server`, ACP; text and reasoning deltas coalesced at 50 ms; startup phase shown from protocol signals | A new CLI process per turn, resumed with `--resume` or `thread/resume`; Ask and Lead text batched at 50 ms (`lead.text`), but the web UI ignores it and shows whole messages; no streamed text for coder runs; no startup phase |
| Cross-provider work | Durable TypeScript workflows (Labs) with typed step results through `t3_submit_output` and two correction prompts; thread tools (`t3_thread_launch`, `send`, `wait`, `read`, `transfer`) with a permission ceiling and `clientRequestId`; child questions routed to the parent; a 16k-token portable handoff | The built-in brief → plan → executor → checker → gate pipeline already covers multi-stage work across providers; `delegate_task` is stricter (depth 1, `files_allowed` subset, review, merge into the parent branch) but has no idempotency key, and Antigravity executors get no MCP (`mcpServers: []` over ACP) |
| Browser | A Playwright Chromium run by the server outside the agent sandbox; agents get `preview_open`, `preview_snapshot` (accessibility tree with refs), `preview_act`, `preview_evaluate`, `preview_wait_for`, recordings; dev server ports are detected; private network addresses are blocked | None |
| Skills and MCP | The user's own skills, plugins, and MCP servers pass through to every provider | Claude runs with `--setting-sources project --strict-mcp-config`; Codex reads the user's `CODEX_HOME`; Antigravity reads its saved config, so access differs by provider |

Outside research on browser testing for coding agents (Nov 2026): Playwright drives flows and tests; Chrome DevTools MCP diagnoses performance and network; snapshot-and-ref CLIs such as Vercel's agent-browser use far fewer tokens than MCP servers (vendor figures, not verified).

#### Research: T3 Code, third pass, against the bugs of the v0.15 run (26 Nov 2026)

The first run of v0.15 from one prompt inside DALANG found more bugs. This pass read T3 Code at commit `b5592c60` for how it handles each one. Rule for v0.15 work: where T3 Code has a tested design for the same problem, follow it and cite the file in the task, instead of designing from scratch. In the run, the two task groups that failed review again and again (restart recovery and protocol replay) had each grown to thousands of lines on designs much larger than T3 Code's.

| # | Problem in DALANG | T3 Code | DALANG change |
| --- | --- | --- | --- |
| B10 | Auto started a 16-task phase, and later a 21-task replacement, without showing the plan or the executors first | Plan interaction mode: the agent proposes a plan (`proposed_plan`, `apps/web/src/components/chat/ProposedPlanCard.tsx`); nothing runs until the user chooses to implement it | Shipped in v0.14.7: an Auto plan with two or more tasks is saved as a draft and shown with the executor of each task; `y` starts it, a message revises it |
| B11 | A run that finished or stopped said nothing | Every thread has one status (working, needs approval, needs your input, done, failed) that drives the sidebar, the window title, and notifications (`docs/user/activity-log.md`, `thread-sidebar.md`) | Closing note in v0.14.5; the same status in the room title and the web tab is part of U1 |
| B12 | Questions and approvals were unclear: one line, no context, free-text "Reply yes or no" | Structured questions (`UserInputQuestion` in `packages/contracts/src/providerRuntime.ts`: `header`, `question`, options with label and description, `allowCustomAnswer`, `multiSelect`); a pending approval row names the action and says "Waiting for approval"; approvals, questions, and errors are always shown | Approval box in v0.14.6; Lead questions as structured choices (U3) |
| B2, R3 | Restart recovery tasks failed review four times, adding recovery intent tables and schema v18 | On startup, interrupted runs are ended, then continued in the same provider session with one fixed prompt: continue where you left off, and confirm an action that changes state did not take effect before repeating it. The continuation message id is derived from the run, so it is sent once; at most three continuations in five minutes; nothing continues while an approval is pending or the thread is archived (`apps/server/src/orchestration-v2/RestartContinuation.ts`, `ProviderRuntimeRecoveryService.ts`) | Shipped in v0.14.7 on this design |
| B6, R1 | Replay tasks grew to thousands of lines with timestamp ordering and causal inference | A replay transcript is a linear script: `expect_outbound` (the frame the client must send), `emit_inbound` (a frame from the provider, with `afterMs`), and `runtime_exit` (`packages/effect-codex-app-server/src/replay.ts`, `packages/provider-testing/src/replayTranscript.ts`) | R1 follows this format (below) |
| B1 | Codex Ask hung three minutes, and the fatal error was only in stderr | The last stderr lines are kept and attached to the error when the process exits (`packages/effect-codex-app-server/src/_internal/stdio.ts`, `makeStderrTail`) | Part of R2 |
| B7 | Raw JSON in streamed replies | No JSON answer inside the text: structured results go through a tool call (`t3_submit_output`) with two correction prompts | R8 fixed the parser; a submit tool is deferred |
| B8 | Waiting gives no feedback | Tool calls grouped into expandable summaries with command, status, and exit code; a "starting" phase from provider signals until the first output (`packages/client-runtime/src/state/threadExecution.ts`) | U1 as planned |
| B9 | A merge conflict stopped the run | Each thread works in its own worktree and lands through a pull request; parallel work is not merged automatically | Shipped in v0.14.7 (R9) |
| B13 | A fix round failed because the review asked for a file outside `files_allowed` | No file scope per task | Shipped in v0.14.7 (R10) |
| B14 | A new Auto plan in the same chat asked to discard "another session" that was this chat | One thread per task; a new message while it works is queued or steers it (`docs/user/composer.md`) | Fixed in v0.14.6 |
| B15 | Rows of the terminal room overlapped and the header lost its title line | No terminal UI | Fixed in v0.14.5 (tabs counted as zero columns) |
| B16 | While the Lead answers, the room ignores Enter for every command except `/stop` and `/exit`, with no message, although `/config` and `/model` are still suggested | A follow-up sent while the agent works is queued or steers the turn; provider slash commands wait for the turn to finish, and T3 Code's own commands such as `/model` work on any line (`docs/user/composer.md`) | U4 |
| B17 | An executor at work shows no detail, and the end of a task or run is easy to miss and does not say what changed | A finished turn folds under "Worked for {duration}" (`apps/web/src/components/chat/MessagesTimeline.logic.ts`), and the turn diff shows only that turn's own edits, commits, and conflict fixes (`docs/user/source-control.md`) | Detail while working is U1; the closing summary is U5 |
| B19 | A task that failed its last review round cannot continue on its work: Retry resets the branch, `/reject --requeue` deletes it, and the web UI offers no Resume | A thread keeps its worktree, and a follow-up message continues the work there; there is no review round limit | U7 |
| B20 | A run says it is waiting for an agent slot when a slot is free, and the room can keep showing it after the run has started | A "starting" phase comes from provider signals and lasts until the first output (`packages/client-runtime/src/state/threadExecution.ts`) | U9 |
| B21 | A failed integration run after a merge posts nothing in the chat, and in this repository it fails for a reason outside the merged code | Approvals, questions, and errors are always shown (`docs/user/activity-log.md`) | U8 |
| B22 | The Lead is not asked again while a run goes on: a task that fails its last review, a failed integration run, or the end of the run gets no assessment | Not compared | U10 |
| B23 | Only JavaScript dependencies were prepared in a task worktree: a Laravel project failed its build with no notice, and each agent set the project up again | The project declares setup scripts that run when a worktree is created (`docs/user/t3-json.md`); Claude Code and Conductor copy files listed in `.worktreeinclude`; Codex cloud caches the state after setup and runs a maintenance script on it | U11 |

#### Evidence from early use

Read from a copy of a maintainer's local database and logs.

| # | Problem | Evidence |
| --- | --- | --- |
| B1 | Codex Ask hangs for three minutes, then fails | 2 of 10 Codex turns ended with `Provider session timed out` after about 187 s; the only log line was `Codex's Linux sandbox uses bubblewrap and needs access to create user namespaces`, a fatal error DALANG did not recognize |
| B2 | Sessions left `working` | Two sessions stayed `working` after their runs failed or were stopped by a server restart; queued tasks do not resume after a restart |
| B3 | Verify fails in task worktrees | `tsc: not found`; the agent's `pnpm install` hit `EROFS` in the sandbox. Fixed in v0.14.4 |
| B4 | Nested repositories missing from a worktree | One run in a workspace with nested repositories; probably fixed in v0.9, to confirm in R6 |
| B5 | Slow Lead turns | Mean Claude 39 s (max 168), Codex 19 s, Antigravity 38 s |
| B6 | Tests do not catch B1 to B3 | `ReplayCliRunner` has no interactive stdin, so session protocols are never replayed; sandbox, real worktrees, and restarts are not covered |
| B7 | Raw JSON in streamed replies | The agent writes a progress message, then the JSON answer; the joined text does not start with `{`, so `liveReplyText` returns it raw (reproduced; four turns in the logs). Affects the room and the web UI |
| B8 | Waiting gives no feedback | The room shows only `Working`, `Thinking`, or `Running a command`: no target, elapsed time, step history, or startup phase |
| B9 | A merge conflict stops the run | During the v0.15 run, a change merged into the main branch while `restart-idle` ran touched the same test file. Merging the passed task failed with a conflict, the gate only showed the git error, and answering yes again failed the same way |
| B16 | Commands are ignored while the Lead answers | During the v0.15 run on 0.14.6, `/config` could not be opened while the Lead was writing. The Enter handler of the room returns early for every input except `/stop` and `/exit` while a message is being sent (from reading the code) |
| B17 | No detail while an executor works, no clear result at the end | Same run: one activity line while the executor works; the `Finished [task]` report is one paragraph styled like any other row, and the closing note of v0.14.5 holds only counts and task IDs |
| B18 | The terminal room lacks settings the web has | Parallel slots could be changed only in the web UI. `/config` has language, limits refresh, update checks, agent CLIs, and the agent team (provider, model, effort, fallback). From a quick check of the Config pages, it lacks the advanced profile fields, adding a profile, task routing rules, and automation (schedules, webhooks, MCP tokens). Other pages are not compared yet |
| B19 | No way to continue after the last review round | `webhook-delivery-id` was `review_failed` after round 2 with one specific finding left. From reading the code and the room commands, the choices were to start again from nothing (Retry, or `/reject --requeue`, which deletes the branch and worktree) or to merge with the finding open. The server accepts a resume for this status, but neither the room nor the web UI offers it |
| B20 | A misleading slot wait | With two slots, both fix rounds logged `Waiting for parallel slot on antigravity (max 2)` and then started; the room showed `Waiting for an agent slot`. From the code, a run without a pre-acquired slot writes that line before it asks for one, even when one is free. The text also does not say what holds the slots: the count is per provider account, the limit per profile |
| B21 | Integration failures are silent and partly false | In the v0.15 run, the integration run after a merge (`pnpm test`) failed with 213 core tests passed and 2 failed: both sandbox tests, with `bwrap: No permissions to create a new namespace`. From the code, the integration command runs inside the DALANG sandbox, so a test that starts its own sandbox cannot. `pnpm test` stopped at the core package, so the server and CLI tests did not run. No chat message was found; on `integration.finished` the room only reloads its data. Three earlier integration runs also failed (one with exit 124, a timeout); their causes were not checked |
| B22 | Nobody watches the run as a whole | From the code, execution never starts a Lead turn. The Lead plans, then works again only when the user sends a message. Verify and review judge one task at a time |
| B23 | Worktree setup knows one stack | In a Laravel project, `npm run build` failed in two task worktrees at `artisan`; the log said the agent continues without it, and both agents installed the PHP dependencies themselves |
| B24 | Antigravity activity is not shown | The room stayed on `Installing dependencies` while two Antigravity agents ran commands. From the code, their `sessionUpdate` lines were not recognized |
| B25 | Tasks take two to three times a single CLI run, and a run stops for hours | Measured on the v0.15 run (56 runs, 16 tasks, from the database and run logs): runs, reviews, and Lead turns were busy for 220 minutes, while eight gaps of more than 5 minutes with nothing running added up to 1,241 minutes, mostly a stopped run waiting for the user. Only 3 of 16 tasks passed their first review, so most tasks ran a fix round (4 to 15 minutes) and a second review. Of 251 executor minutes, about 46 were spent waiting for an agent slot while the limit was 1, counted as run time. Antigravity averaged 15 seconds per tool call and about 33 calls per run, with up to 23 re-reads of the same files. Setup in this repository took about 16 seconds. Run logs have no timestamps, so the slot wait is estimated from overlapping runs. A small task in a new project (add a discount function with tests), run twice each way with the same executor model (Antigravity `gemini-4-hydrogen`): DALANG Auto took 105 and 104 seconds (Lead 30, executor 46 to 52, review 23 to 26), the CLI alone 36 and 33 seconds. Both passed the same six hidden checks. The executor run itself took about 15 seconds longer inside DALANG. A time split per run (P4) then showed that DALANG's own work before and after the agent takes about 0.4 seconds: the rest of that difference is inside the agent's turn (starting the CLI session, its closing message) and run-to-run variance. Asking the executor to review its own work first added 15 to 25 seconds to this small task, which passed its first review without it, so that check is limited to medium and high tasks |
| B26 | Multi-line text broke the terminal room, and agent reports showed raw Markdown | In 0.14.11 a reviewer finding with 11 line breaks was one list entry, so the room drew more rows than it counted: leftovers over other text and a broken composer. The same held for the context of a question box, which also did not fit an 80x24 terminal. Reproduced and fixed in a pseudo-terminal at 80x24, 120x36, and 200x50. **Fixed in v0.14.12** |
| B27 | A continue question repeated after every `y` | In the v0.15 run, a task shared four files with a running task, so continuing it was refused and the room asked again. **Fixed in v0.14.12** |
| B28 | A pnpm setup command fails after a snapshot restore | In the v0.15 run, `pnpm install --frozen-lockfile` exited with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`: the new throwaway store made pnpm remove the restored `node_modules`, which it refuses without a terminal. Reproduced with pnpm 10.34.9. **Fixed in v0.14.12** with `CI=true`. The snapshot saves little for pnpm, since pnpm rebuilds the folder |
| B29 | An untracked `PROJECT.md` is missing from task worktrees | In the v0.15 run a task failed: the executor prompt says to read `PROJECT.md` first, and the file DALANG wrote at the project root was not committed, so the worktree did not have it. **Fixed in v0.14.12:** the executor is told where the file is; it is not copied, since a copy would count as a task change |
| B30 | Closing one terminal stopped work started from another | In 0.14.11 the first room ran the server inside its own process and later rooms attached. Closing it stopped three runs within seven seconds, and the other room showed `fetch failed` for every answer. Reproduced with two rooms in pseudo-terminals. **Fixed in v0.14.12:** a background server in its own session |
| B31 | DALANG committed its own files into the user's repository | In a Laravel project, nine `.dalang/sessions` JSON files reached the development branch through task commits and made the project's format check fail. **Fixed in v0.14.12:** task commits leave `.dalang/` out, artifacts are copied to the project folder, and `.dalang/` is ignored |
| B32 | Nothing ran the project's own checks | The same project: verify ran three test files and a type check, and the check after merge was skipped twice (`none configured`) without a word in the chat, so the project's CI command never ran. **Fixed in v0.14.12:** an approved project check runs with each task's verify and after merge, and the chat says what happened |
| B33 | The reviewer never saw the reference image and nothing showed what went unchecked | The reviewer wrote that it could not find the reference screenshot and did not render the page, and passed the task; another tool then found a layout problem. **Fixed in v0.14.12:** reference images reach executor and reviewer, and unchecked items appear in the report and the merge question. Rendering a page is still not possible (v0.17) |

#### Decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | Reliability (v0.15), speed (v0.16), agent tools (v0.17); Telegram and Slack bridges move to v0.18 and v0.19 | A bridge adds an entry point that inherits every core bug; fixing the core once serves the room, the web UI, and the bridges |
| D2 | Every bug is fixed with a replay test that fails before the fix | T3 Code's practice: real transcripts through the real server, adapters, and database |
| D3 | Room and web parity through a feature inventory with approved exceptions, and one scenario list tested in both | Developers use the room, other users the web UI |
| D4 | Browser for agents: a DALANG-managed browser daemon outside the sandbox, called through a CLI with snapshots and refs, plus browser evidence at the merge gate | Works for all three providers through the shell, uses the fewest tokens, and keeps Chromium out of nested user namespaces; evidence at the gate fits DALANG's pipeline |
| D5 | Third-party connectors: a per-project MCP allowlist passed the same way to all three providers; Claude's isolation stays | Results must not change when fallback switches provider, and unapproved MCP servers must not run |
| D6 | Internet access: no new feature; verify per provider in R6 (shell network, Claude WebSearch, Codex `web_search`) | The sandbox does not cut the network |
| D7 | WebSocket: subscribe per project and per run through messages on one socket | The room and the web UI switch projects often |
| D8 | SQLite `synchronous = NORMAL` and `busy_timeout = 5000` | Safe with WAL; important state is also in git |
| D9 | Long-lived CLI processes (K5) only if the K1 baseline shows cold starts above about 1.5 s per turn | Large and risky; decide with numbers |
| D10 | Deferred: prompt links, a cheap model for titles and commit messages, compaction hints, subtask questions to the parent, and readable handoff remainders | Not reliability or speed work; revisit after v0.19 |

#### v0.15: reliability and parity

Done when: B1, B6 to B8, B12, B16 to B22, and B25 are closed, each with a replay or unit test that failed before the fix; items R1, R2, R5, R7, R8, U1 to U5, U7 to U10, P1 to P4, and F6 are in place (R3, R9, and R10 shipped in v0.14.7), and R1 follows the T3 Code design named in its row; and typecheck, tests, and build pass. B3 was fixed in v0.14.4, B5 belongs to v0.16, and B4 is confirmed in R6. Everything in this list can be done and checked inside the repository, without live providers. Live verification is R6 below and is not part of the implementation work.

| Order | Item | Scope |
| --- | --- | --- |
| 1 | R8 | Raw JSON fix (B7): `liveReplyText` finds the JSON answer anywhere in the text (after a progress message or inside a fence); text before it is a progress message, not the answer |
| 2 | R2 | Fatal provider errors fail fast (B1): per-adapter fatal stderr patterns end the turn with a message and a fix, and every failed or timed-out turn shows the last stderr lines, as T3 Code's `makeStderrTail` does. Find the cause of B1 (Codex's own sandbox in `app-server`, Ask running without DALANG's bwrap, or AppArmor blocking unprivileged user namespaces) |
| 3 | R3 | Startup recovery (B2), following T3 Code's `RestartContinuation.ts`. **Shipped in v0.14.7** (outside the v0.15 run): a `working` session with no live run returns to idle with one chat note (`restart-idle`), and a task a restart cut short continues on its branch, in the same CLI session when there is one, with one fixed continue prompt; at most three continuations in five minutes. Nothing left for v0.15 |
| 4 | R1 | Session protocol replay (B6), in T3 Code's format (`effect-codex-app-server/src/replay.ts`): a transcript is a linear list of `expect_outbound` (what DALANG must write to stdin, compared after removing ids listed per provider), `emit_inbound` (a stdout line, with an optional delay), and `exit`. `recordings.mjs` converts a recording into this list once; the runner does not reorder or infer. Already merged: `replay-matching` |
| 5 | U1 | Waiting view (B8), the same in the room and the web UI: header (role, provider, model, elapsed time), start and resume phases from protocol signals, steps with targets (file, search pattern, command) and durations, agent progress messages as dimmed rows, the streamed answer below; finished steps fold into one expandable summary. It covers every running role: Lead, executor (including fix rounds), and reviewer, with one block per run when several run at once |
| 6 | U2 | Token streaming in the web UI from `lead.text` |
| 7 | R5 | Room and web parity (B18), in four parts. (a) Inventory, done first: every web page, setting, and action is paired with its terminal room counterpart, as a list kept in the repository and shared by the tests. It covers at least Config, project settings, Work, review and merge, history, and Statistics. (b) Close the gaps: first the advanced profile fields (parallel slots, account folder, permission mode, review rounds, timeouts, role prompt), adding a profile, and task routing rules, because they change how a run goes; then schedules, webhooks, MCP tokens, and every other gap the inventory finds. (c) Exceptions: only the theme, the app password, and factory reset stay web only; a new exception needs the user's approval and a written reason here. (d) Checks: a test fails when a web setting or action has neither a terminal counterpart nor a listed exception, and one scenario list is used by `browser-replay.test.ts` and a room test in a pseudo-terminal, with the same transcripts |
| 8 | R7 | Small reliability items: asynchronous run logs; foreign-key indexes, `busy_timeout`, and `synchronous = NORMAL` (schema v17); WebSocket heartbeat and reconnect; `client_request_id` for `delegate_task`; webhook dedupe by delivery id |
| 9 | F6 | `/triage` in the room and "Report a problem" in the web UI: an Ask session with the version, OS, `dalang doctor`, recent redacted server logs, and a recording summary if any; the agent asks before opening an issue |
| 10 | R9 | Merge conflicts (B9). **Shipped in v0.14.7**: a conflicting merge into the main branch goes back to the task. DALANG merges the main branch into the task branch, commits the conflict markers, moves the task's base, and continues the task with a note naming the files; verify, review, and the merge gate run again. Nested repositories still stop at the git error |
| 11 | R10 | Scope requests (B13). **Shipped in v0.14.7**: an executor that needs files outside `files_allowed` reports them in `needs_files` with status `blocked`; the room and the web UI ask the user to allow them, and on yes they join the task's scope and the task continues on its branch |
| 12 | U3 | Structured questions (B12), in the shape of T3 Code's `UserInputQuestion`: the Lead can return `question` with a header, the question, and options (label and description), plus whether a custom answer or several choices are allowed. The room shows a numbered choice list in the approval box, the web UI shows buttons, and the answer goes back to the Lead |
| 13 | U4 | Commands while busy (B16): in the room, `/config`, `/model`, `/help`, `/diff`, and other commands that only read or change settings work while the Lead answers or a task runs; a model change applies to the next message. A command or message that has to wait is refused with a visible reason and stays in the composer. No message queue in v0.15. The web UI follows the same rule |
| 14 | U5 | Result summary (B17), in the room and the web UI: a finished or failed task shows one block, set apart from log rows, with the outcome, what was done, the changed files with line counts, the verify and review results, the duration, and the next step. The closing note of a run repeats the outcome and one summary line per task. Built from stored task results, reviews, and diffs, with no extra model call |
| 15 | U6 | Role names for the seeded profiles. **Done outside the v0.15 run, ships with v0.15**: do not plan a task for it. `coder-small`, `coder-medium`, `coder-heavy`, and `qa` are now `executor-light`, `executor-medium`, `executor-heavy`, and `checker`. v0.14.0 changed only display labels, so the old names still showed as authors, in plans, and in mentions. Schema v18 renames a seeded profile that still has its old name; ids stay, and old names still resolve in mentions, saved plans, automations, and MCP calls. This replaces the v0.14.0 non-goal of keeping profile names |
| 16 | U7 | Continue fixing (B19), in the room and the web UI. **Done outside the v0.15 run** except the warnings in the last sentence: do not plan a task for the rest. It also covers a failed or stopped task, and a profile can now allow up to 6 review rounds. The design: a `review_failed` task can run one more fix round on its own branch and worktree, with the open review findings and an optional note from the user, in the same CLI session when there is one and a fresh session when the profile's provider changed. Verify and review run again, and the merge gate is unchanged. Each use needs the user's request, so the automatic round limit still holds. Retry and reject stay, and both say that they delete the task's work before they run |
| 17 | U8 | Integration results (B21), in the room and the web UI: every integration run posts its result in the chat and the web UI; a failure shows the command, the exit code, the failing output, and which packages did not run. A failure caused by the sandbox is reported as an environment problem, not as a fault of the merged code, and a check that needs to start its own sandbox has a way to run that the user approves; DALANG never leaves the sandbox on its own. Already done outside the v0.15 run: the two tests that start their own sandbox now skip only that real run inside a sandbox, so `pnpm test` passes there and the final v0.15 verify can pass |
| 18 | U9 | Slot waits (B20), in the room and the web UI: a run says it waits for a slot only when none is free (B20), names the account, how many runs hold it, and the profile's limit, and drops the text as soon as it gets the slot; a task that waits is shown as waiting, not running |
| 19 | U10 | Run supervision (B22): when a task fails its last review or fails, when an integration run fails, and when the run ends, the Lead gets one turn to assess the state and propose next steps. It changes nothing without the user's approval, the turn does not replace the plan or delete work, and it uses quota only at these events |
| 20 | U11 | Task worktree setup per project (B23, B24). **Done outside the v0.15 run**, shipped in v0.14.11: do not plan a task for it. An approved setup command and local files, proposals from files the repository already has or from the Lead, snapshots with an optional maintenance command and a reset, setup results and duration in the room, a setup note in the executor prompt, and live Antigravity activity |
| 21 | P1 | First-round pass rate (B25): the executor prompt carries what the reviewer will check (the acceptance criteria, scope, and the review checklist), and the reviewer can rerun the verify command in its read-only workspace (it failed to write Vitest's temporary files in several reviews). Target: most tasks pass their first review, measured on recordings. **Started outside the v0.15 run:** the executor of a medium or high task and of every fix round gets the reviewer's checklist (each criterion against the actual change, edge cases and error paths, callers, tests that would fail without the change), and the reviewer is told that DALANG already ran verify, so it does not try again in its read-only workspace. Not measured yet: the first-review pass rate on real tasks. Benchmark tasks passed their first review either way |
| 22 | P2 | Light review for small tasks: a task the Lead marks low complexity, or a Quick task, runs verify and one review round and stops at the merge gate with the findings instead of starting an automatic fix round; the user chooses whether to continue (U7) |
| 23 | P3 | Plan shape before approval: the approval view shows the longest dependency chain and the tasks that hold back the most others (for example "replay-runtime holds 18 of 22 tasks"), and the Lead prompt asks for depends_on only where a task needs another's result |
| 24 | P4 | Time per step: each run records when setup, the slot wait, the agent, verify, and review start and end, and run logs get timestamps. The room and the web UI show the split for a task, and statistics show it per project. A task's run time no longer includes its slot wait. **Started outside the v0.15 run:** each executor run ends its log with `[dalang] Time:` (total, slot wait, worktree setup, agent, DALANG's own work). Left: timestamps on every log line, review and verify times, the room and web display, statistics, and run time without the slot wait |

Items added while the first v0.15 plan was running (the R5 expansion and U7 to U10) go into a follow-up plan, one or more small tasks per item, in this order: U8, so that later merges are checked correctly; the R5 inventory; U7; U9; the rest of R5; and U10 last, because it builds on U7 and U8. The speed items follow B25: P4 goes right after U8, so that every later change is measured; then P1, P3, and P2.

##### R6: manual verification by the operator

Not a task for the Lead or the executors. After v0.15 is released, the user runs structured dogfooding: Ask, Quick, and Full × Claude, Codex, and Antigravity × room and web, on scratch copies of three real repositories (one of them this repository, one a workspace with nested repositories), with `DALANG_RECORD_DIR` set. It uses live providers and quota. It includes internet access per provider (D6) and confirms B4. Every failure becomes a fix and a replay transcript.

#### v0.15.1: context between tasks (planned 27 Nov 2026)

Ideas taken from [agent-orchestration](https://github.com/madebyaris/agent-orchestration) (MIT), an MCP server in which agents share memory, claim tasks, lock files, and record research and handoffs through tools they choose to call. DALANG takes the ideas, not the code or a dependency, and enforces them itself: an agent that skips a tool call must not be able to skip them. Read from its README and file list on 27 Nov 2026; its code was not studied.

Why: in the v0.15 run 13 of 16 tasks failed their first review, executors read the same files again up to 23 times in one run, and a later task's executor sees only merged code, not what earlier tasks decided or found (B25). Starts after P4, so that every item below is measured against the v0.15 numbers.

| Order | Item | Scope |
| --- | --- | --- |
| 1 | C1 | Shared decisions and findings: `result.json` gains `decisions` and `findings` (short items: what was decided and why, traps found, conventions confirmed). DALANG stores them per session and adds the ones that touch a task's files or goal to its prompt, with a size limit. The user sees them in the room and the web UI and can remove one. Nothing is written into the user's repository (B31) |
| 2 | C2 | Research before editing, for medium and high tasks: the executor first writes what it understands, the files it will change, and the edge cases, then edits. DALANG keeps it with the run and shows it, and the reviewer gets it. Measured against P1 alone: kept only if it lowers fix rounds by more than it adds to run time |
| 3 | C3 | Handoff notes: when a task stops, fails, or ends a fix round, the executor records what is done, what is left, and why. A continued task (U7), a task restarted after a server restart (R3), or a task moved to another provider gets the notes, not only the reviewer's findings |

Not taken: agents registering themselves, claiming tasks, and locking files through MCP calls (DALANG assigns tasks, and `files_allowed` with the overlap rule does the locking, without extra agent turns); complexity from keywords (the Lead sets it); per-task Markdown documentation in the repository (U5 covers the summary, and B31 keeps DALANG's files out of the repository).

Done when: C1 to C3 are in place with tests, each executor prompt stays within a stated size limit, and a recorded run of comparable work shows fewer fix rounds or fewer re-reads per run than the v0.15 baseline, with the time split from P4.

Decided 30 Nov 2026: the first two parts are met. The third, the comparison with the baseline, no longer holds back the release of v0.15 and v0.15.1. It becomes the evaluation below. Until then both ship as working, with their benefit not yet shown.

##### Evaluation after the v0.16 run (decided 30 Nov 2026)

**When.** After phase v0.16 has been run inside DALANG, using a build that has v0.15.1 (see "Running these phases from DALANG"), with `DALANG_RECORD_DIR` set.

**How.** The same script for the baseline and for the new run: `node scripts/measure-run.mjs --session <id> [--session <id>]`. It reads the database read-only. Check it first with `--self-test`.

- *Fix rounds per task:* fix runs divided by the tasks that reached a review.
- *Re-reads per run:* reads of a file after its first read in the same executor or fix run. A read is a file tool call, or a file named by `cat`, `sed`, `head`, `tail`, `nl`, `rg`, `grep`, `awk`, or `less` itself. Writes, in-place edits, file listings, and files merely named by another program do not count. Another line range of the same file does count.

**Baseline** (the v0.15 run, sessions `96f0cfd7` and `a4d42978`: 56 runs, 16 tasks, executors all Antigravity), measured 30 Nov 2026:

| Measure | Baseline |
| --- | --- |
| Fix rounds per reviewed task | 13 / 15 = 0.87 |
| Re-reads per executor run: mean, median, highest | 6.1, 4, 30 |
| Re-reads as a share of all reads | 37.5% |
| File reads per run, tool calls per run | 16.3, 21.7 |
| First review passed | 3 of 15 reviewed tasks |
| Executor time, review time | 251 min, 39 min |

29 executor and fix runs are in the re-read figures; one run without any tool call is left out. The totals match B25, which was measured separately (56 runs, 16 tasks, 3 first reviews passed, 251 executor minutes). B25's "up to 23 re-reads" is the highest count from the file read tool alone; the 30 here adds shell reads.

**Decision.**

- If fix rounds per task **or** mean re-reads per run is lower than the baseline, C1 to C3 all stay.
- If neither is lower, C2 is removed first. C1 and C3 are looked at again only on evidence that they do harm, for example a wrong decision carried into later tasks.

**Limits on the comparison.** Re-reads depend on the CLI, so they are compared only between Antigravity runs (`rereadsByProvider` in the output); other CLIs are reported beside them. With fewer than 10 reviewed tasks, or fewer than 10 Antigravity executor runs for the re-read figure, that measure is inconclusive and the decision waits for the next phase. The result decides whether to keep the features; it does not show that they caused a change, since other things changed after the v0.15 run, such as the executor's self-check (P1).


##### Review against this plan (30 Nov 2026)

Covers v0.15 and v0.15.1: commit `0785278` and the uncommitted v0.15.1 work on top of it. Checked by reading the code against each item, the full gate (typecheck, 294 core, 23 server, and 79 CLI tests passed, 2 skipped, build), strict parity mode, `/brief`, `/plan`, and `/context` in a real Linux terminal, and a headless browser run of the built web UI with a fake agent (shared context panel, research card, live executor block with finished steps, handoff card; no console errors on the checked page, no horizontal overflow at 390px). The live check below used real agents.

Fixed in this review. Items marked * have a test that was seen to fail on the earlier code.

| Item | Gap | Fix |
| --- | --- | --- |
| R7 * | Security: a webhook delivery ID, which is not signed, replaced the signature replay check, so a captured request could start any number of runs under new IDs | A used signature never starts another run. Used signatures are stored, so a restart keeps them. A repeat of a known ID still returns its run |
| U1 | The web UI showed live steps for the Lead only; executor, fix, and reviewer progress was dropped | One live block per running task in Work and Quick |
| U1 * | A Claude tool step was never marked finished: no duration, nothing in the finished list | Claude tool results close their step |
| R5 | The room could not edit a draft brief or add, edit, delete, or reorder draft tasks, while the inventory said parity | `/brief` and `/plan` |
| R5 (d) * | Nothing failed when a web action had no room counterpart: the inventory is typed by hand. Two of its scenario IDs did not exist | A test compares the API calls of both clients, with a reason for each web-only call; unknown scenario IDs fail |
| F6 * | The triage report read the server log from a path nothing writes, so it never held a log; of `dalang doctor` it had four checks and no agent CLI | Reads `logs/server.log`; adds each agent CLI's version and login state, without account details |
| P3 | The Auto plan prompt, the usual path for a whole phase, still asked for `depends_on` for serial work | Asks only where a task needs another's output or files |
| C1 * | A removed item came back when a later run reported it again; items and notes of discarded work reached later prompts | Removal is kept (`removed_at`, schema v21); retry from scratch, reject, discard, and rollback drop the task's items and notes |
| C2 * | A note written after editing, or sent with the result, was given to the reviewer as written before editing | It is labelled by what DALANG can tell from file times |
| C3 * | A stop during verify or review left no handoff; a restart note claimed no edits although DALANG had not looked | Both fixed |
| Size limit * | Cutting the middle of a long prompt could cut the result schema (4,734 characters against a 4,500 character tail), and a provider switch appended up to 6,000 characters of diff after it | Optional blocks shrink first, the result format is never cut, and a switch uses only the room left |
| C1 web | The panel showed nothing when loading failed, and every button was named only "Remove" | Error with retry; each button names its item |
| R2, B1 * | The rule meant to end a hung Codex turn never matched real output: Codex adds a time, colours, and a full stop. The line is also only a startup warning, so a rule that matched would have stopped healthy turns. The integration check called any failure that printed it a sandbox problem | Both rules removed. A hung turn still shows the line with the other stderr lines; real `bwrap:` failures still end at once |
| B16 | No test covered commands while the Lead answers | A room screen test: `/config` opens, a message is refused with a reason, and the draft stays |

Kept, with the reason:

| Item | Difference | Reason |
| --- | --- | --- |
| U1 | The room shows the number of finished steps, without durations or an expandable list | One line per run keeps the layout stable; `/history log <runId>` has the detail. Needs the user's decision if the same view is required |
| R5 (d) | The shared room and browser scenarios cover Ask, a structured question, a profile setting, statistics, and triage, not plan approval or the merge gate | Those two need an execution replay in both suites; they are tested separately |
| C2 | DALANG cannot make an agent write the note before editing | That needs a separate agent turn, which costs more time than C2 is measured against. A missing or late note is labelled; file times cannot see a file edited both before and after the note |
| P1 | The reviewer does not rerun verify | Decided during v0.15: DALANG already ran it, and the read-only workspace cannot |

**Done-when proof for the v0.15 bugs** (30 Nov 2026). "Earlier code" means today's test run on the tree before the fix. "Switched off" means the fix was disabled in today's code, for tests whose earlier tree lacked the API they call.

| Bug | Proof that the test fails without the fix |
| --- | --- |
| B1 | Switched off: the `bwrap:` fatal rules (8 tests; the turn ends only at its time limit). The Codex part of the old fix is covered by the R2 row above |
| B6 | Earlier code: the 8 interactive replay regressions fail |
| B7 | Switched off: the progress text stays in front of the answer |
| B8 | Switched off: no phase or step is read from protocol lines |
| B12 | Earlier code: the structured question is not stored |
| B16 | Switched off (only `/stop` and `/exit` allowed): the new room test fails. In the web UI, checked in a browser: while the Lead answers, the draft stays, sending is disabled with the reason shown, and the model picker and Config still work |
| B17 | Earlier code: the closing note has no line per task |
| B18 | Switched off (`/profile`): the room command test fails. The API parity test also fails on the earlier room client |
| B19 | Switched off (continue starts over): the continue test fails |
| B20 | Earlier code: no correct slot-wait report |
| B21 | Earlier code: a sandbox failure is not classified |
| B22 | Earlier code: the Lead gets no supervision turn |
| B25 | Earlier code: the executor prompt has no reviewer checklist. This proves the change, not a better pass rate |

**B1 cause.** The plan listed three guesses for the line in the hung turns' logs: Codex's own sandbox, a missing DALANG sandbox, or AppArmor. A probe with no model turn (`initialize` and `thread/start` only, Codex 0.172.0) prints the line inside DALANG's sandbox and not outside it, and both calls succeed either way. In stored run logs, 30 reviews that printed it still reached a verdict. So the line comes from Codex checking its own sandbox inside DALANG's, which DALANG does not use, and it did not cause the hang. The two hung turns of 25 Nov stored nothing but this line, and the next attempts, minutes later, answered normally. What made them hang cannot be found from that evidence: no protocol frames were recorded.

**Live check** (30 Nov 2026). Four chained `medium` tasks in a new plain Node project, run once with C1 to C3 (A) and once with them switched off (B), at the same time, with real agents: Codex `gpt-6.1-terra` as executor, Claude Code as reviewer (cross-model review), and the user's profile settings copied into a new database. The plan was inserted approved, without a Lead turn.

| Measure | A (with context) | B (without) |
| --- | --- | --- |
| Reviews passed in round 1 | 4 of 4 | 4 of 4 |
| Fix rounds | 0 | 0 |
| Hidden checks on the merged result | 8 of 8 | 8 of 8 |
| Executor time, then review time | 431 s, 91 s | 444 s, 88 s |
| Whole run | 597 s | 601 s |
| File reads per executor run, then repeat reads per run (`scripts/measure-run.mjs`) | 8.25, 0 | 8.75, 1.0 |
| Decisions and findings stored | 15 | 4 |
| Largest executor prompt (limit 24,000 characters) | 11,292 | 8,276 |

- C1: the prompts of T-002 to T-004 in A held the shared block; none in B did.
- C2: all four research notes in A were written before the edits. In B, without the instruction, the executor still sent research with its result, because the result schema has the field; DALANG labelled it as possibly written afterwards and passed it to the reviewer. B also stored four decisions that way, and used none. So B is a control for the instructions and the shared block, not for the schema.
- C3: a fifth task in A was stopped after 35 seconds and continued. The stop left a note, the next prompt held it and the shared block, and the task passed its first review.
- The hidden checks were first written for amounts in cents. Both variants had made the ledger take amount strings, which the task text allowed, so the checks were rewritten for that interface before scoring.

What it shows: C1 to C3 work with real agents. It does **not** meet the v0.15.1 done-when: these tasks do not compare with the v0.15 run, and with no fix round in either variant there was none to save. A re-read files less often than B, on four tasks and one run, which is too little to credit the context. By the C2 rule (keep it only if it lowers fix rounds by more than it adds to run time), no fewer fix rounds were shown, and no added time either.

**Correction** (30 Nov 2026): the first version of this table gave 25 repeat reads for A and 15 for B, and said A re-read files more often. That count was wrong. It took any command that held a reading program and a file name, so writing the research note with a heredoc, which only A was asked to do, counted as reading the files named in it. The figures above come from `scripts/measure-run.mjs`.

**Found in the live run, fixed after it** (in v0.15.1): in Codex interactive sessions DALANG kept only the last model request of `thread/tokenUsage/updated` as the turn's usage (66 to 173 output tokens for runs of one to four minutes), and counted cached input twice. In a real two-turn thread, `total` counts the whole thread and `last` one request. A turn is now what `total` gained since just before its first request, with cached input apart; three tests with the recorded numbers failed on the earlier code. A live turn through the adapter then stored the same input and output as Codex's `total` (83 output tokens, where the earlier code would have kept 7). Token counts stored by earlier builds are not recalculated, so the token numbers of the A/B run above are too low; its other measures do not depend on them.

Not verified:

- P1: all 9 first reviews passed (5 in A, 4 in B), but these tasks were small. They do not compare with the v0.15 run, where 13 of 16 larger tasks failed their first review.
- v0.15.1 benefit: not shown yet; see the evaluation after the v0.16 run.
- Live Claude Code or Antigravity executors, a live Lead turn, R6, and macOS and Windows.
- `X-Hub-Signature-256` has no timestamp, so the same signed body can start a run again after 24 hours.

#### v0.16: speed

Done when: recordings (not estimates) show improvement over the K1 baseline, `tui-bench` budgets pass, and payload tests pass (a 2,000-message session opens under 200 KB; a socket for another project receives no log bytes).

| Order | Item | Scope |
| --- | --- | --- |
| 1 | K1 | Baseline from R6 recordings: time to first output, first token, and total, per provider and path, for first and resumed turns |
| 2 | K2 | Traffic and rendering: per-project events and a per-run output hub coalesced at 100 ms (D7); live state out of root components in the web UI and the room; event-driven invalidation instead of 3 s polling; paged session history |
| 3 | K3 | Stream view: Markdown rendered per block with only the last block re-parsed; live text for executor runs; live Codex command output; Stop held until the turn has started |
| 4 | K4 | Composer: a paste of 32 KiB or more becomes an attachment; drafts saved per session |
| 5 | K5 | Long-lived CLI processes for Ask and Lead turns, only if K1 meets D9 |

#### v0.16.1: question queue and prompt answers (planned 30 Nov 2026)

Status: planned with the user on 30 Nov 2026, not started. Starts after the v0.16 run, which edits the same room files.

Why: the user often has to answer a question more than once. Found while v0.16 ran on v0.15.1, from its session in the database (read-only), the code, and a room screen test on a separate copy of the repository. Keystrokes are not recorded, so what was on screen at each answer is not known. B39 and B40 were added the same day, from the same run: B39 is why one of its tasks stopped and waited, and B40 why a check after a merge failed without running a test.

| # | Problem | Evidence |
| --- | --- | --- |
| B34 | The server answers a decision only after all follow-on work, and meanwhile the room refuses answers. A merge returns after the integration check; the task is already `done`, so the next question replaces the merge box at once. `y` to it is refused with "Still waiting for the Lead response", although nothing waits for the Lead | Reproduced in a room screen test: the first `y` merged, a second box showed while the request was open, the second `y` never reached the server, and the kept draft worked only after the request returned. In the v0.16 run the checks after two approved merges ran 106 s and 50 s. Also in that run, after a question about extra files was answered, a second `y` 2 s later went to the Lead as a chat message and used a Lead turn |
| B35 | `n` to a merge, continue, plan, brief, or Quick question only writes a note: the same box stays, and every question behind it is hidden. "N more waiting" counts only questions of the same kind | From the code |
| B36 | A question with a higher priority replaces the one on screen, so a `y` typed for the earlier one can approve a merge | From the code; not seen in a run |
| B37 | A Lead question is marked answered before the Lead turn that uses the answer. If that turn fails, answering again is refused as already answered | From the code; not seen in a run |
| B38 | The room waits for each response with Node's `fetch`, which gives up when no response headers arrive within its default limit (about 300 s). A response that waits for an integration check (up to 900 s) or a long Lead turn can show as failed while the server goes on | From the code and Node's default; not seen in a run (longest turn seen: 208 s) |
| B39 | The idle limit stops an agent that is waiting for its own command. A run ends after 3 minutes without output (the profile default), also while a command it started still runs, so a long test suite fails the task and the work waits for the user | In the v0.16 run, two Antigravity executor runs of one task failed with `CLI execution timed out` 3 minutes after their last output, while a full test command was still open in the log (6 and 10 minutes in; the total limit was 30). The task then waited 64 minutes for the user, part of it behind the other open question. From the code, the idle timer restarts only when the CLI writes output, and all three CLIs share it; it was seen with Antigravity only. The database holds 5 timed-out runs, 52 minutes in all; the logs of the other 3 were not read |
| B40 | The proposed project check leaves out the build, so it runs against old build output. The proposal joins the `check`, `typecheck`, `types:check`, and `test` scripts of `package.json` and never takes `build`; the same command is the check after a merge, run in the project folder | In the v0.16 run the approved proposal was `pnpm run typecheck && pnpm run test`, in a repository that has a `build` script. After a merge, typecheck failed because a schema in the merged source was missing from the shared package's older build output, and no test ran. In any project whose typecheck or tests read build output, a good merge can look broken, and tests can pass against old code; the second was seen outside this run, while releasing 0.15.1. Whether an earlier failed check in the same run had this cause is not known. A project whose own `ci` or `ci:check` script is proposed runs what that script says |

Decided with the user: questions are answered in the order they arrived. No kind goes ahead of another.

| Order | Item | Scope |
| --- | --- | --- |
| 1 | Q1 | The server responds as soon as the decision is checked and stored (B34, B38). Merge follow-up (integration check, push, pull request, starting the next tasks, supervision), plan generation, and the Lead turn after an answer run afterwards and report through events and chat messages. The order of that work stays: for example, the queue still continues after the integration check. A failure in it is reported in the chat |
| 2 | Q6 | A Lead question opens again when the turn that should use its answer fails, with the reason (B37) |
| 3 | Q2 | One queue for every kind of question, in order of arrival (B35, B36). The arrival time comes from stored data, so every room and browser tab shows the same order, also after a restart. The box shows its position ("1 of 3"), the next two questions in one line, and "+N more" |
| 4 | Q4 | The question on screen is never replaced by a newer one: new questions join the end. An answer carries the identity of the question it was typed for, and the server refuses it when that question no longer waits (B36) |
| 5 | Q3 | An answered box is replaced at once by a status line, such as "Merge [id]: yes, running the integration check" with the elapsed time, until the work ends; a failure turns it into an error. The next question can be answered meanwhile (B34) |
| 6 | Q5 | `n` means later: the question moves to the end of the queue and the next one shows (B35). Discarding work stays `/reject`. When every waiting question has been put off, the box closes, the header says how many wait, and a command opens the queue again. Questions where `n` already means a final choice (allowing extra files, the worktree setup) keep that meaning, and the box says so |
| 7 | Q7 | `y` or `n` with no question on screen is not sent to the Lead; the room says that nothing is waiting (B34) |
| 8 | Q8 | The web UI uses the same queue, order, status lines, and rules (D3). Its approval buttons are checked for B34 to B36 first; they were not examined |
| 9 | Q9 | The idle limit does not run while a command or tool call of the agent is open, as read from the protocol of each CLI; it starts again when the call ends. The total limit still applies to everything, so a command that hangs is stopped by it, later than today. The message of a run stopped by either limit names the limit, and the open command if there is one (B39) |
| 10 | Q10 | When `package.json` has a `build` script, the proposed check runs it first; the user still approves or changes the command. A project that already saved a check without it is told once that a `build` script exists and is not part of the check. An approved command is never changed without the user (B40) |

Done when: B34 to B40 each have a test that fails before the fix; a run whose command prints nothing for longer than the idle limit finishes, and one with no open command and no output is still stopped; with two questions waiting while an integration check runs, the second can be answered in a room in a real terminal and in the web UI; an answer typed for one question is never applied to another; and typecheck, tests, and build pass. D2 and the parity rules of v0.15 apply.

Not in this phase: changing which actions need approval, and answering several questions in one reply.

#### v0.16.2: one executor with slots (planned 30 Nov 2026)

Status: planned with the user on 30 Nov 2026, not started. Starts after v0.16.1, which changes the same room and web screens, and after the v0.16 run.

Why: three executor profiles and a checker are too much to set up and follow, and the user wants parallel tasks to run on different providers. Today they cannot: the routing rules pick one profile from a task's role and complexity, and a backup is used only when the primary provider cannot be used, not when its slots are full. In the v0.16 run, three tasks that ran at once all used the same profile and provider. The checker checks nothing: the reviewer runs verify and review (see Decisions), and in the code the checker is only the profile that `qa` tasks are routed to. In the user's database it had run 0 of 120 runs.

Decided with the user:

- One agent, `executor`, replaces `executor-light`, `executor-medium`, `executor-heavy`, and `checker`. With `lead` and `reviewer` that makes three roles. This replaces the profile names of U6.
- The executor has a list of slots. Each slot has its own provider, model, effort, and account folder, so parallel tasks can run on different providers.
- A slot can be marked "for heavy tasks".

| Order | Item | Scope |
| --- | --- | --- |
| 1 | E1 | The executor and its slots. One slot runs one task at a time, so the number of slots is the number of tasks that can run at once. Slots that use the same account share its quota and cooldown. Permission mode, time limits, the idle limit (Q9), and the role prompt belong to the executor, not to a slot. The review round limit stays with the reviewer, where it is read today |
| 2 | E2 | Choosing a slot: a ready task takes a free slot, in list order. A slot whose provider cannot be used (quota, cooldown, signed out, blocked) is skipped. A `high` task takes a free slot marked for heavy tasks first, and any free slot when no marked one is free or usable; other tasks take unmarked slots first. With no mark, all slots are equal. A slot is skipped for a task that needs something its CLI cannot do, for example attached images on a CLI that does not take them. A slot whose CLI cannot delegate still takes tasks, without the delegation tools, as today |
| 3 | E3 | Slots are each other's backup, so the executor has no backup setting. When a run fails for a provider reason, the task moves to another usable slot, a different provider first, with the handoff notes (C3). When no other slot is usable, the task waits or stops with the reason, as today |
| 4 | E4 | A fix round and a continued task stay on the slot that did the work, so its CLI session goes on, and wait for it when it is busy. They move only when that slot cannot be used or no longer exists, in a new session with the handoff notes |
| 5 | E5 | What the user sees: each run is named by its slot and provider, for example "executor #2 · Antigravity", in the room, the web UI, reports, and statistics. A plan to approve says that any free slot takes a task, in place of one model per task. The user can still pin a task to a slot |
| 6 | E6 | Routing rules for `engineer` and `qa` tasks go away; complexity keeps its other effects (research before editing, the executor's own check, light review). `qa` stays a label on a task. The reviewer is chosen as today, on a different provider from the slot that did the work where one is usable. The reviewer choice that falls back to the `qa` rule must still find the reviewer without it |
| 7 | E7 | Old names keep working: `executor-light`, `executor-medium`, `executor-heavy`, `checker`, `coder-small`, `coder-medium`, `coder-heavy`, and `qa` resolve to the executor in mentions, saved plans, task pins, automations, MCP calls, and `delegate_task`. Profiles the user added stay and can be pinned to a task |
| 8 | E8 | Upgrade (schema change): slots are made from the user's three executor profiles, with at least as many slots as the highest parallel limit among them, so no fewer tasks run at once than before. Distinct provider, model, effort, and account settings become separate slots, the settings of `executor-heavy` are marked for heavy tasks, and repeats of the medium settings fill the rest. Past runs, reviews, and statistics keep the old names. The user is shown the resulting slots once and can change them before the next run. Runs are not moved during an upgrade: it happens when no run is active |
| 9 | E9 | Room and web parity (D3): slots are added, edited, reordered, marked, and removed in `/config` and `/profile` and in Config, and the setup wizard asks for executor slots in place of three executors and a checker. The user guide, the provider guide, and the troubleshooting guide follow |

Accepted trade-off: a model is no longer chosen by how hard a task is, apart from the mark for heavy tasks, so a light task can run on a strong model and the other way round, and which model takes a task depends on which slot is free.

Done when: with three slots on three providers, three ready tasks run at once, one on each; a `high` task takes the marked slot when it is free; a quota failure on one slot moves its task to another with its handoff notes; a fix round returns to the same slot; every old name in E7 still resolves; a copy of a real database from the released version before this one upgrades with at least the same number of parallel tasks, and its past runs keep their names; room and web parity tests pass; and typecheck, tests, and build pass.

Open, to settle before the run: which settings of `executor-medium`, `executor-heavy`, and `checker` the single role prompt and time limits take (proposed: those of `executor-medium`), and whether the upgrade turns old backup settings into extra slots (proposed: no, it lists them for the user to add).

#### v0.17: agent tools

Done when: in a web project an executor opens the dev server, interacts, and checks the result through the browser on all three providers; the checker attaches a screenshot and console log to Gate 2; and one allowlisted third-party MCP server works the same on all three providers.

| Order | Item | Scope |
| --- | --- | --- |
| 1 | A1 | DALANG browser (D4): a headless Chromium (`playwright-core`) run by the server outside the sandbox, one context per run; shell commands `dalang browser open|snapshot|click|type|wait|console|screenshot` with accessibility snapshots and refs; only `localhost` and the public internet, private network addresses blocked; downloaded on first use; prompt instructions only for web projects, used only when a task needs it |
| 2 | A2 | Dev server detection: ports opened by a run's processes are recognized, so the agent and the user see the URL under test |
| 3 | A3 | Browser evidence at the gate: the checker opens the changed pages and saves a screenshot and console log; the web UI shows them at Gate 2, the room shows the path and a console summary |
| 4 | A4 | Per-project MCP allowlist (D5) in Config → Tools, passed to Claude (`--mcp-config`), Codex (`-c mcp_servers.*`), and Antigravity (ACP `mcpServers`, which also gives Antigravity executors `delegate_task`) |
| 5 | A5 | Gate reasons: rejecting at Gate 2 or plan approval can require a reason, which goes into the next fix or replan prompt |

#### Taken from T3 Code, and not

Taken: replay tests from real transcripts, wire and payload budgets, output hubs, heartbeat and reconnect, block-wise Markdown streaming, startup phases, grouped activity, a managed browser, `clientRequestId`, and a self-triage entry. Not taken: the durable workflow engine (overlaps Full mode and v0.11 automation), HTML visual replies (a 120 MB browser download and a new attack surface for a chat-only feature), per-thread permission modes (DALANG's safety model is the sandbox, `files_allowed`, review, and the merge gate), remote access and phone apps (see Not planned), and a move to Effect-TS event sourcing (the problems above are fixable in the current design).

#### Running these phases from DALANG

Each phase is run inside DALANG itself, with one prompt such as "implement phase v0.15 from docs/PRD.md", and no tasks split beforehand or fixes made outside DALANG. Every failure or manual step is a finding to fix in DALANG, with a replay test (D2). Running v0.16 from one prompt to merge, with no intervention other than answering gates, is the test of the v0.15 release; it is not a condition for finishing the v0.15 work. Run with `DALANG_RECORD_DIR` set so failures are recorded. This repository ignores `.dalang/`, so session artifacts stay local.

### Not planned

Remote access, relays, and companion phone apps require a separate deployment and authentication design. The optional DALANG password covers the local instance. The Telegram and Slack bridges (v0.18, v0.19) are outbound connections from the local server, not inbound access.

## Risks, mitigations, and decisions

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Poor task breakdown by the Lead (too large, vague criteria) | The coder drifts, review keeps failing | Strict task schema, the `needs_split` rule, and good plan examples in the Lead prompt |
| CLI flags or output format change on update | The adapter breaks | Adapters are split per provider, CLI versions are checked at startup, and each adapter has a smoke test |
| ~~`agy` produces no output without a TTY~~ | Not reproduced on agy 1.5.10 | Keep the idle timeout, and the per-adapter smoke test |
| `agy` writes outside the project folder (tested, even with `--sandbox` and `--settings`) | Damage to files outside the repo that does not show in `git diff` | `bwrap` wrapper on all adapters (tested to hold), plus a restrictive prompt |
| Agent changes files outside its scope | Damage to code or system | `files_allowed` checked against the diff after a run, checkpoint commits, `bwrap` sandbox, workspace-write permission mode. Note: Codex `workspace-write` can still write to `/tmp`. |
| A run can modify the provider's own state folder (`~/.claude`, `~/.codex`, `~/.gemini`), including hooks and settings that later interactive sessions load | Persistent change to the user's own CLI setup | Open in v0.1: the folders must stay writable for token refresh and session resume. Claude runs ignore user-level settings (`--setting-sources project`). Planned for v0.2: give each run a scratch copy of the state folder and copy back only session files. |
| Limit-reading formats differ per CLI and can change (`/usage` in Claude and agy is text, Codex goes through the experimental `app-server`) | Proactive quota reading (F-13) breaks when a CLI updates | One `getUsage()` adapter per provider that returns a uniform shape `{window, usedPercent, resetsAt}`, with a smoke test. If reading fails, treat usage as unknown and fall back to reactive detection from error text/exit code |
| Quota limit runs out mid-pipeline | The pipeline stops | Detect limit messages, fall back to a backup profile, or pause and resume automatically |
| Merge conflicts when tasks run in parallel | The merge fails | Parallel only for tasks whose files do not overlap; conflicts go to an integration task |
| Context out of sync between agents | Inconsistent code style and conventions | One shared `PROJECT.md`, a brief per task, and the reviewer checks conventions |

**Decisions** (made 18 Nov 2026; revisit if a reason appears)

| Question | Decision | Why |
| --- | --- | --- |
| Can the Lead edit `PROJECT.md` itself? | No. The Lead writes proposed changes to `.dalang/PROJECT.proposed.md`, and the user approves a diff before it replaces `PROJECT.md`. | Every agent reads `PROJECT.md` as instructions, so an unreviewed edit would steer all later runs. |
| Default review rounds before a task returns to the user | 2, configurable per profile up to 3. | Matches the success metric (pass within 2 rounds). A third round rarely fixes what two did not. |
| Separate QA agent? | No. The reviewer runs the task's `verify` command; role `qa` routes to the reviewer profile. | One fewer role to configure, and cross-model review already gives a second opinion. |
| Open source? | Yes, MIT. | Already in `LICENSE`. |
| Gate notifications | Browser notifications only for v1. Telegram and WhatsApp are P2, after v1. | Local single-user tool; a chat integration would need credentials DALANG promises not to hold. |
| Sandbox read access and network | Open in v0.1, except `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.docker`, `~/.kube`, `~/.config/gcloud`, `~/.git-credentials`, and `~/.netrc`, which are masked (`~/.npmrc` stays visible for private-registry installs). Revisit with explicit binds and a filtering proxy in v0.4. | CLIs need the network, and full read confinement breaks normal repos (global git config, toolchains). Masking credential folders closes the likeliest theft target at no cost. |
| agy and the session bus (opt-in) | agy runs behind a filtered `xdg-dbus-proxy` that allows only the Secret Service (`org.freedesktop.secrets`), which is the whole desktop keyring, so an agy run can read every secret in it (a residual exposure, not a fix: agy cannot sign in without it); `/run/user` is hidden for every provider and the proxy socket is mounted as the bus. Running agy in the sandbox is an explicit opt-in, off by default (setting `antigravityKeyringAccess`, a switch on the Providers page). While it is off, a task routed to agy runs on its backup profile with a visible note, a task with no usable backup is blocked with a reason, and agy as a Lead is refused. Without `xdg-dbus-proxy` or a desktop session, an agy run in the sandbox is refused with an install hint. Since v0.3 the switch is also in the agent profile editor. | agy cannot sign in without the keyring, and the plain session bus can start units outside the sandbox. Checked: from inside the sandbox, `systemd-run --user` fails and a call to `org.freedesktop.systemd1` returns ServiceUnknown. |
| macOS and Windows | Execution refuses to start on a platform without a sandbox unless the user opts in for that request, and the UI shows a warning. `sandbox-exec` is built in v0.5 and unit-tested; it has not run on an Apple host yet. | macOS is a P0 platform, so blocking it now would make the tool unusable there. Execution is where unconfined writes become real damage. |
| UI components | shadcn/ui, copied into the repo and restyled to `docs/DESIGN.md`. | Matches the stack in this PRD. Owning the component code keeps the design direction intact. |

