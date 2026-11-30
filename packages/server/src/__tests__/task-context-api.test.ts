import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openDatabase,
  recordSessionContextFromResult,
  recordTaskHandoff,
  type CliRunner,
  type RunCommandResult,
} from '@dalang/core';
import { createDalangServer } from '../app.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v0.15.1 session context & task handoff API (C1, C3)', () => {
  it('lists and deletes session context items and returns task handoffs over REST', async () => {
    const dataDir = makeTempDir('dalang-ctx-api-data-');
    const repoDir = makeTempDir('dalang-ctx-api-repo-');

    const runner: CliRunner = {
      async which(bin) {
        return `/usr/bin/${bin}`;
      },
      async run(): Promise<RunCommandResult> {
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false };
      },
    };

    const dbPath = path.join(dataDir, 'dalang.db');
    const server = await createDalangServer({
      dbPath,
      runner,
      enableScheduler: false,
    });
    const conn = openDatabase(dbPath);
    try {
      const projRes = await server.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { mode: 'create', name: 'Ctx API Repo', path: repoDir, initGitIfMissing: true },
      });
      const { project } = projRes.json() as { project: { id: string } };

      const sessRes = await server.app.inject({
        method: 'POST',
        url: `/api/projects/${project.id}/sessions`,
        payload: { mode: 'full', title: 'Context API Session' },
      });
      const { session } = sessRes.json() as { session: { id: string } };

      const now = new Date().toISOString();
      conn.sqlite
        .prepare(
          `INSERT INTO plans (id, project_id, session_id, brief_id, version, status, file_path, created_at)
           VALUES ('plan-api-1', ?, ?, NULL, 1, 'approved', '.dalang/plan.json', ?)`,
        )
        .run(project.id, session.id, now);
      conn.sqlite
        .prepare(
          `INSERT INTO tasks (id, plan_id, external_id, title, milestone, role, complexity, output_kind, status, position, goal, files_allowed_json, files_reference_json, acceptance_criteria_json, verify, created_at, updated_at)
           VALUES ('task-api-1', 'plan-api-1', 'T-001', 'Sample task', 'M1', 'engineer', 'medium', 'files', 'stopped', 0, 'Goal', '["src/a.ts"]', '[]', '["ok"]', NULL, ?, ?)`,
        )
        .run(now, now);

      const stored = recordSessionContextFromResult(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: 'task-api-1',
        taskExternalId: 'T-001',
        runId: null,
        result: {
          task_id: 'T-001',
          status: 'completed',
          changed_files: ['src/a.ts'],
          summary: 'Done',
          notes: [],
          blockers: [],
          decisions: [{ summary: 'Prefer Map over plain object for cache', why: 'Avoids prototype collisions', files: ['src/a.ts'] }],
          findings: ['Always flush WAL before close'],
        },
        changedFiles: ['src/a.ts'],
      });
      expect(stored).toHaveLength(2);

      recordTaskHandoff(conn.db, {
        projectId: project.id,
        sessionId: session.id,
        taskId: 'task-api-1',
        runId: null,
        trigger: 'stopped',
        provider: 'codex',
        model: 'gpt-5-codex',
        changedFiles: ['src/a.ts'],
        failureReason: 'Stopped by user',
      });

      // GET /context
      const listRes = await server.app.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/sessions/${session.id}/context`,
      });
      expect(listRes.statusCode).toBe(200);
      const { items } = listRes.json() as { items: Array<{ id: string; summary: string }> };
      expect(items).toHaveLength(2);

      // DELETE /context/:itemId
      const delRes = await server.app.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}/sessions/${session.id}/context/${stored[0].id}`,
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({ ok: true });

      const afterRes = await server.app.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/sessions/${session.id}/context`,
      });
      expect((afterRes.json() as { items: unknown[] }).items).toHaveLength(1);

      // Deleting non-existent item returns 404.
      const missingRes = await server.app.inject({
        method: 'DELETE',
        url: `/api/projects/${project.id}/sessions/${session.id}/context/does-not-exist`,
      });
      expect(missingRes.statusCode).toBe(404);

      // GET /tasks/:taskId/handoffs
      const handoffRes = await server.app.inject({
        method: 'GET',
        url: `/api/projects/${project.id}/tasks/task-api-1/handoffs`,
      });
      expect(handoffRes.statusCode).toBe(200);
      const { handoffs } = handoffRes.json() as { handoffs: Array<{ trigger: string; whatDone: string }> };
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0].trigger).toBe('stopped');
      expect(handoffs[0].whatDone).toContain('src/a.ts');
    } finally {
      conn.close();
      await server.close();
    }
  });
});
