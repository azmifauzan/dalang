import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  findProfileByRef,
  liveReplyText,
  parseTurnLogSignal,
  AskReplyContractSchema,
  MAX_CHAT_IMAGE_BYTES,
  BriefContentSchema,
  DiscussRoundSchema,
  PlanContractSchema,
  QuickPlanContractSchema,
  TaskSplitOutputSchema,
  buildAccountKey,
  type AnswerQuestionInput,
  type AgentProfileDTO,
  type AskMessageContent,
  type StoredLeadQuestion,
  type BriefContent,
  type BriefDTO,
  type ChatMessageInput,
  type ChatImage,
  type ChatImageMessage,
  type EffortLevel,
  type MessageKind,
  type RoomReportContent,
  type RoomRouteInfo,
  type SessionTurnDTO,
  type CreateSessionInput,
  type CreateTaskInput,
  type DiscussMessageDTO,
  type DiscussMessageInput,
  type DiscussRound,
  type EditableTaskStatus,
  type ModeSuggestion,
  type PlanContract,
  type PlanDTO,
  type PlanMilestone,
  type PlanTaskContract,
  type PlanTaskRole,
  type ProviderId,
  type QuickPlanContract,
  type QuickPlanMessageContent,
  type ReorderTasksInput,
  type SessionDetailDTO,
  type SessionContextItemDTO,
  type SessionMessageType,
  type SessionMode,
  type SessionPhase,
  type SessionSummaryDTO,
  type SessionWorkState,
  type TaskComplexity,
  type TaskDTO,
  type TaskOutputKind,
  type TaskStatus,
  type UiLanguage,
  type UpdateSessionInput,
  type UpdateTaskInput,
} from '@dalang/shared';
import type { ProviderRegistry } from '../adapters/registry.js';
import type { TurnImage, TurnTokenUsage } from '../adapters/types.js';
import {
  deleteSessionContextItem,
  getLatestTaskHandoffsMap,
  listSessionContextItems,
} from './task-context.js';
import type { DalangDb } from '../db/client.js';
import {
  agentProfiles,
  briefs,
  leadTurns,
  messageImages,
  messages,
  plans,
  projects,
  runs,
  sessions,
  taskDependencies,
  tasks,
} from '../db/schema.js';
import {
  getProjectTmpDir,
  getSessionDir,
  getSessionDiscussDir,
  getSessionLogsDir,
  getSessionTmpDir,
} from '../paths.js';
import { ensureProjectDir, readArtifactFile, writeArtifactFile } from '../safe-fs.js';
import { runContractTurn } from './contract.js';
import type { DalangEvent, DalangEventBus } from './events.js';
import { mergeTokenUsage, usageDbFields } from './pricing.js';
import { ProfileService } from './profiles.js';
import { extractJsonCandidate } from './review.js';
import {
  resolveMentionTarget,
  type ActiveCoderRunInfo,
  type RoomExecutionRouter,
} from './room-routing.js';

export const MAX_SPLIT_DEPTH = 2;

const MODE_RANK: Record<SessionMode, number> = {
  auto: 0,
  ask: 0,
  quick: 1,
  full: 2,
};

const LIVE_TASK_STATUSES = new Set<string>(['running', 'reviewing']);

const PENDING_APPROVAL_TASK_STATUSES = new Set<string>([
  'awaiting_merge',
  'review_failed',
]);

/** An Auto plan with at least this many tasks waits for the user's approval before it runs. */
const AUTO_PLAN_APPROVAL_MIN_TASKS = 2;

type ChatTurnImage = TurnImage & { name: string };

type PendingAutoWork = { sessionId: string; snapshot: string; plan: PlanContract };

const AutoCommitSchema = z.object({
  paths: z.array(z.string().min(1)).min(1),
  message: z.string().trim().min(1).max(500),
});
type AutoCommit = z.infer<typeof AutoCommitSchema>;

const AutoStopSchema = z.union([
  z.literal(true),
  z.object({
    all: z.boolean().optional(),
    taskId: z.string().trim().min(1).optional(),
  }),
]);
type AutoStop = { taskId?: string };

function decodeChatImages(images: ChatImage[]): ChatTurnImage[] {
  return images.map(({ name, mimeType, data }) => {
    const bytes = Buffer.from(data, 'base64');
    const mimeMatches = mimeType === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : mimeType === 'image/jpeg'
        ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    if (!mimeMatches || bytes.length > MAX_CHAT_IMAGE_BYTES || bytes.toString('base64') !== data) {
      throw new Error('Invalid image. Use a PNG, JPEG, or WebP file up to 4 MiB.');
    }
    return { name, mimeType, data: bytes };
  });
}

export function conflictError(message: string): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = 409;
  return err;
}

export function deriveSessionTitle(raw: string, fallback = 'New chat'): string {
  const cleaned = raw.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}

export function hasDependencyCycle(
  edges: Map<string, string[]>,
  sourceId: string,
  candidateDeps: string[],
): boolean {
  const nextEdges = new Map(edges);
  nextEdges.set(sourceId, candidateDeps);

  const visited = new Set<string>();
  const visiting = new Set<string>();

  const dfs = (nodeId: string): boolean => {
    if (visiting.has(nodeId)) return true;
    if (visited.has(nodeId)) return false;
    visiting.add(nodeId);
    for (const dep of nextEdges.get(nodeId) ?? []) {
      if (dep === nodeId || dfs(dep)) return true;
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  };

  return dfs(sourceId);
}

export function buildLanguageInstruction(language: UiLanguage): string {
  if (language === 'id') {
    return 'Language: Write all human-readable prose (answers, questions, options, reasons, summaries, brief fields, milestone titles and descriptions, task titles, goals, and acceptance criteria) in clear, natural Indonesian (Bahasa Indonesia). Keep JSON keys, enum values, code, file paths, and verify commands in English.';
  }
  return 'Language: Write all human-readable prose in clear English. Keep JSON keys, enum values, code, file paths, and verify commands in English.';
}

function buildAskLanguageInstruction(language: UiLanguage): string {
  const fallback = language === 'id' ? 'Indonesian (Bahasa Indonesia)' : 'English';
  return `Language: Reply in the language the user explicitly requests. Otherwise, match the language of the latest user question. If it is unclear, use the language of the preceding user messages, falling back to ${fallback}. Apply this to all user-facing prose, including any mode suggestion reason. Preserve JSON keys, enum values, code, file paths, and commands.`;
}

export interface ChatTurnResult {
  session: SessionSummaryDTO;
  mode: SessionMode;
  askReply?: AskMessageContent;
  quickPlan?: QuickPlanContract;
  plan?: PlanDTO | null;
  round?: DiscussRound;
  messages: DiscussMessageDTO[];
  routedTo?: RoomRouteInfo;
}

export class LeadService {
  private readonly activeTurns = new Set<string>();
  private readonly activeTurnHandles = new Set<{
    projectId: string;
    sessionId: string | null;
    controller: AbortController;
    promise: Promise<unknown>;
  }>();
  private readonly profiles: ProfileService;
  private executionRouter: RoomExecutionRouter | null = null;

  constructor(
    private readonly db: DalangDb,
    private readonly registry: ProviderRegistry,
    private readonly events?: DalangEventBus,
    private readonly getLanguage: () => UiLanguage = () => 'en',
  ) {
    this.profiles = new ProfileService(db);
    this.events?.onEvent((event) => this.trackTurn(event));
  }

  setExecutionRouter(router: RoomExecutionRouter): void {
    this.executionRouter = router;
  }

  private getLeadProfileId(): string | null {
    return this.profiles.leadProfile()?.id ?? null;
  }

  /** The CLI and model a new chat starts with: the Lead profile, else the project's saved lead settings. */
  private leadDefaults(project: typeof projects.$inferSelect): { provider: ProviderId; model: string | null } {
    const lead = this.profiles.leadProfile();
    return lead
      ? { provider: lead.provider, model: lead.model.trim() || null }
      : { provider: project.leadProvider as ProviderId, model: project.leadModel };
  }

  /** The Lead profile's effort, when the turn runs on that profile's CLI (another CLI may not accept it). */
  private leadEffortFor(provider: string): EffortLevel | undefined {
    const lead = this.profiles.leadProfile();
    return lead && lead.provider === provider ? lead.effort : undefined;
  }

  /** Lead turns running now, by session. Lives in memory: a restart ends the CLI process too. */
  private readonly runningTurns = new Map<string, SessionTurnDTO>();
  /** U10 supervision boundary deduplication keys (`sessionId:kind:targetId`). */
  private readonly supervisedBoundaries = new Set<string>();

  private trackTurn(event: DalangEvent): void {
    if (event.type === 'lead.turn_started' && event.sessionId) {
      this.runningTurns.set(event.sessionId, {
        phase: event.phase,
        provider: event.provider as ProviderId,
        startedAt: new Date().toISOString(),
      });
    } else if (event.type === 'lead.turn_finished' && event.sessionId) {
      if (!this.runningTurns.delete(event.sessionId)) return;
    } else {
      return;
    }
    // Tell open pages so the running state shows up, or goes away, without a reload.
    this.events?.emitEvent({
      type: 'sessions.updated',
      projectId: event.projectId,
      sessionId: event.sessionId,
    });
  }

  private trackAbortableTurn<T>(
    projectId: string,
    initialSessionId: string | null,
    run: (signal: AbortSignal, bindSession: (sessionId: string) => void) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const handle: {
      projectId: string;
      sessionId: string | null;
      controller: AbortController;
      promise: Promise<unknown>;
    } = {
      projectId,
      sessionId: initialSessionId,
      controller,
      promise: Promise.resolve(),
    };
    const promise = (async () => {
      try {
        return await run(controller.signal, (sessionId) => {
          handle.sessionId = sessionId;
        });
      } finally {
        this.activeTurnHandles.delete(handle);
      }
    })();
    handle.promise = promise;
    this.activeTurnHandles.add(handle);
    return promise;
  }

  /** One Lead turn per project at a time: turns share a CLI session and write numbered artifacts. */
  private async exclusiveTurn<T>(
    projectId: string,
    run: (signal: AbortSignal, bindSession: (sessionId: string) => void) => Promise<T>,
    initialSessionId?: string,
  ): Promise<T> {
    if (this.activeTurns.has(projectId)) {
      throw new Error('The Lead is still working on this project. Wait for the current turn to finish.');
    }
    this.activeTurns.add(projectId);
    try {
      return await this.trackAbortableTurn(projectId, initialSessionId ?? null, run);
    } finally {
      this.activeTurns.delete(projectId);
    }
  }

  async stopTurns(projectId: string, sessionId?: string): Promise<{ stopped: boolean }> {
    const matching = [...this.activeTurnHandles].filter(
      (entry) =>
        entry.projectId === projectId &&
        (!sessionId || entry.sessionId === null || entry.sessionId === sessionId),
    );
    if (matching.length === 0) return { stopped: false };
    for (const entry of matching) {
      entry.controller.abort();
    }
    await Promise.all(matching.map((entry) => entry.promise.catch(() => undefined)));
    return { stopped: true };
  }

  async stopAllTurns(): Promise<void> {
    const all = [...this.activeTurnHandles];
    for (const entry of all) {
      entry.controller.abort();
    }
    await Promise.all(all.map((entry) => entry.promise.catch(() => undefined)));
  }

  // ---------------------------------------------------------------------------
  // Session management (v0.7)
  // ---------------------------------------------------------------------------

  listSessions(
    projectId: string,
    opts: { includeArchived?: boolean } = {},
  ): SessionSummaryDTO[] {
    this.getProjectRow(projectId);
    const rows = this.db
      .select()
      .from(sessions)
      .where(
        opts.includeArchived
          ? eq(sessions.projectId, projectId)
          : and(eq(sessions.projectId, projectId), isNull(sessions.archivedAt)),
      )
      .orderBy(desc(sessions.updatedAt))
      .all();

    return rows.map((row) => this.toSessionSummary(row));
  }

  getSession(projectId: string, sessionId: string): SessionSummaryDTO {
    const row = this.getSessionRow(projectId, sessionId);
    return this.toSessionSummary(row);
  }

  getSessionRow(projectId: string, sessionId: string) {
    this.getProjectRow(projectId);
    const row = this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.projectId, projectId)))
      .get();
    if (!row) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    return row;
  }

  getWorkingSession(projectId: string): SessionSummaryDTO | null {
    const row = this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), eq(sessions.workState, 'working')))
      .get();
    return row ? this.toSessionSummary(row) : null;
  }

  createSession(projectId: string, input: Partial<CreateSessionInput> = {}): SessionSummaryDTO {
    const project = this.getProjectRow(projectId);
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const mode: SessionMode = input.mode ?? 'auto';
    const lead = this.leadDefaults(project);
    const provider: ProviderId = input.provider ?? lead.provider;
    const model = input.model !== undefined ? (input.model?.trim() || null) : lead.model;
    const title = input.title?.trim() ? deriveSessionTitle(input.title) : '';

    this.db
      .insert(sessions)
      .values({
        id,
        projectId,
        title,
        mode,
        workState: 'idle',
        phase: 'discuss',
        provider,
        model,
        cliSessionId: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: id });
    return this.getSession(projectId, id);
  }

  updateSession(
    projectId: string,
    sessionId: string,
    input: UpdateSessionInput,
  ): SessionSummaryDTO {
    const row = this.getSessionRow(projectId, sessionId);
    if (input.archived === true && (row.workState === 'working' || this.hasSessionUnfinishedWork(row.id))) {
      throw conflictError(
        `Cannot archive session "${row.title || 'Untitled session'}" while it has unfinished work. Merge or discard its work first.`,
      );
    }

    const nextProvider = input.provider ?? (row.provider as ProviderId);
    const nextModel =
      input.model !== undefined ? (input.model?.trim() || null) : row.model;
    const nextCliSessionId =
      nextProvider !== row.provider ? null : row.cliSessionId;

    const now = new Date().toISOString();
    this.db
      .update(sessions)
      .set({
        ...(input.title !== undefined ? { title: deriveSessionTitle(input.title, row.title || 'New chat') } : {}),
        ...(input.archived !== undefined
          ? { archivedAt: input.archived ? now : null }
          : {}),
        ...(input.provider !== undefined ? { provider: nextProvider, cliSessionId: nextCliSessionId } : {}),
        ...(input.model !== undefined ? { model: nextModel } : {}),
        updatedAt: now,
      })
      .where(eq(sessions.id, row.id))
      .run();

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: row.id });
    return this.getSession(projectId, row.id);
  }

  deleteSession(projectId: string, sessionId: string): void {
    const project = this.getProjectRow(projectId);
    const row = this.getSessionRow(projectId, sessionId);
    this.db.delete(sessions).where(eq(sessions.id, row.id)).run();

    // Remove session artifacts under `.dalang/sessions/<sessionId>/` safely without touching merged code.
    const sessionDir = getSessionDir(project.path, row.id);
    try {
      if (fs.existsSync(sessionDir) && !fs.lstatSync(sessionDir).isSymbolicLink()) {
        const realProject = fs.realpathSync(project.path);
        const realSession = fs.realpathSync(sessionDir);
        if (realSession.startsWith(`${realProject}${path.sep}`)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
      }
    } catch {
      // Ignore cleanup errors if directory is already gone.
    }

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: row.id });
  }

  switchSessionMode(
    projectId: string,
    sessionId: string,
    targetMode: SessionMode,
  ): SessionSummaryDTO {
    const row = this.getSessionRow(projectId, sessionId);
    const currentMode = (row.mode as SessionMode) || 'ask';
    if (currentMode === targetMode) {
      return this.toSessionSummary(row);
    }

    if (MODE_RANK[targetMode] < MODE_RANK[currentMode]) {
      if (row.workState === 'working' || this.hasSessionUnfinishedWork(row.id)) {
        throw conflictError(
          `Cannot switch a working session back to ${targetMode}: unfinished work has modified files. Merge or discard the work first.`,
        );
      }
      throw conflictError(
        `Session mode can only move upward (Ask -> Quick -> Full).`,
      );
    }

    const now = new Date().toISOString();
    // Promoting Quick -> Full clears any unrun draft Quick plan so Full starts cleanly in Discuss
    // while keeping the Quick request and Lead findings in the conversation.
    if (currentMode === 'quick' && targetMode === 'full') {
      const draftQuickPlans = this.db
        .select()
        .from(plans)
        .where(
          and(
            eq(plans.sessionId, row.id),
            eq(plans.status, 'draft'),
            isNull(plans.briefId),
          ),
        )
        .all();
      for (const draftPlan of draftQuickPlans) {
        const planTasks = this.db
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.planId, draftPlan.id))
          .all();
        const taskIds = planTasks.map((t) => t.id);
        const hasRuns =
          taskIds.length > 0 &&
          this.db.select({ id: runs.id }).from(runs).where(inArray(runs.taskId, taskIds)).all().length > 0;
        if (!hasRuns) {
          this.db.delete(plans).where(eq(plans.id, draftPlan.id)).run();
        }
      }
    }

    this.db
      .update(sessions)
      .set({
        mode: targetMode,
        ...(targetMode === 'full' ? { phase: 'discuss' } : {}),
        updatedAt: now,
      })
      .where(eq(sessions.id, row.id))
      .run();

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: row.id });
    this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: row.id });
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: row.id });
    return this.getSession(projectId, row.id);
  }

  private listSessionTaskStates(sessionId: string): Array<{
    status: string;
    branchName: string | null;
    delegationDepth: number;
  }> {
    const sessionPlans = this.db
      .select({ id: plans.id })
      .from(plans)
      .where(eq(plans.sessionId, sessionId))
      .all();
    if (sessionPlans.length === 0) return [];
    return this.db
      .select({
        status: tasks.status,
        branchName: tasks.branchName,
        delegationDepth: tasks.delegationDepth,
      })
      .from(tasks)
      .where(inArray(tasks.planId, sessionPlans.map((p) => p.id)))
      .all();
  }

  /** Live activity only: active execution, in-flight Lead turn, or running/reviewing tasks. */
  hasSessionLiveActivity(sessionId: string, hasActiveExecution = false): boolean {
    if (hasActiveExecution || this.runningTurn(sessionId) !== null) return true;
    return this.listSessionTaskStates(sessionId).some((t) => LIVE_TASK_STATUSES.has(t.status));
  }

  /** Saved non-live work: pending approval gates (`awaiting_merge`/`review_failed`) or unmerged task branches. */
  hasSessionPendingApprovalOrBranch(sessionId: string): boolean {
    return this.listSessionTaskStates(sessionId).some((t) => {
      if ((t.delegationDepth ?? 0) > 0) return false;
      return (
        PENDING_APPROVAL_TASK_STATUSES.has(t.status) ||
        (Boolean(t.branchName && t.branchName.trim()) && t.status !== 'done')
      );
    });
  }

  hasSessionUnfinishedWork(sessionId: string): boolean {
    return this.listSessionTaskStates(sessionId).some((t) => {
      if (LIVE_TASK_STATUSES.has(t.status)) return true;
      if ((t.delegationDepth ?? 0) > 0) return false;
      return (
        PENDING_APPROVAL_TASK_STATUSES.has(t.status) ||
        (Boolean(t.branchName && t.branchName.trim()) && t.status !== 'done')
      );
    });
  }

  hasSessionCompletedWork(sessionId: string): boolean {
    const sessionPlans = this.db
      .select({ id: plans.id })
      .from(plans)
      .where(eq(plans.sessionId, sessionId))
      .all();
    if (sessionPlans.length === 0) return false;
    const taskRows = this.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(inArray(tasks.planId, sessionPlans.map((p) => p.id)))
      .all();
    if (taskRows.length === 0) return false;
    return taskRows.some((t) => t.status === 'done') && !this.hasSessionUnfinishedWork(sessionId);
  }

  private unfinishedWorkSnapshot(sessionId: string): string {
    const sessionPlans = this.db.select({ id: plans.id }).from(plans).where(eq(plans.sessionId, sessionId)).all();
    if (!sessionPlans.length) return '[]';
    const rows = this.db.select({ id: tasks.id, title: tasks.title, status: tasks.status, branch: tasks.branchName, updatedAt: tasks.updatedAt })
      .from(tasks).where(inArray(tasks.planId, sessionPlans.map((p) => p.id))).all();
    return JSON.stringify(rows.sort((a, b) => a.id.localeCompare(b.id)));
  }

  /**
   * The yes/no question asked before Auto work that needs earlier unfinished work to go. When that work
   * is this chat's own plan, the question is about replacing that plan, not about another session.
   * It names counts and only the tasks whose branches would be deleted, so it stays short.
   */
  private autoWorkApproval(
    blocker: SessionSummaryDTO,
    plan: PlanContract,
    currentSessionId: string,
  ): AskMessageContent & { pendingAutoWork: PendingAutoWork } {
    const snapshot = this.unfinishedWorkSnapshot(blocker.id);
    const rows = JSON.parse(snapshot) as Array<{ title: string; status: string; branch: string | null }>;
    const count = (...statuses: string[]) => rows.filter((t) => statuses.includes(t.status)).length;
    const withBranch = rows.filter((t) => t.status !== 'done' && Boolean(t.branch?.trim())).map((t) => t.title);
    const state = [
      count('done') ? `${count('done')} done and merged` : '',
      count('running', 'reviewing') ? `${count('running', 'reviewing')} running` : '',
      count('awaiting_merge') ? `${count('awaiting_merge')} waiting for merge` : '',
      count('review_failed') ? `${count('review_failed')} failed review` : '',
      count('failed', 'stopped') ? `${count('failed', 'stopped')} failed or stopped` : '',
      count('approved', 'ready', 'draft', 'needs_split') ? `${count('approved', 'ready', 'draft', 'needs_split')} not started` : '',
    ].filter(Boolean).join(', ');
    const deleted = withBranch.length > 0
      ? ` The unmerged branches of ${withBranch.map((t) => `"${t}"`).join(', ')} are deleted, including uncommitted files; this cannot be undone.`
      : '';
    const text = blocker.id === currentSessionId
      ? `This chat already has a plan with unfinished tasks (${state}). Replace the unfinished tasks with the new plan of ${plan.tasks.length} task(s)? Merged work stays.${deleted} Earlier review findings stay in this chat. Reply yes or no.`
      : `Session "${blocker.title || 'Untitled session'}" still has unfinished work (${state}). To start this request, its running tasks are stopped and its unfinished, unmerged work is discarded, including uncommitted files. Merged work stays. This cannot be undone. Reply yes or no.`;
    return { text, suggestion: null, pendingAutoWork: { sessionId: blocker.id, snapshot, plan } };
  }

  /**
   * Returns any session in `projectId` (other than `excludeSessionId`) that blocks starting new
   * work in another session: either an actively `working` session or a recovered `idle` session
   * that still holds pending approval gates or unmerged task branches.
   */
  getBlockingWorkSession(projectId: string, excludeSessionId?: string): SessionSummaryDTO | null {
    const projectSessions = this.db
      .select()
      .from(sessions)
      .where(eq(sessions.projectId, projectId))
      .orderBy(desc(sessions.updatedAt))
      .all();
    const working = projectSessions.find(
      (s) => s.workState === 'working' && s.id !== excludeSessionId,
    );
    if (working) return this.toSessionSummary(working);
    const withSavedWork = projectSessions.find(
      (s) => s.id !== excludeSessionId && this.hasSessionUnfinishedWork(s.id),
    );
    return withSavedWork ? this.toSessionSummary(withSavedWork) : null;
  }

  assertCanStartWorkInSession(projectId: string, sessionId: string): void {
    const other = this.getBlockingWorkSession(projectId, sessionId || undefined);
    if (other) {
      const name = other.title?.trim() || 'Untitled session';
      throw conflictError(
        `Cannot start work while session "${name}" has unfinished work. Merge or discard its work first.`,
      );
    }
  }

  markSessionWorking(projectId: string, sessionId: string): void {
    this.assertCanStartWorkInSession(projectId, sessionId);
    const now = new Date().toISOString();
    try {
      this.db
        .update(sessions)
        .set({ workState: 'working', updatedAt: now })
        .where(and(eq(sessions.id, sessionId), eq(sessions.projectId, projectId)))
        .run();
    } catch (err) {
      // Partial unique index guards concurrent starts.
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(msg)) {
        this.assertCanStartWorkInSession(projectId, sessionId);
      }
      throw err;
    }
    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId });
  }

  reconcileSessionWorkState(
    sessionId: string,
    hasActiveExecution = false,
    opts: { liveOnly?: boolean } = {},
  ): SessionWorkState {
    const row = this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!row) return 'idle';
    const nextState: SessionWorkState = opts.liveOnly
      ? this.hasSessionLiveActivity(sessionId, hasActiveExecution)
        ? 'working'
        : 'idle'
      : hasActiveExecution
        ? 'working'
        : row.workState === 'working' && this.hasSessionUnfinishedWork(sessionId)
          ? 'working'
          : 'idle';
    if (row.workState !== nextState) {
      const res = this.db
        .update(sessions)
        .set({ workState: nextState, updatedAt: new Date().toISOString() })
        .where(and(eq(sessions.id, sessionId), eq(sessions.workState, row.workState)))
        .run();
      if (res.changes > 0) {
        this.events?.emitEvent({
          type: 'sessions.updated',
          projectId: row.projectId,
          sessionId: row.id,
        });
      }
    }
    return nextState;
  }

  /**
   * Startup recovery: transitions a `working` session back to `idle` when it has no live activity,
   * even if pending gates (`awaiting_merge`/`review_failed`) or saved task branches remain.
   * Returns true only when this call changed the session from `working` to `idle`.
   */
  recoverSessionToIdleIfInactive(sessionId: string, hasActiveExecution = false): boolean {
    const row = this.db.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!row || row.workState !== 'working') return false;
    if (this.hasSessionLiveActivity(sessionId, hasActiveExecution)) return false;
    const res = this.db
      .update(sessions)
      .set({ workState: 'idle', updatedAt: new Date().toISOString() })
      .where(and(eq(sessions.id, sessionId), eq(sessions.workState, 'working')))
      .run();
    if (res.changes === 0) return false;
    this.events?.emitEvent({
      type: 'sessions.updated',
      projectId: row.projectId,
      sessionId: row.id,
    });
    return true;
  }

  resolveSessionIdForRead(projectId: string, explicitSessionId?: string): string | null {
    this.getProjectRow(projectId);
    if (explicitSessionId) {
      return this.getSessionRow(projectId, explicitSessionId).id;
    }
    const working = this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), eq(sessions.workState, 'working')))
      .get();
    if (working) return working.id;

    const latest = this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), isNull(sessions.archivedAt)))
      .orderBy(desc(sessions.updatedAt))
      .get();
    if (latest) return latest.id;

    const anySession = this.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.projectId, projectId))
      .orderBy(desc(sessions.updatedAt))
      .get();
    return anySession?.id ?? null;
  }

  resolveSessionIdForTask(
    projectId: string,
    taskIdOrExternalId: string,
    explicitSessionId?: string,
  ): string | null {
    this.getProjectRow(projectId);
    // Exact UUID match first.
    const byId = this.db
      .select({ planId: tasks.planId })
      .from(tasks)
      .where(eq(tasks.id, taskIdOrExternalId))
      .get();
    if (byId) {
      const plan = this.db.select().from(plans).where(eq(plans.id, byId.planId)).get();
      if (plan && plan.projectId === projectId) {
        return plan.sessionId ?? this.resolveSessionIdForRead(projectId, explicitSessionId);
      }
    }

    // Fallback: resolve by sessionId then externalId.
    const resolvedSid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (resolvedSid) {
      const sessionPlan = this.getPlan(projectId, resolvedSid);
      if (sessionPlan?.tasks.some((t) => t.id === taskIdOrExternalId || t.externalId === taskIdOrExternalId)) {
        return resolvedSid;
      }
    }

    // Search most recent plan containing externalId.
    const projectPlans = this.db
      .select()
      .from(plans)
      .where(eq(plans.projectId, projectId))
      .orderBy(desc(plans.createdAt))
      .all();
    for (const p of projectPlans) {
      const hit = this.db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.planId, p.id), eq(tasks.externalId, taskIdOrExternalId)))
        .get();
      if (hit && p.sessionId) return p.sessionId;
    }

    return resolvedSid;
  }

  getSessionDetail(projectId: string, sessionId: string): SessionDetailDTO {
    const session = this.getSession(projectId, sessionId);
    const discuss = this.getDiscussState(projectId, sessionId);
    const sessionBriefs = this.listBriefs(projectId, sessionId);
    const plan = this.getPlan(projectId, sessionId);
    const contextItems = listSessionContextItems(this.db, sessionId);
    return {
      session,
      messages: discuss.messages,
      currentRound: discuss.currentRound,
      briefs: sessionBriefs,
      plan,
      contextItems,
    };
  }

  listSessionContext(projectId: string, sessionId: string): SessionContextItemDTO[] {
    this.getSession(projectId, sessionId);
    return listSessionContextItems(this.db, sessionId);
  }

  removeSessionContextItem(projectId: string, sessionId: string, itemId: string): boolean {
    this.getSession(projectId, sessionId);
    const removed = deleteSessionContextItem(this.db, sessionId, itemId);
    if (removed) {
      this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId });
    }
    return removed;
  }

  // ---------------------------------------------------------------------------
  // Unified chat entry point (Ask / Quick / Full)
  // ---------------------------------------------------------------------------

  async sendChatMessage(projectId: string, input: ChatMessageInput): Promise<ChatTurnResult> {
    const profiles = this.profiles.listProfiles();
    const activeRuns =
      input.sessionId && this.executionRouter
        ? this.executionRouter.listActiveRunsForSession(projectId, input.sessionId)
        : [];
    const target = resolveMentionTarget(input.message, profiles, activeRuns);

    if (target?.route === 'steer') {
      if (!target.body) {
        throw Object.assign(
          new Error(`Add a message after @${target.run.profileName} to steer the running task.`),
          { statusCode: 400 },
        );
      }
      return this.steerActiveRunInRoom(
        projectId,
        input.sessionId!,
        target.run,
        input.message.trim(),
        target.body,
      );
    }

    if (target?.route === 'ask') {
      if (!target.body && !(input.images?.length)) {
        throw Object.assign(
          new Error(`Add a question after @${target.profile.name}.`),
          { statusCode: 400 },
        );
      }
      return this.askMentionedProfile(projectId, input, target.profile, target.body);
    }

    const effectiveInput: ChatMessageInput =
      target?.route === 'lead' && target.body
        ? { ...input, message: target.body }
        : input;

    if ((effectiveInput.mode ?? 'auto') === 'auto' || effectiveInput.mode === 'quick') {
      await this.executionRouter?.recoverEmptyFailedWork?.(projectId);
    }

    const result = await this.exclusiveTurn(
      projectId,
      (signal, bindSession) => this.sendChatMessageInner(projectId, effectiveInput, signal, bindSession),
      effectiveInput.sessionId,
    );
    return {
      ...result,
      routedTo: {
        kind: 'lead',
        profileId: this.getLeadProfileId(),
        profileName: 'lead',
      },
    };
  }

  private async steerActiveRunInRoom(
    projectId: string,
    sessionId: string,
    activeRun: ActiveCoderRunInfo,
    rawUserMessage: string,
    steerBody: string,
  ): Promise<ChatTurnResult> {
    this.getProjectRow(projectId);
    const sessionRow = this.getSessionRow(projectId, sessionId);
    if (!this.executionRouter) {
      throw Object.assign(new Error('Task steering is not available right now.'), { statusCode: 409 });
    }
    if (!activeRun.canSteer) {
      throw Object.assign(
        new Error(
          `@${activeRun.profileName} is running on a CLI session that cannot take steering messages. Wait for it to finish or stop the task.`,
        ),
        { statusCode: 409 },
      );
    }

    // Deliver first, so a refused steer leaves no orphan message in the room.
    await this.executionRouter.steerTask(projectId, activeRun.taskId, activeRun.runId, steerBody);

    this.appendMessage(sessionRow.id, 'user', 'text', rawUserMessage, { kind: 'chat' });
    this.touchSession(sessionRow.id);
    this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: sessionRow.id });

    const report: RoomReportContent = {
      event: 'task_steered',
      taskId: activeRun.taskId,
      externalId: activeRun.externalId,
      profileName: activeRun.profileName,
      summary: `Steering note delivered to [${activeRun.externalId}] (${activeRun.profileName}): ${steerBody}`,
    };
    this.postRoomMessage(projectId, sessionRow.id, {
      role: 'agent',
      type: 'report',
      kind: 'status',
      authorProfileId: activeRun.profileId,
      content: report,
    });

    return {
      session: this.getSession(projectId, sessionRow.id),
      mode: (sessionRow.mode as SessionMode) || 'ask',
      messages: this.getDiscussState(projectId, sessionRow.id).messages,
      routedTo: {
        kind: 'steer',
        profileId: activeRun.profileId,
        profileName: activeRun.profileName,
        taskId: activeRun.taskId,
        runId: activeRun.runId,
      },
    };
  }

  private async askMentionedProfile(
    projectId: string,
    input: ChatMessageInput,
    profile: AgentProfileDTO,
    questionBody: string,
  ): Promise<ChatTurnResult> {
    const project = this.getProjectRow(projectId);
    const images = decodeChatImages(input.images ?? []);
    if (images.length && profile.provider === 'antigravity') {
      throw new Error('Choose Claude Code or Codex to send images.');
    }

    let sessionRow: typeof sessions.$inferSelect;
    if (!input.sessionId) {
      const created = this.createSession(projectId, {
        mode: 'ask',
        title: deriveSessionTitle(input.message, images[0]?.name),
      });
      sessionRow = this.getSessionRow(projectId, created.id);
    } else {
      sessionRow = this.getSessionRow(projectId, input.sessionId);
      if (!sessionRow.title?.trim()) {
        this.db
          .update(sessions)
          .set({
            title: deriveSessionTitle(input.message, images[0]?.name),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(sessions.id, sessionRow.id))
          .run();
        sessionRow = this.getSessionRow(projectId, sessionRow.id);
      }
    }

    const priorMessages = this.getDiscussState(project.id, sessionRow.id).messages;
    this.appendUserMessage(sessionRow.id, input.message.trim(), images);
    this.touchSession(sessionRow.id);
    this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
    this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

    const tmpDir = getProjectTmpDir(project.path);
    ensureProjectDir(project.path, tmpDir);
    const logFilePath = path.join(tmpDir, `ask-${profile.name}-${sessionRow.id}-${Date.now()}.log`);

    const projectMdPath = path.join(project.path, 'PROJECT.md');
    const projectContext = fs.existsSync(projectMdPath)
      ? readArtifactFile(project.path, projectMdPath)
      : '';
    const completedWorkSummary = this.buildCompletedWorkContext(sessionRow.id);
    const historyBlock =
      priorMessages.length > 0
        ? `\nRecent team room transcript:\n${this.formatTranscript(priorMessages)}\n`
        : '';

    const prompt = [
      `You are "${profile.name}" in DALANG's team room, answering a direct @${profile.name} question in read-only Ask mode.`,
      profile.rolePrompt ? `\nYour role instructions:\n${profile.rolePrompt}\n` : '',
      buildAskLanguageInstruction(this.getLanguage()),
      `STRICT RULE: You are in READ-ONLY mode. Do NOT create, modify, or delete any files and do NOT run mutating commands.`,
      `Project: ${project.name} (${project.path})`,
      projectContext ? `\nCurrent PROJECT.md:\n${projectContext}\n` : '',
      completedWorkSummary ? `\n${completedWorkSummary}\n` : '',
      historyBlock,
      `Question addressed to @${profile.name}:\n${questionBody || 'See the attached images.'}`,
      ``,
      `Answer clearly and directly from your role's perspective based on the project and room transcript.`,
    ]
      .filter(Boolean)
      .join('\n');

    const adapter = this.registry.getAdapter(profile.provider);
    const startedAt = new Date().toISOString();
    const relLogPath = path.relative(project.path, logFilePath);
    const turnPhase = `ask:${profile.name}`;
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId: project.id,
      sessionId: sessionRow.id,
      phase: turnPhase,
      provider: profile.provider,
    });

    const textStream = this.askTextStream(project.id, sessionRow.id, turnPhase);
    return this.trackAbortableTurn(project.id, sessionRow.id, async (signal) => {
      try {
        const turn = await adapter.runTurn({
          projectPath: project.path,
          prompt,
          images,
          sessionId: null,
          model: profile.model || null,
          effort: input.effort ?? profile.effort,
          configDir: profile.configDir,
          permissionMode: 'read-only',
          timeoutMs: profile.timeoutMs,
          idleTimeoutMs: profile.idleTimeoutMs,
          signal,
          logFilePath,
          onLogLine: (line) =>
            this.events?.emitEvent({
              type: 'lead.log',
              projectId: project.id,
              sessionId: sessionRow.id,
              phase: turnPhase,
              line,
            }),
          onTextDelta: textStream.push,
        }).finally(textStream.flush);

        if (turn.aborted || signal.aborted) {
          throw new Error('Stopped by user');
        }
        if (turn.exitCode !== 0 && !turn.text.trim()) {
          throw new Error(
            `@${profile.name} ask turn failed (exit ${turn.exitCode ?? 'unknown'}): ${(turn.stderr || 'No response').slice(0, 240)}`,
          );
        }

        const parsedReply = this.parseAskReply(turn);
        this.recordLeadTurn({
          projectId: project.id,
          sessionId: sessionRow.id,
          phase: turnPhase,
          provider: profile.provider,
          model: profile.model || null,
          status: 'completed',
          cliSessionId: turn.sessionId,
          startedAt,
          logPath: relLogPath,
          usage: turn.usage,
        });

        this.postRoomMessage(project.id, sessionRow.id, {
          role: 'agent',
          type: 'ask',
          kind: 'chat',
          authorProfileId: profile.id,
          content: parsedReply,
        });

        this.events?.emitEvent({
          type: 'lead.turn_finished',
          projectId: project.id,
          sessionId: sessionRow.id,
          phase: turnPhase,
          ok: true,
        });
        this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

        return {
          session: this.getSession(project.id, sessionRow.id),
          mode: 'ask',
          askReply: parsedReply,
          messages: this.getDiscussState(project.id, sessionRow.id).messages,
          routedTo: {
            kind: 'ask',
            profileId: profile.id,
            profileName: profile.name,
          },
        };
      } catch (err) {
        const msg = signal.aborted ? 'Stopped by user' : err instanceof Error ? err.message : String(err);
        this.recordLeadTurn({
          projectId: project.id,
          sessionId: sessionRow.id,
          phase: turnPhase,
          provider: profile.provider,
          model: profile.model || null,
          status: 'failed',
          cliSessionId: null,
          startedAt,
          failureReason: msg,
          logPath: relLogPath,
        });
        this.postRoomMessage(project.id, sessionRow.id, {
          role: 'system',
          type: signal.aborted ? 'text' : 'error',
          kind: 'status',
          authorProfileId: profile.id,
          content: msg,
        });
        this.events?.emitEvent({
          type: 'lead.turn_finished',
          projectId: project.id,
          sessionId: sessionRow.id,
          phase: turnPhase,
          ok: false,
          error: msg,
        });
        throw signal.aborted ? new Error(msg) : err;
      }
    });
  }

  private async sendChatMessageInner(
    projectId: string,
    input: ChatMessageInput,
    signal?: AbortSignal,
    bindSession?: (sessionId: string) => void,
  ): Promise<ChatTurnResult> {
    const project = this.getProjectRow(projectId);
    const requestedMode: SessionMode = input.mode ?? 'auto';
    const images = decodeChatImages(input.images ?? []);
    const existingSession = input.sessionId ? this.getSessionRow(projectId, input.sessionId) : null;
    if (images.length && (input.provider ?? existingSession?.provider ?? this.leadDefaults(project).provider) === 'antigravity') {
      throw new Error('Choose Claude Code or Codex to send images.');
    }
    const title = deriveSessionTitle(input.message, images[0]?.name);

    let sessionRow: typeof sessions.$inferSelect;
    if (!input.sessionId) {
      if (requestedMode === 'quick') {
        this.assertCanStartWorkInSession(projectId, '');
      }
      const created = this.createSession(projectId, {
        mode: requestedMode,
        title,
        provider: input.provider,
        model: input.model,
      });
      sessionRow = this.getSessionRow(projectId, created.id);
    } else {
      sessionRow = existingSession!;
      const currentMode = (sessionRow.mode as SessionMode) || 'ask';

      // Sync optional provider/model override on the session.
      const nextProvider = input.provider ?? (sessionRow.provider as ProviderId);
      const nextModel =
        input.model !== undefined ? (input.model?.trim() || null) : sessionRow.model;
      if (nextProvider !== sessionRow.provider || nextModel !== sessionRow.model) {
        const nextCliId = nextProvider === sessionRow.provider ? sessionRow.cliSessionId : null;
        this.db
          .update(sessions)
          .set({
            provider: nextProvider,
            model: nextModel,
            cliSessionId: nextCliId,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(sessions.id, sessionRow.id))
          .run();
        sessionRow = this.getSessionRow(projectId, sessionRow.id);
      }

      if (requestedMode === 'auto' && currentMode !== 'auto') {
        this.db.update(sessions).set({ mode: 'auto', updatedAt: new Date().toISOString() })
          .where(eq(sessions.id, sessionRow.id)).run();
        sessionRow = this.getSessionRow(projectId, sessionRow.id);
        this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sessionRow.id });
      } else if (requestedMode === 'auto') {
        // Auto owns the turn without changing its current phase.
      } else if (MODE_RANK[requestedMode] > MODE_RANK[currentMode]) {
        if (requestedMode === 'quick') {
          this.assertCanStartWorkInSession(projectId, sessionRow.id);
        }
        this.switchSessionMode(projectId, sessionRow.id, requestedMode);
        sessionRow = this.getSessionRow(projectId, sessionRow.id);
      } else if (requestedMode === 'ask') {
        // A question is read-only, so it can be asked in any session, at any time, without changing its mode.
      } else if (MODE_RANK[requestedMode] < MODE_RANK[currentMode]) {
        if (sessionRow.workState === 'working' || this.hasSessionUnfinishedWork(sessionRow.id)) {
          throw conflictError(
            `Cannot switch a working session back to ${requestedMode}: unfinished work has modified files. Merge or discard the work first.`,
          );
        }
        // A finished (idle, completed) Quick or Full session reopens as a chat:
        // Ask-style follow-up questions (or starting a new Quick cycle) are allowed without demoting mode.
        const isFinishedSession = this.hasSessionCompletedWork(sessionRow.id);
        if (!isFinishedSession) {
          throw conflictError(
            `Session mode can only move upward (Ask -> Quick -> Full).`,
          );
        }
        if (requestedMode === 'quick') {
          this.assertCanStartWorkInSession(projectId, sessionRow.id);
        }
      } else if (requestedMode === 'quick') {
        this.assertCanStartWorkInSession(projectId, sessionRow.id);
      }

      if (!sessionRow.title?.trim()) {
        this.db
          .update(sessions)
          .set({
            title,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(sessions.id, sessionRow.id))
          .run();
        sessionRow = this.getSessionRow(projectId, sessionRow.id);
      }
    }

    bindSession?.(sessionRow.id);
    const effort = input.effort ?? this.leadEffortFor(sessionRow.provider);
    if (requestedMode === 'auto' && images.length === 0 && /^(?:ya|yes|y|setuju|lanjut|boleh|ok|oke|no|n|tidak|jangan|batal)[.!\s]*$/i.test(input.message.trim())) {
      const previous = this.getDiscussState(projectId, sessionRow.id).messages.at(-1);
      const pending = previous?.role === 'lead' && previous.type === 'ask' && previous.content && typeof previous.content === 'object'
        ? (previous.content as { pendingAutoWork?: PendingAutoWork }).pendingAutoWork : undefined;
      if (pending) {
        this.appendUserMessage(sessionRow.id, input.message.trim(), images);
        if (/^(?:no|n|tidak|jangan|batal)[.!\s]*$/i.test(input.message.trim())) {
          const askReply: AskMessageContent = { text: 'Kept the unfinished work. The requested work has not started.', suggestion: null };
          this.appendMessage(sessionRow.id, 'lead', 'ask', askReply);
          this.touchSession(sessionRow.id);
          this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: sessionRow.id });
          this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sessionRow.id });
          return { session: this.getSession(projectId, sessionRow.id), mode: requestedMode, askReply, messages: this.getDiscussState(projectId, sessionRow.id).messages };
        }
        const blocker =
          this.getBlockingWorkSession(projectId) ??
          (this.hasSessionUnfinishedWork(sessionRow.id) ? this.getSession(projectId, sessionRow.id) : null);
        if (blocker && (blocker.id !== pending.sessionId || this.unfinishedWorkSnapshot(blocker.id) !== pending.snapshot)) {
          const askReply = this.autoWorkApproval(blocker, PlanContractSchema.parse(pending.plan), sessionRow.id);
          askReply.text = `The blocking work changed since the previous request. ${askReply.text}`;
          this.appendMessage(sessionRow.id, 'lead', 'ask', askReply);
          this.touchSession(sessionRow.id);
          this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: sessionRow.id });
          this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sessionRow.id });
          return { session: this.getSession(projectId, sessionRow.id), mode: requestedMode, askReply, messages: this.getDiscussState(projectId, sessionRow.id).messages };
        }
        let text: string;
        try {
          const plan = PlanContractSchema.parse(pending.plan);
          if (blocker) {
            if (!this.executionRouter?.discardSessionWork) throw new Error('Automatic discard is unavailable.');
            await this.executionRouter.discardSessionWork(projectId, blocker.id);
          }
          const outcome = await this.startAutoPlan(project, sessionRow, plan);
          const next = outcome === 'draft'
            ? 'The new plan is above: approve it to start, or tell me what to change.'
            : 'Started the requested work.';
          text = !blocker
            ? `The blocking session was already resolved. ${next}`
            : blocker.id === sessionRow.id
              ? `Replaced the unfinished tasks of this chat. ${next}`
              : `Discarded unfinished work in "${blocker.title || 'Untitled session'}". ${next}`;
        } catch (error) {
          text = `Could not continue Auto work: ${error instanceof Error ? error.message : String(error)}`;
        }
        const askReply: AskMessageContent = { text, suggestion: null };
        this.appendMessage(sessionRow.id, 'lead', 'ask', askReply);
        this.touchSession(sessionRow.id);
        this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: sessionRow.id });
        this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sessionRow.id });
        return { session: this.getSession(projectId, sessionRow.id), mode: requestedMode, askReply, messages: this.getDiscussState(projectId, sessionRow.id).messages };
      }
    }
    if (requestedMode === 'ask' || requestedMode === 'auto') {
      const askReply = await this.runAskTurnInner(project, sessionRow, input.message, effort, images, requestedMode === 'auto', signal);
      if (requestedMode === 'auto' && askReply.autoStop) {
        try {
          if (!this.executionRouter?.stopExecution) throw new Error('Stopping execution is unavailable.');
          const stopped = await this.executionRouter.stopExecution(
            projectId,
            askReply.autoStop.taskId,
            sessionRow.id,
          );
          this.postRoomMessage(projectId, sessionRow.id, {
            role: 'system', type: 'text', kind: 'status',
            content: stopped.stopped
              ? askReply.autoStop.taskId
                ? `Stopped task ${askReply.autoStop.taskId}.`
                : 'Stopped running execution.'
              : 'No active execution to stop.',
          });
        } catch (error) {
          this.postRoomMessage(projectId, sessionRow.id, {
            role: 'system', type: 'error',
            content: `Could not stop execution: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      if (requestedMode === 'auto' && askReply.autoCommit) {
        try {
          if (!this.executionRouter?.commitWorkspace) throw new Error('Checkout commits are unavailable.');
          const sha = await this.executionRouter.commitWorkspace(projectId, askReply.autoCommit);
          this.postRoomMessage(projectId, sessionRow.id, {
            role: 'system', type: 'text', kind: 'status',
            content: `Committed ${askReply.autoCommit.paths.join(', ')} (${sha.slice(0, 12)}).`,
          });
        } catch (error) {
          this.postRoomMessage(projectId, sessionRow.id, {
            role: 'system', type: 'error',
            content: `Could not commit: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      if (requestedMode === 'auto' && askReply.autoPlan) {
        try {
          await this.startAutoPlan(project, sessionRow, askReply.autoPlan);
        } catch (error) {
          this.appendMessage(sessionRow.id, 'system', 'error',
            `Could not start Auto work: ${error instanceof Error ? error.message : String(error)}`);
          this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: sessionRow.id });
        }
      }
      return {
        session: this.getSession(projectId, sessionRow.id),
        mode: requestedMode,
        askReply,
        messages: this.getDiscussState(projectId, sessionRow.id).messages,
      };
    }

    if (requestedMode === 'quick') {
      const { quickPlan, plan } = await this.runQuickTurnInner(
        project,
        sessionRow,
        input.message,
        effort,
        images,
        signal,
      );
      return {
        session: this.getSession(projectId, sessionRow.id),
        mode: 'quick',
        quickPlan,
        plan,
        messages: this.getDiscussState(projectId, sessionRow.id).messages,
      };
    }

    // Full mode: Discuss round
    const discussRes = await this.sendDiscussMessageInner(projectId, {
      sessionId: sessionRow.id,
      message: input.message,
      answers: input.answers,
      provider: input.provider,
      model: input.model ?? undefined,
      effort,
    }, images, signal);
    return {
      session: this.getSession(projectId, sessionRow.id),
      mode: 'full',
      round: discussRes.round,
      messages: discussRes.messages,
    };
  }

  private async runAskTurnInner(
    project: typeof projects.$inferSelect,
    sessionRow: typeof sessions.$inferSelect,
    rawMessage: string,
    effort: EffortLevel = 'medium',
    images: ChatTurnImage[] = [],
    auto = false,
    signal?: AbortSignal,
  ): Promise<AskMessageContent & { autoPlan?: PlanContract; autoCommit?: AutoCommit; autoStop?: AutoStop }> {
    const userText = rawMessage.trim();
    const priorMessages = this.getDiscussState(project.id, sessionRow.id).messages;
    this.appendUserMessage(sessionRow.id, userText, images);
    this.touchSession(sessionRow.id);
    this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
    this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

    // Write Ask CLI logs inside `.dalang/tmp/` (always gitignored in v0.1..v0.7 repos) so `git status` stays clean.
    const tmpDir = getProjectTmpDir(project.path);
    ensureProjectDir(project.path, tmpDir);
    const logFilePath = path.join(tmpDir, `ask-${sessionRow.id}-${Date.now()}.log`);

    const projectMdPath = path.join(project.path, 'PROJECT.md');
    const projectContext = fs.existsSync(projectMdPath)
      ? readArtifactFile(project.path, projectMdPath)
      : '';

    const completedWorkSummary = this.buildCompletedWorkContext(sessionRow.id);
    const blockingSession = auto ? this.getBlockingWorkSession(project.id, sessionRow.id) : null;
    const workBlocked = auto && (blockingSession
      ? `Session "${blockingSession.title?.trim() || 'Untitled session'}" has unfinished work. Merge or discard its work first.`
      : this.hasSessionUnfinishedWork(sessionRow.id)
        ? 'This session has unfinished work. Finish or discard it before starting a new Auto plan.'
        : null);
    const activeRuns = auto && this.executionRouter
      ? this.executionRouter.listActiveRunsForSession(project.id, sessionRow.id)
      : [];
    // The executors the Lead can assign per task with `profile`. The reviewer and Lead profiles are not executors.
    const executorList = auto
      ? this.profiles.listProfiles()
        .filter((p) => p.name !== 'lead' && p.name !== 'reviewer')
        .map((p) => `${p.name} (${p.provider} · ${p.model})`)
        .join(', ')
      : '';
    const activeRunsBlock = activeRuns.length > 0
      ? `\nCurrently running tasks in this session:\n${activeRuns.map((r) => `- [${r.externalId}] @${r.profileName} (${r.kind})`).join('\n')}\n`
      : '';
    const buildPrompt = (includeHistory: boolean) => {
      const historyBlock =
        includeHistory && priorMessages.length > 0
          ? `\nPrevious conversation in this session:\n${this.formatTranscript(priorMessages)}\n`
          : '';
      return [
        auto ? `You are the Lead in DALANG Auto mode. Decide whether to answer, brainstorm, write a plan, ask for clarification or approval, start tasks, or stop running tasks.` : `You are the Lead in DALANG's Ask mode (read-only Q&A about this project).`,
        buildAskLanguageInstruction(this.getLanguage()),
        `STRICT RULE: You are in READ-ONLY mode. Do NOT create, modify, or delete any files and do NOT run mutating commands.`,
        `Project: ${project.name} (${project.path})`,
        projectContext ? `\nCurrent PROJECT.md:\n${projectContext}\n` : '',
        completedWorkSummary ? `\n${completedWorkSummary}\n` : '',
        activeRunsBlock,
        workBlocked ? `Work cannot start yet: ${workBlocked} Answer questions normally. For a work request, still return auto_plan; the system will ask the user to resolve the blocker before starting. Do not claim work has started.` : '',
        historyBlock,
        `User question:\n${userText || 'See the attached images.'}`,
        ``,
        `Response instructions:`,
        `- Answer clearly and directly based on the project and conversation context.`,
        auto ? `- If the user explicitly asks to execute work, output JSON with answer and auto_plan containing a complete validated task plan. Delegate only the work requested; never modify files yourself. Use independent tasks for parallel work, and add depends_on only when a task needs another task's output or files. Each task must be small with concrete acceptance criteria and needs_split false. Set output to "files" (with explicit files_allowed) when the task creates or edits project files, or "answer" (with files_allowed: []) when the task produces a standalone answer or report without changing project files. Include a verify command whenever the work can be checked by a command; omit verify (or set null) only when no command applies. setup_command (optional): when a fresh checkout needs commands before verify can run (dependencies, generated files), give one shell command taken from the repository's docs, CI, or manifests, for any language; omit it otherwise. The user approves it before it ever runs. Schema for auto_plan: ${JSON.stringify(z.toJSONSchema(PlanContractSchema))}` : `- If the user is asking for project changes or tasks to run, do NOT make edits; explain what would be needed and optionally suggest switching to "quick" (for a small single-task job) or "full" (for a larger multi-task plan).`,
        auto ? `- A plan with two or more tasks is shown to the user for approval before any task runs, so say that you are proposing the plan, not that work has started. If the user asks to change a proposed plan (tasks, order, files, or executors), return the whole revised plan as auto_plan. Each task may set "profile" to an executor profile name when the user asks for one or the task needs a stronger executor; otherwise omit it and routing picks by complexity. Executor profiles: ${executorList || 'none configured'}.` : '',
        auto ? `- Questions, brainstorming, planning-only requests, and ambiguous requests must never have auto_plan. Answer in JSON {"answer": string, "auto_plan": null} and ask a specific question when necessary.` : '',
        auto ? `- Ask for explicit informed approval before any action involving production, deployments, live services, production or user data, destructive data changes, risky database migrations, access or secret changes, external communications, billing, or other irreversible effects. Explain the exact action and impact, output no auto_plan, and wait for a subsequent user reply explicitly approving that action. A general work request or plan approval is not approval for these actions. If uncertain, ask. Preserve these requirements in every delegated task.` : '',
        auto ? `- If the user explicitly asks to stop running tasks or executors, return "auto_stop": true (to stop all running tasks in this session) or "auto_stop": {"taskId": "<externalId>"} (for one specific task). DALANG stops those running tasks immediately after your response; your read-only CLI does not prevent this.` : '',
        auto ? `- A user may explicitly request a local git commit. Inspect git status in the current checkout. If the request clearly authorizes the files, return auto_commit with paths containing exact individual changed files and a suitable commit message. Include only files the user authorized. If the scope is unclear, ask which files to commit and output no action. When asking for confirmation list every exact file in backticks. A later explicit yes approves only those listed files. Never use auto_plan to commit existing checkout changes. DALANG performs the commit in the user's active checkout after your response; your read-only CLI does not prevent this. A commit does not authorize push or deployment.` : '',
        auto ? `- Return one JSON object {"answer": string, "auto_plan": object|null, "auto_commit": {"paths": string[], "message": string}|null, "auto_stop": true|{"taskId": string}|null}. Only use auto_commit if the latest user message explicitly requests a commit or explicitly approves the exact file list you just asked to commit. Only use auto_stop if the latest user message explicitly asks to stop running tasks/executors. Do not say a commit or stop succeeded before the system performs it. For regular answers all actions must be null.` : `- You may reply with a JSON object matching {"answer": string, "suggested_mode": "quick" | "full" | null, "suggestion_reason": string | null}, or plain text if no mode switch is needed.`,
      ]
        .filter(Boolean)
        .join('\n');
    };

    const primaryProvider = sessionRow.provider as ProviderId;
    let provider = primaryProvider;
    let model = sessionRow.model;
    let configDir: string | null = null;
    let attemptLog = logFilePath;
    let attemptStartedAt = new Date().toISOString();
    let attemptUsage: TurnTokenUsage | undefined;
    const announceAttempt = () => this.events?.emitEvent({
      type: 'lead.turn_started', projectId: project.id, sessionId: sessionRow.id, phase: 'ask', provider,
    });
    const recordAttempt = (status: 'completed' | 'failed', cliSessionId: string | null, failureReason?: string) =>
      this.recordLeadTurn({
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'ask',
        provider,
        model,
        status,
        cliSessionId,
        startedAt: attemptStartedAt,
        failureReason,
        logPath: path.relative(project.path, attemptLog),
        usage: attemptUsage,
      });
    const run = async (cliSessionId: string | null, runEffort: EffortLevel) => {
      // Each attempt (resume retry, fallback) streams its own reply, so it starts with `reset`.
      const textStream = this.askTextStream(project.id, sessionRow.id, 'ask');
      const turnRunId = `lead-${sessionRow.id}-${Date.now()}`;
      const turnStartedAt = new Date().toISOString();
      const stepStarts = new Map<string, number>();
      this.events?.emitEvent({
        type: 'turn.progress',
        projectId: project.id,
        sessionId: sessionRow.id,
        runId: turnRunId,
        role: 'lead',
        profileName: 'lead',
        provider,
        model,
        phase: cliSessionId ? 'resuming' : 'starting',
        startedAt: turnStartedAt,
      });
      const turn = await this.registry.getAdapter(provider).runTurn({
        projectPath: project.path,
        prompt: buildPrompt(!cliSessionId),
        images,
        sessionId: cliSessionId,
        model,
        effort: runEffort,
        configDir,
        permissionMode: 'read-only',
        signal,
        logFilePath: attemptLog,
        onLogLine: (line) => {
          this.events?.emitEvent({
            type: 'lead.log',
            projectId: project.id,
            sessionId: sessionRow.id,
            phase: 'ask',
            line,
          });
          const sig = parseTurnLogSignal(line);
          if (sig) {
            const nowMs = Date.now();
            let step = sig.step ? { ...sig.step, startedAt: new Date(nowMs).toISOString() } : undefined;
            if (step) {
              if (step.status === 'running' && !stepStarts.has(step.id)) {
                stepStarts.set(step.id, nowMs);
              } else if (step.status !== 'running') {
                const startMs = stepStarts.get(step.id);
                if (startMs !== undefined) step = { ...step, durationMs: Math.max(0, nowMs - startMs) };
              }
            }
            this.events?.emitEvent({
              type: 'turn.progress',
              projectId: project.id,
              sessionId: sessionRow.id,
              runId: turnRunId,
              role: 'lead',
              profileName: 'lead',
              provider,
              model,
              phase: sig.phase ?? 'working',
              ...(step ? { step } : {}),
              ...(sig.progressText ? { progressText: sig.progressText } : {}),
              startedAt: turnStartedAt,
            });
          }
        },
        onTextDelta: textStream.push,
      }).finally(textStream.flush);
      this.events?.emitEvent({
        type: 'turn.progress',
        projectId: project.id,
        sessionId: sessionRow.id,
        runId: turnRunId,
        role: 'lead',
        profileName: 'lead',
        provider,
        model,
        phase: turn.exitCode === 0 && !turn.aborted ? 'completed' : 'failed',
        startedAt: turnStartedAt,
      });
      attemptUsage = mergeTokenUsage(attemptUsage, turn.usage);
      return turn;
    };
    let usedFallback = false;
    let attempted = false;
    try {
      announceAttempt();
      attempted = true;
      let turn = await run(sessionRow.cliSessionId, effort);
      if (turn.aborted || signal?.aborted) {
        throw new Error('Stopped by user');
      }
      // If resuming a saved CLI session failed, retry once with saved message context.
      if (!turn.rateLimitReason && sessionRow.cliSessionId && (turn.exitCode !== 0 || !turn.text.trim())) {
        turn = await run(null, effort);
        if (turn.aborted || signal?.aborted) {
          throw new Error('Stopped by user');
        }
      }

      if (turn.rateLimitReason) {
        const reason = turn.rateLimitReason;
        const leadId = this.getLeadProfileId();
        const fallback = leadId ? this.profiles.getProfile(leadId).fallback : null;
        if (!fallback) throw new Error(reason);
        if (buildAccountKey(fallback.provider, fallback.configDir) === buildAccountKey(primaryProvider)) {
          throw new Error(`${reason}. The Lead fallback uses the same CLI account. Choose another provider or account.`);
        }
        if (images.length && fallback.provider === 'antigravity') {
          throw new Error(`${reason}. The Lead fallback cannot accept image attachments.`);
        }
        const blocked = this.registry.providerBlockedReason(fallback.provider, await this.registry.isSandboxReady());
        if (blocked) throw new Error(`${reason}. Lead fallback unavailable: ${blocked}`);

        recordAttempt('failed', turn.sessionId ?? sessionRow.cliSessionId, reason);
        usedFallback = true;
        provider = fallback.provider;
        model = fallback.model || null;
        configDir = fallback.configDir ?? null;
        attemptLog = logFilePath.replace(/\.log$/, '-fallback.log');
        attemptStartedAt = new Date().toISOString();
        attemptUsage = undefined;
        announceAttempt();
        attempted = true;
        turn = await run(null, fallback.effort);
        if (turn.aborted || signal?.aborted) {
          throw new Error('Stopped by user');
        }
      }

      if (turn.rateLimitReason) throw new Error(turn.rateLimitReason);
      if (turn.exitCode !== 0 && !turn.text.trim()) {
        throw new Error(
          `Ask turn failed (exit ${turn.exitCode ?? 'unknown'}): ${(turn.stderr || 'No response').slice(0, 240)}`,
        );
      }

      let parsedReply: AskMessageContent & { pendingAutoWork?: PendingAutoWork } = this.parseAskReply(turn);
      let autoPlan: PlanContract | undefined;
      let autoCommit: AutoCommit | undefined;
      let autoStop: AutoStop | undefined;
      if (auto) {
        const candidate = extractJsonCandidate(turn);
        if (candidate && typeof candidate === 'object' && 'auto_stop' in candidate && candidate.auto_stop != null && candidate.auto_stop !== false) {
          const parsedStop = AutoStopSchema.parse(candidate.auto_stop);
          if (parsedStop === true || parsedStop.all || parsedStop.taskId) {
            autoStop = parsedStop === true ? {} : { taskId: parsedStop.taskId };
          }
        }
        if (candidate && typeof candidate === 'object' && 'auto_commit' in candidate && candidate.auto_commit != null) {
          autoCommit = AutoCommitSchema.parse(candidate.auto_commit);
          const lastLead = priorMessages.at(-1)?.role === 'lead' ? priorMessages.at(-1) : undefined;
          const lastText = lastLead?.content && typeof lastLead.content === 'object' && 'text' in lastLead.content
            ? String(lastLead.content.text) : typeof lastLead?.content === 'string' ? lastLead.content : '';
          const approvedListedFiles = /^(?:ya|yes|y|setuju|lanjut|boleh|ok|oke)[.!\s]*$/i.test(rawMessage.trim()) &&
            /\b(?:commit|komit)\b/i.test(lastText) && lastText.includes('?') &&
            autoCommit.paths.every((file) => lastText.includes(`\`${file}\``));
          if (!/\b(?:commit|komit)\b/i.test(rawMessage) && !approvedListedFiles) {
            throw new Error('A commit requires an explicit request or approval of the listed files.');
          }
        }
        if (candidate && typeof candidate === 'object' && 'auto_plan' in candidate && candidate.auto_plan != null) {
          autoPlan = PlanContractSchema.parse(candidate.auto_plan);
          if (autoPlan.tasks.some((task) => task.needs_split || (task.output !== 'answer' && task.files_allowed.length === 0))) {
            throw new Error('Auto plan must contain focused tasks with explicit file boundaries.');
          }
        }
      }
      if (autoPlan && autoCommit) throw new Error('A turn cannot both start tasks and commit the checkout.');
      if (autoPlan && autoStop) throw new Error('A turn cannot both start and stop tasks.');
      if (autoPlan) {
        const blocker =
          this.getBlockingWorkSession(project.id) ??
          (this.hasSessionUnfinishedWork(sessionRow.id) ? this.getSession(project.id, sessionRow.id) : null);
        if (blocker) {
          parsedReply = this.autoWorkApproval(blocker, autoPlan, sessionRow.id);
          autoPlan = undefined;
        }
      }
      // A fallback has its own CLI session. Rebuild the preferred provider's context on the next turn.
      const nextCliSessionId = usedFallback ? null : turn.sessionId ?? sessionRow.cliSessionId;

      this.db
        .update(sessions)
        .set({
          cliSessionId: nextCliSessionId,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(sessions.id, sessionRow.id))
        .run();

      recordAttempt('completed', turn.sessionId ?? nextCliSessionId);

      this.appendMessage(sessionRow.id, 'lead', 'ask', parsedReply);
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'ask',
        ok: true,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
      this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

      return {
        ...parsedReply,
        ...(autoPlan ? { autoPlan } : {}),
        ...(autoCommit ? { autoCommit } : {}),
        ...(autoStop ? { autoStop } : {}),
      };
    } catch (err) {
      const msg = signal?.aborted ? 'Stopped by user' : err instanceof Error ? err.message : String(err);
      if (attempted) recordAttempt('failed', usedFallback ? null : sessionRow.cliSessionId, msg);
      this.appendMessage(sessionRow.id, 'system', signal?.aborted ? 'text' : 'error', msg);
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'ask',
        ok: false,
        error: msg,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
      throw signal?.aborted ? new Error(msg) : err;
    }
  }

  /**
   * Batches an Ask turn's reply deltas into `lead.text` events, at most one per 50 ms, so a fast
   * token stream does not flood the WebSocket or make each client redraw per token.
   */
  private askTextStream(projectId: string, sessionId: string, phase: string) {
    let pending = '';
    let reset = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!pending) return;
      this.events?.emitEvent({ type: 'lead.text', projectId, sessionId, phase, text: pending, ...(reset ? { reset } : {}) });
      pending = '';
      reset = false;
    };
    return {
      push: (delta: string) => {
        pending += delta;
        timer ??= setTimeout(flush, 50);
      },
      flush,
    };
  }

  /**
   * Validates and submits an answer to a pending structured Lead question (U3, B12).
   * Never approves plans, merges, or sensitive actions — only feeds the validated answer back to the Lead.
   */
  async answerStructuredQuestion(
    projectId: string,
    sessionId: string,
    input: AnswerQuestionInput,
  ): Promise<{
    session: SessionSummaryDTO;
    mode: SessionMode;
    messages: DiscussMessageDTO[];
    plan?: PlanDTO | null;
    answerText: string;
  }> {
    this.getProjectRow(projectId);
    const sessionRow = this.getSessionRow(projectId, sessionId);
    const sessionMessages = this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionRow.id))
      .orderBy(desc(messages.createdAt))
      .all();

    let targetRow: (typeof sessionMessages)[number] | null = null;
    let parsedContent: AskMessageContent | null = null;
    for (const row of sessionMessages) {
      if (row.role !== 'lead' || row.type !== 'ask') continue;
      try {
        const obj = JSON.parse(row.content) as AskMessageContent;
        if (obj?.question?.id === input.questionId) {
          targetRow = row;
          parsedContent = obj;
          break;
        }
      } catch {
        // ignore non-JSON
      }
    }

    if (!targetRow || !parsedContent?.question) {
      throw Object.assign(new Error(`Question not found: ${input.questionId}`), { statusCode: 404 });
    }
    const q = parsedContent.question;
    if (q.answered) {
      throw Object.assign(new Error('This question has already been answered.'), { statusCode: 409 });
    }

    const selected = input.selectedLabels.map((s) => s.trim()).filter(Boolean);
    const custom = input.customAnswer?.trim() ?? '';
    if (selected.length === 0 && !custom) {
      throw Object.assign(new Error('Choose at least one option or enter an answer.'), { statusCode: 400 });
    }
    const seenLabels = new Set<string>();
    const validLabels = new Set(q.options.map((o) => o.label));
    for (const label of selected) {
      if (!validLabels.has(label)) {
        throw Object.assign(new Error(`Invalid option "${label}".`), { statusCode: 400 });
      }
      if (seenLabels.has(label)) {
        throw Object.assign(new Error(`Duplicate option "${label}".`), { statusCode: 400 });
      }
      seenLabels.add(label);
    }
    if (!q.multiSelect && selected.length > 1) {
      throw Object.assign(new Error('Only one option may be selected for this question.'), { statusCode: 400 });
    }
    if (custom && !q.allowCustomAnswer) {
      throw Object.assign(new Error('Custom answers are not allowed for this question.'), { statusCode: 400 });
    }
    if (!q.multiSelect && selected.length > 0 && custom) {
      throw Object.assign(new Error('Choose either an option or a custom answer, not both.'), { statusCode: 400 });
    }

    const parts: string[] = [];
    if (selected.length > 0) parts.push(selected.join(', '));
    if (custom) parts.push(custom);
    const answerSummary = parts.join(' — ');
    const answerText = `[Answer to "${q.header}"] ${answerSummary}`;

    // Mark answered atomically before calling the Lead so concurrent or repeated answers return 409.
    const updatedContent: AskMessageContent = {
      ...parsedContent,
      question: {
        ...q,
        answered: true,
        answerSummary,
      },
    };
    const serialized = JSON.stringify(updatedContent);
    const updated = this.db.transaction((tx) => {
      const fresh = tx.select().from(messages).where(eq(messages.id, targetRow!.id)).get();
      if (!fresh) return false;
      try {
        const freshObj = JSON.parse(fresh.content) as AskMessageContent;
        if (freshObj?.question?.answered) return false;
      } catch {
        return false;
      }
      tx.update(messages).set({ content: serialized }).where(eq(messages.id, targetRow!.id)).run();
      return true;
    });
    if (!updated) {
      throw Object.assign(new Error('This question has already been answered.'), { statusCode: 409 });
    }

    this.events?.emitEvent({
      type: 'discuss.updated',
      projectId,
      sessionId: sessionRow.id,
    });

    const reply = await this.sendChatMessage(projectId, {
      sessionId: sessionRow.id,
      mode: sessionRow.mode as SessionMode,
      message: answerText,
    });
    return { ...reply, answerText };
  }

  private parseAskReply(turn: { text: string; structuredOutput?: unknown; stdout: string; stderr: string; exitCode: number | null; sessionId: string | null }): AskMessageContent {
    const candidate = extractJsonCandidate(turn);
    if (candidate && typeof candidate === 'object') {
      const parsed = AskReplyContractSchema.safeParse(candidate);
      if (parsed.success) {
        const suggestion: ModeSuggestion | null =
          parsed.data.suggested_mode && parsed.data.suggestion_reason?.trim()
            ? {
                targetMode: parsed.data.suggested_mode,
                reason: parsed.data.suggestion_reason.trim(),
              }
            : parsed.data.suggested_mode
              ? {
                  targetMode: parsed.data.suggested_mode,
                  reason:
                    parsed.data.suggested_mode === 'quick'
                      ? 'This looks like a small focused change.'
                      : 'This work spans multiple steps and benefits from a brief and plan.',
                }
              : null;
        const question: StoredLeadQuestion | null = parsed.data.question
          ? {
              ...parsed.data.question,
              id: parsed.data.question.id?.trim() || `q-${crypto.randomUUID().slice(0, 8)}`,
              answered: false,
              answerSummary: null,
            }
          : null;
        return {
          text: parsed.data.answer.trim(),
          suggestion,
          ...(question ? { question } : {}),
        };
      }
    }
    return {
      text: turn.text.trim() || '(no response)',
      suggestion: null,
    };
  }

  /**
   * Saves an Auto plan. A plan of one task starts at once. A larger plan is saved as a draft and shown
   * with the executor of each task, so the user approves it (or asks the Lead to change it) before any
   * task runs, as T3 Code's proposed plans wait for "implement".
   */
  private async startAutoPlan(
    project: typeof projects.$inferSelect,
    session: typeof sessions.$inferSelect,
    contract: PlanContract,
  ): Promise<'started' | 'draft'> {
    this.assertCanStartWorkInSession(project.id, session.id);
    if (this.hasSessionUnfinishedWork(session.id)) {
      throw conflictError('Finish or discard the existing work before starting a new Auto plan.');
    }
    if (!this.executionRouter?.startExecution) throw new Error('Task execution is unavailable.');
    const previous = this.db.select().from(plans).where(eq(plans.sessionId, session.id)).orderBy(desc(plans.version)).get();
    const version = (previous?.version ?? 0) + 1;
    const plan = PlanContractSchema.parse({ ...contract, version });
    const sessionDir = getSessionDir(project.path, session.id);
    ensureProjectDir(project.path, sessionDir);
    const planPath = path.join(sessionDir, 'plan.json');
    writeArtifactFile(project.path, planPath, JSON.stringify(plan, null, 2));
    const planId = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.transaction((tx) => {
      tx.insert(plans).values({
        id: planId, projectId: project.id, sessionId: session.id, briefId: null,
        version, status: 'draft', filePath: path.relative(project.path, planPath).split(path.sep).join('/'),
        createdAt: now, approvedAt: null,
      }).run();
      this.persistPlanTasks(planId, plan.tasks.map((task) => ({ task, splitDepth: 0, parentExternalId: null })));
    });
    if (plan.tasks.length >= AUTO_PLAN_APPROVAL_MIN_TASKS) {
      await this.postAutoPlanForApproval(project.id, session.id, plan);
      return 'draft';
    }
    this.approvePlan(project.id, session.id);
    await this.executionRouter.startExecution(project.id, { sessionId: session.id });
    return 'started';
  }

  /** The plan message the room and the web UI show for approval: tasks, order, and who runs them. */
  private async postAutoPlanForApproval(projectId: string, sessionId: string, plan: PlanContract): Promise<void> {
    const executors = await this.executionRouter?.previewExecutors?.(projectId, sessionId).catch(() => null);
    this.postRoomMessage(projectId, sessionId, {
      role: 'lead',
      type: 'plan',
      kind: 'gate',
      authorProfileId: this.getLeadProfileId(),
      content: {
        version: plan.version,
        milestoneCount: plan.milestones.length,
        taskCount: plan.tasks.length,
        awaitingApproval: true,
        tasks: plan.tasks.map((t) => {
          const executor = executors?.get(t.id);
          return {
            id: t.id,
            title: t.title,
            role: t.role,
            complexity: t.complexity,
            output: t.output,
            dependsOn: t.depends_on,
            executor: executor ? `${executor.profileName} · ${executor.provider} · ${executor.model}` : null,
          };
        }),
      },
    });
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId });
  }

  private async runQuickTurnInner(
    project: typeof projects.$inferSelect,
    sessionRow: typeof sessions.$inferSelect,
    rawMessage: string,
    effort: EffortLevel = 'high',
    images: ChatTurnImage[] = [],
    signal?: AbortSignal,
  ): Promise<{ quickPlan: QuickPlanContract; plan: PlanDTO | null }> {
    const userText = rawMessage.trim();
    const priorMessages = this.getDiscussState(project.id, sessionRow.id).messages;
    this.appendUserMessage(sessionRow.id, userText, images);
    this.touchSession(sessionRow.id);
    this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
    this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

    const existingPlans = this.db
      .select()
      .from(plans)
      .where(eq(plans.sessionId, sessionRow.id))
      .orderBy(desc(plans.version))
      .all();
    const nextPlanVersion = existingPlans.length > 0 ? existingPlans[0].version + 1 : 1;

    const sessionDir = getSessionDir(project.path, sessionRow.id);
    const tmpDir = getSessionTmpDir(project.path, sessionRow.id);
    const logsDir = getSessionLogsDir(project.path, sessionRow.id);
    ensureProjectDir(project.path, sessionDir);
    ensureProjectDir(project.path, tmpDir);
    ensureProjectDir(project.path, logsDir);

    const draftFilePath = path.join(tmpDir, `quick-plan-v${nextPlanVersion}.json`);
    const relDraftPath = path.relative(project.path, draftFilePath).split(path.sep).join('/');

    const projectMdPath = path.join(project.path, 'PROJECT.md');
    const projectContext = fs.existsSync(projectMdPath)
      ? readArtifactFile(project.path, projectMdPath)
      : '';
    const completedWorkSummary = this.buildCompletedWorkContext(sessionRow.id);
    const transcriptBlock =
      priorMessages.length > 0
        ? `\nPrior conversation in this session:\n${this.formatTranscript(priorMessages)}\n`
        : '';

    const prompt = [
      `You are the Lead in DALANG's Quick mode (single-task mini plan, with NO brief).`,
      buildLanguageInstruction(this.getLanguage()),
      `Project: ${project.name} (${project.path})`,
      projectContext ? `\nCurrent PROJECT.md:\n${projectContext}\n` : '',
      completedWorkSummary ? `\n${completedWorkSummary}\n` : '',
      transcriptBlock,
      `User request:\n${userText || 'See the attached images.'}`,
      ``,
      `Instructions:`,
      `- Inspect the project files to understand the context and exact files involved.`,
      `- If this request can be completed safely in ONE focused task (concrete acceptance criteria; output "files" with narrow files_allowed when editing or creating project files, or output "answer" with files_allowed [] when returning a standalone answer without changing project files; and a verify command whenever a command can check the work, or omit verify when none applies), set "verdict": "ready" and fill "task" (with id "T-001", milestone "Quick", role "engineer", complexity "low" or "medium", depends_on [], needs_split false).`,
      `- If this request genuinely needs more than one task, touches many unrelated areas, or has major open decisions, set "verdict": "too_large", omit "task", explain why in "reason", and list key observations in "findings".`,
      `- When a verify command is provided, it runs inside the task worktree. Use paths relative to the project root; never cd into or reference the project's absolute path.`,
      `- Do NOT edit project files yourself. Write ONLY the JSON contract to "${relDraftPath}".`,
      `- Schema: ${JSON.stringify(z.toJSONSchema(QuickPlanContractSchema))}`,
    ]
      .filter(Boolean)
      .join('\n');

    const adapter = this.registry.getAdapter(sessionRow.provider as ProviderId);
    const startedAt = new Date().toISOString();
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId: project.id,
      sessionId: sessionRow.id,
      phase: 'quick',
      provider: sessionRow.provider,
    });

    try {
      const result = await this.runContractWithResumeFallback({
        adapter,
        projectPath: project.path,
        sessionId: sessionRow.cliSessionId,
        model: sessionRow.model,
        effort,
        prompt,
        images,
        targetFilePath: draftFilePath,
        schema: QuickPlanContractSchema,
        schemaName: `quick-plan-v${nextPlanVersion}`,
        logsDir,
        tmpDir,
        signal,
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId: project.id,
            sessionId: sessionRow.id,
            phase: 'quick',
            line,
          }),
      });

      this.recordLeadTurn({
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'quick',
        provider: sessionRow.provider as ProviderId,
        model: sessionRow.model,
        status: 'completed',
        cliSessionId: result.sessionId,
        startedAt,
        logPath: path.relative(project.path, result.logFilePath),
        usage: result.usage,
      });

      const quickData = result.data;
      let createdPlan: PlanDTO | null = null;

      if (quickData.verdict === 'ready' && quickData.task) {
        const planFilePath = path.join(sessionDir, 'plan.json');
        const relPlanPath = path.relative(project.path, planFilePath).split(path.sep).join('/');

        const normalizedTask: PlanTaskContract = {
          ...quickData.task,
          id: quickData.task.id || 'T-001',
          milestone: quickData.task.milestone || 'Quick',
          depends_on: [],
          needs_split: false,
        };
        const planContract: PlanContract = PlanContractSchema.parse({
          version: nextPlanVersion,
          brief_version: 1,
          milestones: [{ id: normalizedTask.milestone, title: normalizedTask.milestone, description: quickData.summary }],
          tasks: [normalizedTask],
        });
        writeArtifactFile(project.path, planFilePath, JSON.stringify(planContract, null, 2));

        const planId = crypto.randomUUID();
        const now = new Date().toISOString();
        this.db
          .insert(plans)
          .values({
            id: planId,
            projectId: project.id,
            sessionId: sessionRow.id,
            briefId: null,
            version: nextPlanVersion,
            status: 'draft',
            filePath: relPlanPath,
            createdAt: now,
            approvedAt: null,
          })
          .run();

        this.persistPlanTasks(planId, [
          { task: normalizedTask, splitDepth: 0, parentExternalId: null },
        ]);
        this.syncPlanJsonFile(project.id, planId, sessionRow.id);

        this.db
          .update(sessions)
          .set({
            cliSessionId: result.sessionId,
            phase: 'list',
            updatedAt: now,
          })
          .where(eq(sessions.id, sessionRow.id))
          .run();

        createdPlan = this.getPlan(project.id, sessionRow.id);
        const createdTask = createdPlan?.tasks[0];

        const msgPayload: QuickPlanMessageContent = {
          verdict: 'ready',
          summary: quickData.summary,
          planId,
          planVersion: nextPlanVersion,
          task: normalizedTask,
          taskId: createdTask?.id,
        };
        this.appendMessage(sessionRow.id, 'lead', 'quick_plan', msgPayload);
      } else {
        this.db
          .update(sessions)
          .set({
            cliSessionId: result.sessionId,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(sessions.id, sessionRow.id))
          .run();

        const msgPayload: QuickPlanMessageContent = {
          verdict: 'too_large',
          summary: quickData.summary,
          reason: quickData.reason ?? quickData.summary,
          findings: quickData.findings,
        };
        this.appendMessage(sessionRow.id, 'lead', 'quick_plan', msgPayload);
      }

      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'quick',
        ok: true,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
      this.events?.emitEvent({ type: 'plan.updated', projectId: project.id, sessionId: sessionRow.id });
      this.events?.emitEvent({ type: 'sessions.updated', projectId: project.id, sessionId: sessionRow.id });

      return { quickPlan: quickData, plan: createdPlan };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMeta = err as { usage?: TurnTokenUsage; logFilePath?: string };
      this.recordLeadTurn({
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'quick',
        provider: sessionRow.provider as ProviderId,
        model: sessionRow.model,
        status: 'failed',
        cliSessionId: sessionRow.cliSessionId,
        startedAt,
        failureReason: msg,
        logPath: errMeta?.logFilePath ? path.relative(project.path, errMeta.logFilePath) : null,
        usage: errMeta?.usage,
      });
      this.appendMessage(sessionRow.id, 'system', 'error', msg);
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId: project.id,
        sessionId: sessionRow.id,
        phase: 'quick',
        ok: false,
        error: msg,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId: project.id, sessionId: sessionRow.id });
      throw err;
    }
  }

  approveQuickPlan(projectId: string, sessionId: string): PlanDTO {
    const row = this.getSessionRow(projectId, sessionId);
    this.assertCanStartWorkInSession(projectId, row.id);
    const plan = this.getPlan(projectId, row.id);
    if (!plan) {
      throw new Error('No Quick mini-plan exists in this session yet.');
    }
    const approved = this.approvePlan(projectId, row.id);
    this.db
      .update(sessions)
      .set({ phase: 'run', updatedAt: new Date().toISOString() })
      .where(eq(sessions.id, row.id))
      .run();
    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: row.id });
    return approved;
  }

  /**
   * Creates a new Quick-mode session with a single already-approved task (no Lead planning turn).
   * Used by scheduled/webhook automations and external MCP `start_task` calls so automated runs
   * go through the full DALANG worktree, verify, review, and merge-gate pipeline and remain
   * inspectable in the session sidebar.
   */
  createDirectApprovedTask(
    projectId: string,
    input: {
      sessionTitle: string;
      userMessage: string;
      title: string;
      goal: string;
      role?: PlanTaskRole;
      complexity?: TaskComplexity;
      output?: TaskOutputKind;
      filesAllowed?: string[];
      filesReference?: string[];
      acceptanceCriteria: string[];
      verify?: string | null;
      profileOverride?: string | null;
      milestone?: string;
    },
  ): { session: SessionSummaryDTO; plan: PlanDTO; task: TaskDTO } {
    const project = this.getProjectRow(projectId);
    const blocker = this.getBlockingWorkSession(projectId);
    if (blocker) {
      const name = blocker.title?.trim() || 'Untitled session';
      throw conflictError(
        `Cannot start work while session "${name}" has unfinished work. Merge or discard its work first.`,
      );
    }

    const session = this.createSession(projectId, {
      mode: 'quick',
      title: input.sessionTitle,
    });
    const sessionDir = getSessionDir(project.path, session.id);
    ensureProjectDir(project.path, sessionDir);

    const milestoneName = input.milestone?.trim() || 'Automation';
    const normalizedVerify = input.verify?.trim() || null;
    const normalizedOutput: TaskOutputKind = input.output ?? 'files';
    const normalizedTask: PlanTaskContract = {
      id: 'T-001',
      title: input.title,
      milestone: milestoneName,
      role: input.role ?? 'engineer',
      complexity: input.complexity ?? 'low',
      output: normalizedOutput,
      depends_on: [],
      goal: input.goal,
      files_allowed: normalizedOutput === 'answer' ? [] : (input.filesAllowed ?? []),
      files_reference: input.filesReference ?? [],
      acceptance_criteria: input.acceptanceCriteria,
      verify: normalizedVerify,
      needs_split: false,
    };

    const planContract: PlanContract = PlanContractSchema.parse({
      version: 1,
      brief_version: 1,
      milestones: [{ id: milestoneName, title: milestoneName, description: input.title }],
      tasks: [normalizedTask],
    });

    const planFilePath = path.join(sessionDir, 'plan.json');
    const relPlanPath = path.relative(project.path, planFilePath).split(path.sep).join('/');
    writeArtifactFile(project.path, planFilePath, JSON.stringify(planContract, null, 2));

    const planId = crypto.randomUUID();
    const taskId = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db
      .insert(plans)
      .values({
        id: planId,
        projectId: project.id,
        sessionId: session.id,
        briefId: null,
        version: 1,
        status: 'approved',
        filePath: relPlanPath,
        createdAt: now,
        approvedAt: now,
      })
      .run();

    this.db
      .insert(tasks)
      .values({
        id: taskId,
        planId,
        externalId: normalizedTask.id,
        title: normalizedTask.title,
        milestone: normalizedTask.milestone,
        role: normalizedTask.role,
        complexity: normalizedTask.complexity,
        outputKind: normalizedTask.output,
        status: 'approved',
        position: 0,
        goal: normalizedTask.goal,
        filesAllowedJson: JSON.stringify(normalizedTask.files_allowed),
        filesReferenceJson: JSON.stringify(normalizedTask.files_reference),
        acceptanceCriteriaJson: JSON.stringify(normalizedTask.acceptance_criteria),
        verify: normalizedVerify,
        needsSplit: false,
        splitDepth: 0,
        parentTaskId: null,
        profileOverride: input.profileOverride ?? null,
        reviewRounds: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    this.db
      .update(sessions)
      .set({ phase: 'run', updatedAt: now })
      .where(eq(sessions.id, session.id))
      .run();

    this.appendMessage(session.id, 'user', 'text', input.userMessage);
    const msgPayload: QuickPlanMessageContent = {
      verdict: 'ready',
      summary: input.title,
      planId,
      planVersion: 1,
      task: normalizedTask,
      taskId,
    };
    this.appendMessage(session.id, 'lead', 'quick_plan', msgPayload);

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: session.id });

    const plan = this.getPlan(projectId, session.id)!;
    const task = plan.tasks.find((t) => t.id === taskId)!;
    return {
      session: this.getSession(projectId, session.id),
      plan,
      task,
    };
  }

  // ---------------------------------------------------------------------------
  // Full mode (Discuss -> Brief -> Plan) — session-scoped with backward compat
  // ---------------------------------------------------------------------------

  sendDiscussMessage(
    projectId: string,
    input: DiscussMessageInput,
  ): Promise<{ round: DiscussRound; messages: DiscussMessageDTO[]; sessionId?: string }> {
    return this.exclusiveTurn(
      projectId,
      (signal, bindSession) => this.sendDiscussMessageInner(projectId, input, [], signal, bindSession),
      input.sessionId,
    );
  }

  finishDiscussAndWriteBrief(projectId: string, sessionId?: string): Promise<BriefDTO> {
    return this.exclusiveTurn(
      projectId,
      (signal, bindSession) => this.finishDiscussAndWriteBriefInner(projectId, sessionId, signal, bindSession),
      sessionId,
    );
  }

  reviseBrief(
    projectId: string,
    version: number,
    note: string,
    sessionId?: string,
  ): Promise<BriefDTO> {
    return this.exclusiveTurn(
      projectId,
      (signal, bindSession) => this.reviseBriefInner(projectId, version, note, sessionId, signal, bindSession),
      sessionId,
    );
  }

  generatePlan(projectId: string, sessionId?: string): Promise<PlanDTO> {
    return this.exclusiveTurn(
      projectId,
      (signal, bindSession) => this.generatePlanInner(projectId, sessionId, signal, bindSession),
      sessionId,
    );
  }

  private getProjectRow(projectId: string) {
    const row = this.db.select().from(projects).where(eq(projects.id, projectId)).get();
    if (!row) throw new Error(`Project not found: ${projectId}`);
    return row;
  }

  private getOrCreateLeadSession(
    projectId: string,
    explicitSessionId?: string,
    overrideProvider?: ProviderId,
    overrideModel?: string,
  ) {
    const project = this.getProjectRow(projectId);
    const lead = this.leadDefaults(project);
    const provider = overrideProvider ?? lead.provider;
    const model = overrideModel !== undefined ? overrideModel : lead.model;

    const existing = explicitSessionId
      ? this.getSessionRow(projectId, explicitSessionId)
      : this.db
          .select()
          .from(sessions)
          .where(and(eq(sessions.projectId, projectId), isNull(sessions.archivedAt)))
          .orderBy(desc(sessions.updatedAt))
          .get();

    const now = new Date().toISOString();
    if (existing) {
      const nextMode = existing.mode === 'ask' && !explicitSessionId ? 'full' : existing.mode;
      // If user switched provider, clear cliSessionId since session IDs are provider-specific.
      if (
        existing.provider !== provider ||
        (model !== undefined && existing.model !== (model || null)) ||
        nextMode !== existing.mode
      ) {
        const nextCliId = existing.provider === provider ? existing.cliSessionId : null;
        this.db
          .update(sessions)
          .set({
            mode: nextMode,
            provider,
            model: model || null,
            cliSessionId: nextCliId,
            updatedAt: now,
          })
          .where(eq(sessions.id, existing.id))
          .run();
        return this.db.select().from(sessions).where(eq(sessions.id, existing.id)).get()!;
      }
      return existing;
    }

    const id = crypto.randomUUID();
    this.db
      .insert(sessions)
      .values({
        id,
        projectId,
        title: '',
        mode: 'full',
        workState: 'idle',
        phase: 'discuss',
        provider,
        model: model || null,
        cliSessionId: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: id });
    return this.db.select().from(sessions).where(eq(sessions.id, id)).get()!;
  }

  private touchSession(sessionId: string): void {
    this.db
      .update(sessions)
      .set({ updatedAt: new Date().toISOString() })
      .where(eq(sessions.id, sessionId))
      .run();
  }

  private defaultKindForMessage(type: SessionMessageType): MessageKind {
    switch (type) {
      case 'questions':
        return 'question';
      case 'brief':
      case 'plan':
      case 'quick_plan':
        return 'gate';
      case 'report':
        return 'report';
      case 'error':
        return 'status';
      default:
        return 'chat';
    }
  }

  private resolveAuthorProfileName(profileId: string | null | undefined): string | null {
    if (!profileId) return null;
    const row = this.db
      .select({ name: agentProfiles.name })
      .from(agentProfiles)
      .where(eq(agentProfiles.id, profileId))
      .get();
    return row?.name ?? null;
  }

  private appendMessage(
    sessionId: string,
    role: 'user' | 'lead' | 'agent' | 'system',
    type: SessionMessageType,
    content: unknown,
    opts?: { kind?: MessageKind; authorProfileId?: string | null },
  ): DiscussMessageDTO {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const serialized = typeof content === 'string' ? content : JSON.stringify(content);
    const kind = opts?.kind ?? this.defaultKindForMessage(type);
    const authorProfileId =
      opts?.authorProfileId !== undefined
        ? opts.authorProfileId
        : role === 'lead'
          ? this.getLeadProfileId()
          : null;
    this.db
      .insert(messages)
      .values({
        id,
        sessionId,
        role,
        type,
        kind,
        authorProfileId,
        content: serialized,
        createdAt,
      })
      .run();

    return {
      id,
      sessionId,
      role,
      type,
      kind,
      authorProfileId,
      authorProfileName: this.resolveAuthorProfileName(authorProfileId),
      content,
      createdAt,
    };
  }

  postRoomMessage(
    projectId: string,
    sessionId: string,
    opts: {
      role: 'user' | 'lead' | 'agent' | 'system';
      type: SessionMessageType;
      kind?: MessageKind;
      authorProfileId?: string | null;
      content: unknown;
    },
  ): DiscussMessageDTO {
    const msg = this.appendMessage(sessionId, opts.role, opts.type, opts.content, {
      kind: opts.kind,
      authorProfileId: opts.authorProfileId,
    });
    this.touchSession(sessionId);
    this.events?.emitEvent({
      type: 'room.message',
      projectId,
      sessionId,
      messageId: msg.id,
      kind: msg.kind ?? 'chat',
      authorProfileId: msg.authorProfileId ?? null,
    });
    this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId });
    return msg;
  }

  private appendUserMessage(sessionId: string, text: string, images: ChatTurnImage[]): void {
    if (!images.length) {
      this.appendMessage(sessionId, 'user', 'text', text);
      return;
    }
    const attachments = images.map((image) => ({ ...image, id: crypto.randomUUID() }));
    const content: ChatImageMessage = {
      text,
      images: attachments.map(({ id, name }) => ({ id, name })),
    };
    this.db.transaction(() => {
      const message = this.appendMessage(sessionId, 'user', 'images', content);
      this.db.insert(messageImages).values(attachments.map(({ id, mimeType, data }) => ({
        id, messageId: message.id, mimeType, data,
      }))).run();
    });
  }

  getChatImage(id: string): typeof messageImages.$inferSelect | undefined {
    return this.db.select().from(messageImages).where(eq(messageImages.id, id)).get();
  }

  getDiscussState(
    projectId: string,
    explicitSessionId?: string,
  ): {
    session: {
      id: string;
      title: string;
      mode: SessionMode;
      workState: SessionWorkState;
      phase: SessionPhase;
      provider: ProviderId;
      model: string | null;
      cliSessionId: string | null;
    } | null;
    messages: DiscussMessageDTO[];
    currentRound: number;
  } {
    this.getProjectRow(projectId);
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) {
      return { session: null, messages: [], currentRound: 0 };
    }
    const session = this.db.select().from(sessions).where(eq(sessions.id, sid)).get();
    if (!session) {
      return { session: null, messages: [], currentRound: 0 };
    }

    const msgRows = this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, session.id))
      .orderBy(asc(messages.createdAt))
      .all();

    const profileRows = this.db
      .select({ id: agentProfiles.id, name: agentProfiles.name })
      .from(agentProfiles)
      .all();
    const profileNameById = new Map(profileRows.map((p) => [p.id, p.name]));

    let maxRound = 0;
    const formatted: DiscussMessageDTO[] = msgRows.map((row) => {
      let parsedContent: unknown = row.content;
      if (row.type !== 'text' && row.type !== 'error') {
        try {
          parsedContent = JSON.parse(row.content);
          if (row.type === 'questions' && parsedContent && typeof parsedContent === 'object') {
            const r = (parsedContent as { round?: number }).round;
            if (typeof r === 'number' && r > maxRound) maxRound = r;
          }
        } catch {
          parsedContent = row.content;
        }
      }
      const authorProfileId = row.authorProfileId ?? null;
      return {
        id: row.id,
        sessionId: row.sessionId,
        role: row.role as 'user' | 'lead' | 'agent' | 'system',
        type: row.type as SessionMessageType,
        kind: (row.kind as MessageKind) || this.defaultKindForMessage(row.type as SessionMessageType),
        authorProfileId,
        authorProfileName: authorProfileId ? (profileNameById.get(authorProfileId) ?? null) : null,
        content: parsedContent,
        createdAt: row.createdAt,
      };
    });

    return {
      session: {
        id: session.id,
        title: session.title,
        mode: (session.mode as SessionMode) || 'ask',
        workState: (session.workState as SessionWorkState) || 'idle',
        phase: (session.phase as SessionPhase) || 'discuss',
        provider: session.provider as ProviderId,
        model: session.model,
        cliSessionId: session.cliSessionId,
      },
      messages: formatted,
      currentRound: maxRound,
    };
  }

  private async sendDiscussMessageInner(
    projectId: string,
    input: DiscussMessageInput,
    images: ChatTurnImage[] = [],
    signal?: AbortSignal,
    bindSession?: (sessionId: string) => void,
  ): Promise<{ round: DiscussRound; messages: DiscussMessageDTO[]; sessionId: string }> {
    const project = this.getProjectRow(projectId);
    const session = this.getOrCreateLeadSession(
      projectId,
      input.sessionId,
      input.provider,
      input.model,
    );
    bindSession?.(session.id);
    // Ensure session mode is promoted to `full` when running Discuss.
    if (session.mode !== 'full') {
      this.switchSessionMode(projectId, session.id, 'full');
    }

    const state = this.getDiscussState(projectId, session.id);
    const nextRound = state.currentRound + 1;
    const priorMessages = state.messages;

    const userText = this.formatUserDiscussMessage(input);
    this.appendUserMessage(session.id, userText, images);
    if (!session.title?.trim()) {
      this.db
        .update(sessions)
        .set({ title: deriveSessionTitle(input.message), updatedAt: new Date().toISOString() })
        .where(eq(sessions.id, session.id))
        .run();
    } else {
      this.touchSession(session.id);
    }
    this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: session.id });
    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });

    const discussDir = getSessionDiscussDir(project.path, session.id);
    const tmpDir = getSessionTmpDir(project.path, session.id);
    const logsDir = getSessionLogsDir(project.path, session.id);
    ensureProjectDir(project.path, discussDir);
    const roundFilePath = path.join(discussDir, `round-${nextRound}.json`);
    const relRoundPath = path.relative(project.path, roundFilePath).split(path.sep).join('/');

    const projectMdPath = path.join(project.path, 'PROJECT.md');
    const projectContext = fs.existsSync(projectMdPath)
      ? readArtifactFile(project.path, projectMdPath)
      : '';

    const priorContext =
      priorMessages.length > 0
        ? `\nPrevious conversation in this session:\n${this.formatTranscript(priorMessages)}\n`
        : '';

    const prompt = [
      `You are the Lead in DALANG's Discuss phase.`,
      buildLanguageInstruction(this.getLanguage()),
      `Project: ${project.name} (${project.path})`,
      projectContext ? `\nCurrent PROJECT.md:\n${projectContext}\n` : '',
      priorContext,
      `User input:\n${userText || 'See the attached images.'}`,
      ``,
      `Instructions:`,
      `- Ask focused, high-leverage clarification questions (2 to 5 questions) to pin down scope, deliverables, constraints, and edge cases.`,
      `- If the goal is already completely clear, set "ready_for_brief": true and "questions": [].`,
      `- Write your JSON response directly to the file "${relRoundPath}" with round = ${nextRound}.`,
      `- Schema: ${JSON.stringify(z.toJSONSchema(DiscussRoundSchema))}`,
    ]
      .filter(Boolean)
      .join('\n');

    const adapter = this.registry.getAdapter(session.provider as ProviderId);
    const startedAt = new Date().toISOString();
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId,
      sessionId: session.id,
      phase: 'discuss',
      provider: session.provider,
    });

    try {
      const result = await this.runContractWithResumeFallback({
        adapter,
        projectPath: project.path,
        sessionId: session.cliSessionId,
        model: session.model,
        effort: input.effort ?? 'high',
        prompt,
        images,
        targetFilePath: roundFilePath,
        schema: DiscussRoundSchema,
        schemaName: `discuss-round-${nextRound}`,
        logsDir,
        tmpDir,
        signal,
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId,
            sessionId: session.id,
            phase: 'discuss',
            line,
          }),
      });

      this.db
        .update(sessions)
        .set({
          cliSessionId: result.sessionId,
          phase: 'discuss',
          updatedAt: new Date().toISOString(),
        })
        .where(eq(sessions.id, session.id))
        .run();

      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'discuss',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'completed',
        cliSessionId: result.sessionId,
        startedAt,
        logPath: path.relative(project.path, result.logFilePath),
        usage: result.usage,
      });

      this.appendMessage(session.id, 'lead', 'questions', result.data);
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'discuss',
        ok: true,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: session.id });
      this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });

      return {
        round: result.data,
        messages: this.getDiscussState(projectId, session.id).messages,
        sessionId: session.id,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMeta = err as { usage?: TurnTokenUsage; logFilePath?: string };
      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'discuss',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'failed',
        cliSessionId: session.cliSessionId,
        startedAt,
        failureReason: msg,
        logPath: errMeta?.logFilePath ? path.relative(project.path, errMeta.logFilePath) : null,
        usage: errMeta?.usage,
      });
      this.appendMessage(session.id, 'system', 'error', msg);
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'discuss',
        ok: false,
        error: msg,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: session.id });
      throw err;
    }
  }

  private async finishDiscussAndWriteBriefInner(
    projectId: string,
    explicitSessionId?: string,
    signal?: AbortSignal,
    bindSession?: (sessionId: string) => void,
  ): Promise<BriefDTO> {
    const project = this.getProjectRow(projectId);
    const session = this.getOrCreateLeadSession(projectId, explicitSessionId);
    bindSession?.(session.id);
    if (session.mode !== 'full') {
      this.switchSessionMode(projectId, session.id, 'full');
    }

    const existingBriefs = this.listBriefs(projectId, session.id);
    const nextVersion = existingBriefs.length > 0 ? existingBriefs[0].version + 1 : 1;

    const sessionDir = getSessionDir(project.path, session.id);
    const tmpDir = getSessionTmpDir(project.path, session.id);
    const logsDir = getSessionLogsDir(project.path, session.id);
    ensureProjectDir(project.path, sessionDir);
    const briefFilePath = path.join(sessionDir, `brief.v${nextVersion}.json`);
    const relBriefPath = path.relative(project.path, briefFilePath).split(path.sep).join('/');

    const discussHistory = this.getDiscussState(projectId, session.id).messages;
    const transcriptSummary = this.formatTranscript(discussHistory);

    const prompt = [
      `The user has ended the Discuss Q&A ("enough, write the brief").`,
      buildLanguageInstruction(this.getLanguage()),
      `Synthesize everything discussed so far into a concrete, testable Project Brief.`,
      transcriptSummary ? `\nDiscussion transcript:\n${transcriptSummary}\n` : '',
      `Write the brief JSON directly to "${relBriefPath}" with version = ${nextVersion}.`,
      `Schema: ${JSON.stringify(z.toJSONSchema(BriefContentSchema))}`,
    ].join('\n');

    const adapter = this.registry.getAdapter(session.provider as ProviderId);
    const startedAt = new Date().toISOString();
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId,
      sessionId: session.id,
      phase: 'agree',
      provider: session.provider,
    });

    try {
      const result = await this.runContractWithResumeFallback({
        adapter,
        projectPath: project.path,
        sessionId: session.cliSessionId,
        model: session.model,
        effort: 'high',
        prompt,
        targetFilePath: briefFilePath,
        schema: BriefContentSchema,
        schemaName: `brief-v${nextVersion}`,
        logsDir,
        tmpDir,
        signal,
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId,
            sessionId: session.id,
            phase: 'agree',
            line,
          }),
      });

      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'agree',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'completed',
        cliSessionId: result.sessionId,
        startedAt,
        logPath: path.relative(project.path, result.logFilePath),
        usage: result.usage,
      });

      const normalized: BriefContent = { ...result.data, version: nextVersion };
      writeArtifactFile(project.path, briefFilePath, JSON.stringify(normalized, null, 2));

      const nextTitle = session.title?.trim() ? session.title : deriveSessionTitle(normalized.title, project.name);
      this.db
        .update(sessions)
        .set({
          cliSessionId: result.sessionId,
          phase: 'agree',
          title: nextTitle,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(sessions.id, session.id))
        .run();

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      this.db
        .insert(briefs)
        .values({
          id,
          projectId,
          sessionId: session.id,
          version: nextVersion,
          status: 'draft',
          filePath: relBriefPath,
          createdAt: now,
          approvedAt: null,
        })
        .run();

      this.appendMessage(session.id, 'lead', 'brief', {
        version: nextVersion,
        title: normalized.title,
      });

      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'agree',
        ok: true,
      });
      this.events?.emitEvent({
        type: 'brief.updated',
        projectId,
        sessionId: session.id,
        version: nextVersion,
      });
      this.events?.emitEvent({ type: 'discuss.updated', projectId, sessionId: session.id });
      this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });

      return this.getBriefByVersion(projectId, nextVersion, session.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMeta = err as { usage?: TurnTokenUsage; logFilePath?: string };
      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'agree',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'failed',
        cliSessionId: session.cliSessionId,
        startedAt,
        failureReason: msg,
        logPath: errMeta?.logFilePath ? path.relative(project.path, errMeta.logFilePath) : null,
        usage: errMeta?.usage,
      });
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'agree',
        ok: false,
        error: msg,
      });
      throw err;
    }
  }

  listBriefs(projectId: string, explicitSessionId?: string): BriefDTO[] {
    const project = this.getProjectRow(projectId);
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) return [];

    const rows = this.db
      .select()
      .from(briefs)
      .where(and(eq(briefs.projectId, projectId), eq(briefs.sessionId, sid)))
      .orderBy(desc(briefs.version))
      .all();

    return rows.map((row) => this.readBriefRow(project.path, row));
  }

  getBriefByVersion(projectId: string, version: number, explicitSessionId?: string): BriefDTO {
    const project = this.getProjectRow(projectId);
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) throw new Error(`Brief v${version} not found`);

    const row = this.db
      .select()
      .from(briefs)
      .where(
        and(
          eq(briefs.projectId, projectId),
          eq(briefs.sessionId, sid),
          eq(briefs.version, version),
        ),
      )
      .get();
    if (!row) throw new Error(`Brief v${version} not found`);
    return this.readBriefRow(project.path, row);
  }

  updateBrief(
    projectId: string,
    version: number,
    rawContent: unknown,
    explicitSessionId?: string,
  ): BriefDTO {
    const project = this.getProjectRow(projectId);
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) throw new Error(`Brief v${version} not found`);

    const row = this.db
      .select()
      .from(briefs)
      .where(
        and(
          eq(briefs.projectId, projectId),
          eq(briefs.sessionId, sid),
          eq(briefs.version, version),
        ),
      )
      .get();
    if (!row) throw new Error(`Brief v${version} not found`);
    if (row.status === 'approved') {
      throw new Error(`Brief v${version} is approved and locked. Create a revision instead.`);
    }

    const parsed = BriefContentSchema.parse(rawContent);
    const content: BriefContent = { ...parsed, version };
    const absPath = path.join(project.path, row.filePath);
    writeArtifactFile(project.path, absPath, JSON.stringify(content, null, 2));

    this.events?.emitEvent({ type: 'brief.updated', projectId, sessionId: sid, version });
    return this.readBriefRow(project.path, row);
  }

  private async reviseBriefInner(
    projectId: string,
    version: number,
    note: string,
    explicitSessionId?: string,
    signal?: AbortSignal,
    bindSession?: (sessionId: string) => void,
  ): Promise<BriefDTO> {
    const project = this.getProjectRow(projectId);
    const session = this.getOrCreateLeadSession(projectId, explicitSessionId);
    bindSession?.(session.id);
    const prevBrief = this.getBriefByVersion(projectId, version, session.id);
    const existingBriefs = this.listBriefs(projectId, session.id);
    const nextVersion = existingBriefs[0].version + 1;

    const sessionDir = getSessionDir(project.path, session.id);
    const tmpDir = getSessionTmpDir(project.path, session.id);
    const logsDir = getSessionLogsDir(project.path, session.id);
    ensureProjectDir(project.path, sessionDir);
    const briefFilePath = path.join(sessionDir, `brief.v${nextVersion}.json`);
    const relBriefPath = path.relative(project.path, briefFilePath).split(path.sep).join('/');

    const prompt = [
      `Revise the project brief based on the user's feedback note.`,
      buildLanguageInstruction(this.getLanguage()),
      `Previous brief (v${version}):\n${JSON.stringify(prevBrief.content, null, 2)}`,
      `User revision note:\n${note}`,
      ``,
      `Write the updated brief JSON directly to "${relBriefPath}" with version = ${nextVersion}.`,
      `Schema: ${JSON.stringify(z.toJSONSchema(BriefContentSchema))}`,
    ].join('\n');

    const adapter = this.registry.getAdapter(session.provider as ProviderId);
    const startedAt = new Date().toISOString();
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId,
      sessionId: session.id,
      phase: 'agree',
      provider: session.provider,
    });

    try {
      const result = await this.runContractWithResumeFallback({
        adapter,
        projectPath: project.path,
        sessionId: session.cliSessionId,
        model: session.model,
        effort: 'high',
        prompt,
        targetFilePath: briefFilePath,
        schema: BriefContentSchema,
        schemaName: `brief-v${nextVersion}`,
        logsDir,
        tmpDir,
        signal,
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId,
            sessionId: session.id,
            phase: 'agree',
            line,
          }),
      });

      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'agree',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'completed',
        cliSessionId: result.sessionId,
        startedAt,
        logPath: path.relative(project.path, result.logFilePath),
        usage: result.usage,
      });

      const normalized: BriefContent = { ...result.data, version: nextVersion };
      writeArtifactFile(project.path, briefFilePath, JSON.stringify(normalized, null, 2));

      this.db
        .update(sessions)
        .set({ cliSessionId: result.sessionId, updatedAt: new Date().toISOString() })
        .where(eq(sessions.id, session.id))
        .run();

      this.db
        .insert(briefs)
        .values({
          id: crypto.randomUUID(),
          projectId,
          sessionId: session.id,
          version: nextVersion,
          status: 'draft',
          filePath: relBriefPath,
          createdAt: new Date().toISOString(),
          approvedAt: null,
        })
        .run();

      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'agree',
        ok: true,
      });
      this.events?.emitEvent({
        type: 'brief.updated',
        projectId,
        sessionId: session.id,
        version: nextVersion,
      });
      this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });
      return this.getBriefByVersion(projectId, nextVersion, session.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMeta = err as { usage?: TurnTokenUsage; logFilePath?: string };
      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'agree',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'failed',
        cliSessionId: session.cliSessionId,
        startedAt,
        failureReason: msg,
        logPath: errMeta?.logFilePath ? path.relative(project.path, errMeta.logFilePath) : null,
        usage: errMeta?.usage,
      });
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'agree',
        ok: false,
        error: msg,
      });
      throw err;
    }
  }

  approveBrief(projectId: string, version: number, explicitSessionId?: string): BriefDTO {
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) throw new Error(`Brief v${version} not found`);

    const row = this.db
      .select()
      .from(briefs)
      .where(
        and(
          eq(briefs.projectId, projectId),
          eq(briefs.sessionId, sid),
          eq(briefs.version, version),
        ),
      )
      .get();
    if (!row) throw new Error(`Brief v${version} not found`);

    const now = new Date().toISOString();
    this.db
      .update(briefs)
      .set({ status: 'approved', approvedAt: row.approvedAt ?? now })
      .where(eq(briefs.id, row.id))
      .run();

    this.db
      .update(sessions)
      .set({ phase: 'agree', updatedAt: now })
      .where(eq(sessions.id, sid))
      .run();

    this.events?.emitEvent({ type: 'brief.updated', projectId, sessionId: sid, version });
    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sid });
    return this.getBriefByVersion(projectId, version, sid);
  }

  private async generatePlanInner(
    projectId: string,
    explicitSessionId?: string,
    signal?: AbortSignal,
    bindSession?: (sessionId: string) => void,
  ): Promise<PlanDTO> {
    const project = this.getProjectRow(projectId);
    const session = this.getOrCreateLeadSession(projectId, explicitSessionId);
    bindSession?.(session.id);
    const approvedBrief = this.db
      .select()
      .from(briefs)
      .where(
        and(
          eq(briefs.projectId, projectId),
          eq(briefs.sessionId, session.id),
          eq(briefs.status, 'approved'),
        ),
      )
      .orderBy(desc(briefs.version))
      .get();

    if (!approvedBrief) {
      throw new Error('Approve a brief first before generating a plan.');
    }

    const briefDto = this.readBriefRow(project.path, approvedBrief);
    const sessionDir = getSessionDir(project.path, session.id);
    const tmpDir = getSessionTmpDir(project.path, session.id);
    const logsDir = getSessionLogsDir(project.path, session.id);
    ensureProjectDir(project.path, sessionDir);
    ensureProjectDir(project.path, tmpDir);
    const planFilePath = path.join(sessionDir, 'plan.json');
    const relPlanPath = path.relative(project.path, planFilePath).split(path.sep).join('/');

    const existingPlans = this.db
      .select()
      .from(plans)
      .where(and(eq(plans.projectId, projectId), eq(plans.sessionId, session.id)))
      .orderBy(desc(plans.version))
      .all();
    // Only block regeneration if the latest approved plan was generated for this same brief version
    // and still has unfinished work (allows starting a new Full cycle after a finished one).
    if (
      existingPlans[0]?.status === 'approved' &&
      existingPlans[0]?.briefId === approvedBrief.id
    ) {
      throw new Error(
        `Plan v${existingPlans[0].version} is approved and locked. It cannot be regenerated.`,
      );
    }
    const nextPlanVersion = existingPlans.length > 0 ? existingPlans[0].version + 1 : 1;

    // The agent drafts into tmp so a failed run never clobbers the current plan.json.
    const draftFilePath = path.join(tmpDir, `plan-v${nextPlanVersion}.json`);
    const relDraftPath = path.relative(project.path, draftFilePath).split(path.sep).join('/');

    const prompt = [
      `Break the approved project brief into concrete milestones and small, verifiable tasks.`,
      buildLanguageInstruction(this.getLanguage()),
      `Approved Brief (v${briefDto.version}):\n${JSON.stringify(briefDto.content, null, 2)}`,
      ``,
      `Task design rules:`,
      `- Each task needs an id like "T-001", "T-002", a milestone id ("M1", "M2"...), role ("engineer" or "qa"), complexity ("low", "medium", "high"), output ("files" or "answer", default "files"), depends_on (array of task ids), goal, files_allowed (required for files tasks, [] for answer tasks), files_reference, acceptance_criteria, verify (exact test/check command whenever a command can verify the work, or omit/null when none applies), and needs_split (boolean).`,
      `- Set output to "answer" when the task only needs to return a standalone answer or report without changing project files.`,
      `- Set needs_split: true if a task is still too large for one focused run.`,
      `- setup_command (optional): when a fresh checkout needs commands before verify can run (dependencies, generated files), give one shell command taken from the repository's docs, CI, or manifests, for any language; omit it otherwise. The user approves it before it ever runs.`,
      `- When verify is set, it runs inside the task worktree. Use paths relative to the project root; never cd into or reference the project's absolute path.`,
      `- Write the plan JSON directly to "${relDraftPath}" with version = ${nextPlanVersion} and brief_version = ${briefDto.version}.`,
      `- Add a task id to depends_on ONLY when this task truly needs that task's output or files; avoid unnecessary serialization so independent tasks can run in parallel.`,
      `- Task ids must be unique, every milestone must exist in "milestones", and every depends_on id must be another task in the plan with no cycles.`,
      `- Schema: ${JSON.stringify(z.toJSONSchema(PlanContractSchema))}`,
    ].join('\n');

    const adapter = this.registry.getAdapter(session.provider as ProviderId);
    const startedAt = new Date().toISOString();
    let totalUsage: TurnTokenUsage | undefined;
    let lastLogFilePath: string | null = null;
    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId,
      sessionId: session.id,
      phase: 'list',
      provider: session.provider,
    });

    try {
      const result = await this.runContractWithResumeFallback({
        adapter,
        projectPath: project.path,
        sessionId: session.cliSessionId,
        model: session.model,
        effort: 'high',
        prompt,
        targetFilePath: draftFilePath,
        schema: PlanContractSchema,
        schemaName: `plan-v${nextPlanVersion}`,
        logsDir,
        tmpDir,
        signal,
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId,
            sessionId: session.id,
            phase: 'list',
            line,
          }),
      });
      totalUsage = mergeTokenUsage(totalUsage, result.usage);
      lastLogFilePath = result.logFilePath;

      let currentSessionId = result.sessionId;
      const expandedTasks = await this.expandNeedsSplitTasks({
        adapter,
        projectPath: project.path,
        dalangSessionId: session.id,
        sessionId: currentSessionId,
        model: session.model,
        tasksList: result.data.tasks,
        signal,
        onSessionId: (sid) => {
          currentSessionId = sid;
        },
        onUsage: (u) => {
          totalUsage = mergeTokenUsage(totalUsage, u);
        },
        onLogLine: (line) =>
          this.events?.emitEvent({
            type: 'lead.log',
            projectId,
            sessionId: session.id,
            phase: 'list',
            line,
          }),
      });

      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'list',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'completed',
        cliSessionId: currentSessionId,
        startedAt,
        logPath: lastLogFilePath ? path.relative(project.path, lastLogFilePath) : null,
        usage: totalUsage,
      });

      const expandedIds = new Set(expandedTasks.map((t) => t.task.id));
      const finalCandidate: PlanContract = {
        version: nextPlanVersion,
        brief_version: briefDto.version,
        milestones: result.data.milestones,
        tasks: expandedTasks.map(({ task }) => ({
          ...task,
          depends_on: task.depends_on.filter((d) => d !== task.id && expandedIds.has(d)),
        })),
      };
      const finalContract = PlanContractSchema.parse(finalCandidate);
      writeArtifactFile(project.path, planFilePath, JSON.stringify(finalContract, null, 2));

      this.db
        .update(sessions)
        .set({
          cliSessionId: currentSessionId,
          phase: 'list',
          updatedAt: new Date().toISOString(),
        })
        .where(eq(sessions.id, session.id))
        .run();

      const planId = crypto.randomUUID();
      const now = new Date().toISOString();
      this.db
        .insert(plans)
        .values({
          id: planId,
          projectId,
          sessionId: session.id,
          briefId: approvedBrief.id,
          version: nextPlanVersion,
          status: 'draft',
          filePath: relPlanPath,
          createdAt: now,
          approvedAt: null,
        })
        .run();

      this.persistPlanTasks(
        planId,
        expandedTasks.map((item, i) => ({ ...item, task: finalContract.tasks[i] })),
      );
      this.syncPlanJsonFile(projectId, planId, session.id);

      this.postRoomMessage(projectId, session.id, {
        role: 'lead',
        type: 'plan',
        kind: 'gate',
        authorProfileId: this.getLeadProfileId(),
        content: {
          version: nextPlanVersion,
          milestoneCount: finalContract.milestones.length,
          taskCount: finalContract.tasks.length,
          tasks: finalContract.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            role: t.role,
            complexity: t.complexity,
            output: t.output,
          })),
        },
      });

      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'list',
        ok: true,
      });
      this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: session.id });
      this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: session.id });

      return this.getPlan(projectId, session.id)!;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errMeta = err as { usage?: TurnTokenUsage; logFilePath?: string };
      totalUsage = mergeTokenUsage(totalUsage, errMeta?.usage);
      const errLogPath = errMeta?.logFilePath ?? lastLogFilePath;
      this.recordLeadTurn({
        projectId,
        sessionId: session.id,
        phase: 'list',
        provider: session.provider as ProviderId,
        model: session.model,
        status: 'failed',
        cliSessionId: session.cliSessionId,
        startedAt,
        failureReason: msg,
        logPath: errLogPath ? path.relative(project.path, errLogPath) : null,
        usage: totalUsage,
      });
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'list',
        ok: false,
        error: msg,
      });
      throw err;
    }
  }

  private async runContractWithResumeFallback<T>(
    opts: Parameters<typeof runContractTurn<T>>[0],
  ) {
    try {
      return await runContractTurn(opts);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      // Only fall back to a fresh CLI session if the CLI process failed to resume (not on Zod schema errors).
      const msg = err instanceof Error ? err.message : String(err);
      const isValidationError =
        /Agent output failed validation/i.test(msg) &&
        !/session|resume|conversation|thread/i.test(msg);
      if (opts.sessionId && !isValidationError) {
        const firstUsage = (err as { usage?: TurnTokenUsage })?.usage;
        try {
          const fallbackRes = await runContractTurn({ ...opts, sessionId: null });
          const combined = mergeTokenUsage(firstUsage, fallbackRes.usage);
          return {
            ...fallbackRes,
            ...(combined ? { usage: combined } : {}),
          };
        } catch (fallbackErr) {
          if (fallbackErr && typeof fallbackErr === 'object') {
            const fbUsage = (fallbackErr as { usage?: TurnTokenUsage }).usage;
            Object.assign(fallbackErr, { usage: mergeTokenUsage(firstUsage, fbUsage) });
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  }

  private async expandNeedsSplitTasks(opts: {
    adapter: ReturnType<ProviderRegistry['getAdapter']>;
    projectPath: string;
    dalangSessionId: string;
    sessionId: string | null;
    model: string | null;
    tasksList: PlanTaskContract[];
    signal?: AbortSignal;
    onSessionId: (sid: string | null) => void;
    onUsage?: (usage: TurnTokenUsage | undefined) => void;
    onLogLine?: (line: string) => void;
  }): Promise<Array<{ task: PlanTaskContract; splitDepth: number; parentExternalId: string | null }>> {
    let working: Array<{ task: PlanTaskContract; splitDepth: number; parentExternalId: string | null }> =
      opts.tasksList.map((t) => ({ task: t, splitDepth: 0, parentExternalId: null }));

    let sessionId = opts.sessionId;
    const usedIds = new Set(working.map((w) => w.task.id));
    let nextNumericId = this.findMaxTaskNumber(usedIds) + 1;
    const tmpDir = getSessionTmpDir(opts.projectPath, opts.dalangSessionId);
    const logsDir = getSessionLogsDir(opts.projectPath, opts.dalangSessionId);

    for (let depth = 0; depth < MAX_SPLIT_DEPTH; depth++) {
      const toSplit = working.filter((item) => item.task.needs_split && item.splitDepth === depth);
      if (toSplit.length === 0) break;

      for (const item of toSplit) {
        const splitTargetFile = path.join(tmpDir, `split-${item.task.id}-d${depth + 1}.json`);
        const relSplitFile = path.relative(opts.projectPath, splitTargetFile).split(path.sep).join('/');

        const prompt = [
          `Task "${item.task.id}" (${item.task.title}) has needs_split: true.`,
          buildLanguageInstruction(this.getLanguage()),
          `Split this task into 2 to 4 smaller, concrete subtasks (depth ${depth + 1} of ${MAX_SPLIT_DEPTH}).`,
          depth + 1 >= MAX_SPLIT_DEPTH
            ? `This is the maximum split depth (${MAX_SPLIT_DEPTH}), so every subtask MUST set "needs_split": false.`
            : `Only set "needs_split": true if a subtask is still genuinely too large.`,
          `Original task:\n${JSON.stringify(item.task, null, 2)}`,
          `Write the result JSON directly to "${relSplitFile}".`,
          `Schema: ${JSON.stringify(z.toJSONSchema(TaskSplitOutputSchema))}`,
        ].join('\n');

        const splitRes = await runContractTurn({
          adapter: opts.adapter,
          projectPath: opts.projectPath,
          sessionId,
          model: opts.model,
          effort: 'high',
          prompt,
          targetFilePath: splitTargetFile,
          schema: TaskSplitOutputSchema,
          schemaName: `split-${item.task.id}-d${depth + 1}`,
          logsDir,
          tmpDir,
          signal: opts.signal,
          onLogLine: opts.onLogLine,
        });

        sessionId = splitRes.sessionId;
        opts.onSessionId(sessionId);
        opts.onUsage?.(splitRes.usage);

        const replacementIds: string[] = [];
        const newSubtasks = splitRes.data.subtasks.map((sub, idx) => {
          let subId = sub.id;
          if (!subId || usedIds.has(subId)) {
            subId = `T-${String(nextNumericId++).padStart(3, '0')}`;
          }
          usedIds.add(subId);
          replacementIds.push(subId);

          const inheritedDeps =
            idx === 0 && sub.depends_on.length === 0 ? item.task.depends_on : sub.depends_on;
          const forceNoSplit = depth + 1 >= MAX_SPLIT_DEPTH ? false : sub.needs_split;

          return {
            task: {
              ...sub,
              id: subId,
              milestone: sub.milestone || item.task.milestone,
              depends_on: inheritedDeps,
              needs_split: forceNoSplit,
            },
            splitDepth: depth + 1,
            parentExternalId: item.task.id,
          };
        });

        const nextWorking: typeof working = [];
        for (const w of working) {
          if (w.task.id === item.task.id) {
            nextWorking.push(...newSubtasks);
          } else {
            const remappedDeps = w.task.depends_on.flatMap((d) =>
              d === item.task.id ? replacementIds : [d],
            );
            nextWorking.push({
              ...w,
              task: { ...w.task, depends_on: [...new Set(remappedDeps)] },
            });
          }
        }
        working = nextWorking;
      }
    }

    return working.map((w) =>
      w.splitDepth >= MAX_SPLIT_DEPTH && w.task.needs_split
        ? { ...w, task: { ...w.task, needs_split: false } }
        : w,
    );
  }

  private findMaxTaskNumber(ids: Set<string>): number {
    let max = 0;
    for (const id of ids) {
      const m = id.match(/(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
  }

  private persistPlanTasks(
    planId: string,
    items: Array<{ task: PlanTaskContract; splitDepth: number; parentExternalId: string | null }>,
  ): void {
    const now = new Date().toISOString();
    const externalToUuid = new Map<string, string>();

    const prepared = items.map((item, idx) => {
      const uuid = crypto.randomUUID();
      externalToUuid.set(item.task.id, uuid);
      return {
        uuid,
        item,
        position: idx,
      };
    });

    // A plan may name the executor profile of a task; it is stored as the task's profile override.
    const profileRows = items.some((item) => item.task.profile) ? this.profiles.listProfiles() : [];
    const profileIdFor = (task: PlanTaskContract): string | null => {
      if (!task.profile) return null;
      const match = findProfileByRef(profileRows, task.profile);
      if (!match) {
        throw new Error(
          `Task ${task.id} names an unknown executor profile "${task.profile}". Use one of: ${profileRows.map((p) => p.name).join(', ')}.`,
        );
      }
      return match.id;
    };

    for (const entry of prepared) {
      const { task, splitDepth, parentExternalId } = entry.item;
      const status: TaskStatus = task.needs_split ? 'needs_split' : 'ready';
      this.db
        .insert(tasks)
        .values({
          id: entry.uuid,
          planId,
          externalId: task.id,
          title: task.title,
          milestone: task.milestone,
          role: task.role,
          complexity: task.complexity,
          outputKind: task.output ?? 'files',
          status,
          position: entry.position,
          goal: task.goal,
          filesAllowedJson: JSON.stringify(task.output === 'answer' ? [] : task.files_allowed),
          filesReferenceJson: JSON.stringify(task.files_reference),
          acceptanceCriteriaJson: JSON.stringify(task.acceptance_criteria),
          verify: task.verify?.trim() || null,
          needsSplit: task.needs_split,
          splitDepth,
          parentTaskId: parentExternalId,
          profileOverride: profileIdFor(task),
          reviewRounds: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    for (const entry of prepared) {
      for (const depExt of entry.item.task.depends_on) {
        const depUuid = externalToUuid.get(depExt);
        if (depUuid && depUuid !== entry.uuid) {
          this.db
            .insert(taskDependencies)
            .values({ taskId: entry.uuid, dependsOnId: depUuid })
            .onConflictDoNothing()
            .run();
        }
      }
    }
  }

  getPlan(projectId: string, explicitSessionId?: string): PlanDTO | null {
    const project = this.getProjectRow(projectId);
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    if (!sid) return null;

    const planRow = this.db
      .select()
      .from(plans)
      .where(and(eq(plans.projectId, projectId), eq(plans.sessionId, sid)))
      .orderBy(desc(plans.version))
      .get();
    if (!planRow) return null;

    let milestones: PlanMilestone[] = [];
    const absPath = path.join(project.path, planRow.filePath);
    if (fs.existsSync(absPath)) {
      try {
        const parsed = JSON.parse(readArtifactFile(project.path, absPath)) as {
          milestones?: PlanMilestone[];
        };
        milestones = parsed.milestones ?? [];
      } catch {
        milestones = [];
      }
    }

    const taskRows = this.db
      .select()
      .from(tasks)
      .where(eq(tasks.planId, planRow.id))
      .orderBy(asc(tasks.position), asc(tasks.externalId))
      .all();

    const uuidToExternal = new Map(taskRows.map((t) => [t.id, t.externalId]));
    const planDeps =
      taskRows.length === 0
        ? []
        : this.db
            .select()
            .from(taskDependencies)
            .where(inArray(taskDependencies.taskId, taskRows.map((t) => t.id)))
            .all();
    const depsByTaskId = new Map<string, string[]>();
    for (const dep of planDeps) {
      const depExt = uuidToExternal.get(dep.dependsOnId);
      if (!depExt) continue;
      const list = depsByTaskId.get(dep.taskId) ?? [];
      list.push(depExt);
      depsByTaskId.set(dep.taskId, list);
    }

    if (milestones.length === 0 && taskRows.length > 0) {
      const seen = new Set<string>();
      for (const t of taskRows) {
        if (!seen.has(t.milestone)) {
          seen.add(t.milestone);
          milestones.push({ id: t.milestone, title: t.milestone, description: '' });
        }
      }
    }

    const handoffsByTask = getLatestTaskHandoffsMap(
      this.db,
      taskRows.map((r) => r.id),
    );

    const taskDtos: TaskDTO[] = taskRows.map((row) => ({
      id: row.id,
      planId: row.planId,
      externalId: row.externalId,
      title: row.title,
      milestone: row.milestone,
      role: row.role as PlanTaskRole,
      complexity: row.complexity as TaskComplexity,
      output: ((row.outputKind as TaskOutputKind) || 'files'),
      status: row.status as TaskStatus,
      position: row.position,
      goal: row.goal,
      filesAllowed: JSON.parse(row.filesAllowedJson) as string[],
      filesReference: JSON.parse(row.filesReferenceJson) as string[],
      acceptanceCriteria: JSON.parse(row.acceptanceCriteriaJson) as string[],
      verify: row.verify ?? null,
      needsSplit: Boolean(row.needsSplit),
      splitDepth: row.splitDepth,
      parentTaskId: row.parentTaskId,
      delegatedByRunId: row.delegatedByRunId ?? null,
      delegationDepth: row.delegationDepth ?? 0,
      mergeTargetBranch: row.mergeTargetBranch ?? null,
      profileOverride: row.profileOverride,
      reviewRounds: row.reviewRounds,
      branchName: row.branchName ?? null,
      mergeCommitSha: row.mergeCommitSha ?? null,
      rejectionNote: row.rejectionNote ?? null,
      prUrl: row.prUrl ?? null,
      pushedAt: row.pushedAt ?? null,
      dependsOn: depsByTaskId.get(row.id) ?? [],
      latestHandoff: handoffsByTask.get(row.id) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));

    return {
      id: planRow.id,
      projectId: planRow.projectId,
      sessionId: planRow.sessionId ?? sid,
      briefId: planRow.briefId ?? null,
      version: planRow.version,
      status: planRow.status as 'draft' | 'approved',
      filePath: planRow.filePath,
      milestones,
      tasks: taskDtos,
      createdAt: planRow.createdAt,
      approvedAt: planRow.approvedAt,
    };
  }

  createTask(projectId: string, input: CreateTaskInput, explicitSessionId?: string): TaskDTO {
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    const plan = sid ? this.getPlan(projectId, sid) : null;
    if (!plan || !sid) {
      throw new Error('No plan exists yet. Generate a plan from an approved brief first.');
    }
    if (plan.status === 'approved') throw new Error('Plan is approved and locked.');

    this.assertMilestone(plan, input.milestone);

    const existingNums = new Set(plan.tasks.map((t) => t.externalId));
    const nextNum = this.findMaxTaskNumber(existingNums) + 1;
    const externalId = `T-${String(nextNum).padStart(3, '0')}`;

    const uuid = crypto.randomUUID();
    const now = new Date().toISOString();
    const position = plan.tasks.length;

    this.db
      .insert(tasks)
      .values({
        id: uuid,
        planId: plan.id,
        externalId,
        title: input.title,
        milestone: input.milestone,
        role: input.role,
        complexity: input.complexity,
        outputKind: input.output ?? 'files',
        status: this.statusFor(input.needsSplit, input.status),
        position,
        goal: input.goal,
        filesAllowedJson: JSON.stringify(input.output === 'answer' ? [] : input.filesAllowed),
        filesReferenceJson: JSON.stringify(input.filesReference),
        acceptanceCriteriaJson: JSON.stringify(input.acceptanceCriteria),
        verify: input.verify?.trim() || null,
        needsSplit: input.needsSplit,
        splitDepth: 0,
        parentTaskId: null,
        profileOverride: input.profileOverride ?? null,
        reviewRounds: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    this.replaceTaskDependencies(plan.id, uuid, externalId, input.dependsOn);
    this.syncPlanJsonFile(projectId, plan.id, sid);
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: sid });

    return this.getPlan(projectId, sid)!.tasks.find((t) => t.id === uuid)!;
  }

  updateTask(
    projectId: string,
    taskId: string,
    input: UpdateTaskInput,
    explicitSessionId?: string,
  ): TaskDTO {
    const sid = this.resolveSessionIdForTask(projectId, taskId, explicitSessionId);
    const plan = sid ? this.getPlan(projectId, sid) : null;
    if (!plan || !sid) throw new Error('Plan not found');
    if (plan.status === 'approved') throw new Error('Plan is approved and locked.');

    const target = plan.tasks.find((t) => t.id === taskId || t.externalId === taskId);
    if (!target) throw new Error(`Task not found: ${taskId}`);

    if (input.milestone !== undefined) this.assertMilestone(plan, input.milestone);

    if (input.dependsOn !== undefined) {
      this.replaceTaskDependencies(plan.id, target.id, target.externalId, input.dependsOn);
    }

    const nextNeedsSplit = input.needsSplit ?? target.needsSplit;
    const nextStatus =
      input.needsSplit !== undefined || input.status !== undefined
        ? this.statusFor(nextNeedsSplit, input.status ?? (target.status as EditableTaskStatus))
        : undefined;

    const now = new Date().toISOString();
    this.db
      .update(tasks)
      .set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.complexity !== undefined ? { complexity: input.complexity } : {}),
        ...(input.output !== undefined ? { outputKind: input.output } : {}),
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(input.goal !== undefined ? { goal: input.goal } : {}),
        ...(input.filesAllowed !== undefined
          ? { filesAllowedJson: JSON.stringify(input.filesAllowed) }
          : {}),
        ...(input.filesReference !== undefined
          ? { filesReferenceJson: JSON.stringify(input.filesReference) }
          : {}),
        ...(input.acceptanceCriteria !== undefined
          ? { acceptanceCriteriaJson: JSON.stringify(input.acceptanceCriteria) }
          : {}),
        ...(input.verify !== undefined ? { verify: input.verify?.trim() || null } : {}),
        ...(input.needsSplit !== undefined ? { needsSplit: input.needsSplit } : {}),
        ...(input.profileOverride !== undefined ? { profileOverride: input.profileOverride } : {}),
        updatedAt: now,
      })
      .where(eq(tasks.id, target.id))
      .run();

    this.syncPlanJsonFile(projectId, plan.id, sid);
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: sid });

    return this.getPlan(projectId, sid)!.tasks.find((t) => t.id === target.id)!;
  }

  deleteTask(projectId: string, taskId: string, explicitSessionId?: string): void {
    const sid = this.resolveSessionIdForTask(projectId, taskId, explicitSessionId);
    const plan = sid ? this.getPlan(projectId, sid) : null;
    if (!plan || !sid) throw new Error('Plan not found');
    if (plan.status === 'approved') throw new Error('Plan is approved and locked.');

    const target = plan.tasks.find((t) => t.id === taskId || t.externalId === taskId);
    if (!target) throw new Error(`Task not found: ${taskId}`);

    this.db.delete(tasks).where(eq(tasks.id, target.id)).run();
    this.syncPlanJsonFile(projectId, plan.id, sid);
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: sid });
  }

  reorderTasks(
    projectId: string,
    input: ReorderTasksInput,
    explicitSessionId?: string,
  ): PlanDTO {
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    const plan = sid ? this.getPlan(projectId, sid) : null;
    if (!plan || !sid) throw new Error('Plan not found');
    if (plan.status === 'approved') throw new Error('Plan is approved and locked.');

    const now = new Date().toISOString();
    for (const upd of input.updates) {
      this.db
        .update(tasks)
        .set({
          position: upd.position,
          ...(upd.status
            ? { status: upd.status, needsSplit: upd.status === 'needs_split' }
            : {}),
          updatedAt: now,
        })
        .where(and(eq(tasks.id, upd.id), eq(tasks.planId, plan.id)))
        .run();
    }

    this.syncPlanJsonFile(projectId, plan.id, sid);
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: sid });
    return this.getPlan(projectId, sid)!;
  }

  approvePlan(projectId: string, explicitSessionId?: string): PlanDTO {
    const sid = this.resolveSessionIdForRead(projectId, explicitSessionId);
    const plan = sid ? this.getPlan(projectId, sid) : null;
    if (!plan || !sid) throw new Error('Plan not found');
    if (plan.status === 'approved') return plan;

    const unsplit = plan.tasks.filter((t) => t.needsSplit);
    if (unsplit.length > 0) {
      throw new Error(
        `Split or clear the needs-split flag on ${unsplit.map((t) => t.externalId).join(', ')} before approving.`,
      );
    }
    if (plan.tasks.length === 0) throw new Error('The plan has no tasks to approve.');

    const now = new Date().toISOString();
    this.db
      .update(plans)
      .set({ status: 'approved', approvedAt: plan.approvedAt ?? now })
      .where(eq(plans.id, plan.id))
      .run();

    this.db
      .update(tasks)
      .set({ status: 'approved', updatedAt: now })
      .where(eq(tasks.planId, plan.id))
      .run();

    this.db
      .update(sessions)
      .set({ phase: 'run', updatedAt: now })
      .where(eq(sessions.id, sid))
      .run();

    this.syncPlanJsonFile(projectId, plan.id, sid);
    this.events?.emitEvent({ type: 'plan.updated', projectId, sessionId: sid });
    this.events?.emitEvent({ type: 'sessions.updated', projectId, sessionId: sid });
    return this.getPlan(projectId, sid)!;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private recordLeadTurn(input: {
    projectId: string;
    sessionId: string | null;
    phase: string;
    provider: ProviderId;
    model: string | null;
    status: 'completed' | 'failed';
    cliSessionId: string | null;
    startedAt: string;
    failureReason?: string | null;
    logPath?: string | null;
    usage?: TurnTokenUsage;
  }): void {
    const finishedAt = new Date().toISOString();
    const effectiveModel = input.usage?.model?.trim() || input.model?.trim() || null;
    const usageFields = usageDbFields(input.provider, effectiveModel, input.usage);
    this.db
      .insert(leadTurns)
      .values({
        id: crypto.randomUUID(),
        projectId: input.projectId,
        sessionId: input.sessionId,
        phase: input.phase,
        provider: input.provider,
        model: effectiveModel,
        status: input.status,
        cliSessionId: input.cliSessionId,
        startedAt: input.startedAt,
        finishedAt,
        failureReason: input.failureReason ?? null,
        logPath: input.logPath ?? null,
        inputTokens: usageFields.inputTokens ?? null,
        outputTokens: usageFields.outputTokens ?? null,
        cacheReadTokens: usageFields.cacheReadTokens ?? null,
        cacheWriteTokens: usageFields.cacheWriteTokens ?? null,
        estimatedCostUsd: usageFields.estimatedCostUsd ?? null,
        costSource: usageFields.costSource ?? null,
      })
      .run();
  }

  private toSessionSummary(row: typeof sessions.$inferSelect): SessionSummaryDTO {
    const sessionBriefs = this.db
      .select()
      .from(briefs)
      .where(eq(briefs.sessionId, row.id))
      .orderBy(desc(briefs.version))
      .all();
    const latestBrief = sessionBriefs[0];

    const sessionPlans = this.db
      .select()
      .from(plans)
      .where(eq(plans.sessionId, row.id))
      .orderBy(desc(plans.version))
      .all();
    const latestPlan = sessionPlans[0];

    const planTasks = latestPlan
      ? this.db
          .select({ status: tasks.status, delegationDepth: tasks.delegationDepth })
          .from(tasks)
          .where(eq(tasks.planId, latestPlan.id))
          .all()
          .filter((t) => (t.delegationDepth ?? 0) === 0)
      : [];

    const msgRows = this.db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.sessionId, row.id))
      .all();

    return {
      id: row.id,
      projectId: row.projectId,
      title: row.title || 'New chat',
      mode: (row.mode as SessionMode) || 'ask',
      workState: (row.workState as SessionWorkState) || 'idle',
      phase: (row.phase as SessionPhase) || 'discuss',
      provider: row.provider as ProviderId,
      model: row.model,
      cliSessionId: row.cliSessionId,
      archivedAt: row.archivedAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      latestBriefStatus: latestBrief ? (latestBrief.status as 'draft' | 'approved') : 'none',
      latestBriefVersion: latestBrief ? latestBrief.version : null,
      planStatus: latestPlan ? (latestPlan.status as 'draft' | 'approved') : 'none',
      taskCount: planTasks.length,
      doneTaskCount: planTasks.filter((t) => t.status === 'done').length,
      messageCount: msgRows.length,
      turn: this.runningTurn(row.id),
    };
  }

  /** A turn that never reported finishing (a bug or a crash) must not show as running forever. */
  private runningTurn(sessionId: string): SessionTurnDTO | null {
    const turn = this.runningTurns.get(sessionId);
    return turn && Date.now() - Date.parse(turn.startedAt) < 60 * 60 * 1000 ? turn : null;
  }

  private formatTranscript(history: DiscussMessageDTO[]): string {
    return history
      .filter((m) => m.type !== 'error')
      .map((m) => {
        const speaker = m.authorProfileName ? `${m.authorProfileName}` : m.role;
        if (m.type === 'ask' && m.content && typeof m.content === 'object') {
          const ask = m.content as AskMessageContent;
          return `[${speaker}/ask] ${ask.text}`;
        }
        if (m.type === 'report' && m.content && typeof m.content === 'object') {
          const rep = m.content as RoomReportContent;
          if (rep.event === 'task_accepted' && rep.answer) {
            return `[${speaker}/report] ${rep.summary}\n${rep.answer}`;
          }
          return `[${speaker}/report] ${rep.summary}`;
        }
        if (m.type === 'images' && m.content && typeof m.content === 'object') {
          const entry = m.content as ChatImageMessage;
          return `[user/images] ${entry.text}\nAttached images: ${entry.images.map((image) => image.name).join(', ')}`;
        }
        return `[${speaker}/${m.type}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`;
      })
      .join('\n');
  }

  private buildCompletedWorkContext(sessionId: string): string {
    const sessionPlans = this.db
      .select()
      .from(plans)
      .where(eq(plans.sessionId, sessionId))
      .orderBy(asc(plans.version))
      .all();
    if (sessionPlans.length === 0) return '';

    const taskRows = this.db
      .select()
      .from(tasks)
      .where(inArray(tasks.planId, sessionPlans.map((p) => p.id)))
      .orderBy(asc(tasks.position))
      .all();
    const doneTasks = taskRows.filter((t) => t.status === 'done');
    if (doneTasks.length === 0) return '';

    const lines = ['Completed work in this session:'];
    for (const t of doneTasks) {
      const files = (JSON.parse(t.filesAllowedJson) as string[]).join(', ');
      const suffix =
        t.outputKind === 'answer'
          ? ` [accepted answer -> .dalang/answers/${t.id}.md]`
          : t.mergeCommitSha
            ? ` [merged ${t.mergeCommitSha.slice(0, 8)}]`
            : '';
      lines.push(
        `- ${t.externalId}: ${t.title} — Goal: ${t.goal}${files ? ` (files: ${files})` : ''}${suffix}`,
      );
    }
    return lines.join('\n');
  }

  /** `needs_split` is both a flag and a kanban column, so the two must never disagree. */
  private statusFor(needsSplit: boolean, requested: EditableTaskStatus): TaskStatus {
    if (needsSplit) return 'needs_split';
    return requested === 'needs_split' ? 'ready' : requested;
  }

  private assertMilestone(plan: PlanDTO, milestone: string): void {
    if (!plan.milestones.some((m) => m.id === milestone)) {
      throw new Error(
        `Unknown milestone "${milestone}". Use one of: ${plan.milestones.map((m) => m.id).join(', ')}.`,
      );
    }
  }

  private replaceTaskDependencies(
    planId: string,
    taskUuid: string,
    taskExternalId: string,
    dependsOnExternalIds: string[],
  ): void {
    const planTasks = this.db.select().from(tasks).where(eq(tasks.planId, planId)).all();
    const extToUuid = new Map(planTasks.map((t) => [t.externalId, t.id]));
    const uuidToExt = new Map(planTasks.map((t) => [t.id, t.externalId]));

    const validDeps = [...new Set(dependsOnExternalIds)].filter(
      (ext) => ext !== taskExternalId && extToUuid.has(ext),
    );

    const allDeps = this.db
      .select()
      .from(taskDependencies)
      .where(inArray(taskDependencies.taskId, planTasks.map((t) => t.id)))
      .all();
    const edgeMap = new Map<string, string[]>();
    for (const t of planTasks) edgeMap.set(t.externalId, []);
    for (const d of allDeps) {
      const src = uuidToExt.get(d.taskId);
      const dst = uuidToExt.get(d.dependsOnId);
      if (src && dst) {
        edgeMap.get(src)?.push(dst);
      }
    }

    if (hasDependencyCycle(edgeMap, taskExternalId, validDeps)) {
      throw new Error(`Circular dependency detected involving ${taskExternalId}`);
    }

    this.db.delete(taskDependencies).where(eq(taskDependencies.taskId, taskUuid)).run();
    for (const depExt of validDeps) {
      const depUuid = extToUuid.get(depExt);
      if (depUuid) {
        this.db
          .insert(taskDependencies)
          .values({ taskId: taskUuid, dependsOnId: depUuid })
          .onConflictDoNothing()
          .run();
      }
    }
  }

  private syncPlanJsonFile(projectId: string, planId: string, sessionId: string): void {
    const project = this.getProjectRow(projectId);
    const plan = this.getPlan(projectId, sessionId);
    if (!plan || plan.id !== planId) return;

    const briefRow = plan.briefId
      ? this.db.select().from(briefs).where(eq(briefs.id, plan.briefId)).get()
      : null;
    const contract: PlanContract = {
      version: plan.version,
      brief_version: briefRow?.version ?? 1,
      milestones: plan.milestones,
      tasks: plan.tasks.map((t) => ({
        id: t.externalId,
        title: t.title,
        milestone: t.milestone,
        role: t.role,
        complexity: t.complexity,
        output: t.output,
        depends_on: t.dependsOn,
        goal: t.goal,
        files_allowed: t.filesAllowed,
        files_reference: t.filesReference,
        acceptance_criteria: t.acceptanceCriteria,
        verify: t.verify ?? null,
        needs_split: t.needsSplit,
      })),
    };

    writeArtifactFile(
      project.path,
      path.join(project.path, plan.filePath),
      JSON.stringify(contract, null, 2),
    );
  }

  private readBriefRow(projectPath: string, row: typeof briefs.$inferSelect): BriefDTO {
    const absPath = path.join(projectPath, row.filePath);
    const raw = JSON.parse(readArtifactFile(projectPath, absPath)) as unknown;
    const content = BriefContentSchema.parse(raw);
    return {
      id: row.id,
      projectId: row.projectId,
      sessionId: row.sessionId ?? '',
      version: row.version,
      status: row.status as 'draft' | 'approved',
      filePath: row.filePath,
      content,
      createdAt: row.createdAt,
      approvedAt: row.approvedAt,
    };
  }

  /**
   * U10 (B22): Read-only Lead supervision turn at key run boundaries
   * (task failed / review_failed, integration check failed, or run ended).
   * Never mutates plans, tasks, branches, or worktrees, never starts execution,
   * and deduplicates per (sessionId, kind, targetId) so quota is used once per event.
   */
  async superviseRunBoundary(
    projectId: string,
    sessionId: string,
    event: {
      kind: 'task_failed' | 'review_failed' | 'integration_failed' | 'run_ended';
      targetId: string;
      summary: string;
      detail?: string;
    },
  ): Promise<DiscussMessageDTO | null> {
    const dedupeKey = `${sessionId}:${event.kind}:${event.targetId}`;
    if (this.supervisedBoundaries.has(dedupeKey)) return null;
    if (this.activeTurns.has(projectId)) return null;

    let project: ReturnType<LeadService['getProjectRow']>;
    let session: ReturnType<LeadService['getSessionRow']>;
    try {
      project = this.getProjectRow(projectId);
      session = this.getSessionRow(projectId, sessionId);
    } catch {
      return null;
    }
    if (session.archivedAt) return null;

    this.supervisedBoundaries.add(dedupeKey);
    const provider = session.provider as ProviderId;
    const adapter = this.registry.getAdapter(provider);
    const logsDir = getSessionLogsDir(project.path, session.id);
    ensureProjectDir(project.path, logsDir);
    const logFilePath = path.join(logsDir, `supervision-${event.kind}-${Date.now()}.log`);

    const prompt = [
      `Run supervision check (${event.kind}). You are in READ-ONLY advisory mode.`,
      buildLanguageInstruction(this.getLanguage()),
      `Event summary: ${event.summary}`,
      ...(event.detail ? [`Details:\n${event.detail.slice(0, 3000)}`] : []),
      ``,
      `Assess what happened and propose concrete, actionable next steps for the user in plain language.`,
      `Rules:`,
      `- Do NOT edit files, do NOT replace the plan, do NOT delete work, and do NOT run commands that mutate state.`,
      `- Any action you propose requires the user's approval.`,
      `- Reply with a concise plain-text assessment (no JSON wrapper).`,
    ].join('\n');

    this.events?.emitEvent({
      type: 'lead.turn_started',
      projectId,
      sessionId: session.id,
      phase: 'supervise',
      provider,
    });
    const startedAt = new Date().toISOString();
    let turnOk = false;
    try {
      const turn = await adapter.runTurn({
        projectPath: project.path,
        prompt,
        sessionId: session.cliSessionId,
        model: session.model,
        effort: this.leadEffortFor(provider),
        permissionMode: 'read-only',
        logFilePath,
      });

      turnOk = turn.exitCode === 0;
      if (turnOk) {
        this.recordLeadTurn({
          projectId,
          sessionId: session.id,
          phase: 'supervise',
          provider,
          model: session.model,
          status: 'completed',
          cliSessionId: turn.sessionId ?? session.cliSessionId,
          startedAt,
          logPath: path.relative(project.path, logFilePath).split(path.sep).join('/'),
          usage: turn.usage,
        });
      } else {
        return null;
      }

      // Extract safe display text only; ignore any JSON action/plan/destructive payload the model might output.
      let replyText = (liveReplyText(turn.text) ?? '').trim();
      const tryExtractSafeText = (val: unknown): string | null => {
        if (!val || typeof val !== 'object') return null;
        const obj = val as Record<string, unknown>;
        for (const k of ['text', 'reply', 'summary']) {
          if (typeof obj[k] === 'string' && obj[k].trim()) return obj[k].trim();
        }
        return null;
      };
      if (!replyText && turn.structuredOutput) {
        replyText = tryExtractSafeText(turn.structuredOutput) ?? '';
      }
      if (!replyText && turn.text.trim().startsWith('{')) {
        try {
          replyText = tryExtractSafeText(JSON.parse(turn.text.trim())) ?? '';
        } catch {
          // ignore
        }
      }
      if (!replyText) {
        replyText = turn.text.trim();
      }
      if (!replyText) return null;

      return this.postRoomMessage(projectId, session.id, {
        role: 'lead',
        type: 'ask',
        kind: 'chat',
        authorProfileId: 'profile-lead',
        content: {
          text: replyText,
          suggestion: null,
        } satisfies AskMessageContent,
      });
    } catch {
      return null;
    } finally {
      this.events?.emitEvent({
        type: 'lead.turn_finished',
        projectId,
        sessionId: session.id,
        phase: 'supervise',
        ok: turnOk,
      });
    }
  }

  private formatUserDiscussMessage(input: DiscussMessageInput): string {
    if (!input.answers || input.answers.length === 0) {
      return input.message.trim();
    }
    const lines = [input.message.trim(), '', 'Structured answers:'];
    for (const ans of input.answers) {
      const parts = [...ans.selectedOptions];
      if (ans.customText.trim()) parts.push(ans.customText.trim());
      lines.push(`- [${ans.questionId}] ${ans.question}: ${parts.join(', ') || '(skipped)'}`);
    }
    return lines.join('\n');
  }
}
