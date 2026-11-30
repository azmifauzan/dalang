import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzePlanDependencies,
  formatPlanDependencySummary,
  type AskMessageContent,
  type ChatImageMessage,
  type DiscussMessageDTO,
  type DiscussRound,
  type GuardStateDTO,
  type GuardTaskEntryDTO,
  type ProviderStatus,
  type QuickPlanMessageContent,
  type RoomReportContent,
  type SessionDetailDTO,
  type TaskOutputKind,
  type WorkspaceSetupDTO,
  type ExecutionStateDTO,
} from '@dalang/shared';

function displayTaskRole(role: string): string {
  if (role === 'engineer') return 'executor';
  if (role === 'qa') return 'checker';
  return role;
}

/** What every gate shows: the question, an optional line of context, and what y and n each do. */
interface GateText {
  prompt: string;
  context?: string;
  yes: string;
  no: string;
  /** Other tasks waiting for the same kind of approval after this one. */
  alsoWaiting?: number;
}

export type PendingGate = GateText &
  (
    | { kind: 'quick_run'; planVersion: number; taskId: string; externalId: string; title: string }
    | { kind: 'approve_brief'; version: number; title: string }
    | { kind: 'approve_plan'; version: number; taskCount: number }
    // The Lead's yes/no question before Auto work replaces unfinished work; the answer goes to the Lead.
    | { kind: 'auto_work' }
    // Structured Lead question (U3, B12) with numbered choices.
    | {
        kind: 'lead_question';
        questionId: string;
        header: string;
        question: string;
        options: Array<{ label: string; description: string }>;
        allowCustomAnswer: boolean;
        multiSelect: boolean;
      }
    // A task asked for files outside its files_allowed (R10).
    | { kind: 'scope_request'; taskId: string; externalId: string; files: string[] }
    | { kind: 'continue_task'; taskId: string; externalId: string }
    | { kind: 'workspace_setup'; command: string | null; maintenanceCommand: string | null; checkCommand: string | null; files: string[] }
    | {
        kind: 'approve_merge';
        taskId: string;
        externalId: string;
        title: string;
        output: TaskOutputKind;
        branch: string;
        reviewFailed: boolean;
      }
  );

/** The review and verify facts behind a merge question, in one line. */
function mergeContext(entry: GuardTaskEntryDTO, messages: DiscussMessageDTO[]): string | undefined {
  const review = entry.latestReview;
  if (!review) return undefined;
  // The review file lives in the task worktree and is often unreadable from the main checkout, which
  // leaves the contract's findings empty. The room's own verdict report keeps the real count.
  const verdict = messages
    .map((m) => (m.type === 'report' && m.content && typeof m.content === 'object' ? (m.content as RoomReportContent) : null))
    .filter((c) => c?.event === 'review_verdict' && c.taskId === entry.task.id && c.reviewRound === review.round)
    .at(-1);
  const findings = verdict?.findingsCount ?? review.contract.findings?.length ?? 0;
  const parts = [
    `Review round ${review.round} ${review.status === 'pass' ? 'passed' : 'failed'} (${findings} finding(s), ${review.reviewerProfileName})`,
    review.verifyExitCode === null
      ? 'verify skipped'
      : review.verifyExitCode === 0
        ? 'verify passed'
        : `verify failed (exit ${review.verifyExitCode})`,
  ];
  if (review.scopeWarnings.length > 0) parts.push(`${review.scopeWarnings.length} scope warning(s)`);
  // What nobody checked is what the user must check before saying yes (B33).
  const unverified = verdict?.unverified ?? review.contract.unverified ?? [];
  return [parts.join(' · '), ...(unverified.length > 0 ? ['Not checked by the reviewer:', ...unverified.map((item) => `- ${item}`)] : [])].join('\n');
}

export function detectPendingGate(
  detail: SessionDetailDTO | null,
  guard: GuardStateDTO | null,
  setup: WorkspaceSetupDTO | null = null,
  execution: Pick<ExecutionStateDTO, 'dispatchPreviews'> | null = null,
): PendingGate | null {
  if (!detail) return null;

  // 1. Merge / accept gate takes top priority when a task is waiting for human approval
  const mergeCandidates = guard?.tasks.filter(
    (entry) => entry.task.status === 'awaiting_merge' && entry.canApproveMerge,
  ) ?? [];
  const mergeCandidate = mergeCandidates[0];
  if (mergeCandidate) {
    const output = mergeCandidate.task.output ?? 'files';
    const id = mergeCandidate.task.externalId;
    const mainBranch = guard?.mainBranch ?? 'main';
    return {
      kind: 'approve_merge',
      taskId: mergeCandidate.task.id,
      externalId: id,
      title: mergeCandidate.task.title,
      output,
      branch: mainBranch,
      reviewFailed: false,
      prompt:
        output === 'answer'
          ? `Accept answer [${id}] "${mergeCandidate.task.title}"?`
          : `Merge [${id}] "${mergeCandidate.task.title}" into ${mainBranch}?`,
      context: mergeContext(mergeCandidate, detail.messages),
      yes: output === 'answer' ? 'accept' : 'merge',
      no: `keep waiting · /diff ${id} to see the ${output === 'answer' ? 'answer' : 'changes'}`,
      alsoWaiting: mergeCandidates.length - 1,
    };
  }

  // 2a. A failed task whose latest report asks for files outside its scope.
  const reports = detail.messages
    .filter((m) => m.type === 'report' && m.content && typeof m.content === 'object')
    .map((m) => m.content as RoomReportContent);
  for (const task of detail.plan?.tasks ?? []) {
    if (task.status !== 'failed') continue;
    const latest = reports.filter((r) => r.taskId === task.id).at(-1);
    if (latest?.event === 'scope_request' && latest.needsFiles?.length) {
      return {
        kind: 'scope_request',
        taskId: task.id,
        externalId: task.externalId,
        files: latest.needsFiles,
        prompt: `Allow [${task.externalId}] to also change ${latest.needsFiles.join(', ')}?`,
        context: latest.summary,
        yes: 'allow and continue the task',
        no: 'leave it failed · or ask the Lead to replan it',
      };
    }
  }

  // 2b. Structured Lead question (U3, B12) waiting for a numbered choice or custom answer.
  for (let i = detail.messages.length - 1; i >= 0; i--) {
    const m = detail.messages[i];
    if (m.role !== 'lead' || m.type !== 'ask' || !m.content || typeof m.content !== 'object') continue;
    const ask = m.content as AskMessageContent;
    if (ask.question && !ask.question.answered) {
      const q = ask.question;
      const optionLines = q.options.map(
        (opt, idx) => `${idx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`,
      );
      const pickHint = q.multiSelect
        ? `Type choice number(s) like 1 or 1,2${q.allowCustomAnswer ? ', or your own answer' : ''}`
        : `Type 1-${q.options.length}${q.allowCustomAnswer ? ', or your own answer' : ''}`;
      return {
        kind: 'lead_question',
        questionId: q.id,
        header: q.header,
        question: q.question,
        options: q.options,
        allowCustomAnswer: q.allowCustomAnswer,
        multiSelect: q.multiSelect,
        prompt: `${q.header}: ${q.question}`,
        context: optionLines.join('\n'),
        yes: pickHint,
        no: 'use /stop or switch sessions to leave it waiting',
      };
    }
    break;
  }

  // 2. The Lead asked whether Auto work may replace unfinished work. Its text is in the timeline above.
  const last = detail.messages.at(-1);
  if (detail.session.mode === 'auto' && last?.role === 'lead' && last.type === 'ask' &&
    last.content && typeof last.content === 'object' && 'pendingAutoWork' in last.content) {
    const pending = (last.content as { pendingAutoWork?: { sessionId?: string } }).pendingAutoWork;
    const replacesOwn = pending?.sessionId === detail.session.id;
    return {
      kind: 'auto_work',
      prompt: replacesOwn
        ? 'Replace the unfinished tasks of this chat with the new plan? Details are in the Lead message above.'
        : 'Discard the other session\'s unfinished work and start this request? Details are in the Lead message above.',
      yes: replacesOwn ? 'replace and start' : 'discard it and start',
      no: 'keep the current work',
    };
  }

  // 3. Quick draft plan gate
  if (detail.session.mode === 'quick' && detail.plan?.status === 'draft' && detail.plan.tasks.length > 0) {
    const task = detail.plan.tasks[0];
    return {
      kind: 'quick_run',
      planVersion: detail.plan.version,
      taskId: task.id,
      externalId: task.externalId,
      title: task.title,
      prompt: `Run Quick task [${task.externalId}] "${task.title}"?`,
      yes: 'run it',
      no: 'keep the plan as a draft',
    };
  }

  // 4. Full mode brief draft gate
  const latestBrief = detail.briefs[0];
  if (detail.session.mode === 'full' && latestBrief?.status === 'draft') {
    return {
      kind: 'approve_brief',
      version: latestBrief.version,
      title: latestBrief.content.title,
      prompt: `Approve Brief v${latestBrief.version} "${latestBrief.content.title}" and generate a plan?`,
      yes: 'approve',
      no: 'keep the brief as a draft',
    };
  }

  // 4b. What prepares each task worktree is decided before work runs, once per project.
  if (setup?.needsApproval && setup.proposal && detail.plan) {
    const { command, maintenanceCommand, checkCommand, files, source, warnings } = setup.proposal;
    return {
      kind: 'workspace_setup',
      command,
      maintenanceCommand,
      checkCommand,
      files,
      prompt: 'Use this to prepare and check every task of this project?',
      context: [
        checkCommand ? `Project check, must pass before each merge: ${checkCommand}` : '',
        command ? `Setup command (from ${source}), run in the sandbox: ${command}` : '',
        maintenanceCommand ? `After a snapshot is restored: ${maintenanceCommand}` : '',
        files.length ? `Local files copied into each worktree: ${files.join(', ')}` : '',
        ...warnings.map((w) => `Warning: ${w}`),
      ].filter(Boolean).join('\n'),
      yes: 'use it from now on',
      no: 'keep the built-in setup · change it later with /setup',
    };
  }

  // 5. A draft plan waits for approval: Full mode's plan, or an Auto plan of two or more tasks.
  if ((detail.session.mode === 'full' || detail.session.mode === 'auto') && detail.plan?.status === 'draft') {
    const hasNeedsSplit = detail.plan.tasks.some((t) => t.needsSplit);
    if (!hasNeedsSplit && detail.plan.tasks.length > 0) {
      const auto = detail.session.mode === 'auto';
      const depSummary = formatPlanDependencySummary(
        analyzePlanDependencies(
          detail.plan.tasks
            .filter((t) => typeof t.externalId === 'string' && t.externalId.length > 0)
            .map((t) => ({
              externalId: t.externalId,
              title: t.title,
              dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
            })),
        ),
      );
      const contextLines = [
        depSummary,
        auto ? 'The tasks, their order, and their executors are in the plan above.' : null,
      ].filter(Boolean);
      return {
        kind: 'approve_plan',
        version: detail.plan.version,
        taskCount: detail.plan.tasks.length,
        prompt: `Approve Plan v${detail.plan.version} (${detail.plan.tasks.length} task(s)) and start work?`,
        context: contextLines.length > 0 ? contextLines.join('\n') : undefined,
        yes: 'approve and start',
        no: auto ? 'keep it as a draft · or send a message to change it' : 'keep the plan as a draft',
      };
    }
  }

  // 6. A task that stopped short can continue on its own work (U7). Last, so it never hides another question.
  if (detail.plan?.status === 'approved') {
    const done = new Set(detail.plan.tasks.filter((t) => t.status === 'done').map((t) => t.externalId));
    // A task whose files overlap one that is running or waiting cannot start now, so asking would only
    // fail and ask again. The question comes back when the other task is out of the way.
    const busy = new Set(
      detail.plan.tasks.filter((t) => ['running', 'reviewing', 'awaiting_merge', 'review_failed'].includes(t.status)).map((t) => t.externalId),
    );
    const blocked = new Set(
      (execution?.dispatchPreviews ?? []).filter((p) => p.overlappingTasks.some((id) => busy.has(id))).map((p) => p.taskId),
    );
    const stuck = detail.plan.tasks.filter(
      (t) => t.delegationDepth === 0 && Boolean(t.branchName) && !blocked.has(t.id) &&
        ['review_failed', 'failed', 'stopped'].includes(t.status) && t.dependsOn.every((dep) => done.has(dep)),
    );
    const task = stuck[0];
    if (task) {
      const reviewFailed = task.status === 'review_failed';
      return {
        kind: 'continue_task',
        taskId: task.id,
        externalId: task.externalId,
        prompt: reviewFailed
          ? `[${task.externalId}] failed its last review. Continue fixing it on the work it already has?`
          : `[${task.externalId}] ${task.status}. Continue it on the work it already has?`,
        context: task.rejectionNote ?? undefined,
        yes: reviewFailed ? 'run another fix and review' : 'continue',
        no: `leave it · /diff ${task.externalId} to see the changes`,
        alsoWaiting: stuck.length - 1,
      };
    }
  }

  return null;
}

/** A percentage at or below this is shown in red, as in the web usage bar. */
export const LOW_LIMIT_PERCENT = 20;

const PROVIDER_SHORT_NAMES: Record<string, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'agy',
};

export interface ProviderStatChip {
  id: string;
  name: string;
  state: 'ok' | 'login' | 'unavailable';
  /** Percent left in the tightest 5 hour window, or null when the CLI reports none. */
  fiveHour: number | null;
  /** Percent left in the tightest weekly window, or null. */
  weekly: number | null;
}

/** Percent left in a window, from whichever number the CLI reported. */
function percentLeft(w: ProviderStatus['usage']['windows'][number]): number | null {
  if (w.remainingPercent !== null) return w.remainingPercent;
  return w.usedPercent !== null ? 100 - w.usedPercent : null;
}

/** The tightest window of one kind across the provider's model groups. */
function tightestWindow(windows: ProviderStatus['usage']['windows'], kind: string): number | null {
  const values = windows
    .filter((w) => w.window === kind)
    .map(percentLeft)
    .filter((v): v is number => v !== null);
  return values.length > 0 ? Math.round(Math.min(...values)) : null;
}

/** One chip per installed provider: the same limits the web bar shows, without the icons. */
export function providerStatChips(providers: ProviderStatus[]): ProviderStatChip[] {
  return providers
    .filter((p) => p.installed)
    .map((p) => {
      const fiveHour = tightestWindow(p.usage.windows, '5h');
      const weekly = tightestWindow(p.usage.windows, 'weekly');
      const state: ProviderStatChip['state'] = !p.loggedIn
        ? 'login'
        : fiveHour === null && weekly === null
          ? 'unavailable'
          : 'ok';
      return { id: p.id, name: PROVIDER_SHORT_NAMES[p.id] ?? p.id, state, fiveHour, weekly };
    });
}

/** Plain-text form of the chips, for tests and for terminals without color. */
export function formatProviderStats(chips: ProviderStatChip[]): string {
  return chips
    .map((c) => {
      if (c.state === 'login') return `${c.name} login needed`;
      if (c.state === 'unavailable') return `${c.name} limits n/a`;
      const parts = [
        c.fiveHour !== null ? `5h ${c.fiveHour}%` : null,
        c.weekly !== null ? `wk ${c.weekly}%` : null,
      ].filter(Boolean);
      return `${c.name} ${parts.join(' ')}`;
    })
    .join('  ·  ');
}

export interface FormattedRoomMessage {
  id: string;
  author: string;
  authorColor: 'cyan' | 'yellow' | 'green' | 'magenta' | 'red' | 'gray' | 'blue';
  badge: string | null;
  time: string;
  lines: string[];
  isError: boolean;
  markdown?: boolean;
  /** For agent reports: a single line break stays a line break instead of joining a paragraph. */
  keepBreaks?: boolean;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function authorColorFor(
  role: DiscussMessageDTO['role'],
  profileName: string | null | undefined,
): FormattedRoomMessage['authorColor'] {
  if (role === 'user') return 'cyan';
  if (role === 'system') return 'gray';
  const name = (profileName ?? role).toLowerCase();
  if (name === 'lead') return 'yellow';
  if (name.includes('review') || name === 'checker' || name === 'qa') return 'magenta';
  if (name.includes('executor') || name.includes('coder')) return 'green';
  return 'blue';
}

/**
 * Text from the server and the agents (a log line, a diff, a message) can carry terminal control
 * codes. Remove escape sequences and control characters before drawing or paging it; tab and
 * newline stay.
 */
export function stripControl(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?<>=!]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export function formatRoomMessage(msg: DiscussMessageDTO): FormattedRoomMessage {
  const author =
    msg.role === 'user'
      ? 'you'
      : msg.authorProfileName
        ? `@${msg.authorProfileName}`
        : msg.role === 'lead'
          ? '@lead'
          : 'system';

  const authorColor = msg.type === 'error' ? 'red' : authorColorFor(msg.role, msg.authorProfileName);
  const time = formatClock(msg.createdAt);
  const lines: string[] = [];
  let badge: string | null = null;

  if (msg.type === 'ask' && msg.content && typeof msg.content === 'object') {
    const ask = msg.content as AskMessageContent;
    // A yes/no question that holds back Auto work until the user answers.
    if ('pendingAutoWork' in ask) badge = 'QUESTION';
    lines.push(...(ask.text || '').split('\n'));
    if (ask.suggestion) {
      lines.push(
        `  -> Suggestion: /mode ${ask.suggestion.targetMode} (${ask.suggestion.reason})`,
      );
    }
  } else if (msg.type === 'questions' && msg.content && typeof msg.content === 'object') {
    const round = msg.content as DiscussRound;
    badge = `ROUND ${round.round}`;
    if (round.summary) lines.push(round.summary);
    for (let i = 0; i < (round.questions ?? []).length; i++) {
      const q = round.questions[i];
      lines.push(`  ${i + 1}. ${q.question}`);
      if (q.options?.length) {
        lines.push(`     Options: ${q.options.join(' | ')}`);
      }
    }
    if (round.ready_for_brief) {
      lines.push('  -> Lead is ready for the brief. Run /finish when ready.');
    }
  } else if (msg.type === 'quick_plan' && msg.content && typeof msg.content === 'object') {
    const qp = msg.content as QuickPlanMessageContent;
    badge = qp.verdict === 'ready' ? 'QUICK PLAN' : 'TOO LARGE';
    lines.push(qp.summary);
    if (qp.verdict === 'ready' && qp.task) {
      const outputTag = qp.task.output === 'answer' ? ' · answer' : '';
      lines.push(
        `  Task [${qp.task.id}] ${qp.task.title} (${displayTaskRole(qp.task.role)} · ${qp.task.complexity}${outputTag})`,
      );
      if (qp.task.files_allowed.length > 0) {
        lines.push(`  Files: ${qp.task.files_allowed.join(', ')}`);
      }
      lines.push(`  Verify: ${qp.task.verify?.trim() || '(skipped — criteria review)'}`);
    } else if (qp.reason) {
      lines.push(`  Reason: ${qp.reason}`);
      lines.push('  -> Switch with /mode full to plan this in milestones.');
    }
  } else if (msg.type === 'brief' && msg.content && typeof msg.content === 'object') {
    const b = msg.content as { version?: number; title?: string };
    badge = `BRIEF v${b.version ?? 1}`;
    lines.push(`Drafted brief: ${b.title ?? '(untitled)'}`);
  } else if (msg.type === 'plan' && msg.content && typeof msg.content === 'object') {
    const p = msg.content as {
      version?: number;
      milestoneCount?: number;
      taskCount?: number;
      awaitingApproval?: boolean;
      tasks?: Array<{
        id: string;
        title: string;
        role: string;
        complexity: string;
        output?: TaskOutputKind;
        dependsOn?: string[];
        executor?: string | null;
      }>;
    };
    badge = `PLAN v${p.version ?? 1}`;
    lines.push(
      p.awaitingApproval
        ? `Proposed plan: ${p.taskCount ?? p.tasks?.length ?? 0} task(s). Nothing runs until you approve it.`
        : `Plan ready: ${p.taskCount ?? p.tasks?.length ?? 0} task(s) across ${p.milestoneCount ?? 1} milestone(s).`,
    );
    if (p.tasks && p.tasks.length > 1) {
      const depLine = formatPlanDependencySummary(
        analyzePlanDependencies(
          p.tasks.map((t) => ({ externalId: t.id, title: t.title, dependsOn: t.dependsOn ?? [] })),
        ),
      );
      if (depLine) lines.push(`  ${depLine}`);
    }
    // A plan waiting for approval lists every task with its order and executor; an older plan only the first eight.
    for (const t of p.awaitingApproval ? (p.tasks ?? []) : (p.tasks ?? []).slice(0, 8)) {
      const outputTag = t.output === 'answer' ? ' · answer' : '';
      lines.push(`  [${t.id}] ${t.title} (${displayTaskRole(t.role)} · ${t.complexity}${outputTag})`);
      if (t.executor) lines.push(`      executor: ${t.executor}`);
      if (t.dependsOn && t.dependsOn.length > 0) lines.push(`      after: ${t.dependsOn.join(', ')}`);
    }
  } else if (msg.type === 'report' && msg.content && typeof msg.content === 'object') {
    const rep = msg.content as RoomReportContent;
    badge = rep.event.replace(/_/g, ' ').toUpperCase();
    if (rep.resultSummary) {
      const rs = rep.resultSummary;
      lines.push(`── RESULT [${rs.externalId}] ${rs.title} (${rs.outcome.toUpperCase()}) ──`);
      lines.push(`  Done: ${rs.whatWasDone}`);
      if (rs.changedFiles.length > 0) {
        lines.push(`  Files (${rs.changedFiles.length}):`);
        for (const f of rs.changedFiles.slice(0, 10)) {
          lines.push(`    ${f.path} (+${f.additions} -${f.deletions})`);
        }
      }
      lines.push(`  Verify: ${rs.verifyResult}`);
      if (rs.reviewResult) lines.push(`  Review: ${rs.reviewResult}`);
      if (rs.durationMs !== null) lines.push(`  Duration: ${(rs.durationMs / 1000).toFixed(1)}s`);
      lines.push(`  Next: ${rs.nextStep}`);
    } else {
      lines.push(...rep.summary.split('\n'));
    }
    if (rep.research) {
      const warn = rep.research.source === 'synthesized' ? ' (synthesized)' : '';
      lines.push(`  Research${warn}: ${rep.research.understanding}`);
      if (rep.research.edgeCases.length > 0) {
        lines.push(`  Edge cases: ${rep.research.edgeCases.slice(0, 3).join('; ')}`);
      }
    }
    if (rep.capturedContextCount && rep.capturedContextCount > 0) {
      lines.push(`  Context: saved ${rep.capturedContextCount} shared decision/finding(s) (view with /context)`);
    }
    if (rep.handoff) {
      lines.push(`  Handoff [${rep.handoff.trigger}]: Done: ${rep.handoff.whatDone} · Left: ${rep.handoff.whatLeft}`);
    }
    if (rep.diffStats && !rep.resultSummary) {
      lines.push(
        `  Diff: ${rep.diffStats.filesChanged} file(s), +${rep.diffStats.insertions} -${rep.diffStats.deletions}`,
      );
    }
    if (rep.answer?.trim()) {
      const answerLines = rep.answer.trim().split('\n');
      const maxLines = 24;
      lines.push('');
      for (const l of answerLines.slice(0, maxLines)) {
        lines.push(`  ${l}`);
      }
      if (answerLines.length > maxLines) {
        lines.push(`  ... (${answerLines.length - maxLines} more line(s); run /diff ${rep.externalId ?? ''} to read full answer)`);
      }
    }
    if (rep.findings && rep.findings.length > 0) {
      for (const f of rep.findings.slice(0, 4)) {
        lines.push(`  - [${f.severity}] ${f.file ? `${f.file}: ` : ''}${f.note}`);
      }
    }
  } else if (msg.type === 'images' && msg.content && typeof msg.content === 'object') {
    const img = msg.content as ChatImageMessage;
    if (img.text) lines.push(...img.text.split('\n'));
    lines.push(`  [images: ${img.images.map((i) => i.name).join(', ')}]`);
  } else if (typeof msg.content === 'string') {
    lines.push(...msg.content.split('\n'));
  } else {
    lines.push(JSON.stringify(msg.content));
  }

  return {
    id: msg.id,
    author: stripControl(author),
    authorColor,
    badge: badge === null ? null : stripControl(badge),
    time,
    // A tab is zero columns wide to Ink but up to eight in the terminal, so the row would wrap and shift
    // every row under it. Incremental rendering then keeps the shifted leftovers on screen.
    // The room sizes the screen by these entries, so each must be one row's worth of text (B26): agent text
    // such as a review finding carries line breaks that would otherwise add rows nobody counted.
    lines: lines.length > 0 ? lines.flatMap(toRows) : [''],
    isError: msg.type === 'error',
    markdown: isAgentProse(msg) || (msg.role !== 'user' && msg.role !== 'system' &&
      (msg.type === 'ask' || (msg.type !== 'error' && typeof msg.content === 'string'))),
    keepBreaks: isAgentProse(msg),
  };
}

/**
 * Wraps one timeline line to `width` columns at spaces, breaking words longer than a row.
 * The timeline scrolls by row, so long replies must become several rows instead of being cut off.
 * ponytail: counts code points, not display cells; wide CJK or emoji can still overflow by a few columns.
 */
/**
 * Reports whose text an agent wrote: reviewers and executors write Markdown. Other reports hold commands
 * and file paths, where `*` and `_` must stay as typed.
 */
function isAgentProse(msg: DiscussMessageDTO): boolean {
  const event = msg.type === 'report' && msg.content && typeof msg.content === 'object' ? (msg.content as RoomReportContent).event : null;
  return event === 'review_verdict' || event === 'task_finished';
}

/** Splits text at line breaks and makes tabs spaces; control sequences are removed. */
export function toRows(text: string): string[] {
  return text.split(/\r\n|\r|\n/).map((line) => stripControl(line).replace(/\t/g, '    '));
}

/** The most rows a question's context takes in the room. */
export const GATE_CONTEXT_MAX_ROWS = 8;

/**
 * How many context rows fit: what is left of the screen after the header, composer, and footer (10), the
 * question's own rows (5), anything else open below the chat, and the 6 rows the chat always keeps.
 */
export function gateContextLimit(screenRows: number, otherRows: number): number {
  return Math.max(1, Math.min(GATE_CONTEXT_MAX_ROWS, screenRows - 10 - 5 - 6 - otherRows));
}

/**
 * A gate's context as the exact rows the room draws, wrapped so a command is readable before the user
 * approves it. Longer text is cut with a row that says how much is left.
 */
export function gateContextRows(context: string | undefined, width: number, max = GATE_CONTEXT_MAX_ROWS): string[] {
  const rows = (context ? toRows(context) : []).filter((line) => line.trim()).flatMap((line) => wrapTimelineLine(line, width));
  if (rows.length <= max) return rows;
  return [...rows.slice(0, max - 1), `… ${rows.length - max + 1} more line(s); the full text is in the chat above, or /setup, /diff`];
}

export function wrapTimelineLine(line: string, width: number): string[] {
  const max = Math.max(10, Math.floor(width));
  const chars = Array.from(line);
  if (chars.length <= max) return [line];
  const indent = line.match(/^\s*/)?.[0] ?? '';
  const rows: string[] = [];
  let rest = chars;
  let prefix = '';
  while (prefix.length + rest.length > max) {
    const room = max - prefix.length;
    const slice = rest.slice(0, room + 1);
    let cut = slice.lastIndexOf(' ');
    if (cut <= 0) cut = room;
    rows.push(prefix + rest.slice(0, cut).join('').trimEnd());
    rest = rest.slice(cut);
    while (rest[0] === ' ') rest = rest.slice(1);
    prefix = indent;
  }
  if (rest.length > 0) rows.push(prefix + rest.join(''));
  return rows;
}

function toolActivity(name: unknown): string {
  if (typeof name !== 'string') return 'Using a tool';
  if (/grep|glob|find|search|list/i.test(name)) return 'Searching files';
  if (/read|view|open/i.test(name)) return 'Reading files';
  if (/edit|write|patch|replace/i.test(name)) return 'Editing files';
  if (/bash|run|exec|command|shell/i.test(name)) return 'Running a command';
  return 'Using a tool';
}

const clipActivity = (text: string) => {
  const flat = stripControl(text).replace(/\s+/g, ' ').trim();
  return flat.length > 70 ? `${flat.slice(0, 69)}…` : flat;
};

/** What an ACP tool call is working on: the command, the file, or its title. */
function acpActivity(update: Record<string, unknown>): string {
  const args = (update.args ?? update.rawInput) as Record<string, unknown> | null | undefined;
  if (typeof args?.CommandLine === 'string') return `Running: ${clipActivity(args.CommandLine)}`;
  const base = toolActivity(update.name ?? update.title);
  const file = typeof args?.Path === 'string' ? args.Path.split(/[\\/]/).slice(-2).join('/') : null;
  if (file) return `${base}: ${clipActivity(file)}`;
  return typeof update.title === 'string' ? `${base}: ${clipActivity(update.title)}` : base;
}

export function extractActivityPreview(rawLine: string): string | null {
  const trimmed = rawLine.trim();
  if (trimmed.startsWith('[dalang] Running verify command:')) return 'Running verification';
  if (trimmed.startsWith('[dalang] Preparing worktree:')) return `Preparing the worktree: ${clipActivity(trimmed.slice(28))}`;
  if (/^\[dalang\] (Worktree setup failed|Starting (execute|fix) )/.test(trimmed)) return 'Starting the agent';
  if (trimmed.startsWith('[dalang] Waiting for parallel slot')) return 'Waiting for an agent slot';
  if (trimmed.startsWith('[dalang] Waiting for in-flight delegated subtasks')) return 'Waiting for delegated tasks';
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.type === 'provider.error' && obj.retrying === true) return 'Provider is reconnecting';
    // Antigravity (ACP) writes each session update as its own line.
    switch (obj.sessionUpdate) {
      case 'agent_message_chunk': return 'Writing a response';
      case 'agent_thought_chunk': return 'Thinking';
      case 'tool_call':
      case 'tool_call_update': return acpActivity(obj);
    }
    if (obj.type === 'assistant') {
      const content = (obj.message as { content?: unknown } | null)?.content;
      if (Array.isArray(content)) {
        const tool = content.findLast((block) => block?.type === 'tool_use');
        if (tool) return toolActivity(tool.name);
        if (content.some((block) => block?.type === 'text')) return 'Writing a response';
        if (content.some((block) => block?.type === 'thinking' || block?.type === 'redacted_thinking')) return 'Thinking';
      }
    }
    if (obj.type === 'item.started' || obj.type === 'item.updated' || obj.type === 'item.completed') {
      const item = obj.item as { type?: string; tool?: unknown } | null;
      switch (item?.type) {
        case 'reasoning': return 'Thinking';
        case 'command_execution': return obj.type === 'item.completed' ? 'Processing command results' : 'Running a command';
        case 'file_change': return 'Editing files';
        case 'web_search': return 'Searching the web';
        case 'mcp_tool_call': return toolActivity(item.tool);
        case 'agent_message': return 'Writing a response';
      }
    }
    if (obj.event === 'step_update') {
      const step = obj.step_update as { step_type?: string; state?: string; tool_name?: unknown } | null;
      switch (step?.step_type) {
        case 'tool': return step.state === 'ACTIVE' ? toolActivity(step.tool_name) : null;
        case 'thinking': return 'Thinking';
        case 'agent_response': return 'Writing a response';
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Opens diff/text content in `$PAGER` (default `less -R` on Unix, `more` on Windows)
 * by writing to a temporary file so the pager receives full TTY keyboard control.
 */
export function openTextInPager(content: string, label = 'dalang-diff'): { ok: boolean; error?: string } {
  const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, '_');
  const tmpFile = path.join(os.tmpdir(), `${safeLabel}-${process.pid}-${Date.now()}.diff`);
  try {
    fs.writeFileSync(tmpFile, stripControl(content), 'utf8');
    const envPager = process.env.PAGER?.trim();
    const isWin = process.platform === 'win32';
    const pagerCmd = envPager || (isWin ? 'more' : 'less -R');
    const parts = pagerCmd.split(/\s+/).filter(Boolean);
    const bin = parts[0];
    const args = [...parts.slice(1), tmpFile];
    const res = spawnSync(bin, args, {
      stdio: 'inherit',
      shell: isWin,
    });
    if (res.error) {
      return { ok: false, error: res.error.message };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}
