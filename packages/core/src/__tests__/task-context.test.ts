import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TaskResultContractSchema, type TaskDTO, type TaskResultContract } from '@dalang/shared';
import {
  buildFixPrompt,
  buildReviewPrompt,
  deleteSessionContextItem,
  EXECUTOR_PROMPT_MAX_CHARS,
  ExecutionService,
  extractOrSynthesizeTaskResearch,
  fitExecutorPrompt,
  formatHandoffsForPrompt,
  formatResearchForReview,
  getLatestTaskHandoff,
  HANDOFF_CONTEXT_MAX_CHARS,
  LeadService,
  listSessionContextItems,
  listTaskHandoffs,
  openDatabase,
  ProviderRegistry,
  recordSessionContextFromResult,
  recordTaskHandoff,
  requiresPreEditResearch,
  selectRelevantSessionContext,
  SESSION_CONTEXT_MAX_CHARS,
  type CliRunner,
  type RunCommandResult,
} from '../index.js';
import { ProfileService } from '../services/profiles.js';
import { ProjectService } from '../services/project.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): void {
  execSync('git init -b main', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
  execSync('git config user.name "Test User"', { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
  execSync('git add -A && git commit -m "init"', { cwd: dir, stdio: 'ignore' });
}

function makeTaskStub(overrides: Partial<TaskDTO> = {}): TaskDTO {
  return {
    id: 'task-2',
    planId: 'plan-1',
    externalId: 'T-002',
    title: 'Wire auth middleware into API routes',
    milestone: 'M1',
    role: 'engineer',
    complexity: 'medium',
    output: 'files',
    status: 'ready',
    position: 1,
    goal: 'Attach token verification middleware to protected API routes in src/api/routes.ts',
    filesAllowed: ['src/api/routes.ts', 'src/api/auth.ts'],
    filesReference: ['src/db/tokens.ts'],
    acceptanceCriteria: ['Rejects expired tokens with 401'],
    verify: 'pnpm test',
    needsSplit: false,
    splitDepth: 0,
    parentTaskId: null,
    delegatedByRunId: null,
    delegationDepth: 0,
    mergeTargetBranch: null,
    profileOverride: null,
    reviewRounds: 0,
    branchName: null,
    mergeCommitSha: null,
    rejectionNote: null,
    prUrl: null,
    pushedAt: null,
    dependsOn: ['T-001'],
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-27T00:00:00Z',
    ...overrides,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.15.1 Context between tasks (C1, C2, C3 & prompt size budgets)', () => {
  it('C1: stores session decisions & findings, selects only relevant items within budget, and supports removal', async () => {
    const dir = makeTempDir('dalang-c1-');
    const conn = openDatabase(path.join(dir, 'dalang.db'));
    try {
      const repoDir = makeTempDir('dalang-c1-repo-');
      initGitRepo(repoDir);
      const projects = new ProjectService(conn.db);
      const registry = new ProviderRegistry();
      const lead = new LeadService(conn.db, registry);
      const project = await projects.createOrOpen({ mode: 'open', path: repoDir, initGitIfMissing: false });
      const session = lead.createSession(project.id, { mode: 'full', title: 'Auth rollout' });
      const gitStatusBefore = execSync('git status --porcelain', { cwd: repoDir, encoding: 'utf8' }).trim();

      const result: TaskResultContract = {
        task_id: 'T-001',
        status: 'completed',
        changed_files: ['src/api/auth.ts'],
        summary: 'Implemented HMAC token verifier',
        notes: [],
        blockers: [],
        decisions: [
          {
            summary: 'Use constant-time timingSafeEqual for token hashes',
            why: 'Prevents timing side-channel leaks in auth middleware',
            files: ['src/api/auth.ts'],
          },
          {
            summary: 'Keep CSS palette colors in packages/web/styles/theme.css',
            why: 'Unrelated frontend styling decision',
            files: ['packages/web/styles/theme.css'],
          },
        ],
        findings: [
          'SQLite WAL busy_timeout must stay enabled for token lookups in src/db/tokens.ts',
        ],
      };

      const saved = recordSessionContextFromResult(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: null,
        taskExternalId: 'T-001',
        runId: null,
        result,
        changedFiles: ['src/api/auth.ts'],
      });
      expect(saved).toHaveLength(3);

      // Deduplication prevents duplicate inserts on retries.
      const dupes = recordSessionContextFromResult(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: null,
        taskExternalId: 'T-001',
        runId: null,
        result,
        changedFiles: ['src/api/auth.ts'],
      });
      expect(dupes).toHaveLength(0);

      const all = listSessionContextItems(conn.db, session.id);
      expect(all).toHaveLength(3);

      // Relevance matching picks auth/token items (file overlap + goal tokens + dependsOn) and respects size budget.
      const nextTask = makeTaskStub({ dependsOn: [] });
      const { selected, formattedBlock } = selectRelevantSessionContext(all, nextTask, SESSION_CONTEXT_MAX_CHARS);
      expect(selected.map((s) => s.summary)).toContain('Use constant-time timingSafeEqual for token hashes');
      expect(selected.map((s) => s.summary)).toContain(
        'SQLite WAL busy_timeout must stay enabled for token lookups in src/db/tokens.ts',
      );
      expect(selected.map((s) => s.summary)).not.toContain('Keep CSS palette colors in packages/web/styles/theme.css');
      expect(formattedBlock.length).toBeLessThanOrEqual(SESSION_CONTEXT_MAX_CHARS);

      // Tight size budget trims cleanly without exceeding maxChars.
      const tight = selectRelevantSessionContext(all, nextTask, 220);
      expect(tight.formattedBlock.length).toBeLessThanOrEqual(220);

      // User can remove an item, and nothing is written into the user's git repository (B31).
      const removed = deleteSessionContextItem(conn.db, session.id, saved[0].id);
      expect(removed).toBe(true);
      expect(listSessionContextItems(conn.db, session.id)).toHaveLength(2);
      // A later run (a fix round) reports the same notes again: a removed item stays removed.
      expect(
        recordSessionContextFromResult(conn.db, {
          projectId: project.id,
          sessionId: session.id,
          taskId: null,
          taskExternalId: 'T-001',
          runId: null,
          result,
          changedFiles: ['src/api/auth.ts'],
        }),
      ).toHaveLength(0);
      expect(listSessionContextItems(conn.db, session.id)).toHaveLength(2);
      const gitStatusAfter = execSync('git status --porcelain', { cwd: repoDir, encoding: 'utf8' }).trim();
      expect(gitStatusAfter).toBe(gitStatusBefore);
    } finally {
      conn.close();
    }
  });

  it('C2: only calls a note pre-edit research when it was written before the edits', () => {
    const wt = makeTempDir('dalang-c2-order-');
    const note = path.join(wt, '.dalang', 'tasks', 'T-002', 'research.json');
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({ understanding: 'u', files_to_change: ['src/a.ts'], edge_cases: [] }));
    fs.writeFileSync(path.join(wt, 'src', 'a.ts'), 'x');
    const record = (noteSeconds: number, editSeconds: number) => {
      fs.utimesSync(note, noteSeconds, noteSeconds);
      fs.utimesSync(path.join(wt, 'src', 'a.ts'), editSeconds, editSeconds);
      return extractOrSynthesizeTaskResearch({
        worktreePath: wt,
        absResearchPath: note,
        task: makeTaskStub({ complexity: 'medium' }),
        result: null,
        changedFiles: ['src/a.ts'],
      })!;
    };
    const before = record(1_000, 2_000);
    expect(before.warning).toBeNull();
    expect(formatResearchForReview(before)).toContain('written before editing');
    const after = record(3_000, 2_000);
    expect(after.warning).toContain('after');
    expect(formatResearchForReview(after)).not.toContain('written before editing');

    fs.rmSync(note);
    const embedded = extractOrSynthesizeTaskResearch({
      worktreePath: wt,
      absResearchPath: note,
      task: makeTaskStub({ complexity: 'medium' }),
      result: {
        task_id: 'T-002', status: 'completed', changed_files: ['src/a.ts'], summary: 's',
        notes: [], blockers: [], decisions: [], findings: [],
        research: { understanding: 'from result', files_to_change: [], edge_cases: [] },
      },
      changedFiles: ['src/a.ts'],
    })!;
    expect(formatResearchForReview(embedded)).not.toContain('written before editing');
  });

  it('C2: captures pre-edit research for medium/high tasks, synthesizes when skipped, and passes it to reviewer', () => {
    const wt = makeTempDir('dalang-c2-wt-');
    const relResearch = path.join('.dalang', 'tasks', 'T-002', 'research.json');
    const absResearch = path.join(wt, relResearch);
    fs.mkdirSync(path.dirname(absResearch), { recursive: true });

    const lowTask = makeTaskStub({ complexity: 'low' });
    const medTask = makeTaskStub({ complexity: 'medium' });
    expect(requiresPreEditResearch(lowTask)).toBe(false);
    expect(requiresPreEditResearch(medTask)).toBe(true);

    // 1. Low task without research file returns null.
    expect(
      extractOrSynthesizeTaskResearch({
        worktreePath: wt,
        absResearchPath: absResearch,
        task: lowTask,
        result: null,
        changedFiles: ['src/api/routes.ts'],
      }),
    ).toBeNull();

    // 2. Medium task where executor skipped research.json gets a synthesized record with warning.
    const skipped = extractOrSynthesizeTaskResearch({
      worktreePath: wt,
      absResearchPath: absResearch,
      task: medTask,
      result: {
        task_id: 'T-002',
        status: 'completed',
        changed_files: ['src/api/routes.ts'],
        summary: 'Wired auth middleware',
        notes: [],
        blockers: [],
        decisions: [],
        findings: [],
      },
      changedFiles: ['src/api/routes.ts'],
    });
    expect(skipped?.source).toBe('synthesized');
    expect(skipped?.warning).toContain('did not write a pre-edit research note');

    // 3. Medium task with explicit research.json captures full structured research and forwards it to review prompt.
    fs.writeFileSync(
      absResearch,
      JSON.stringify({
        understanding: 'Routes mount on Fastify instance; auth preHandler must skip /api/health.',
        files_to_change: ['src/api/routes.ts', 'src/api/auth.ts'],
        edge_cases: ['Missing Authorization header', 'Expired token clock skew'],
      }),
      'utf8',
    );
    const explicit = extractOrSynthesizeTaskResearch({
      worktreePath: wt,
      absResearchPath: absResearch,
      task: medTask,
      result: null,
      changedFiles: ['src/api/routes.ts'],
    });
    expect(explicit?.source).toBe('executor');
    expect(explicit?.filesToChange).toEqual(['src/api/routes.ts', 'src/api/auth.ts']);
    expect(explicit?.edgeCases).toContain('Expired token clock skew');

    const reviewText = formatResearchForReview(explicit);
    expect(reviewText).toContain('Routes mount on Fastify instance');
    expect(reviewText).toContain('Expired token clock skew');

    const conn = openDatabase(path.join(makeTempDir('dalang-c2-db-'), 'dalang.db'));
    try {
      const profiles = new ProfileService(conn.db);
      const reviewer = profiles.listProfiles().find((p) => p.permissionMode === 'read-only')!;
      const reviewPrompt = buildReviewPrompt({
        task: medTask,
        profile: reviewer,
        relReviewPath: '.dalang/tasks/T-002/review.json',
        round: 1,
        maxRounds: 2,
        verifyExitCode: 0,
        verifyOutput: 'ok',
        changedFiles: ['src/api/routes.ts'],
        scopeWarnings: [],
        rawDiff: 'diff --git a/src/api/routes.ts b/src/api/routes.ts',
        coderResult: null,
        coderResearch: explicit,
      });
      expect(reviewPrompt).toContain('Executor pre-edit research');
      expect(reviewPrompt).toContain('Expired token clock skew');
    } finally {
      conn.close();
    }
  });

  it('C3: records explicit and synthesized handoffs across stop/fail/restart/review_failed and enforces prompt size limits', async () => {
    const dir = makeTempDir('dalang-c3-');
    const conn = openDatabase(path.join(dir, 'dalang.db'));
    try {
      const repoDir = makeTempDir('dalang-c3-repo-');
      initGitRepo(repoDir);
      const projects = new ProjectService(conn.db);
      const registry = new ProviderRegistry();
      const lead = new LeadService(conn.db, registry);
      const project = await projects.createOrOpen({ mode: 'open', path: repoDir, initGitIfMissing: false });
      const session = lead.createSession(project.id, { mode: 'full', title: 'Handoff flow' });

      // Insert minimal plan + task for FK integrity.
      const now = new Date().toISOString();
      conn.sqlite
        .prepare(
          `INSERT INTO plans (id, project_id, session_id, brief_id, version, status, file_path, created_at)
           VALUES ('plan-h1', ?, ?, NULL, 1, 'approved', '.dalang/plan.json', ?)`,
        )
        .run(project.id, session.id, now);
      conn.sqlite
        .prepare(
          `INSERT INTO tasks (id, plan_id, external_id, title, milestone, role, complexity, output_kind, status, position, goal, files_allowed_json, files_reference_json, acceptance_criteria_json, verify, created_at, updated_at)
           VALUES ('task-h1', 'plan-h1', 'T-001', 'Refactor cache', 'M1', 'engineer', 'medium', 'files', 'stopped', 0, 'Refactor cache layer', '["src/cache.ts"]', '[]', '["passes tests"]', 'pnpm test', ?, ?)`,
        )
        .run(now, now);

      // 1. Synthesized handoff on review_failed when executor skipped writing handoff field.
      const h1 = recordTaskHandoff(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: 'task-h1',
        runId: null,
        trigger: 'review_failed',
        provider: 'codex',
        model: 'gpt-5-codex',
        changedFiles: ['src/cache.ts'],
        failureReason: 'Missing TTL eviction test',
        openFindings: [{ severity: 'major', file: 'src/cache.ts', note: 'Evict expired keys on read' }],
      });
      expect(h1.whatDone).toContain('src/cache.ts');
      expect(h1.whatLeft).toContain('Evict expired keys on read');
      expect(h1.why).toContain('Missing TTL eviction test');

      // 2. Explicit handoff provided by executor on fix_round.
      const h2 = recordTaskHandoff(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: 'task-h1',
        runId: null,
        trigger: 'provider_switch',
        provider: 'claude-code',
        model: 'sonnet',
        result: {
          task_id: 'T-001',
          status: 'failed',
          changed_files: ['src/cache.ts'],
          summary: 'Added lazy eviction',
          notes: [],
          blockers: ['Quota reached'],
          decisions: [],
          findings: [],
          handoff: {
            what_done: 'Added lazy eviction in Cache.get() and unit test scaffold',
            what_left: 'Run pnpm test and assert stale entries are purged',
            why: 'Provider hit 5h usage limit mid-run',
          },
        },
        changedFiles: ['src/cache.ts'],
      });
      expect(h2.whatDone).toContain('Added lazy eviction');
      expect(getLatestTaskHandoff(conn.db, 'task-h1')?.id).toBe(h2.id);

      const handoffs = listTaskHandoffs(conn.db, 'task-h1', 5);
      expect(handoffs).toHaveLength(2);
      const formatted = formatHandoffsForPrompt(handoffs, HANDOFF_CONTEXT_MAX_CHARS);
      expect(formatted).toContain('[provider_switch]');
      expect(formatted).toContain('Added lazy eviction');
      expect(formatted).toContain('Evict expired keys on read');
      expect(formatted.length).toBeLessThanOrEqual(HANDOFF_CONTEXT_MAX_CHARS);

      // 3. Prompt size budget holds even with massive verify output / goal / findings.
      const bounded = fitExecutorPrompt(['X'.repeat(EXECUTOR_PROMPT_MAX_CHARS + 12_000)], ['Set "task_id" to "T-001".']);
      expect(bounded.length).toBeLessThanOrEqual(EXECUTOR_PROMPT_MAX_CHARS);
      expect(bounded).toContain('Set "task_id" to "T-001".');

      const profiles = new ProfileService(conn.db);
      const coder = profiles.listProfiles().find((p) => p.permissionMode !== 'read-only')!;
      const fixPrompt = buildFixPrompt({
        task: makeTaskStub({ externalId: 'T-001', goal: 'G'.repeat(30_000) }),
        profile: coder,
        relResultPath: '.dalang/tasks/T-001/result.json',
        round: 1,
        review: {
          task_id: 'T-001',
          status: 'fail',
          verify_exit_code: 1,
          findings: [{ severity: 'major', file: 'src/cache.ts', note: 'N'.repeat(10_000) }],
          unverified: [],
        },
        verifyOutput: 'V'.repeat(20_000),
        scopeWarnings: [],
        handoffContext: formatted,
      });
      expect(fixPrompt.length).toBeLessThanOrEqual(EXECUTOR_PROMPT_MAX_CHARS);
      expect(fixPrompt).toContain('Set "task_id" to "T-001".');
      // The result schema is what the executor writes against: trimming must never cut into it.
      expect(fixPrompt).toContain(JSON.stringify(z.toJSONSchema(TaskResultContractSchema), null, 2));

      // Oversized optional context is trimmed first; goal, file scope, and criteria stay whole.
      const trimmed = buildFixPrompt({
        task: makeTaskStub({ externalId: 'T-001' }),
        profile: coder,
        relResultPath: '.dalang/tasks/T-001/result.json',
        round: 1,
        review: {
          task_id: 'T-001',
          status: 'fail',
          verify_exit_code: 1,
          findings: [{ severity: 'major', file: 'src/cache.ts', note: 'Evict on read' }],
          unverified: [],
        },
        verifyOutput: `${'V'.repeat(40_000)}LAST-VERIFY-LINE`,
        scopeWarnings: [],
        handoffContext: 'H'.repeat(2_500),
        sharedContext: 'S'.repeat(3_000),
      });
      expect(trimmed.length).toBeLessThanOrEqual(EXECUTOR_PROMPT_MAX_CHARS);
      expect(trimmed).toContain('- src/api/routes.ts');
      expect(trimmed).toContain('Evict on read');
      expect(trimmed).toContain('LAST-VERIFY-LINE');
    } finally {
      conn.close();
    }
  });

  it('C1+C2+C3 end-to-end: records decisions/findings from T-001, injects them into T-002 prompt, records research & restart handoff', async () => {
    const dir = makeTempDir('dalang-c-e2e-');
    const repoDir = makeTempDir('dalang-c-e2e-repo-');
    initGitRepo(repoDir);

    const seenCoderPrompts: string[] = [];
    const seenReviewPrompts: string[] = [];
    let stopDuringReview: (() => Promise<unknown>) | null = null;

    const runner: CliRunner = {
      async which(bin) {
        return `/usr/bin/${bin}`;
      },
      async run(cmd, args, opts): Promise<RunCommandResult> {
        const promptArg = args.join(' ');
        const cwd = opts.cwd ?? repoDir;

        // Review turn (read-only JSON verdict)
        if (promptArg.includes('You are performing code review') || promptArg.includes('You are performing review')) {
          seenReviewPrompts.push(promptArg);
          if (stopDuringReview) {
            void stopDuringReview();
            await new Promise<void>((resolve) => {
              if (opts.signal?.aborted) resolve();
              else opts.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return { exitCode: null, stdout: '', stderr: '', timedOut: false, idleTimedOut: false, aborted: true };
          }
          const taskIdMatch = promptArg.match(/Set "task_id" to "([^"]+)"/);
          const tid = taskIdMatch?.[1] ?? 'T-001';
          const reviewJson = JSON.stringify({
            task_id: tid,
            status: 'pass',
            verify_exit_code: null,
            summary: 'Looks clean and matches research plan.',
            findings: [],
            unverified: [],
          });
          const frame = cmd.includes('codex')
            ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reviewJson } })
            : JSON.stringify({ type: 'result', session_id: `rev-${tid}`, result: reviewJson });
          opts.onStdoutLine?.(frame);
          return { exitCode: 0, stdout: `${frame}\n`, stderr: '', timedOut: false, idleTimedOut: false };
        }

        // Executor turn
        seenCoderPrompts.push(promptArg);
        const taskIdMatch = promptArg.match(/Set "task_id" to "([^"]+)"/);
        const tid = taskIdMatch?.[1] ?? 'T-001';
        const resPathMatch = promptArg.match(/write a JSON file directly to "([^"]+)"/);
        const relResPath = resPathMatch?.[1] ?? `.dalang/tasks/${tid}/result.json`;
        const absResPath = path.join(cwd, relResPath);
        fs.mkdirSync(path.dirname(absResPath), { recursive: true });

        if (tid === 'T-001') {
          fs.writeFileSync(path.join(cwd, 'src', 'index.ts'), 'export const v = 2;\nexport const mode = "strict";\n', 'utf8');
          fs.writeFileSync(
            path.join(path.dirname(absResPath), 'research.json'),
            JSON.stringify({
              understanding: 'Export strict mode flag from src/index.ts for downstream consumers.',
              files_to_change: ['src/index.ts'],
              edge_cases: ['Preserve existing v export'],
            }),
            'utf8',
          );
          fs.writeFileSync(
            absResPath,
            JSON.stringify({
              task_id: 'T-001',
              status: 'completed',
              changed_files: ['src/index.ts'],
              summary: 'Exported strict mode flag in src/index.ts',
              notes: [],
              blockers: [],
              decisions: [
                {
                  summary: 'Use exported mode = "strict" constant in src/index.ts',
                  why: 'Allows T-002 consumer to branch without env lookups',
                  files: ['src/index.ts'],
                },
              ],
              findings: ['src/index.ts is re-exported by downstream modules'],
            }),
            'utf8',
          );
        } else {
          fs.writeFileSync(path.join(cwd, 'src', 'consumer.ts'), 'import { mode } from "./index.js";\nexport const active = mode;\n', 'utf8');
          fs.writeFileSync(
            absResPath,
            JSON.stringify({
              task_id: tid,
              status: 'completed',
              changed_files: ['src/consumer.ts'],
              summary: 'Created consumer using mode export',
              notes: [],
              blockers: [],
            }),
            'utf8',
          );
        }

        const frame = cmd.includes('codex')
          ? JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } })
          : JSON.stringify({ type: 'result', session_id: `exec-${tid}`, result: 'Done' });
        opts.onStdoutLine?.(frame);
        return { exitCode: 0, stdout: `${frame}\n`, stderr: '', timedOut: false, idleTimedOut: false };
      },
    };

    const dbFile = path.join(dir, 'dalang.db');
    const conn = openDatabase(dbFile);
    try {
      const projects = new ProjectService(conn.db);
      const registry = new ProviderRegistry(runner);
      const lead = new LeadService(conn.db, registry);
      const executor = new ExecutionService(conn.db, registry, lead, undefined, {
        worktreesRoot: path.join(dir, 'worktrees'),
      });

      const project = await projects.createOrOpen({ mode: 'open', path: repoDir, initGitIfMissing: false });
      const session = lead.createSession(project.id, { mode: 'full', title: 'Context chain' });

      const now = new Date().toISOString();
      conn.sqlite
        .prepare(
          `INSERT INTO plans (id, project_id, session_id, brief_id, version, status, file_path, created_at, approved_at)
           VALUES ('plan-e2e', ?, ?, NULL, 1, 'approved', '.dalang/plan.json', ?, ?)`,
        )
        .run(project.id, session.id, now, now);
      conn.sqlite
        .prepare(
          `INSERT INTO tasks (id, plan_id, external_id, title, milestone, role, complexity, output_kind, status, position, goal, files_allowed_json, files_reference_json, acceptance_criteria_json, verify, created_at, updated_at)
           VALUES
             ('t-1', 'plan-e2e', 'T-001', 'Add strict mode export', 'M1', 'engineer', 'medium', 'files', 'ready', 0, 'Export mode constant in src/index.ts', '["src/index.ts"]', '[]', '["Exports mode"]', NULL, ?, ?),
             ('t-2', 'plan-e2e', 'T-002', 'Consume strict mode', 'M1', 'engineer', 'low', 'files', 'ready', 1, 'Read mode from src/index.ts in src/consumer.ts', '["src/consumer.ts"]', '["src/index.ts"]', '["Exports active"]', NULL, ?, ?)`,
        )
        .run(now, now, now, now);

      // Run T-001 (medium -> requires research, produces decision & finding).
      await executor.startExecution(project.id, { sessionId: session.id, taskId: 't-1', allowUnconfined: true });
      await executor.waitForProjectExecution(project.id);

      // Check C1 persisted in DB & surfaced on session detail.
      const detail = lead.getSessionDetail(project.id, session.id);
      expect(detail.contextItems?.length).toBe(2);
      expect(detail.contextItems?.some((c) => c.summary.includes('mode = "strict"'))).toBe(true);

      // Check C2 persisted on run DTO and forwarded to reviewer prompt!
      const execState = await executor.getExecutionState(project.id, session.id);
      const t1ExecRun = execState.runs.find((r) => r.taskId === 't-1' && r.kind === 'execute');
      expect(t1ExecRun?.research?.source).toBe('executor');
      expect(t1ExecRun?.research?.understanding).toContain('Export strict mode flag');
      expect(seenReviewPrompts.some((p) => p.includes('Preserve existing v export'))).toBe(true);

      // Run T-002 -> must receive T-001's shared decision in its prompt and stay within prompt budget!
      stopDuringReview = () => executor.stopExecution(project.id, 't-2', session.id);
      await executor.startExecution(project.id, { sessionId: session.id, taskId: 't-2', allowUnconfined: true });
      await executor.waitForProjectExecution(project.id);
      stopDuringReview = null;
      // C3: stopping a task while it is being reviewed also leaves a handoff.
      expect(executor.listTaskHandoffs(project.id, 't-2').map((h) => h.trigger)).toContain('stopped');
      const t2Prompt = seenCoderPrompts.find((p) => p.includes('Set "task_id" to "T-002"'));
      expect(t2Prompt).toBeDefined();
      expect(t2Prompt).toContain('Use exported mode = "strict" constant in src/index.ts');
      expect(t2Prompt!.length).toBeLessThanOrEqual(EXECUTOR_PROMPT_MAX_CHARS);

      // Verify C3 startup restart handoff: simulate a running run left behind before restart.
      conn.sqlite
        .prepare(
          `INSERT INTO runs (id, project_id, task_id, profile_id, provider, kind, status, log_path, started_at)
           VALUES ('run-crash', ?, 't-2', 'profile-coder-small', 'codex', 'execute', 'running', '.dalang/logs/crash.log', ?)`,
        )
        .run(project.id, now);
      conn.sqlite.prepare(`UPDATE tasks SET status = 'running' WHERE id = 't-2'`).run();

      // Re-instantiating ExecutionService triggers reconcileInterruptedRuns -> records 'restart' handoff.
      const recovered = new ExecutionService(conn.db, registry, lead, undefined, {
        worktreesRoot: path.join(dir, 'worktrees'),
      });
      const restartHandoffs = recovered.listTaskHandoffs(project.id, 't-2');
      const restart = restartHandoffs.find((h) => h.trigger === 'restart');
      // DALANG did not read the worktree here, so the note must not claim that nothing was edited.
      expect(restart?.whatDone).toContain('inspect the worktree');

      // Discarding a task's work also discards what it recorded: no later prompt may describe it.
      await executor.rejectTask(project.id, 't-1', { note: 'start over', requeue: true }, session.id);
      expect(listSessionContextItems(conn.db, session.id)).toHaveLength(0);
      expect(executor.listTaskHandoffs(project.id, 't-1')).toHaveLength(0);
    } finally {
      conn.close();
    }
  }, 30_000);
});
