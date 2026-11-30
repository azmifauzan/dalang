#!/usr/bin/env node
// Measures DALANG runs the same way every time, for the context-between-tasks evaluation in docs/PRD.md.
// Reads the database read-only and the run logs under each project.
//
//   node scripts/measure-run.mjs --session <id or prefix> [--session ...] [--db ~/.dalang/dalang.db]
//   node scripts/measure-run.mjs --self-test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const READ_PROGRAMS = new Set(['cat', 'sed', 'head', 'tail', 'nl', 'rg', 'grep', 'awk', 'less']);
const FILE_NAME = /(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|css|html|yml|yaml|toml|py|php|go|rs|java|kt|rb|sh|sql|vue|svelte|txt|lock)(?![\w/])/g;

/** Paths of the same file inside different task worktrees must compare equal. */
const normalize = (file, root) => {
  let out = file.replaceAll('\\', '/');
  out = out.replace(/^.*\/worktrees\/[^/]+\/[^/]+\//, '');
  if (root && out.startsWith(`${root}/`)) out = out.slice(root.length + 1);
  return out.replace(/^\.\//, '');
};

/** The simple commands of a shell line: split at ;, |, &&, ||, and new lines that are not quoted. */
function shellSegments(command) {
  const wrapped = /^\S*(?:bash|sh|zsh)\s+-l?c\s+(["'])([\s\S]*)\1\s*$/.exec(command);
  // A heredoc body is text being written, not commands.
  const source = (wrapped ? wrapped[2] : command).replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?(?:\n\s*\2(?=\s|$|["'])|$)/g, '$3');
  const segments = [''];
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ';' || ch === '\n' || ch === '|' || (ch === '&' && source[i + 1] === '&')) {
      if (ch === '&') i += 1;
      segments.push('');
      continue;
    }
    segments[segments.length - 1] += ch;
  }
  return segments;
}

/** Files a shell command reads: those named by a reading program itself, each once per command. */
const filesInCommand = (command, root) => {
  const files = shellSegments(command)
    .filter((segment) => {
      const words = segment.trim().split(/\s+/);
      // "sed -i" edits the file in place.
      if (words[0] === 'sed' && words.some((w) => /^(-i|--in-place)/.test(w))) return false;
      return READ_PROGRAMS.has(words[0]) && !(words[0] === 'rg' && words.includes('--files'));
    })
    // An output redirection names a file that is written.
    .flatMap((segment) => segment.replace(/\d?>>?\s*(?:&\d|[^\s;|&]+)/g, ' ').match(FILE_NAME) ?? []);
  return [...new Set(files.map((f) => normalize(f, root)))];
};

/**
 * File reads in one run log: a Map from tool call id to the files that call read.
 * Understands Antigravity (ACP), Codex (exec and app-server), and Claude Code stream-json.
 */
export function readsInLog(text, root = '') {
  const calls = new Map();
  let unnamed = 0;
  const add = (id, files) => calls.set(id ?? `call-${unnamed++}`, files);
  for (const line of text.split('\n')) {
    const start = line.indexOf('{');
    if (start < 0 || line.includes('[stderr]')) continue;
    let event;
    try {
      event = JSON.parse(line.slice(start));
    } catch {
      continue;
    }
    // Antigravity: the later tool_call_update repeats the call, so only the first message counts.
    if (event.sessionUpdate === 'tool_call') {
      const command = event.args?.CommandLine ?? event.rawInput?.CommandLine;
      if (event.kind === 'read') {
        const paths = (event.locations ?? []).map((l) => l.path).filter(Boolean);
        const single = event.args?.Path ?? event.args?.AbsolutePath ?? event.rawInput?.Path ?? event.rawInput?.AbsolutePath;
        add(event.toolCallId, [...new Set((paths.length ? paths : single ? [single] : []).map((f) => normalize(f, root)))]);
      } else if (typeof command === 'string') {
        add(event.toolCallId, filesInCommand(command, root));
      }
    }
    // Codex
    if (event.type === 'item.completed' && event.item?.type === 'command_execution') {
      add(event.item.id, filesInCommand(String(event.item.command ?? ''), root));
    }
    // Claude Code
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== 'tool_use') continue;
        if (block.name === 'Read' && block.input?.file_path) add(block.id, [normalize(block.input.file_path, root)]);
        if (block.name === 'Bash') add(block.id, filesInCommand(String(block.input?.command ?? ''), root));
      }
    }
  }
  return calls;
}

/** Reads of a file after its first read in the same run. Another line range of the same file counts. */
export function countReads(calls) {
  const perFile = new Map();
  for (const files of calls.values()) for (const f of files) perFile.set(f, (perFile.get(f) ?? 0) + 1);
  const reads = [...perFile.values()].reduce((sum, n) => sum + n, 0);
  return { toolCalls: calls.size, files: perFile.size, reads, rereads: reads - perFile.size };
}

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const round = (n) => Math.round(n * 10) / 10;

export function measure(dbFile, sessionPrefixes) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const where = sessionPrefixes.map(() => 'pl.session_id like ?').join(' or ');
    const args = sessionPrefixes.map((p) => `${p}%`);
    const from = `from runs r join tasks t on t.id = r.task_id join plans pl on pl.id = t.plan_id join projects p on p.id = r.project_id where (${where})`;
    const runs = db.prepare(`select r.task_id taskId, r.kind, r.provider, r.log_path logPath, r.started_at startedAt, r.finished_at finishedAt, p.path root ${from} order by r.started_at`).all(...args);
    if (runs.length === 0) throw new Error(`No runs for session ${sessionPrefixes.join(', ')}`);
    const reviews = db
      .prepare(`select v.task_id taskId, v.status from reviews v join tasks t on t.id = v.task_id join plans pl on pl.id = t.plan_id where (${where}) order by v.created_at`)
      .all(...args);

    const tasks = [...new Set(runs.map((r) => r.taskId))];
    const firstReview = new Map();
    for (const v of reviews) if (!firstReview.has(v.taskId)) firstReview.set(v.taskId, v.status);
    const reviewed = tasks.filter((id) => firstReview.has(id));

    const coder = runs.filter((r) => r.kind !== 'review');
    let missingLogs = 0;
    let idleRuns = 0;
    const measured = [];
    for (const run of coder) {
      const file = run.logPath ? path.join(run.root, run.logPath) : null;
      if (!file || !fs.existsSync(file)) {
        missingLogs += 1;
        continue;
      }
      const counts = countReads(readsInLog(fs.readFileSync(file, 'utf8'), run.root));
      if (counts.toolCalls === 0) idleRuns += 1;
      else measured.push({ ...counts, provider: run.provider });
    }
    const summarize = (list) => ({
      runs: list.length,
      toolCallsPerRun: round(mean(list.map((m) => m.toolCalls))),
      readsPerRun: round(mean(list.map((m) => m.reads))),
      rereadsPerRun: round(mean(list.map((m) => m.rereads))),
      rereadsMedian: median(list.map((m) => m.rereads)),
      rereadsMax: Math.max(0, ...list.map((m) => m.rereads)),
      rereadShare: round((100 * list.reduce((a, m) => a + m.rereads, 0)) / Math.max(1, list.reduce((a, m) => a + m.reads, 0))),
    });
    const minutes = (list) =>
      round(list.reduce((sum, r) => sum + (r.finishedAt ? (Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 60000 : 0), 0));
    const fixRuns = runs.filter((r) => r.kind === 'fix').length;
    return {
      tasks: tasks.length,
      runs: runs.length,
      reviewedTasks: reviewed.length,
      firstReviewPassed: reviewed.filter((id) => firstReview.get(id) === 'pass').length,
      fixRuns,
      fixRunsPerReviewedTask: round(fixRuns / Math.max(1, reviewed.length)),
      extraExecuteRuns: runs.filter((r) => r.kind === 'execute').length - new Set(runs.filter((r) => r.kind === 'execute').map((r) => r.taskId)).size,
      executorMinutes: minutes(coder),
      reviewMinutes: minutes(runs.filter((r) => r.kind === 'review')),
      rereads: summarize(measured),
      rereadsByProvider: Object.fromEntries(
        [...new Set(measured.map((m) => m.provider))].map((p) => [p, summarize(measured.filter((m) => m.provider === p))]),
      ),
      runsWithoutToolCalls: idleRuns,
      missingLogs,
    };
  } finally {
    db.close();
  }
}

function selfTest() {
  const lines = (events) => events.map((e) => `2026-01-01T00:00:00.000Z ${JSON.stringify(e)}`).join('\n');
  const worktree = '/home/u/.dalang/worktrees/p1/task-a';
  const acp = (sessionUpdate, id, kind, extra) => ({ sessionUpdate, toolCallId: id, kind, ...extra });
  const antigravity = lines([
    acp('tool_call', '1', 'read', { locations: [{ path: `${worktree}/src/a.ts` }] }),
    acp('tool_call_update', '1', 'read', { locations: [{ path: `${worktree}/src/a.ts` }] }),
    acp('tool_call', '2', 'execute', { args: { CommandLine: "sed -n '1,20p' src/a.ts && cat README.md" } }),
    acp('tool_call', '3', 'execute', { args: { CommandLine: 'pnpm vitest run src/a.test.ts' } }),
    acp('tool_call', '4', 'edit', { locations: [{ path: `${worktree}/src/a.ts` }] }),
  ]);
  assert.deepEqual(countReads(readsInLog(antigravity)), { toolCalls: 3, files: 2, reads: 3, rereads: 1 });

  const codex = lines([
    { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'cat src/a.ts' } },
    { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'cat src/a.ts' } },
    { type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: "/bin/bash -lc 'rg -n foo src/a.ts ./src/b.ts'" } },
    { type: 'item.completed', item: { id: 'c3', type: 'command_execution', command: 'rg -n foo packages/' } },
  ]);
  assert.deepEqual(countReads(readsInLog(codex)), { toolCalls: 3, files: 2, reads: 3, rereads: 1 });

  // A file named by a test run is not read because its output is piped to tail, and a "|" inside a
  // quoted search pattern does not end the command that reads.
  const shell = (command) => countReads(readsInLog(lines([{ type: 'item.completed', item: { id: 'x', type: 'command_execution', command } }]))).reads;
  assert.equal(shell('pnpm vitest run src/a.test.ts 2>&1 | tail -20'), 0);
  assert.equal(shell('rg -n "foo|bar" src/a.ts | head -5'), 1);
  assert.equal(shell(`/bin/bash -lc "sed -n '1,9p' docs/x.md\ncat package.json"`), 2);
  assert.equal(shell('cd packages/core && git status; wc -l src/a.ts'), 0);
  // Listing file names is not reading them.
  assert.equal(shell("rg --files -g 'AGENTS.md' -g 'src/a.ts'"), 0);
  // Writing and editing a file is not reading it.
  assert.equal(shell("cat > src/a.ts <<'EOF'\ncat src/b.ts\nEOF"), 0);
  assert.equal(shell("sed -i 's/x/y/' src/a.ts"), 0);
  assert.equal(shell('cat src/a.ts > src/copy.ts; grep -c x src/a.ts >> notes.txt 2>&1'), 1);

  const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const claude = lines([
    use('t1', 'Read', { file_path: '/work/proj/src/a.ts' }),
    use('t2', 'Bash', { command: 'head -5 src/a.ts' }),
    use('t3', 'Edit', { file_path: '/work/proj/src/a.ts' }),
  ]);
  assert.deepEqual(countReads(readsInLog(claude, '/work/proj')), { toolCalls: 2, files: 1, reads: 2, rereads: 1 });
  assert.equal(countReads(readsInLog(`[stderr] ${JSON.stringify(use('t9', 'Read', { file_path: 'x.ts' }))}`)).toolCalls, 0);
  console.log('self-test passed');
}

// Importing this file only gives the functions; running it measures.
const argv = process.argv[1] === fileURLToPath(import.meta.url) ? process.argv.slice(2) : null;
if (argv === null) {
  // imported
} else if (argv.includes('--self-test')) {
  selfTest();
} else {
  const option = (name) => argv.flatMap((a, i) => (a === name && argv[i + 1] ? [argv[i + 1]] : []));
  const sessions = option('--session');
  if (sessions.length === 0) {
    console.error('Usage: node scripts/measure-run.mjs --session <id or prefix> [--session ...] [--db <file>] | --self-test');
    process.exit(2);
  }
  const dbFile = option('--db')[0] ?? path.join(process.env.DALANG_HOME || path.join(os.homedir(), '.dalang'), 'dalang.db');
  console.log(JSON.stringify(measure(dbFile, sessions), null, 2));
}
