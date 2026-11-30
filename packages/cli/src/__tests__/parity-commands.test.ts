import { describe, expect, it, vi } from 'vitest';
import { PARITY_INVENTORY } from '@dalang/core';
import { parseSlashCommand, SLASH_COMMANDS } from '../tui/commands.js';
import { handleParitySlashCommand, type ParityCommandContext } from '../tui/parity-commands.js';

describe('Room & Web parity commands (R5b / R5d)', () => {
  it('registers every room command referenced by PARITY_INVENTORY in SLASH_COMMANDS', () => {
    const registered = new Set(SLASH_COMMANDS.map((c) => c.name));
    const missing: string[] = [];
    for (const item of PARITY_INVENTORY) {
      if (item.status !== 'parity') continue;
      for (const cmd of item.roomCommands ?? []) {
        if (!registered.has(cmd)) missing.push(`${item.id} -> /${cmd}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('exercises profile advanced fields, routing, automations, MCP tokens, project/session/work/history/stats commands', async () => {
    const notices: string[][] = [];
    const confirmations: Array<{ label: string; run: () => Promise<void> }> = [];
    const profiles = [
      {
        id: 'p-exec',
        name: 'executor-light',
        provider: 'codex' as const,
        model: 'gpt-5-codex',
        effort: 'medium' as const,
        permissionMode: 'workspace-write' as const,
        timeoutMs: 1_800_000,
        idleTimeoutMs: 180_000,
        maxParallel: 1,
        maxReviewRounds: 2,
        fallback: null,
        configDir: null,
        rolePrompt: '',
        isDefault: true,
        createdAt: '2026-01-01T00:00:00Z',
      },
    ];

    const client = {
      baseUrl: 'http://127.0.0.1:4173',
      listProfiles: vi.fn(async () => profiles),
      createProfile: vi.fn(async (body) => ({ ...profiles[0], id: 'p-new', ...body })),
      updateProfile: vi.fn(async (_id, body) => ({ ...profiles[0], ...body })),
      deleteProfile: vi.fn(async () => ({ ok: true })),
      listRoutingRules: vi.fn(async () => [
        { id: 'r-1', role: 'engineer' as const, complexity: 'low' as const, profileId: 'p-exec', priority: 1, fallback: null },
        { id: 'r-2', role: 'reviewer' as const, complexity: null, profileId: 'p-exec', priority: 2, fallback: null },
      ]),
      createRoutingRule: vi.fn(async (body) => ({ id: 'r-3', priority: 3, ...body })),
      updateRoutingRule: vi.fn(async (id, body) => ({ id, role: 'engineer' as const, complexity: 'low' as const, profileId: 'p-exec', priority: 1, fallback: null, ...body })),
      reorderRoutingRules: vi.fn(async () => []),
      deleteRoutingRule: vi.fn(async () => ({ ok: true })),
      listAutomations: vi.fn(async () => []),
      createAutomation: vi.fn(async (body) => ({
        id: 'auto-1',
        projectName: 'demo',
        webhookUrl: body.kind === 'webhook' ? 'http://127.0.0.1:4173/api/webhooks/auto-1' : null,
        webhookSecret: body.kind === 'webhook' ? 'whsec_secret_once' : null,
        nextRunAt: null,
        lastTriggeredAt: null,
        lastStatus: null,
        lastError: null,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        ...body,
      })),
      listMcpTokens: vi.fn(async () => ({ tokens: [], endpointUrl: 'http://127.0.0.1:4173/mcp' })),
      createMcpToken: vi.fn(async (body) => ({
        token: 'dlm_raw_once',
        endpointUrl: 'http://127.0.0.1:4173/mcp',
        tokenInfo: {
          id: 'tok-1',
          name: body.name,
          accessLevel: body.accessLevel,
          tokenPrefix: 'dlm_raw_',
          projectId: body.projectId ?? null,
          projectName: null,
          revokedAt: null,
          lastUsedAt: null,
          createdAt: '2026-01-01T00:00:00Z',
        },
      })),
      updateProjectSettings: vi.fn(async (_id, patch) => ({
        id: 'proj-1',
        name: 'demo',
        path: '/tmp/demo',
        leadProvider: 'codex' as const,
        leadModel: null,
        integrationCommand: patch.integrationCommand ?? null,
        pushAfterMerge: patch.pushAfterMerge ?? false,
        createPrAfterMerge: patch.createPrAfterMerge ?? false,
        gitRemote: patch.gitRemote ?? null,
        workingSessionId: null,
        createdAt: '2026-01-01T00:00:00Z',
      })),
      getUsageStatistics: vi.fn(async () => ({
        windowDays: 30,
        projectId: null,
        generatedAt: '2026-01-01T00:00:00Z',
        totals: { totalRuns: 4, completedRuns: 3, failedRuns: 1, fallbackRuns: 0, rateLimitEvents: 0, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1500, cacheHitRate: null, estimatedCostUsd: 0.05, totalDurationMs: 12_000 },
        providers: [{ provider: 'codex' as const, displayName: 'Codex CLI', totalRuns: 4, completedRuns: 3, failedRuns: 1, stoppedRuns: 0, runningRuns: 0, rolledBackRuns: 0, fallbackRuns: 0, byKind: { lead: 0, execute: 4, fix: 0, review: 0 }, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1500, cacheHitRate: null, estimatedCostUsd: 0.05, totalDurationMs: 12_000, avgDurationMs: 3000, rateLimitEvents: 0, timeoutEvents: 0, loginExpiredEvents: 0, errorEvents: 0, quotaFallbackEvents: 0, lastEventAt: null, lastEventDetail: null, activeRuns: 0, maxParallel: 1, inCooldown: false, cooldownReason: null, cooldownUntil: null, quotaExhausted: false, quotaReason: null }],
        models: [],
        projects: [{ projectId: 'proj-1', projectName: 'demo', totalRuns: 4, completedRuns: 3, failedRuns: 1, fallbackRuns: 0, totalTokens: 1500, estimatedCostUsd: 0.05, totalDurationMs: 12_000 }],
        recentEvents: [],
      })),
      listSessionContext: vi.fn(async () => [
        {
          id: 'ctx-12345678',
          projectId: 'proj-1',
          sessionId: 'sess-1',
          taskId: 't-1',
          taskExternalId: 'T-001',
          runId: 'r-1',
          kind: 'decision' as const,
          summary: 'Use WAL mode for SQLite',
          rationale: 'Prevents SQLITE_BUSY under parallel worktrees',
          files: ['src/db.ts'],
          createdAt: '2026-11-27T00:00:00Z',
        },
      ]),
      deleteSessionContextItem: vi.fn(async () => ({ ok: true })),
      getExecutionState: vi.fn(async () => ({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        planStatus: 'approved' as const,
        activeRun: null,
        activeRuns: [],
        queueRunning: false,
        sandboxReady: true,
        sandboxEngine: 'bwrap' as const,
        platform: 'linux',
        providerStates: [],
        runs: [],
        dispatchPreviews: [
          {
            taskId: 't-1',
            externalId: 'T-001',
            title: 'Cache refactor',
            milestone: 'M1',
            role: 'engineer' as const,
            complexity: 'medium' as const,
            status: 'stopped' as const,
            parentTaskId: null,
            delegatedByRunId: null,
            delegationDepth: 0,
            dependsOn: [],
            wave: 0,
            overlappingTasks: [],
            blockedByOverlapWith: null,
            dependenciesSatisfied: true,
            eligible: true,
            blockedReason: null,
            resolvedProfileId: 'p-exec',
            resolvedProfileName: 'executor-light',
            resolvedProvider: 'codex' as const,
            resolvedModel: 'gpt-5-codex',
            fallback: null,
            selectionSource: 'default' as const,
            selectionNote: null,
            quotaReroutedReason: null,
          },
        ],
      })),
      listTaskHandoffs: vi.fn(async () => [
        {
          id: 'h-1',
          projectId: 'proj-1',
          sessionId: 'sess-1',
          taskId: 't-1',
          runId: 'r-1',
          trigger: 'stopped' as const,
          provider: 'codex' as const,
          model: 'gpt-5-codex',
          whatDone: 'Added cache interface',
          whatLeft: 'Wire eviction timer',
          why: 'Stopped by user',
          changedFiles: ['src/cache.ts'],
          createdAt: '2026-11-27T00:00:00Z',
        },
      ]),
    };

    const ctx: ParityCommandContext = {
      client: client as unknown as ParityCommandContext['client'],
      activeProjectId: 'proj-1',
      activeProject: {
        id: 'proj-1',
        name: 'demo',
        path: '/tmp/demo',
        mainBranch: 'main',
        leadProvider: 'codex',
        leadModel: null,
        integrationCommand: null,
        pushAfterMerge: false,
        createPrAfterMerge: false,
        gitRemote: null,
        hasProjectMd: true,
        symlinksValid: { claudeMd: true, agentsMd: true },
        latestBriefStatus: 'none',
        latestBriefVersion: null,
        taskCount: 0,
        planStatus: 'none',
        sessionCount: 1,
        workingSessionId: null,
        workingSessionTitle: null,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      activeSessionId: 'sess-1',
      activeSession: null,
      detail: null,
      execution: null,
      profiles,
      pushNotice: (t) => notices.push(Array.isArray(t) ? t : [t]),
      setPendingConfirmation: (a) => confirmations.push(a),
      refreshSessionState: vi.fn(async () => {}),
      reloadAfterSetup: vi.fn(async () => {}),
      setActiveProjectId: vi.fn(),
      setActiveSessionId: vi.fn(),
      setDetail: vi.fn(),
      setProjects: vi.fn(),
      setSending: vi.fn(),
      setPagerOpen: vi.fn(),
      onOpenPager: vi.fn(async () => ({ ok: true })),
      runWithUnconfinedSupport: vi.fn(async (_l, fn) => fn(false)),
    };

    expect(await handleParitySlashCommand(parseSlashCommand('/profile set executor-light parallel 3')!, ctx)).toBe(true);
    expect(client.updateProfile).toHaveBeenCalledWith('p-exec', { maxParallel: 3 });

    expect(await handleParitySlashCommand(parseSlashCommand('/profile delete executor-light')!, ctx)).toBe(true);
    expect(confirmations.length).toBe(1);
    expect(confirmations[0].label).toContain('delete profile');

    expect(await handleParitySlashCommand(parseSlashCommand('/routing move 2 up')!, ctx)).toBe(true);
    expect(client.reorderRoutingRules).toHaveBeenCalledWith(['r-2', 'r-1']);

    expect(
      await handleParitySlashCommand(
        parseSlashCommand('/automation add webhook deploy-hook - Run checks -- Verify deployment health')!,
        ctx,
      ),
    ).toBe(true);
    expect(notices.flat().join('\n')).toContain('whsec_secret_once');

    expect(await handleParitySlashCommand(parseSlashCommand('/tokens create ci-bot read-only')!, ctx)).toBe(true);
    expect(notices.flat().join('\n')).toContain('dlm_raw_once');

    expect(await handleParitySlashCommand(parseSlashCommand('/project integration pnpm test')!, ctx)).toBe(true);
    expect(client.updateProjectSettings).toHaveBeenCalledWith('proj-1', { integrationCommand: 'pnpm test' });

    expect(await handleParitySlashCommand(parseSlashCommand('/stats 7')!, ctx)).toBe(true);
    expect(client.getUsageStatistics).toHaveBeenCalledWith({ days: 7 });
    expect(notices.flat().join('\n')).toContain('Usage statistics (30d)');

    // v0.15.1 C1 + C3 room commands: /context, /context remove, /work handoffs
    expect(await handleParitySlashCommand(parseSlashCommand('/context')!, ctx)).toBe(true);
    expect(notices.flat().join('\n')).toContain('Use WAL mode for SQLite');

    expect(await handleParitySlashCommand(parseSlashCommand('/context remove 1')!, ctx)).toBe(true);
    expect(client.deleteSessionContextItem).toHaveBeenCalledWith('proj-1', 'sess-1', 'ctx-12345678');

    expect(await handleParitySlashCommand(parseSlashCommand('/work handoffs T-001')!, ctx)).toBe(true);
    expect(notices.flat().join('\n')).toContain('Wire eviction timer');
  });
});

describe('/brief and /plan edit the same drafts as the web Agree and List pages', () => {
  const task = (externalId: string, position: number) => ({
    id: `id-${externalId}`,
    externalId,
    title: `Task ${externalId}`,
    position,
    milestone: 'M2',
    complexity: 'low',
    status: 'draft',
  });
  const content = {
    version: 1,
    title: 'Auth',
    summary: 'Add auth',
    scope: ['api'],
    features: ['login'],
    stack: ['node'],
    constraints: [],
    out_of_scope: [],
    assumptions: [],
  };

  it('sends each edit to the API with the user spacing and list separators', async () => {
    const client = {
      updateBrief: vi.fn(async () => ({})),
      createTask: vi.fn(async () => ({ task: { externalId: 'T-003', title: 'Add logout' } })),
      updateTask: vi.fn(async () => ({})),
      reorderTasks: vi.fn(async () => ({})),
      deleteTask: vi.fn(async () => ({ ok: true })),
    };
    const notices: string[] = [];
    const confirmations: Array<{ label: string; run: () => Promise<void> }> = [];
    const ctx = {
      client,
      activeProjectId: 'p',
      activeSessionId: 's',
      detail: {
        briefs: [{ version: 1, status: 'draft', content }],
        plan: { version: 1, status: 'draft', tasks: [task('T-001', 0), task('T-002', 1)] },
      },
      pushNotice: (text: string | string[]) => notices.push(...[text].flat()),
      setPendingConfirmation: (action: (typeof confirmations)[number]) => confirmations.push(action),
      refreshSessionState: vi.fn(async () => undefined),
    } as unknown as ParityCommandContext;
    const run = (line: string) => handleParitySlashCommand(parseSlashCommand(line)!, ctx);

    await run('/brief set summary Add auth  and logout');
    expect(client.updateBrief).toHaveBeenLastCalledWith('p', 1, { ...content, summary: 'Add auth  and logout' }, 's');
    await run('/brief set scope api; web');
    expect(client.updateBrief).toHaveBeenLastCalledWith('p', 1, { ...content, scope: ['api', 'web'] }, 's');

    await run('/plan add Add logout | End the session | Returns 204; Clears the cookie | src/auth.ts, src/api.ts');
    expect(client.createTask).toHaveBeenCalledWith(
      'p',
      {
        title: 'Add logout',
        goal: 'End the session',
        milestone: 'M2',
        acceptanceCriteria: ['Returns 204', 'Clears the cookie'],
        filesAllowed: ['src/auth.ts', 'src/api.ts'],
      },
      's',
    );
    await run('/plan set t-001 criteria One; Two');
    expect(client.updateTask).toHaveBeenLastCalledWith('p', 'id-T-001', { acceptanceCriteria: ['One', 'Two'] }, 's');
    await run('/plan set T-001 verify none');
    expect(client.updateTask).toHaveBeenLastCalledWith('p', 'id-T-001', { verify: null }, 's');
    await run('/plan move T-002 1');
    expect(client.reorderTasks).toHaveBeenCalledWith(
      'p',
      [{ id: 'id-T-002', position: 0 }, { id: 'id-T-001', position: 1 }],
      's',
    );

    await run('/plan delete T-002');
    expect(client.deleteTask).not.toHaveBeenCalled();
    await confirmations[0].run();
    expect(client.deleteTask).toHaveBeenCalledWith('p', 'id-T-002', 's');

    await run('/plan set T-001 nonsense x');
    expect(notices.at(-1)).toContain('Usage: /plan set');
  });
});
