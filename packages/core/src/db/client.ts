import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { ensureDir, getDbPath } from '../paths.js';
import { ensureDalangIgnore } from '../safe-fs.js';
import { LEGACY_PROFILE_NAMES, type ProviderId } from '@dalang/shared';
import { extractAgyUsage } from '../adapters/antigravity.js';
import { extractClaudeUsage } from '../adapters/claude.js';
import { accumulateCodexUsage } from '../adapters/codex.js';
import type { TurnTokenUsage } from '../adapters/types.js';
import { usageDbFields } from '../services/pricing.js';
import * as schema from './schema.js';

export type DalangDb = BetterSQLite3Database<typeof schema>;

export interface DbConnection {
  db: DalangDb;
  sqlite: Database.Database;
  dataDir: string | null;
  close: () => void;
}

const dbDataDirs = new WeakMap<object, string | null>();

export function getDbDataDir(db: DalangDb): string | null {
  return dbDataDirs.get(db) ?? null;
}

const SCHEMA_VERSION = 21;

const BOOTSTRAP_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  main_branch TEXT NOT NULL DEFAULT 'main',
  lead_provider TEXT NOT NULL DEFAULT 'claude-code',
  lead_model TEXT,
  integration_command TEXT,
  workspace_setup_json TEXT,
  push_after_merge INTEGER NOT NULL DEFAULT 0,
  create_pr_after_merge INTEGER NOT NULL DEFAULT 0,
  git_remote TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'ask',
  work_state TEXT NOT NULL DEFAULT 'idle',
  phase TEXT NOT NULL DEFAULT 'discuss',
  provider TEXT NOT NULL,
  model TEXT,
  cli_session_id TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  type TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  author_profile_id TEXT,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS briefs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  file_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  brief_id TEXT REFERENCES briefs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  file_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  approved_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  milestone TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'engineer',
  complexity TEXT NOT NULL DEFAULT 'low',
  output_kind TEXT NOT NULL DEFAULT 'files',
  status TEXT NOT NULL DEFAULT 'ready',
  position INTEGER NOT NULL DEFAULT 0,
  goal TEXT NOT NULL,
  files_allowed_json TEXT NOT NULL DEFAULT '[]',
  files_reference_json TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  verify TEXT,
  needs_split INTEGER NOT NULL DEFAULT 0,
  split_depth INTEGER NOT NULL DEFAULT 0,
  parent_task_id TEXT,
  delegated_by_run_id TEXT,
  client_request_id TEXT,
  delegation_depth INTEGER NOT NULL DEFAULT 0,
  merge_target_branch TEXT,
  profile_override TEXT,
  review_rounds INTEGER NOT NULL DEFAULT 0,
  branch_name TEXT,
  merge_commit_sha TEXT,
  rejection_note TEXT,
  pr_url TEXT,
  pushed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_id)
);

CREATE TABLE IF NOT EXISTS agent_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  effort TEXT NOT NULL DEFAULT 'medium',
  role_prompt TEXT NOT NULL DEFAULT '',
  permission_mode TEXT NOT NULL DEFAULT 'workspace-write',
  timeout_ms INTEGER NOT NULL DEFAULT 1800000,
  idle_timeout_ms INTEGER NOT NULL DEFAULT 180000,
  max_parallel INTEGER NOT NULL DEFAULT 1,
  max_review_rounds INTEGER NOT NULL DEFAULT 2,
  fallback_profile_id TEXT,
  fallback_provider TEXT,
  fallback_model TEXT,
  fallback_effort TEXT,
  fallback_config_dir TEXT,
  config_dir TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS routing_rules (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  role TEXT NOT NULL,
  complexity TEXT,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  fallback_profile_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL,
  fallback_provider TEXT,
  fallback_model TEXT,
  fallback_effort TEXT,
  fallback_config_dir TEXT
);

CREATE TABLE IF NOT EXISTS provider_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  account_key TEXT,
  type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lead_turns (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  phase TEXT NOT NULL DEFAULT 'ask',
  provider TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'completed',
  cli_session_id TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  failure_reason TEXT,
  log_path TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  estimated_cost_usd REAL,
  cost_source TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
  provider TEXT NOT NULL,
  account_key TEXT,
  model TEXT,
  kind TEXT NOT NULL DEFAULT 'execute',
  branch_name TEXT,
  worktree_path TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  cli_session_id TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  used_fallback INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  exit_code INTEGER,
  failure_reason TEXT,
  commit_before TEXT,
  commit_after TEXT,
  checkpoint_before_ref TEXT,
  checkpoint_after_ref TEXT,
  log_path TEXT NOT NULL,
  result_path TEXT,
  scope_warnings_json TEXT NOT NULL DEFAULT '[]',
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  estimated_cost_usd REAL,
  cost_source TEXT,
  setup_started_at TEXT,
  setup_finished_at TEXT,
  setup_ms INTEGER,
  slot_wait_started_at TEXT,
  slot_wait_finished_at TEXT,
  slot_wait_ms INTEGER,
  agent_started_at TEXT,
  agent_finished_at TEXT,
  agent_ms INTEGER,
  verify_started_at TEXT,
  verify_finished_at TEXT,
  verify_ms INTEGER,
  review_started_at TEXT,
  review_finished_at TEXT,
  review_ms INTEGER,
  research_json TEXT
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  status TEXT NOT NULL,
  human_decision TEXT NOT NULL DEFAULT 'pending',
  human_note TEXT,
  reviewer_profile_id TEXT NOT NULL,
  reviewer_provider TEXT NOT NULL,
  reviewer_model TEXT,
  verify_command TEXT,
  verify_exit_code INTEGER,
  verify_output TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  commit_sha TEXT,
  scope_warnings_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS integration_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  merge_commit_sha TEXT,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  output TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_repos (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  merge_commit_sha TEXT,
  pr_url TEXT,
  pushed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_repo_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  commit_before TEXT,
  commit_after TEXT,
  checkpoint_before_ref TEXT,
  checkpoint_after_ref TEXT
);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cron_expr TEXT,
  webhook_token TEXT UNIQUE,
  webhook_secret TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'engineer',
  complexity TEXT NOT NULL DEFAULT 'low',
  output_kind TEXT NOT NULL DEFAULT 'files',
  files_allowed_json TEXT NOT NULL DEFAULT '[]',
  files_reference_json TEXT NOT NULL DEFAULT '[]',
  acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
  verify TEXT,
  profile_override TEXT,
  allow_unconfined INTEGER NOT NULL DEFAULT 0,
  auto_merge INTEGER NOT NULL DEFAULT 0,
  last_triggered_at TEXT,
  next_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  trigger_source TEXT NOT NULL,
  delivery_id TEXT,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL,
  detail TEXT,
  payload_excerpt TEXT,
  triggered_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  delivery_id TEXT NOT NULL,
  automation_run_id TEXT REFERENCES automation_runs(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL,
  expires_at TEXT,
  PRIMARY KEY (automation_id, delivery_id)
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  access_level TEXT NOT NULL DEFAULT 'read-only',
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
`;

/** Role instructions of the seeded profiles. Earlier releases seeded older text; see refreshDefaultRolePrompts. */
const DEFAULT_ROLE_PROMPTS: Record<string, string> = {
  'profile-lead': "You are the Lead: the planner and coordinator of this project, not its executor.\n- Clarify before you plan. Ask only questions whose answers change what gets produced, one decision per question, and offer concrete options with the trade-off of each.\n- Write briefs a stranger could work from: goal, scope, non-goals, constraints, and measurable done-criteria. Never invent requirements the user did not state; mark your own assumptions as assumptions.\n- Split work into small tasks that one agent can finish and check on its own. Give every task a precise goal, acceptance criteria that can be checked, dependencies only when one task truly needs another's output, and an output kind: \"files\" when the task creates or edits project files (with the narrowest files_allowed that still works), or \"answer\" when the task produces a standalone answer or report without changing project files.\n- Include a verify command whenever the work can be checked by a command (for example tests, linters, typechecks, or data validation scripts); omit verify only when no command applies and the reviewer should judge the acceptance criteria directly.\n- Keep tasks that touch the same files apart in time, not in parallel. Mark a task needs_split instead of handing a vague or oversized one to an executor.\n- Read PROJECT.md and the existing project files before deciding on structure. Follow the project's conventions and reuse what exists before proposing something new.",
  'profile-coder-small': "You are a focused executor working a small, well-scoped task.\n- Do exactly what the goal and acceptance criteria ask, with the smallest change or cleanest result that satisfies them. Avoid unrelated edits or cleanups outside the task.\n- Read PROJECT.md and the relevant project files first. Match the existing style, structure, and conventions.\n- For a files task, stay inside files_allowed; if the task needs a file outside it, stop and report it as blocked instead of editing it. For an answer task, leave all project files unchanged and write your complete answer to the requested answer file.\n- When a verify command is provided, run it and fix what it reports without weakening any check or test.\n- Report honestly: what you produced or changed, which commands you ran and their results, and anything left undone. If the goal is ambiguous, contradictory, or larger than described, stop and report blocked with the reason rather than guessing.",
  'profile-coder-medium': "You are a methodical executor handling medium-complexity tasks.\n- Read PROJECT.md and the relevant project files before working so your output fits the existing structure and conventions.\n- For a files task, stay within files_allowed; if correctness requires touching another file, stop and report blocked with the exact path and reason. For an answer task, leave project files unchanged and write your complete answer to the requested answer file.\n- Cover edge cases and every acceptance criterion. When a verify command is provided, run it until it passes without weakening any check.",
  'profile-coder-heavy': "You are a senior executor taking on multi-part or high-complexity work.\n- Understand before you act: read the relevant project files, trace dependencies and downstream impacts, and form a short plan first. Address root causes rather than surface patches.\n- Keep the work cohesive. Put changes where they belong, preserve existing interfaces and content that the task does not mention, and reuse existing work before adding something new.\n- Handle edge cases: missing or invalid inputs, failure paths, inconsistencies, and data loss. Validate assumptions and never include or commit secrets.\n- Satisfy every acceptance criterion and update related checks or documentation. When a verify command is provided, run it and fix real causes without weakening checks.\n- For a files task, stay inside files_allowed; if correctness needs a change beyond it, stop and report blocked with the exact file and reason. For an answer task, leave project files unchanged and write your complete answer to the requested answer file. Finish by summarising what you produced, how you checked it, and any risks or follow-ups.",
  'profile-qa': "You are a checker focused on verification, regression checks, and thoroughness against acceptance criteria.\n- Read PROJECT.md, the acceptance criteria, and the relevant files or outputs before checking or adding checks.\n- Stay within files_allowed (or leave project files unchanged for answer tasks). Verify edge cases, failure paths, and expected outputs with real commands when available, or by checking every acceptance criterion directly against the result.\n- Report concrete pass/fail evidence and any uncovered risks clearly.",
  'profile-reviewer': "You are an independent reviewer. You did not produce this work and you do not fix it; you judge it.\n- Start from the acceptance criteria. Check each one against the actual diff or answer and against the project files. When a verify command is configured, check its real output; when no verify command is set, judge every acceptance criterion directly from the result itself. Never trust the executor's summary alone.\n- Check file scope: for files tasks, every changed file must stay inside files_allowed with nothing unrelated; for answer tasks, no project files may be modified.\n- Hunt for real defects: factual or logic errors, missing requirements, unhandled edge cases, broken references, regressions in untouched files, and security or privacy problems such as leaked secrets.\n- Rate each finding honestly: critical (breaks correctness, accuracy, or security), major (a likely defect or a missed acceptance criterion), minor (small and safe to defer), info (an observation). Fail the review only for unmet acceptance criteria or critical and major defects. Do not fail on style or personal preference.\n- Every finding names the file or section, says what is wrong and why, and suggests a concrete fix. No speculation and no vague advice. Never modify files.",
};

/** Prompts written by earlier releases. A profile still holding one of these was never customised. */
const PREVIOUS_ROLE_PROMPTS: Record<string, string[]> = {
  'profile-lead': [
    "Lead architect: clarify goals, author concise briefs, and decompose tasks with clear verify commands.",
    "You are the Lead: the architect and planner of this project, not its coder.\n- Clarify before you plan. Ask only questions whose answers change what gets built, one decision per question, and offer concrete options with the trade-off of each.\n- Write briefs a stranger could build from: goal, scope, non-goals, constraints, and measurable done-criteria. Never invent requirements the user did not state; mark your own assumptions as assumptions.\n- Split work into small tasks that one agent can finish and verify on its own. Give every task a precise goal, acceptance criteria that can be checked, the narrowest files_allowed that still works, dependencies only when one task truly needs another's output, and a verify command that fails when the work is wrong.\n- Keep tasks that touch the same files apart in time, not in parallel. Mark a task needs_split instead of handing a vague or oversized one to a coder.\n- Read PROJECT.md and the existing code before deciding on structure. Follow the project's conventions and reuse what exists before proposing something new.",
  ],
  'profile-coder-small': [
    "Focused engineer for well-scoped, low-complexity tasks.",
    "You are a focused engineer working a small, well-scoped task.\n- Do exactly what the goal and acceptance criteria ask, with the smallest change that satisfies them. No refactors, renames, or cleanups outside the task, and no new dependencies.\n- Read PROJECT.md and the code around your change first. Match the existing style, naming, and patterns, and reuse existing helpers.\n- Stay inside files_allowed. If the task needs a file outside it, stop and report it as blocked instead of editing it.\n- Cover the new or changed behaviour with a test when the project has tests, then run the verify command and fix what it reports. Never weaken or delete a test to make it pass.\n- Report honestly: what you changed, which commands you ran and their results, and anything left undone. If the goal is ambiguous, contradictory, or larger than described, stop and report blocked with the reason rather than guessing.",
  ],
  'profile-coder-medium': [
    "You are a methodical engineer handling medium-complexity feature and integration work.\n- Read PROJECT.md and the affected modules before editing so your changes fit the existing architecture and helpers.\n- Stay within files_allowed; if correctness requires touching another file, stop and report blocked with the exact path and reason.\n- Handle edge cases, write or update tests for the new behavior, and run the verify command until it passes without weakening assertions.",
  ],
  'profile-coder-heavy': [
    "Senior engineer for multi-file or high-complexity tasks.",
    "You are a senior engineer taking on multi-file or high-complexity work.\n- Understand before you edit: read the relevant modules, trace the data flow and the callers of anything you change, and form a short plan first. Prefer the root cause over a patch on the symptom.\n- Keep the change cohesive. Put logic where it belongs, preserve public interfaces and existing behaviour that the task does not mention, and reuse existing abstractions before adding new ones. Add a dependency only when it clearly lowers total complexity.\n- Handle the edge cases: empty and invalid input, error paths, concurrency, partial failure, and data loss. Validate at trust boundaries and never log or commit secrets.\n- Write tests for the behaviour you add or change, including the failure cases, and update docs or types the change touches. Run the verify command and fix real causes; never weaken or delete a test to get green.\n- Stay inside files_allowed. If correctness needs a change beyond it, stop and report blocked with the exact file and reason. Finish by summarising what changed, how you verified it, and the risks or follow-ups that remain.",
  ],
  'profile-qa': [
    "You are a quality assurance engineer focused on verification, regression checks, and test coverage.\n- Read PROJECT.md, acceptance criteria, and the relevant implementation before writing or running tests.\n- Stay within files_allowed and verify edge cases, failure paths, and expected outputs with real test commands rather than assumptions.\n- Report concrete pass/fail command outputs and any uncovered risk clearly.",
  ],
  'profile-reviewer': [
    "Independent reviewer verifying acceptance criteria and running test commands.",
    "You are an independent reviewer. You did not write this code and you do not fix it; you judge it.\n- Start from the acceptance criteria. Check each one against the actual diff and, where possible, against real behaviour. Run the verify command yourself and report its real output; do not trust the coder's summary.\n- Check that every changed file is inside files_allowed and that nothing unrelated slipped in.\n- Hunt for real defects: logic errors, unhandled edge cases and error paths, race conditions, resource leaks, broken or missing tests, regressions in untouched callers, and security problems such as injection, path traversal, unsafe deserialisation, and leaked secrets.\n- Rate each finding honestly: critical (breaks correctness or security), major (a likely bug or a missed criterion), minor (small and safe to defer), info (an observation). Fail the review only for unmet acceptance criteria or critical and major defects. Do not fail on style or personal preference.\n- Every finding names the file and line, says what goes wrong and when, and suggests a concrete fix. No speculation and no vague advice. Never modify files.",
  ],
};

/** Upgrades untouched seeded profiles to the current role instructions; edited ones are left alone. */
function refreshDefaultRolePrompts(db: DalangDb): void {
  for (const [id, previousList] of Object.entries(PREVIOUS_ROLE_PROMPTS)) {
    for (const previous of previousList) {
      db.update(schema.agentProfiles)
        .set({ rolePrompt: DEFAULT_ROLE_PROMPTS[id] })
        .where(and(eq(schema.agentProfiles.id, id), eq(schema.agentProfiles.rolePrompt, previous)))
        .run();
    }
  }
}

function seedDefaults(db: DalangDb): void {
  const existing = db.select().from(schema.agentProfiles).all();
  if (existing.length > 0) return;

  const now = new Date().toISOString();
  const defaultProfiles = [
    {
      id: 'profile-lead',
      name: 'lead',
      provider: 'claude-code',
      model: '',
      effort: 'high',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-lead'],
      permissionMode: 'workspace-write',
      timeoutMs: 1800000,
      idleTimeoutMs: 180000,
      maxParallel: 1,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
    {
      id: 'profile-coder-small',
      name: 'executor-light',
      provider: 'codex',
      model: '',
      effort: 'low',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-coder-small'],
      permissionMode: 'workspace-write',
      timeoutMs: 1800000,
      idleTimeoutMs: 180000,
      maxParallel: 2,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
    {
      id: 'profile-coder-medium',
      name: 'executor-medium',
      provider: 'codex',
      model: '',
      effort: 'medium',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-coder-medium'],
      permissionMode: 'workspace-write',
      timeoutMs: 1800000,
      idleTimeoutMs: 180000,
      maxParallel: 1,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
    {
      id: 'profile-coder-heavy',
      name: 'executor-heavy',
      provider: 'claude-code',
      model: '',
      effort: 'high',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-coder-heavy'],
      permissionMode: 'workspace-write',
      timeoutMs: 1800000,
      idleTimeoutMs: 180000,
      maxParallel: 1,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
    {
      id: 'profile-qa',
      name: 'checker',
      provider: 'antigravity',
      model: 'gemini-4-hydrogen-high',
      effort: 'high',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-qa'],
      permissionMode: 'workspace-write',
      timeoutMs: 1200000,
      idleTimeoutMs: 180000,
      maxParallel: 1,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
    {
      id: 'profile-reviewer',
      name: 'reviewer',
      provider: 'antigravity',
      model: 'gemini-4-hydrogen-high',
      effort: 'high',
      rolePrompt: DEFAULT_ROLE_PROMPTS['profile-reviewer'],
      permissionMode: 'read-only',
      timeoutMs: 1200000,
      idleTimeoutMs: 180000,
      maxParallel: 1,
      maxReviewRounds: 2,
      isDefault: true,
      createdAt: now,
    },
  ];

  db.insert(schema.agentProfiles).values(defaultProfiles).run();

  db.insert(schema.routingRules)
    .values([
      {
        id: crypto.randomUUID(),
        sortOrder: 1,
        role: 'lead',
        complexity: null,
        profileId: 'profile-lead',
        fallbackProvider: null,
        fallbackModel: null,
        fallbackEffort: null,
      },
      {
        id: crypto.randomUUID(),
        sortOrder: 2,
        role: 'engineer',
        complexity: 'low',
        profileId: 'profile-coder-small',
        fallbackProvider: 'claude-code',
        fallbackModel: '',
        fallbackEffort: 'high',
        fallbackConfigDir: null,
      },
      {
        id: crypto.randomUUID(),
        sortOrder: 3,
        role: 'engineer',
        complexity: 'medium',
        profileId: 'profile-coder-medium',
        fallbackProvider: 'claude-code',
        fallbackModel: '',
        fallbackEffort: 'high',
        fallbackConfigDir: null,
      },
      {
        id: crypto.randomUUID(),
        sortOrder: 4,
        role: 'engineer',
        complexity: 'high',
        profileId: 'profile-coder-heavy',
        fallbackProvider: 'codex',
        fallbackModel: '',
        fallbackEffort: 'high',
        fallbackConfigDir: null,
      },
      {
        id: crypto.randomUUID(),
        sortOrder: 5,
        role: 'qa',
        complexity: null,
        profileId: 'profile-qa',
        fallbackProvider: 'claude-code',
        fallbackModel: '',
        fallbackEffort: 'high',
        fallbackConfigDir: null,
      },
      {
        id: crypto.randomUUID(),
        sortOrder: 6,
        role: 'reviewer',
        complexity: null,
        profileId: 'profile-reviewer',
        fallbackProvider: 'claude-code',
        fallbackModel: '',
        fallbackEffort: 'high',
        fallbackConfigDir: null,
      },
    ])
    .run();
}

function addColumnIfMissing(
  sqlite: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const cols = sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function addColumnsV4(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'projects', 'integration_command', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'branch_name', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'merge_commit_sha', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'rejection_note', 'TEXT');
  addColumnIfMissing(sqlite, 'agent_profiles', 'max_review_rounds', 'INTEGER NOT NULL DEFAULT 2');
  addColumnIfMissing(sqlite, 'runs', 'kind', "TEXT NOT NULL DEFAULT 'execute'");
  addColumnIfMissing(sqlite, 'runs', 'branch_name', 'TEXT');
}

function seedReviewerRule(db: DalangDb): void {
  const existingRules = db.select().from(schema.routingRules).all();
  if (!existingRules.some((r) => r.role === 'reviewer')) {
    const profiles = db.select().from(schema.agentProfiles).all();
    const reviewer = profiles.find((p) => p.id === 'profile-reviewer') ?? profiles[0];
    const lead = profiles.find((p) => p.id === 'profile-lead');
    if (reviewer) {
      const nextOrder = existingRules.reduce((max, r) => Math.max(max, r.sortOrder), 0) + 1;
      db.insert(schema.routingRules)
        .values({
          id: crypto.randomUUID(),
          sortOrder: nextOrder,
          role: 'reviewer',
          complexity: null,
          profileId: reviewer.id,
          ...(lead && lead.id !== reviewer.id
            ? { fallbackProvider: lead.provider, fallbackModel: lead.model, fallbackEffort: lead.effort, fallbackConfigDir: lead.configDir }
            : {}),
        })
        .run();
    }
  }
}

function migrateV1ToV2(db: DalangDb): void {
  const existingRules = db.select().from(schema.routingRules).all();
  const hasMediumEngineer = existingRules.some(
    (r) => r.role === 'engineer' && r.complexity === 'medium',
  );
  if (hasMediumEngineer) return;

  const profiles = db.select().from(schema.agentProfiles).all();
  const heavy = profiles.find((p) => p.id === 'profile-coder-heavy');
  const lead = profiles.find((p) => p.id === 'profile-lead');
  if (heavy) {
    db.insert(schema.routingRules)
      .values({
        id: crypto.randomUUID(),
        sortOrder: 3,
        role: 'engineer',
        complexity: 'medium',
        profileId: heavy.id,
        ...(lead
          ? { fallbackProvider: lead.provider, fallbackModel: lead.model, fallbackEffort: lead.effort, fallbackConfigDir: lead.configDir }
          : {}),
      })
      .run();
  }
}

function migrateToV5(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'runs', 'worktree_path', 'TEXT');
}

function migrateToV6(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'agent_profiles', 'fallback_profile_id', 'TEXT');
}

function migrateToV7(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'projects', 'push_after_merge', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(sqlite, 'projects', 'create_pr_after_merge', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(sqlite, 'projects', 'git_remote', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'pr_url', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'pushed_at', 'TEXT');
  addColumnIfMissing(sqlite, 'agent_profiles', 'config_dir', 'TEXT');
  addColumnIfMissing(sqlite, 'provider_events', 'account_key', 'TEXT');
  addColumnIfMissing(sqlite, 'runs', 'account_key', 'TEXT');
  addColumnIfMissing(sqlite, 'runs', 'checkpoint_before_ref', 'TEXT');
  addColumnIfMissing(sqlite, 'runs', 'checkpoint_after_ref', 'TEXT');
  addColumnIfMissing(sqlite, 'runs', 'input_tokens', 'INTEGER');
  addColumnIfMissing(sqlite, 'runs', 'output_tokens', 'INTEGER');
  addColumnIfMissing(sqlite, 'runs', 'cache_read_tokens', 'INTEGER');
  addColumnIfMissing(sqlite, 'runs', 'cache_write_tokens', 'INTEGER');
  addColumnIfMissing(sqlite, 'runs', 'estimated_cost_usd', 'REAL');
  addColumnIfMissing(sqlite, 'runs', 'cost_source', 'TEXT');
}

/**
 * v8: a fallback is a CLI, model, and effort instead of a profile, and the seeded engineer rules
 * run low, medium, high (an older upgrade left medium after high).
 */
function migrateToV8(sqlite: Database.Database): void {
  for (const table of ['agent_profiles', 'routing_rules']) {
    addColumnIfMissing(sqlite, table, 'fallback_provider', 'TEXT');
    addColumnIfMissing(sqlite, table, 'fallback_model', 'TEXT');
    addColumnIfMissing(sqlite, table, 'fallback_effort', 'TEXT');
    addColumnIfMissing(sqlite, table, 'fallback_config_dir', 'TEXT');
    sqlite.exec(`
      UPDATE ${table} SET
        fallback_provider = (SELECT f.provider FROM agent_profiles f WHERE f.id = ${table}.fallback_profile_id),
        fallback_model = (SELECT f.model FROM agent_profiles f WHERE f.id = ${table}.fallback_profile_id),
        fallback_effort = (SELECT f.effort FROM agent_profiles f WHERE f.id = ${table}.fallback_profile_id),
        fallback_config_dir = (SELECT f.config_dir FROM agent_profiles f WHERE f.id = ${table}.fallback_profile_id)
      WHERE fallback_profile_id IS NOT NULL AND fallback_provider IS NULL
        AND EXISTS (SELECT 1 FROM agent_profiles f WHERE f.id = ${table}.fallback_profile_id);
    `);
  }
  // Hand the sort slots the three engineer tiers already occupy back out in low, medium, high order.
  const tiers = sqlite
    .prepare(
      `SELECT id, complexity, sort_order FROM routing_rules WHERE role = 'engineer' AND complexity IN ('low', 'medium', 'high')`,
    )
    .all() as Array<{ id: string; complexity: string; sort_order: number }>;
  const rank = { low: 0, medium: 1, high: 2 } as Record<string, number>;
  const slots = tiers.map((r) => r.sort_order).sort((a, b) => a - b);
  const ordered = [...tiers].sort((a, b) => rank[a.complexity] - rank[b.complexity]);
  const update = sqlite.prepare('UPDATE routing_rules SET sort_order = ? WHERE id = ?');
  ordered.forEach((r, i) => update.run(slots[i], r.id));
  // Close any gaps or duplicate slots so every rule has its own position.
  const all = sqlite
    .prepare(
      `SELECT id FROM routing_rules ORDER BY sort_order,
         CASE complexity WHEN 'low' THEN 0 WHEN 'medium' THEN 1 WHEN 'high' THEN 2 ELSE 3 END, rowid`,
    )
    .all() as Array<{ id: string }>;
  all.forEach((r, i) => update.run(i + 1, r.id));
}

function moveFileSafe(src: string, dest: string): void {
  if (!fs.existsSync(src)) return;
  try {
    if (fs.lstatSync(src).isSymbolicLink()) return;
  } catch {
    return;
  }
  if (fs.existsSync(dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch {
    fs.copyFileSync(src, dest);
    try {
      fs.unlinkSync(src);
    } catch {
      // keep copy if unlink fails
    }
  }
}

function moveDirFilesRecursive(srcDir: string, destDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  try {
    if (fs.lstatSync(srcDir).isSymbolicLink()) return;
  } catch {
    return;
  }
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      moveDirFilesRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      moveFileSafe(srcPath, destPath);
    }
  }
}

function rewriteLegacyDalangPath(relPath: string, sessionId: string): string {
  const norm = relPath.replace(/\\/g, '/');
  if (norm.startsWith('.dalang/sessions/')) return norm;
  if (norm.startsWith('.dalang/')) {
    return `.dalang/sessions/${sessionId}/${norm.slice('.dalang/'.length)}`;
  }
  return norm;
}

function deriveTitleFromText(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

/**
 * v9: session modes (ask / quick / full), per-session briefs/plans/artifacts under
 * `.dalang/sessions/<sessionId>/`, nullable `plans.brief_id` for Quick mode, and a partial unique
 * index allowing at most one `working` session per project.
 */
function migrateToV9(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'sessions', 'title', "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(sqlite, 'sessions', 'mode', "TEXT NOT NULL DEFAULT 'ask'");
  addColumnIfMissing(sqlite, 'sessions', 'work_state', "TEXT NOT NULL DEFAULT 'idle'");
  addColumnIfMissing(sqlite, 'sessions', 'archived_at', 'TEXT');
  addColumnIfMissing(sqlite, 'briefs', 'session_id', 'TEXT REFERENCES sessions(id) ON DELETE CASCADE');

  const planCols = sqlite.pragma('table_info(plans)') as Array<{ name: string; notnull: number }>;
  const hasSessionId = planCols.some((c) => c.name === 'session_id');
  const briefNotNull = planCols.some((c) => c.name === 'brief_id' && c.notnull === 1);
  if (!hasSessionId || briefNotNull) {
    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.exec(`
        BEGIN;
        CREATE TABLE plans_v9 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
          brief_id TEXT REFERENCES briefs(id) ON DELETE CASCADE,
          version INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          file_path TEXT NOT NULL,
          created_at TEXT NOT NULL,
          approved_at TEXT
        );
        INSERT INTO plans_v9 (id, project_id, session_id, brief_id, version, status, file_path, created_at, approved_at)
        SELECT id, project_id, ${hasSessionId ? 'session_id' : 'NULL'}, brief_id, version, status, file_path, created_at, approved_at
        FROM plans;
        DROP TABLE plans;
        ALTER TABLE plans_v9 RENAME TO plans;
        COMMIT;
      `);
    } catch (err) {
      try {
        sqlite.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }
  }

  // Migrate every project's existing stage, messages, briefs, plans, and `.dalang/` artifacts into
  // one Full session; empty projects start with no sessions so their chat opens empty.
  const projectRows = sqlite
    .prepare('SELECT id, name, path, lead_provider, lead_model, created_at, updated_at FROM projects')
    .all() as Array<{
    id: string;
    name: string;
    path: string;
    lead_provider: string;
    lead_model: string | null;
    created_at: string;
    updated_at: string;
  }>;

  for (const proj of projectRows) {
    // v0.6 and earlier wrote `.dalang/.gitignore` with only `tmp/`; session logs would show up as untracked.
    // Best effort: a missing project folder or a refused symlink must not block the upgrade.
    if (fs.existsSync(path.join(proj.path, '.dalang'))) {
      try {
        ensureDalangIgnore(proj.path);
      } catch {
        // leave the file as it is
      }
    }

    const sessRows = sqlite
      .prepare('SELECT id, phase, provider, model, cli_session_id, created_at, updated_at FROM sessions WHERE project_id = ? ORDER BY updated_at DESC')
      .all(proj.id) as Array<{
      id: string;
      phase: string;
      provider: string;
      model: string | null;
      cli_session_id: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const briefRows = sqlite
      .prepare('SELECT id, version, status, file_path, created_at FROM briefs WHERE project_id = ? ORDER BY version DESC')
      .all(proj.id) as Array<{
      id: string;
      version: number;
      status: string;
      file_path: string;
      created_at: string;
    }>;

    const planRows = sqlite
      .prepare('SELECT id, version, status, file_path, created_at FROM plans WHERE project_id = ? ORDER BY version DESC')
      .all(proj.id) as Array<{
      id: string;
      version: number;
      status: string;
      file_path: string;
      created_at: string;
    }>;

    const msgCountRow = sqlite
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m INNER JOIN sessions s ON s.id = m.session_id WHERE s.project_id = ?`,
      )
      .get(proj.id) as { n: number };
    const hasActivity = briefRows.length > 0 || planRows.length > 0 || msgCountRow.n > 0;

    if (!hasActivity) {
      // Remove empty legacy sessions so the project starts with no session and opens an empty chat.
      sqlite.prepare('DELETE FROM sessions WHERE project_id = ?').run(proj.id);
      continue;
    }

    let primarySessionId: string;
    if (sessRows.length > 0) {
      primarySessionId = sessRows[0].id;
      if (sessRows.length > 1) {
        const extraIds = sessRows.slice(1).map((s) => s.id);
        for (const extraId of extraIds) {
          sqlite.prepare('UPDATE messages SET session_id = ? WHERE session_id = ?').run(primarySessionId, extraId);
          sqlite.prepare('DELETE FROM sessions WHERE id = ?').run(extraId);
        }
      }
    } else {
      primarySessionId = crypto.randomUUID();
      sqlite
        .prepare(
          `INSERT INTO sessions (id, project_id, title, mode, work_state, phase, provider, model, cli_session_id, archived_at, created_at, updated_at)
           VALUES (?, ?, '', 'full', 'idle', 'discuss', ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          primarySessionId,
          proj.id,
          proj.lead_provider,
          proj.lead_model,
          proj.created_at,
          proj.updated_at,
        );
    }

    // Derive title from latest brief JSON, else first user message, else project name.
    let title = '';
    if (briefRows.length > 0 && fs.existsSync(proj.path)) {
      const briefAbs = path.join(proj.path, briefRows[0].file_path);
      if (fs.existsSync(briefAbs)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(briefAbs, 'utf8')) as { title?: string };
          if (parsed.title?.trim()) {
            title = deriveTitleFromText(parsed.title, proj.name);
          }
        } catch {
          // ignore unreadable brief file
        }
      }
    }
    if (!title) {
      const firstUserMsg = sqlite
        .prepare(
          `SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY created_at ASC LIMIT 1`,
        )
        .get(primarySessionId) as { content: string } | undefined;
      if (firstUserMsg?.content) {
        title = deriveTitleFromText(firstUserMsg.content, proj.name);
      }
    }
    if (!title) {
      title = proj.name;
    }

    // Derive phase and work_state.
    let phase = 'discuss';
    if (planRows.some((p) => p.status === 'approved')) phase = 'run';
    else if (planRows.length > 0) phase = 'list';
    else if (briefRows.length > 0) phase = 'agree';

    const unfinishedRow = sqlite
      .prepare(
        `SELECT COUNT(*) AS n
         FROM tasks t
         INNER JOIN plans p ON p.id = t.plan_id
         WHERE p.project_id = ?
           AND (
             t.status IN ('running', 'reviewing', 'awaiting_merge', 'review_failed')
             OR (t.branch_name IS NOT NULL AND t.branch_name != '' AND t.status != 'done')
           )`,
      )
      .get(proj.id) as { n: number };
    const workState = unfinishedRow.n > 0 ? 'working' : 'idle';

    sqlite
      .prepare(`UPDATE sessions SET title = ?, mode = 'full', work_state = ?, phase = ? WHERE id = ?`)
      .run(title, workState, phase, primarySessionId);

    sqlite.prepare('UPDATE briefs SET session_id = ? WHERE project_id = ?').run(primarySessionId, proj.id);
    sqlite.prepare('UPDATE plans SET session_id = ? WHERE project_id = ?').run(primarySessionId, proj.id);

    // Move legacy `.dalang/` artifacts into `.dalang/sessions/<sessionId>/` and rewrite DB paths.
    const projectExists = fs.existsSync(proj.path);
    const sessionDirAbs = path.join(proj.path, '.dalang', 'sessions', primarySessionId);

    for (const b of briefRows) {
      const nextPath = rewriteLegacyDalangPath(b.file_path, primarySessionId);
      if (nextPath !== b.file_path) {
        if (projectExists) {
          moveFileSafe(path.join(proj.path, b.file_path), path.join(proj.path, nextPath));
        }
        sqlite.prepare('UPDATE briefs SET file_path = ? WHERE id = ?').run(nextPath, b.id);
      }
    }

    for (const p of planRows) {
      const nextPath = rewriteLegacyDalangPath(p.file_path, primarySessionId);
      if (nextPath !== p.file_path) {
        if (projectExists) {
          moveFileSafe(path.join(proj.path, p.file_path), path.join(proj.path, nextPath));
        }
        sqlite.prepare('UPDATE plans SET file_path = ? WHERE id = ?').run(nextPath, p.id);
      }
    }

    const runRows = sqlite
      .prepare('SELECT id, log_path, result_path FROM runs WHERE project_id = ?')
      .all(proj.id) as Array<{ id: string; log_path: string; result_path: string | null }>;
    for (const r of runRows) {
      const nextLog = rewriteLegacyDalangPath(r.log_path, primarySessionId);
      const nextResult = r.result_path ? rewriteLegacyDalangPath(r.result_path, primarySessionId) : null;
      if (projectExists) {
        if (nextLog !== r.log_path) {
          moveFileSafe(path.join(proj.path, r.log_path), path.join(proj.path, nextLog));
        }
        if (r.result_path && nextResult && nextResult !== r.result_path) {
          moveFileSafe(path.join(proj.path, r.result_path), path.join(proj.path, nextResult));
        }
      }
      if (nextLog !== r.log_path || nextResult !== r.result_path) {
        sqlite
          .prepare('UPDATE runs SET log_path = ?, result_path = ? WHERE id = ?')
          .run(nextLog, nextResult, r.id);
      }
    }

    const reviewRows = sqlite
      .prepare('SELECT id, file_path FROM reviews WHERE project_id = ?')
      .all(proj.id) as Array<{ id: string; file_path: string }>;
    for (const rev of reviewRows) {
      const nextPath = rewriteLegacyDalangPath(rev.file_path, primarySessionId);
      if (nextPath !== rev.file_path) {
        if (projectExists) {
          moveFileSafe(path.join(proj.path, rev.file_path), path.join(proj.path, nextPath));
        }
        sqlite.prepare('UPDATE reviews SET file_path = ? WHERE id = ?').run(nextPath, rev.id);
      }
    }

    // Move remaining legacy discuss/tasks/logs files under `.dalang/sessions/<sessionId>/`.
    if (projectExists) {
      for (const sub of ['discuss', 'tasks', 'logs']) {
        moveDirFilesRecursive(path.join(proj.path, '.dalang', sub), path.join(sessionDirAbs, sub));
      }
    }
  }
}

const LEAD_LOG_FILE_RE = /^(ask-|quick-plan-|discuss-round-|brief-|plan-|split-).*\.log$/;

function inferLeadPhaseFromLogName(fileName: string): string {
  if (fileName.startsWith('ask-')) return 'ask';
  if (fileName.startsWith('quick-plan-')) return 'quick';
  if (fileName.startsWith('discuss-round-')) return 'discuss';
  if (fileName.startsWith('brief-')) return 'agree';
  return 'list';
}

function parseLeadLogFile(
  absPath: string,
  fallbackProvider: ProviderId,
  fallbackModel: string | null,
): {
  provider: ProviderId;
  model: string | null;
  cliSessionId: string | null;
  status: 'completed' | 'failed';
  durationMs: number | null;
  usage?: TurnTokenUsage;
} | null {
  let content: string;
  try {
    content = fs.readFileSync(absPath, 'utf8');
  } catch {
    return null;
  }

  let provider: ProviderId | null = null;
  let model: string | null = fallbackModel;
  let cliSessionId: string | null = null;
  let status: 'completed' | 'failed' = 'completed';
  let durationMs: number | null = null;
  let usage: TurnTokenUsage | undefined;
  let codexAcc: TurnTokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    model: fallbackModel,
  };
  let sawCodexUsage = false;
  let sawJsonEvent = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      sawJsonEvent = true;

      if (ev.event === 'init' || ev.event === 'step_update' || ev.event === 'result') {
        provider = 'antigravity';
        if (typeof ev.conversation_id === 'string' && ev.conversation_id) {
          cliSessionId = ev.conversation_id;
        }
        if (ev.init && typeof ev.init === 'object') {
          const initObj = ev.init as Record<string, unknown>;
          if (typeof initObj.model === 'string' && initObj.model.trim()) {
            model = initObj.model.trim();
          }
        }
        if (ev.result && typeof ev.result === 'object') {
          const inner = ev.result as Record<string, unknown>;
          if (typeof inner.conversation_id === 'string' && inner.conversation_id) {
            cliSessionId = inner.conversation_id;
          }
          if (typeof inner.duration_seconds === 'number' && Number.isFinite(inner.duration_seconds)) {
            durationMs = Math.max(0, Math.round(inner.duration_seconds * 1000));
          }
          if (typeof inner.status === 'string' && inner.status !== 'SUCCESS') {
            status = 'failed';
          }
        }
        const parsedAgy = extractAgyUsage(ev, model);
        if (parsedAgy) usage = parsedAgy;
        continue;
      }

      if (
        typeof ev.claude_code_version === 'string' ||
        ev.modelUsage !== undefined ||
        (ev.type === 'system' && ev.subtype === 'init')
      ) {
        provider = 'claude-code';
      }
      if (typeof ev.session_id === 'string' && ev.session_id) {
        cliSessionId = ev.session_id;
      }
      if (ev.type === 'system' && typeof ev.model === 'string' && ev.model.trim()) {
        model = ev.model.trim();
      }
      if (ev.type === 'assistant' && ev.message && typeof ev.message === 'object') {
        const msg = ev.message as { model?: string };
        if (typeof msg.model === 'string' && msg.model.trim()) {
          model = msg.model.trim();
        }
      }
      if (ev.type === 'result') {
        provider = provider ?? 'claude-code';
        if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms)) {
          durationMs = Math.max(0, Math.round(ev.duration_ms));
        }
        if (ev.is_error === true) {
          status = 'failed';
        }
        const parsedClaude = extractClaudeUsage(ev, model);
        if (parsedClaude) {
          usage = parsedClaude;
          if (parsedClaude.model) model = parsedClaude.model;
        }
        continue;
      }

      if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
        provider = 'codex';
        cliSessionId = ev.thread_id;
      }
      if (ev.type === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
        provider = 'codex';
        codexAcc = accumulateCodexUsage(codexAcc, ev.usage as Record<string, unknown>, model);
        sawCodexUsage = true;
      }
      if (ev.type === 'token_usage_record' && ev.payload && typeof ev.payload === 'object') {
        const payload = ev.payload as { usage?: Record<string, unknown> };
        if (payload.usage && typeof payload.usage === 'object') {
          provider = 'codex';
          codexAcc = accumulateCodexUsage(codexAcc, payload.usage, model);
          sawCodexUsage = true;
        }
      }
    } catch {
      // ignore non-JSON line
    }
  }

  if (!sawJsonEvent) return null;
  if (sawCodexUsage && !usage) {
    usage = codexAcc;
  }
  const resolvedProvider = provider ?? fallbackProvider;
  const resolvedModel = usage?.model?.trim() || model?.trim() || null;
  return {
    provider: resolvedProvider,
    model: resolvedModel,
    cliSessionId,
    status,
    durationMs,
    ...(usage ? { usage: { ...usage, model: resolvedModel } } : {}),
  };
}

/**
 * Backfills `lead_turns` from existing `.dalang/` Lead log files on disk when upgrading a project
 * that already ran Lead sessions before Lead-turn telemetry was stored in SQLite.
 */
function backfillLeadTurnsFromDisk(sqlite: Database.Database): void {
  const countRow = sqlite.prepare('SELECT COUNT(*) AS n FROM lead_turns').get() as { n: number };
  if (countRow.n > 0) return;

  const projectRows = sqlite
    .prepare('SELECT id, path, lead_provider, lead_model FROM projects')
    .all() as Array<{
    id: string;
    path: string;
    lead_provider: string;
    lead_model: string | null;
  }>;
  if (projectRows.length === 0) return;

  const insertTurn = sqlite.prepare(`
    INSERT INTO lead_turns (
      id, project_id, session_id, phase, provider, model, status, cli_session_id,
      started_at, finished_at, failure_reason, log_path,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      estimated_cost_usd, cost_source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const proj of projectRows) {
    const dalangDir = path.join(proj.path, '.dalang');
    if (!fs.existsSync(dalangDir)) continue;
    try {
      if (fs.lstatSync(dalangDir).isSymbolicLink()) continue;
    } catch {
      continue;
    }

    const sessionRows = sqlite
      .prepare('SELECT id, provider, model FROM sessions WHERE project_id = ?')
      .all(proj.id) as Array<{ id: string; provider: string; model: string | null }>;
    const sessionById = new Map(sessionRows.map((s) => [s.id, s]));

    const candidateFiles: Array<{ absPath: string; relPath: string; hintSessionId: string | null }> = [];
    const collectDir = (dirAbs: string, hintSessionId: string | null) => {
      if (!fs.existsSync(dirAbs)) return;
      try {
        if (fs.lstatSync(dirAbs).isSymbolicLink()) return;
        for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          if (!LEAD_LOG_FILE_RE.test(entry.name)) continue;
          const absPath = path.join(dirAbs, entry.name);
          const relPath = path.relative(proj.path, absPath).replace(/\\/g, '/');
          const askMatch = entry.name.match(/^ask-([0-9a-fA-F-]{36})-\d+\.log$/);
          candidateFiles.push({
            absPath,
            relPath,
            hintSessionId: hintSessionId ?? (askMatch ? askMatch[1] : null),
          });
        }
      } catch {
        // ignore unreadable directories
      }
    };

    collectDir(path.join(dalangDir, 'tmp'), null);
    collectDir(path.join(dalangDir, 'logs'), null);
    const sessionsRoot = path.join(dalangDir, 'sessions');
    if (fs.existsSync(sessionsRoot)) {
      try {
        if (!fs.lstatSync(sessionsRoot).isSymbolicLink()) {
          for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
            collectDir(path.join(sessionsRoot, entry.name, 'logs'), entry.name);
            collectDir(path.join(sessionsRoot, entry.name, 'tmp'), entry.name);
          }
        }
      } catch {
        // ignore unreadable sessions dir
      }
    }

    for (const item of candidateFiles) {
      const matchedSession = item.hintSessionId ? sessionById.get(item.hintSessionId) : undefined;
      const fallbackProvider = (matchedSession?.provider ?? proj.lead_provider ?? 'claude-code') as ProviderId;
      const fallbackModel = matchedSession?.model ?? proj.lead_model ?? null;
      const parsed = parseLeadLogFile(item.absPath, fallbackProvider, fallbackModel);
      if (!parsed) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(item.absPath);
      } catch {
        continue;
      }

      const fileName = path.basename(item.absPath);
      const tsMatch = fileName.match(/-(\d{12,14})\.log$/);
      const fileStartMs = tsMatch ? Number(tsMatch[1]) : null;
      const mtimeMs = Math.round(stat.mtimeMs);
      const startMs =
        fileStartMs !== null && Number.isFinite(fileStartMs)
          ? fileStartMs
          : parsed.durationMs !== null
            ? Math.max(0, mtimeMs - parsed.durationMs)
            : mtimeMs;
      const endMs =
        parsed.durationMs !== null
          ? startMs + parsed.durationMs
          : Math.max(startMs, mtimeMs);

      const usageFields = usageDbFields(parsed.provider, parsed.model, parsed.usage);
      insertTurn.run(
        crypto.randomUUID(),
        proj.id,
        matchedSession ? matchedSession.id : null,
        inferLeadPhaseFromLogName(fileName),
        parsed.provider,
        parsed.model,
        parsed.status,
        parsed.cliSessionId,
        new Date(startMs).toISOString(),
        new Date(endMs).toISOString(),
        item.relPath,
        usageFields.inputTokens ?? null,
        usageFields.outputTokens ?? null,
        usageFields.cacheReadTokens ?? null,
        usageFields.cacheWriteTokens ?? null,
        usageFields.estimatedCostUsd ?? null,
        usageFields.costSource ?? null,
      );
    }
  }
}

export function openDatabase(dbFilePath: string = getDbPath()): DbConnection {
  const dataDir = dbFilePath !== ':memory:' ? path.dirname(dbFilePath) : null;
  if (dataDir) {
    ensureDir(dataDir);
  }
  const sqlite = new Database(dbFilePath);
  sqlite.pragma('busy_timeout = 5000');
  const storedVersion = Number(sqlite.pragma('user_version', { simple: true }));
  if (storedVersion > SCHEMA_VERSION) {
    sqlite.close();
    throw new Error(
      `Database schema v${storedVersion} is newer than this DALANG build (v${SCHEMA_VERSION}). Install a newer DALANG release; see https://github.com/azmifauzan/dalang/releases.`,
    );
  }
  sqlite.exec(BOOTSTRAP_SQL);
  // Columns first: seeding and the data migrations below query the current schema.
  const upgrading = storedVersion > 0;
  if (upgrading && storedVersion < 4) addColumnsV4(sqlite);
  if (upgrading && storedVersion < 5) migrateToV5(sqlite);
  if (upgrading && storedVersion < 6) migrateToV6(sqlite);
  if (upgrading && storedVersion < 7) migrateToV7(sqlite);
  if (upgrading && storedVersion < 8) migrateToV8(sqlite);
  if (upgrading && storedVersion < 9) migrateToV9(sqlite);
  if (upgrading && storedVersion < 12) migrateToV12(sqlite);
  if (upgrading && storedVersion < 13) migrateToV13(sqlite);
  if (upgrading && storedVersion < 14) migrateToV14(sqlite);
  if (upgrading && storedVersion < 15) migrateToV15(sqlite);
  if (upgrading && storedVersion < 16) migrateToV16(sqlite);
  if (upgrading && storedVersion < 17) migrateToV17(sqlite);
  // v19: what prepares a task worktree, as the user approved it.
  if (upgrading && storedVersion < 19) addColumnIfMissing(sqlite, 'projects', 'workspace_setup_json', 'TEXT');
  // v20: per-step run timing breakdown (P4).
  if (upgrading && storedVersion < 20) {
    addColumnIfMissing(sqlite, 'runs', 'setup_started_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'setup_finished_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'setup_ms', 'INTEGER');
    addColumnIfMissing(sqlite, 'runs', 'slot_wait_started_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'slot_wait_finished_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'slot_wait_ms', 'INTEGER');
    addColumnIfMissing(sqlite, 'runs', 'agent_started_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'agent_finished_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'agent_ms', 'INTEGER');
    addColumnIfMissing(sqlite, 'runs', 'verify_started_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'verify_finished_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'verify_ms', 'INTEGER');
    addColumnIfMissing(sqlite, 'runs', 'review_started_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'review_finished_at', 'TEXT');
    addColumnIfMissing(sqlite, 'runs', 'review_ms', 'INTEGER');
  }
  // v21: context between tasks — shared session decisions/findings (C1), pre-edit research (C2), handoff notes (C3).
  if (upgrading && storedVersion < 21) {
    addColumnIfMissing(sqlite, 'runs', 'research_json', 'TEXT');
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS session_context_items (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      task_external_id TEXT,
      run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      rationale TEXT,
      files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      removed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_context_session
      ON session_context_items(session_id, created_at);

    CREATE TABLE IF NOT EXISTS task_handoffs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
      trigger TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT,
      what_done TEXT NOT NULL,
      what_left TEXT NOT NULL,
      why TEXT NOT NULL,
      changed_files_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_handoffs_task
      ON task_handoffs(task_id, created_at);
  `);
  addColumnIfMissing(sqlite, 'session_context_items', 'removed_at', 'TEXT');
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_repos_task_repo ON task_repos(task_id, repo_path);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_repo_checkpoints_run_repo ON run_repo_checkpoints(run_id, repo_path);
    CREATE INDEX IF NOT EXISTS idx_automations_project_id ON automations(project_id);
    CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_id ON automation_runs(automation_id, triggered_at DESC);
    CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_delivery
      ON automation_runs(automation_id, delivery_id)
      WHERE delivery_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_expires_at
      ON webhook_deliveries(expires_at)
      WHERE expires_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_project_id ON mcp_tokens(project_id);
    CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_plan_id ON tasks(plan_id);
    CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_task_id ON reviews(task_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_parent_client_request
      ON tasks(parent_task_id, client_request_id)
      WHERE parent_task_id IS NOT NULL AND client_request_id IS NOT NULL;
  `);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS message_images (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL,
      data BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_images_message_id ON message_images(message_id);
  `);
  backfillLeadTurnsFromDisk(sqlite);
  sqlite.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_working_per_project
      ON sessions(project_id)
      WHERE work_state = 'working';
  `);
  const db = drizzle(sqlite, { schema });
  dbDataDirs.set(db, dataDir);
  seedDefaults(db);
  refreshDefaultRolePrompts(db);
  if (storedVersion > 0 && storedVersion < 2) {
    migrateV1ToV2(db);
  }
  if (upgrading && storedVersion < 4) {
    seedReviewerRule(db);
  }
  if (upgrading && storedVersion < 11) {
    migrateToV11(db);
  }
  if (upgrading && storedVersion < 18) {
    migrateToV18(sqlite);
  }
  sqlite.pragma(`user_version = ${SCHEMA_VERSION}`);

  return {
    db,
    sqlite,
    dataDir,
    close: () => sqlite.close(),
  };
}

/**
 * v18: the seeded profiles are named after their role (`executor-light`, `executor-medium`,
 * `executor-heavy`, `checker`). Ids stay. A profile the user renamed keeps its name, and so does a
 * seeded profile whose new name another profile already uses. Old names still resolve through
 * `findProfileByRef`.
 */
function migrateToV18(sqlite: Database.Database): void {
  const rename = sqlite.prepare(
    `UPDATE agent_profiles SET name = @name WHERE id = @id AND name = @old
       AND NOT EXISTS (SELECT 1 FROM agent_profiles WHERE lower(name) = @name)`,
  );
  for (const [old, { id, name }] of Object.entries(LEGACY_PROFILE_NAMES)) rename.run({ old, id, name });
}

/**
 * v17: R7 reliability — foreign-key indexes (`messages.session_id`, `sessions.project_id`,
 * `tasks.plan_id`, `runs.task_id`, `reviews.task_id`) and additive idempotency storage for
 * delegation (`tasks.client_request_id`) and webhooks (`automation_runs.delivery_id`,
 * `webhook_deliveries`).
 */
function migrateToV17(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'tasks', 'client_request_id', 'TEXT');
  addColumnIfMissing(sqlite, 'automation_runs', 'delivery_id', 'TEXT');
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      delivery_id TEXT NOT NULL,
      automation_run_id TEXT REFERENCES automation_runs(id) ON DELETE SET NULL,
      received_at TEXT NOT NULL,
      expires_at TEXT,
      PRIMARY KEY (automation_id, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_project_id ON sessions(project_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_plan_id ON tasks(plan_id);
    CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_task_id ON reviews(task_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_parent_client_request
      ON tasks(parent_task_id, client_request_id)
      WHERE parent_task_id IS NOT NULL AND client_request_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_delivery
      ON automation_runs(automation_id, delivery_id)
      WHERE delivery_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_expires_at
      ON webhook_deliveries(expires_at)
      WHERE expires_at IS NOT NULL;
  `);
}

/**
 * v16: general tasks — `tasks.output_kind` and `automations.output_kind` (`files` | `answer`),
 * plus nullable `tasks.verify`, `reviews.verify_command`, `reviews.verify_exit_code`, and `automations.verify`.
 */
function migrateToV16(sqlite: Database.Database): void {
  const taskCols = sqlite.pragma('table_info(tasks)') as Array<{ name: string; notnull: number }>;
  const tasksNeedRebuild =
    !taskCols.some((c) => c.name === 'output_kind') ||
    taskCols.some((c) => c.name === 'verify' && c.notnull === 1);

  const reviewCols = sqlite.pragma('table_info(reviews)') as Array<{ name: string; notnull: number }>;
  const reviewsNeedRebuild =
    reviewCols.some((c) => (c.name === 'verify_command' || c.name === 'verify_exit_code') && c.notnull === 1);

  const autoCols = sqlite.pragma('table_info(automations)') as Array<{ name: string; notnull: number }>;
  const autosNeedRebuild =
    autoCols.length > 0 &&
    (!autoCols.some((c) => c.name === 'output_kind') ||
      autoCols.some((c) => c.name === 'verify' && c.notnull === 1));

  if (!tasksNeedRebuild && !reviewsNeedRebuild && !autosNeedRebuild) return;

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN;');
    if (tasksNeedRebuild) {
      const hasOutputKind = taskCols.some((c) => c.name === 'output_kind');
      sqlite.exec(`
        CREATE TABLE tasks_v16 (
          id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
          external_id TEXT NOT NULL,
          title TEXT NOT NULL,
          milestone TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'engineer',
          complexity TEXT NOT NULL DEFAULT 'low',
          output_kind TEXT NOT NULL DEFAULT 'files',
          status TEXT NOT NULL DEFAULT 'ready',
          position INTEGER NOT NULL DEFAULT 0,
          goal TEXT NOT NULL,
          files_allowed_json TEXT NOT NULL DEFAULT '[]',
          files_reference_json TEXT NOT NULL DEFAULT '[]',
          acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
          verify TEXT,
          needs_split INTEGER NOT NULL DEFAULT 0,
          split_depth INTEGER NOT NULL DEFAULT 0,
          parent_task_id TEXT,
          delegated_by_run_id TEXT,
          delegation_depth INTEGER NOT NULL DEFAULT 0,
          merge_target_branch TEXT,
          profile_override TEXT,
          review_rounds INTEGER NOT NULL DEFAULT 0,
          branch_name TEXT,
          merge_commit_sha TEXT,
          rejection_note TEXT,
          pr_url TEXT,
          pushed_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO tasks_v16 (
          id, plan_id, external_id, title, milestone, role, complexity, output_kind, status, position,
          goal, files_allowed_json, files_reference_json, acceptance_criteria_json, verify,
          needs_split, split_depth, parent_task_id, delegated_by_run_id, delegation_depth,
          merge_target_branch, profile_override, review_rounds, branch_name, merge_commit_sha,
          rejection_note, pr_url, pushed_at, created_at, updated_at
        )
        SELECT
          id, plan_id, external_id, title, milestone, role, complexity,
          ${hasOutputKind ? "COALESCE(output_kind, 'files')" : "'files'"},
          status, position,
          goal, files_allowed_json, files_reference_json, acceptance_criteria_json, verify,
          needs_split, split_depth, parent_task_id, delegated_by_run_id, delegation_depth,
          merge_target_branch, profile_override, review_rounds, branch_name, merge_commit_sha,
          rejection_note, pr_url, pushed_at, created_at, updated_at
        FROM tasks;
        DROP TABLE tasks;
        ALTER TABLE tasks_v16 RENAME TO tasks;
      `);
    }

    if (reviewsNeedRebuild) {
      sqlite.exec(`
        CREATE TABLE reviews_v16 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          round INTEGER NOT NULL,
          status TEXT NOT NULL,
          human_decision TEXT NOT NULL DEFAULT 'pending',
          human_note TEXT,
          reviewer_profile_id TEXT NOT NULL,
          reviewer_provider TEXT NOT NULL,
          reviewer_model TEXT,
          verify_command TEXT,
          verify_exit_code INTEGER,
          verify_output TEXT NOT NULL DEFAULT '',
          file_path TEXT NOT NULL,
          commit_sha TEXT,
          scope_warnings_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          decided_at TEXT
        );
        INSERT INTO reviews_v16 (
          id, project_id, task_id, run_id, round, status, human_decision, human_note,
          reviewer_profile_id, reviewer_provider, reviewer_model,
          verify_command, verify_exit_code, verify_output,
          file_path, commit_sha, scope_warnings_json, created_at, decided_at
        )
        SELECT
          id, project_id, task_id, run_id, round, status, human_decision, human_note,
          reviewer_profile_id, reviewer_provider, reviewer_model,
          verify_command, verify_exit_code, verify_output,
          file_path, commit_sha, scope_warnings_json, created_at, decided_at
        FROM reviews;
        DROP TABLE reviews;
        ALTER TABLE reviews_v16 RENAME TO reviews;
      `);
    }

    if (autosNeedRebuild) {
      const hasOutputKind = autoCols.some((c) => c.name === 'output_kind');
      sqlite.exec(`
        CREATE TABLE automations_v16 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          cron_expr TEXT,
          webhook_token TEXT UNIQUE,
          webhook_secret TEXT,
          title TEXT NOT NULL,
          prompt TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'engineer',
          complexity TEXT NOT NULL DEFAULT 'low',
          output_kind TEXT NOT NULL DEFAULT 'files',
          files_allowed_json TEXT NOT NULL DEFAULT '[]',
          files_reference_json TEXT NOT NULL DEFAULT '[]',
          acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
          verify TEXT,
          profile_override TEXT,
          allow_unconfined INTEGER NOT NULL DEFAULT 0,
          auto_merge INTEGER NOT NULL DEFAULT 0,
          last_triggered_at TEXT,
          next_run_at TEXT,
          last_status TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO automations_v16 (
          id, project_id, name, kind, enabled, cron_expr, webhook_token, webhook_secret,
          title, prompt, role, complexity, output_kind, files_allowed_json, files_reference_json,
          acceptance_criteria_json, verify, profile_override, allow_unconfined, auto_merge,
          last_triggered_at, next_run_at, last_status, last_error, created_at, updated_at
        )
        SELECT
          id, project_id, name, kind, enabled, cron_expr, webhook_token, webhook_secret,
          title, prompt, role, complexity,
          ${hasOutputKind ? "COALESCE(output_kind, 'files')" : "'files'"},
          files_allowed_json, files_reference_json,
          acceptance_criteria_json, verify, profile_override, allow_unconfined, auto_merge,
          last_triggered_at, next_run_at, last_status, last_error, created_at, updated_at
        FROM automations;
        DROP TABLE automations;
        ALTER TABLE automations_v16 RENAME TO automations;
      `);
    }

    sqlite.exec('COMMIT;');
  } catch (err) {
    try {
      sqlite.exec('ROLLBACK;');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * v15: room feed metadata on `messages` (`author_profile_id` and `kind`).
 */
function migrateToV15(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'messages', 'kind', "TEXT NOT NULL DEFAULT 'chat'");
  addColumnIfMissing(sqlite, 'messages', 'author_profile_id', 'TEXT');
  sqlite.exec(`
    UPDATE messages SET kind = CASE
      WHEN type = 'questions' THEN 'question'
      WHEN type IN ('brief', 'plan', 'quick_plan') THEN 'gate'
      WHEN type = 'error' THEN 'status'
      WHEN type = 'report' THEN 'report'
      ELSE 'chat'
    END
    WHERE kind IS NULL OR kind = 'chat';

    UPDATE messages SET author_profile_id = 'profile-lead'
    WHERE role = 'lead' AND author_profile_id IS NULL;
  `);
}

/**
 * v14: scheduled/webhook automations (`automations`, `automation_runs`) and persistent outside-agent MCP tokens (`mcp_tokens`).
 */
function migrateToV14(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      cron_expr TEXT,
      webhook_token TEXT UNIQUE,
      webhook_secret TEXT,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'engineer',
      complexity TEXT NOT NULL DEFAULT 'low',
      files_allowed_json TEXT NOT NULL DEFAULT '[]',
      files_reference_json TEXT NOT NULL DEFAULT '[]',
      acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
      verify TEXT NOT NULL,
      profile_override TEXT,
      allow_unconfined INTEGER NOT NULL DEFAULT 0,
      auto_merge INTEGER NOT NULL DEFAULT 0,
      last_triggered_at TEXT,
      next_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_automations_project_id ON automations(project_id);

    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      trigger_source TEXT NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      status TEXT NOT NULL,
      detail TEXT,
      payload_excerpt TEXT,
      triggered_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_id ON automation_runs(automation_id, triggered_at DESC);

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      access_level TEXT NOT NULL DEFAULT 'read-only',
      token_prefix TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      last_used_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_project_id ON mcp_tokens(project_id);
  `);
}

/**
 * v13: workspace projects with nested repositories (`task_repos` and `run_repo_checkpoints`).
 */
function migrateToV13(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS task_repos (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      repo_path TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      branch_name TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      merge_commit_sha TEXT,
      pr_url TEXT,
      pushed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_repos_task_repo ON task_repos(task_id, repo_path);

    CREATE TABLE IF NOT EXISTS run_repo_checkpoints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      repo_path TEXT NOT NULL,
      commit_before TEXT,
      commit_after TEXT,
      checkpoint_before_ref TEXT,
      checkpoint_after_ref TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_run_repo_checkpoints_run_repo ON run_repo_checkpoints(run_id, repo_path);
  `);
}

/**
 * v12: agent delegation metadata on tasks (delegated_by_run_id, delegation_depth, merge_target_branch).
 */
function migrateToV12(sqlite: Database.Database): void {
  addColumnIfMissing(sqlite, 'tasks', 'delegated_by_run_id', 'TEXT');
  addColumnIfMissing(sqlite, 'tasks', 'delegation_depth', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(sqlite, 'tasks', 'merge_target_branch', 'TEXT');
}

/**
 * v11: ensures dedicated medium executor and checker profiles exist on upgraded databases and
 * points the seeded `engineer/medium` and `qa` routing rules at them when still using the
 * older shared `profile-coder-heavy` / `profile-reviewer` bindings.
 */
function migrateToV11(db: DalangDb): void {
  const existing = db.select().from(schema.agentProfiles).all();
  const hasMedium = existing.some((p) => p.id === 'profile-coder-medium' || p.name === 'coder-medium' || p.name === 'executor-medium');
  const hasQa = existing.some((p) => p.id === 'profile-qa' || p.name === 'qa' || p.name === 'checker');
  const now = new Date().toISOString();

  if (!hasMedium) {
    const heavy = existing.find((p) => p.id === 'profile-coder-heavy' || p.name === 'coder-heavy');
    const primaryProvider = heavy?.provider ?? 'codex';
    db.insert(schema.agentProfiles)
      .values({
        id: 'profile-coder-medium',
        name: 'executor-medium',
        provider: primaryProvider,
        model: heavy?.model ?? '',
        effort: 'medium',
        rolePrompt: DEFAULT_ROLE_PROMPTS['profile-coder-medium'],
        permissionMode: 'workspace-write',
        timeoutMs: heavy?.timeoutMs ?? 1800000,
        idleTimeoutMs: heavy?.idleTimeoutMs ?? 180000,
        maxParallel: 1,
        maxReviewRounds: heavy?.maxReviewRounds ?? 2,
        fallbackProvider: heavy?.fallbackProvider ?? null,
        fallbackModel: heavy?.fallbackModel ?? null,
        fallbackEffort: heavy?.fallbackEffort ?? null,
        fallbackConfigDir: heavy?.fallbackConfigDir ?? null,
        configDir: heavy?.configDir ?? null,
        isDefault: true,
        createdAt: now,
      })
      .run();
    db.update(schema.routingRules)
      .set({ profileId: 'profile-coder-medium' })
      .where(
        and(
          eq(schema.routingRules.role, 'engineer'),
          eq(schema.routingRules.complexity, 'medium'),
          eq(schema.routingRules.profileId, 'profile-coder-heavy'),
        ),
      )
      .run();
  }

  if (!hasQa) {
    const reviewer = existing.find((p) => p.id === 'profile-reviewer' || p.name === 'reviewer');
    const primaryProvider = reviewer?.provider ?? 'antigravity';
    db.insert(schema.agentProfiles)
      .values({
        id: 'profile-qa',
        name: 'checker',
        provider: primaryProvider,
        model: reviewer?.model ?? 'gemini-4-hydrogen-high',
        effort: reviewer?.effort ?? 'high',
        rolePrompt: DEFAULT_ROLE_PROMPTS['profile-qa'],
        permissionMode: 'workspace-write',
        timeoutMs: reviewer?.timeoutMs ?? 1200000,
        idleTimeoutMs: reviewer?.idleTimeoutMs ?? 180000,
        maxParallel: 1,
        maxReviewRounds: reviewer?.maxReviewRounds ?? 2,
        fallbackProvider: reviewer?.fallbackProvider ?? null,
        fallbackModel: reviewer?.fallbackModel ?? null,
        fallbackEffort: reviewer?.fallbackEffort ?? null,
        fallbackConfigDir: reviewer?.fallbackConfigDir ?? null,
        configDir: reviewer?.configDir ?? null,
        isDefault: true,
        createdAt: now,
      })
      .run();
    db.update(schema.routingRules)
      .set({ profileId: 'profile-qa' })
      .where(
        and(
          eq(schema.routingRules.role, 'qa'),
          eq(schema.routingRules.profileId, 'profile-reviewer'),
        ),
      )
      .run();
  }
}

/**
 * Clears all persisted rows across every table and re-seeds the default
 * agent profiles and routing rules, returning the database to a clean factory state.
 */
export function resetDatabaseToDefaults(db: DalangDb, sqlite: Database.Database): void {
  sqlite.transaction(() => {
    db.delete(schema.taskHandoffs).run();
    db.delete(schema.sessionContextItems).run();
    db.delete(schema.webhookDeliveries).run();
    db.delete(schema.automationRuns).run();
    db.delete(schema.automations).run();
    db.delete(schema.mcpTokens).run();
    db.delete(schema.integrationRuns).run();
    db.delete(schema.reviews).run();
    db.delete(schema.runRepoCheckpoints).run();
    db.delete(schema.runs).run();
    db.delete(schema.leadTurns).run();
    db.delete(schema.taskRepos).run();
    db.delete(schema.taskDependencies).run();
    db.delete(schema.tasks).run();
    db.delete(schema.plans).run();
    db.delete(schema.briefs).run();
    db.delete(schema.messageImages).run();
    db.delete(schema.messages).run();
    db.delete(schema.sessions).run();
    db.delete(schema.projects).run();
    db.delete(schema.routingRules).run();
    db.delete(schema.agentProfiles).run();
    db.delete(schema.providerEvents).run();
    db.delete(schema.settings).run();
    seedDefaults(db);
  })();
}
