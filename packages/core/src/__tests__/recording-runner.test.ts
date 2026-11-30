import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliRunner, RunCommandOptions, RunCommandResult } from '../adapters/types.js';
import { RecordingCliRunner, type CliRecording } from '../testing/recording-runner.js';
import { ReplayCliRunner, type ReplayTranscript, type ReplayTurnEntry } from '../testing/replay-runner.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const RECORDINGS_SCRIPT = path.resolve(here, '../../scripts/recordings.mjs');
const TOKEN = 'secret-token-1234567890';

type ReplayScriptEntry =
  | { type: 'expect_outbound'; frame: unknown }
  | { type: 'emit_inbound'; frame: unknown; afterMs?: number }
  | { type: 'exit'; exitCode: number; timedOut?: boolean; idleTimedOut?: boolean; aborted?: boolean };

interface ConvertedTurn extends ReplayTurnEntry {
  entries?: ReplayScriptEntry[];
}

interface LatencyMetricSummary {
  n: number;
  p50_ms: number | null;
  max_ms: number | null;
}

interface LatencyGroupSummary {
  provider: string;
  path: string;
  surface: string;
  turn: string;
  status: string;
  samples: number;
  first_output: LatencyMetricSummary;
  first_token: LatencyMetricSummary;
  first_answer: LatencyMetricSummary;
  total: LatencyMetricSummary;
  startup_initialize: LatencyMetricSummary;
  startup_ready: LatencyMetricSummary;
  startup_signals: Record<string, number>;
}

interface RecordingSetSummary {
  coverage: {
    total_files: number;
    valid: number;
    invalid: number;
    by_status: Record<string, number>;
    missing_metadata: Record<string, number>;
  };
  groups: LatencyGroupSummary[];
}

interface LatencyComparisonEntry {
  provider: string;
  path: string;
  surface: string;
  turn: string;
  coverage: 'matched' | 'baseline_only' | 'v016_only';
  baseline_samples: number;
  v016_samples: number;
  delta_p50_ms: Record<string, number | null>;
  delta_max_ms: Record<string, number | null>;
}

interface LatencyComparisonReport {
  timing_origin: string;
  d9_threshold_ms: number;
  baseline: RecordingSetSummary;
  v016: RecordingSetSummary;
  comparison: LatencyComparisonEntry[];
}

interface RecordingsModule {
  isTurnRecording: (recording: CliRecording | Record<string, unknown>) => boolean;
  reassembleStdinWrites: (rawWrites: Array<{ atMs?: number; data: string }>) => Array<{ atMs?: number; data: string }>;
  convertRecordingToReplayEntries: (recording: CliRecording | Record<string, unknown>) => ReplayScriptEntry[];
  recordingToTranscriptTurn: (recording: CliRecording | Record<string, unknown>) => ConvertedTurn;
  buildTranscriptFromRecordings: (
    recordings: Array<CliRecording | Record<string, unknown>>,
    options?: { name?: string; description?: string; provider?: string | null },
  ) => ReplayTranscript & { turns: ConvertedTurn[] };
  measureRecordings: (recordings: Array<CliRecording | Record<string, unknown> | null>) => LatencyGroupSummary[];
  summarizeRecordingSet: (recordings: Array<CliRecording | Record<string, unknown> | null>) => RecordingSetSummary;
  compareRecordings: (
    baseline: Array<CliRecording | Record<string, unknown> | null>,
    v016: Array<CliRecording | Record<string, unknown> | null>,
  ) => LatencyComparisonReport;
}

const {
  buildTranscriptFromRecordings,
  compareRecordings,
  convertRecordingToReplayEntries,
  isTurnRecording,
  measureRecordings,
  reassembleStdinWrites,
  recordingToTranscriptTurn,
} = (await import(pathToFileURL(RECORDINGS_SCRIPT).href)) as RecordingsModule;

class FakeRunner implements CliRunner {
  readonly supportsInteractiveStdin = true;
  calls: string[] = [];
  async which(binary: string) {
    return `/usr/bin/${binary}`;
  }
  async run(command: string, args: string[], options: RunCommandOptions): Promise<RunCommandResult> {
    this.calls.push(command);
    options.onSpawn?.({ writeStdin: () => {}, endStdin: () => {}, kill: () => {} });
    options.onStdoutLine?.('{"type":"system"}');
    options.onStdoutLine?.(`{"type":"result","token":"${TOKEN}"}`);
    options.onStderrLine?.('warn');
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false };
  }
}

async function readRecordings(dir: string): Promise<CliRecording[]> {
  await vi.waitFor(() => expect(fs.existsSync(dir) && fs.readdirSync(dir).length).toBeTruthy());
  return fs
    .readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as CliRecording);
}

describe('RecordingCliRunner', () => {
  const tempDirs: string[] = [];
  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('records a sandboxed provider turn as a replay entry with timings, stdin, ordered events, and redacted secrets', async () => {
    const dir = makeTempDir('dalang-rec-');
    const inner = new FakeRunner();
    const runner = new RecordingCliRunner(inner, path.join(dir, 'rec'));
    expect(runner.supportsInteractiveStdin).toBe(true);

    const seen: string[] = [];
    let writeStdin: ((data: string) => void) | undefined;
    await runner.run(
      '/usr/bin/bwrap',
      ['--ro-bind', '/', '/', '--', '/usr/bin/claude', '-p', 'hello there', '--model', 'opus'],
      {
        cwd: '/repo',
        env: { DALANG_MCP_TOKEN: TOKEN, HOME: '/home/x' },
        onStdoutLine: (line) => seen.push(line),
        onSpawn: (controls) => {
          writeStdin = controls.writeStdin;
        },
      },
    );
    writeStdin?.(`steer ${TOKEN}`);

    // The caller still gets the raw lines; only the saved copy is redacted.
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain(TOKEN);

    const [rec] = await readRecordings(path.join(dir, 'rec'));
    expect(rec.provider).toBe('claude-code');
    expect(rec.command).toBe('claude');
    expect(rec.match).toEqual({ provider: 'claude-code', model: 'opus' });
    expect(rec.promptHead).toBe('hello there');
    expect(rec.stdoutLines).toHaveLength(2);
    expect(rec.stdoutTimesMs).toHaveLength(2);
    expect(rec.firstStdoutMs).not.toBeNull();
    expect(rec.stderrLines).toEqual(['warn']);
    expect(rec.exitCode).toBe(0);
    expect(rec.events?.map((e) => e.direction)).toEqual(['stdout', 'stdout', 'stdin']);
    expect(JSON.stringify(rec)).not.toContain(TOKEN);
    expect(fs.statSync(path.join(dir, 'rec', fs.readdirSync(path.join(dir, 'rec'))[0])).mode & 0o777).toBe(0o600);
  });

  it('passes non-provider commands through without recording', async () => {
    const dir = makeTempDir('dalang-rec-');
    const inner = new FakeRunner();
    const runner = new RecordingCliRunner(inner, path.join(dir, 'rec'));
    await runner.run('/usr/bin/git', ['status'], { cwd: '/repo' });
    expect(inner.calls).toEqual(['/usr/bin/git']);
    await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(path.join(dir, 'rec'))).toBe(false);
  });

  it('records cross-direction order accurately even when stdin writes and stdout replies happen synchronously in the same millisecond', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const dir = makeTempDir('dalang-rec-sync-');
    const recDir = path.join(dir, 'rec');

    const syncProtocolRunner: CliRunner = {
      supportsInteractiveStdin: true,
      async which(binary) {
        return `/usr/bin/${binary}`;
      },
      async run(_command, _args, options) {
        const sendStdout = (obj: unknown) => options.onStdoutLine?.(JSON.stringify(obj));
        options.onSpawn?.({
          writeStdin: (data) => {
            for (const line of data.split(/\r?\n/)) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as { id?: number; method?: string };
              if (msg.method === 'initialize') {
                sendStdout({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex' } });
              } else if (msg.method === 'thread/start') {
                sendStdout({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 't-sync' } } });
              }
            }
          },
          endStdin: () => {},
          kill: () => {},
        });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false };
      },
    };

    const recorder = new RecordingCliRunner(syncProtocolRunner, recDir);
    let controls: { writeStdin: (data: string) => void } | undefined;
    await recorder.run('/usr/bin/codex', ['app-server'], {
      cwd: '/repo',
      interactiveStdin: true,
      onSpawn: (c) => {
        controls = c;
        c.writeStdin('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n');
      },
      onStdoutLine: (line) => {
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id === 1) {
          controls?.writeStdin('{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"cwd":"/repo"}}\n');
        }
      },
    });

    const [rec] = await readRecordings(recDir);
    expect(rec.events?.map((e) => e.direction)).toEqual(['stdin', 'stdout', 'stdin', 'stdout']);

    const entries = convertRecordingToReplayEntries(rec);
    expect(entries).toEqual([
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { userAgent: 'codex' } } },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd: '/repo' } } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 2, result: { thread: { id: 't-sync' } } } },
      { type: 'exit', exitCode: 0 },
    ]);
  });

  it('records stdin_end so an unterminated stdin frame closed before stdout stays ordered before its response', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(1000);
    const dir = makeTempDir('dalang-rec-stdin-end-');
    const recDir = path.join(dir, 'rec');

    const eofProtocolRunner: CliRunner = {
      supportsInteractiveStdin: true,
      async which(binary) {
        return `/usr/bin/${binary}`;
      },
      async run(_command, _args, options) {
        let pending = '';
        options.onSpawn?.({
          writeStdin: (data) => {
            pending += data;
          },
          endStdin: () => {
            const req = JSON.parse(pending) as { id: number };
            options.onStdoutLine?.(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }));
          },
          kill: () => {},
        });
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false };
      },
    };

    const recorder = new RecordingCliRunner(eofProtocolRunner, recDir);
    await recorder.run('/usr/bin/codex', ['app-server'], {
      cwd: '/repo',
      interactiveStdin: true,
      onSpawn: (controls) => {
        controls.writeStdin('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
        controls.endStdin();
      },
    });

    const [rec] = await readRecordings(recDir);
    expect(rec.events?.map((e) => e.direction)).toEqual(['stdin', 'stdin_end', 'stdout']);

    const entries = convertRecordingToReplayEntries(rec);
    expect(entries).toEqual([
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { ok: true } } },
      { type: 'exit', exitCode: 0 },
    ]);
  });
});

describe('recordings.mjs linear replay converter', () => {
  const tempDirs: string[] = [];
  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('converts recorded cross-direction events into linear expect_outbound, emit_inbound with optional afterMs, and exit', () => {
    const recording = {
      file: '01-codex-app-server.json',
      provider: 'codex',
      command: 'codex',
      args: ['app-server'],
      match: { provider: 'codex', model: 'gpt-6.2-sol' },
      events: [
        { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
        { direction: 'stdout', atMs: 17, data: '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex"}}' },
        { direction: 'stdin', atMs: 17, data: '{"jsonrpc":"2.0","method":"initialized","params":{}}\n' },
        { direction: 'stdin', atMs: 17, data: '{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"cwd":"/repo"}}\n' },
        // Same millisecond as previous stdin write -> afterMs omitted (0ms delay), order preserved from events.
        { direction: 'stdout', atMs: 17, data: '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"t1"}}}' },
        { direction: 'stdout', atMs: 42, data: '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"t1"}}' },
      ],
      stdoutLines: [
        '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex"}}',
        '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"t1"}}}',
        '{"jsonrpc":"2.0","method":"turn/completed","params":{"threadId":"t1"}}',
      ],
      stdoutTimesMs: [17, 17, 42],
      stdinWrites: [
        { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
        { atMs: 17, data: '{"jsonrpc":"2.0","method":"initialized","params":{}}\n' },
        { atMs: 17, data: '{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{"cwd":"/repo"}}\n' },
      ],
      stderrLines: [],
      exitCode: 0,
      timedOut: false,
      idleTimedOut: false,
      aborted: false,
    };

    const turn = recordingToTranscriptTurn(recording);
    expect(turn.id).toBe('01-codex-app-server');
    expect(turn.match).toEqual({ provider: 'codex', model: 'gpt-6.2-sol' });
    expect(turn.stdoutLines).toHaveLength(3);
    expect(turn.exitCode).toBe(0);
    expect(turn.entries).toEqual([
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { userAgent: 'codex' } }, afterMs: 12 },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', method: 'initialized', params: {} } },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd: '/repo' } } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 2, result: { thread: { id: 't1' } } } },
      {
        type: 'emit_inbound',
        frame: { jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 't1' } },
        afterMs: 25,
      },
      { type: 'exit', exitCode: 0 },
    ]);
  });

  it('preserves non-zero exit code and termination flags on the exit entry', () => {
    const recording = {
      id: 'aborted-acp',
      provider: 'antigravity',
      args: ['acp'],
      events: [
        { direction: 'stdin', atMs: 2, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
        { direction: 'stdout', atMs: 10, data: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}' },
        { direction: 'stdin', atMs: 15, data: '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"s1"}}\n' },
      ],
      stderrLines: ['cancelled'],
      exitCode: 130,
      aborted: true,
    };

    const entries = convertRecordingToReplayEntries(recording);
    expect(entries.at(-1)).toEqual({ type: 'exit', exitCode: 130, aborted: true });
  });

  it('omits afterMs when events lack timestamps and preserves raw non-JSON lines alongside JSON frames', () => {
    const entries = convertRecordingToReplayEntries({
      id: 'untimed-and-plain',
      provider: 'codex',
      events: [
        { direction: 'stdout', data: 'Starting app-server...' },
        { direction: 'stdin', data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' },
        { direction: 'stdout', data: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}' },
      ],
      exitCode: 0,
    });

    expect(entries).toEqual([
      { type: 'emit_inbound', frame: 'Starting app-server...' },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { ok: true } } },
      { type: 'exit', exitCode: 0 },
    ]);
  });

  it('converts a single-sided legacy interactive recording with stdinWrites and empty stdoutLines', () => {
    const entries = convertRecordingToReplayEntries({
      id: 'crashed-before-reply',
      provider: 'codex',
      stdinWrites: [{ atMs: 4, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
      stdoutLines: [],
      stdoutTimesMs: [],
      stderrLines: ['sandbox error'],
      exitCode: 1,
      timedOut: true,
    });

    expect(entries).toEqual([
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
      { type: 'exit', exitCode: 1, timedOut: true },
    ]);
  });

  it('reassembles chunked stdin writes across calls, packed lines, CRLF splits, and interleaved stdout', () => {
    expect(
      reassembleStdinWrites([
        { atMs: 5, data: '{"id":1,' },
        { atMs: 8, data: '"method":"initialize"}\r' },
        { atMs: 9, data: '\n{"id":2,"method":"ping"}\n{"id":3,' },
        { atMs: 14, data: '"method":"done"}' },
      ]),
    ).toEqual([
      { atMs: 9, data: '{"id":1,"method":"initialize"}' },
      { atMs: 9, data: '{"id":2,"method":"ping"}' },
      { atMs: 14, data: '{"id":3,"method":"done"}' },
    ]);

    const recording = {
      id: 'interleaved-chunks',
      provider: 'claude-code',
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json'],
      events: [
        // First half of stdin frame arrives at 5ms; stdout arrives at 10ms before stdin frame completes at 14ms.
        { direction: 'stdin', atMs: 5, data: '{"type":"user","message":' },
        { direction: 'stdout', atMs: 10, data: '{"type":"system","subtype":"init","session_id":"c1"}' },
        { direction: 'stdin', atMs: 14, data: '{"role":"user","content":"Hello"}}\r\n{"type":"control_request",' },
        { direction: 'stdin', atMs: 20, data: '"request_id":"req-1","request":{"subtype":"interrupt"}}\n' },
        { direction: 'stdout', atMs: 35, data: '{"type":"result","subtype":"error","is_error":true,"session_id":"c1"}' },
      ],
      exitCode: 0,
    };

    const entries = convertRecordingToReplayEntries(recording);
    expect(entries).toEqual([
      {
        type: 'emit_inbound',
        frame: { type: 'system', subtype: 'init', session_id: 'c1' },
        afterMs: 10,
      },
      {
        type: 'expect_outbound',
        frame: { type: 'user', message: { role: 'user', content: 'Hello' } },
      },
      {
        type: 'expect_outbound',
        frame: { type: 'control_request', request_id: 'req-1', request: { subtype: 'interrupt' } },
      },
      {
        type: 'emit_inbound',
        frame: { type: 'result', subtype: 'error', is_error: true, session_id: 'c1' },
        afterMs: 15,
      },
      { type: 'exit', exitCode: 0 },
    ]);
  });

  it('supports legacy recordings without events when timestamps are strictly unambiguous and preserves non-interactive replay', async () => {
    const dir = makeTempDir('dalang-rec-legacy-');
    const recDir = path.join(dir, 'rec');
    fs.mkdirSync(recDir, { recursive: true });

    // 1. Legacy non-interactive one-shot recording (no events, empty stdinWrites)
    const legacyNonInteractive = {
      recordedAt: '2026-11-25T10:00:00.000Z',
      provider: 'claude-code',
      command: 'claude',
      args: ['-p', 'Summarize README', '--model', 'opus'],
      cwd: '/repo',
      promptHead: 'Summarize README',
      durationMs: 120,
      firstStdoutMs: 40,
      match: { provider: 'claude-code', model: 'opus' },
      stdoutLines: [
        '{"type":"system","subtype":"init","session_id":"legacy-s1"}',
        '{"type":"result","subtype":"success","session_id":"legacy-s1","result":"All good"}',
      ],
      stdoutTimesMs: [40, 115],
      stderrLines: [],
      stdinWrites: [],
      exitCode: 0,
      timedOut: false,
      idleTimedOut: false,
      aborted: false,
    };

    // 2. Legacy interactive recording (no events, chunked stdinWrites, unambiguous strictly separated timestamps)
    const legacyInteractive = {
      recordedAt: '2026-11-25T10:01:00.000Z',
      provider: 'codex',
      command: 'codex',
      args: ['app-server'],
      cwd: '/repo',
      promptHead: 'app-server',
      durationMs: 60,
      firstStdoutMs: 15,
      match: { provider: 'codex' },
      stdinWrites: [
        { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize",' },
        { atMs: 8, data: '"params":{"clientInfo":{"name":"dalang"}}}\n' },
        { atMs: 18, data: '{"jsonrpc":"2.0","method":"initialized","params":{}}\n{"jsonrpc":"2.0","id":2,"method":"thread/start",' },
        { atMs: 20, data: '"params":{"cwd":"/repo"}}\n' },
      ],
      stdoutLines: [
        '{"jsonrpc":"2.0","id":1,"result":{"userAgent":"codex"}}',
        '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"legacy-t1"}}}',
      ],
      stdoutTimesMs: [15, 28],
      stderrLines: [],
      exitCode: 0,
      timedOut: false,
      idleTimedOut: false,
      aborted: false,
    };

    // 3. Codex rate-limit health probe (must be filtered out by isTurnRecording)
    const codexRateLimitProbe = {
      recordedAt: '2026-11-25T09:59:00.000Z',
      provider: 'codex',
      command: 'codex',
      args: ['app-server'],
      stdinWrites: [
        { atMs: 2, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
        { atMs: 6, data: '{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}\n' },
      ],
      stdoutLines: [
        '{"jsonrpc":"2.0","id":1,"result":{}}',
        '{"jsonrpc":"2.0","id":2,"result":{"rateLimits":{}}}',
      ],
      stdoutTimesMs: [4, 10],
      stderrLines: [],
      exitCode: 0,
    };

    expect(isTurnRecording(codexRateLimitProbe)).toBe(false);
    expect(isTurnRecording(legacyInteractive)).toBe(true);

    fs.writeFileSync(path.join(recDir, '00-probe.json'), JSON.stringify(codexRateLimitProbe));
    fs.writeFileSync(path.join(recDir, '01-oneshot.json'), JSON.stringify(legacyNonInteractive));
    fs.writeFileSync(path.join(recDir, '02-interactive.json'), JSON.stringify(legacyInteractive));

    const output = execFileSync(process.execPath, [RECORDINGS_SCRIPT, 'transcript', recDir, 'mixed-legacy'], {
      encoding: 'utf8',
    });
    const transcript = JSON.parse(output) as ReplayTranscript & {
      turns: Array<ReplayTranscript['turns'][number] & { entries?: unknown[] }>;
    };
    expect(transcript.name).toBe('mixed-legacy');
    expect(transcript.turns).toHaveLength(2);

    // Non-interactive turn keeps the existing format without `entries` and runs through ReplayCliRunner.
    const [oneshotTurn, interactiveTurn] = transcript.turns;
    expect(oneshotTurn.id).toBe('01-oneshot');
    expect(oneshotTurn.entries).toBeUndefined();
    expect(oneshotTurn.stdoutLines).toEqual(legacyNonInteractive.stdoutLines);

    const replayRunner = new ReplayCliRunner({ name: 'oneshot-only', turns: [oneshotTurn], binaries: ['claude'] });
    const replayRes = await replayRunner.run('/usr/local/bin/claude', ['-p', 'Summarize README', '--model', 'opus'], {
      cwd: dir,
    });
    expect(replayRes.exitCode).toBe(0);
    expect(replayRes.stdout).toContain('All good');

    // Legacy interactive turn is converted cleanly to linear entries.
    expect(interactiveTurn.id).toBe('02-interactive');
    expect(interactiveTurn.entries).toEqual([
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'dalang' } } } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { userAgent: 'codex' } }, afterMs: 7 },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', method: 'initialized', params: {} } },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd: '/repo' } } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 2, result: { thread: { id: 'legacy-t1' } } }, afterMs: 8 },
      { type: 'exit', exitCode: 0 },
    ]);

    // --provider filter works via CLI.
    const codexOnly = JSON.parse(
      execFileSync(process.execPath, [RECORDINGS_SCRIPT, 'transcript', recDir, 'codex-only', '--provider', 'codex'], {
        encoding: 'utf8',
      }),
    ) as ReplayTranscript;
    expect(codexOnly.turns.map((t) => t.id)).toEqual(['02-interactive']);

    // summary command still works and classifies codex rate-limit probe as health.
    const summaryOut = execFileSync(process.execPath, [RECORDINGS_SCRIPT, 'summary', recDir], {
      encoding: 'utf8',
    });
    expect(summaryOut).toContain('codex health');
    expect(summaryOut).toContain('codex codex app-server');
    expect(summaryOut).toContain('claude-code claude -p');
  });

  it('places an unterminated stdin frame at stdin_end before subsequent stdout and computes afterMs from stdin_end', () => {
    const entries = convertRecordingToReplayEntries({
      id: 'unterminated-with-stdin-end',
      provider: 'codex',
      events: [
        { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,' },
        { direction: 'stdout', atMs: 9, data: '{"jsonrpc":"2.0","method":"server/ready"}' },
        { direction: 'stdin', atMs: 12, data: '"method":"initialize"}' },
        { direction: 'stdin_end', atMs: 15 },
        { direction: 'stdout', atMs: 27, data: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}' },
      ],
      exitCode: 0,
    });

    expect(entries).toEqual([
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', method: 'server/ready' }, afterMs: 9 },
      { type: 'expect_outbound', frame: { jsonrpc: '2.0', id: 1, method: 'initialize' } },
      { type: 'emit_inbound', frame: { jsonrpc: '2.0', id: 1, result: { ok: true } }, afterMs: 12 },
      { type: 'exit', exitCode: 0 },
    ]);
  });

  it('fails clearly for interactive inputs that lack a trustworthy cross-direction ordering', () => {
    // 0a. Unterminated stdin frame followed by stdout without newline or stdin_end in `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'unterminated-before-stdout',
        provider: 'codex',
        events: [
          { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' },
          { direction: 'stdout', atMs: 12, data: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}' },
        ],
        exitCode: 0,
      }),
    ).toThrow(/unterminated stdin frame is followed by stdout/i);

    // 0b. Unterminated stdin frame followed by stdout in legacy recording without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'legacy-unterminated-before-stdout',
        provider: 'codex',
        stdinWrites: [{ atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' }],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{"ok":true}}'],
        stdoutTimesMs: [12],
        exitCode: 0,
      }),
    ).toThrow(/unterminated stdin frame is followed by stdout/i);

    // 0c. Partial stdin write after interleaved stdout without newline or stdin_end in `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'partial-after-interleaved-stdout',
        provider: 'codex',
        events: [
          { direction: 'stdin', atMs: 5, data: '{"id":' },
          { direction: 'stdout', atMs: 9, data: 'ready' },
          { direction: 'stdin', atMs: 12, data: '1}' },
        ],
        exitCode: 0,
      }),
    ).toThrow(/unterminated stdin frame is followed by stdout/i);

    // 0d. Partial stdin write after interleaved stdout without newline in legacy recording
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'legacy-partial-after-interleaved-stdout',
        provider: 'codex',
        stdinWrites: [
          { atMs: 5, data: '{"id":' },
          { atMs: 12, data: '1}' },
        ],
        stdoutLines: ['ready'],
        stdoutTimesMs: [9],
        exitCode: 0,
      }),
    ).toThrow(/unterminated stdin frame is followed by stdout/i);

    // 1. Cross-direction timestamp tie without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'tied-timestamps',
        provider: 'codex',
        stdinWrites: [{ atMs: 10, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
        stdoutTimesMs: [10],
        exitCode: 0,
      }),
    ).toThrow(/ambiguous cross-direction ordering at 10ms/i);

    // 2. Missing stdoutTimesMs without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'missing-stdout-times',
        provider: 'codex',
        stdinWrites: [{ atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
        exitCode: 0,
      }),
    ).toThrow(/missing or incomplete stdoutTimesMs/i);

    // 3. Missing stdin write timestamp on completing chunk without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'missing-stdin-time',
        provider: 'codex',
        stdinWrites: [
          { atMs: 5, data: '{"jsonrpc":"2.0","id":1,' },
          { data: '"method":"initialize"}\n' },
        ],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
        stdoutTimesMs: [15],
        exitCode: 0,
      }),
    ).toThrow(/missing or invalid stdinWrites\[1\]\.atMs/i);

    // 4. Non-monotonic stdout timestamps without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'non-monotonic-stdout',
        provider: 'codex',
        stdinWrites: [{ atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}', '{"jsonrpc":"2.0","method":"done"}'],
        stdoutTimesMs: [20, 12],
        exitCode: 0,
      }),
    ).toThrow(/non-monotonic stdoutTimesMs/i);

    // 5. Non-monotonic stdin timestamps without `events`
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'non-monotonic-stdin',
        provider: 'codex',
        stdinWrites: [
          { atMs: 25, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' },
          { atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"thread/start"}\n' },
        ],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
        stdoutTimesMs: [30],
        exitCode: 0,
      }),
    ).toThrow(/non-monotonic stdinWrites/i);

    // 6. Contradictory/empty events array when stdinWrites has interactive frames
    expect(() =>
      buildTranscriptFromRecordings([
        {
          id: 'empty-events',
          provider: 'codex',
          args: ['app-server'],
          events: [],
          stdinWrites: [{ atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
          stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
          stdoutTimesMs: [15],
          exitCode: 0,
        },
      ]),
    ).toThrow(/events stdin payload does not match stdinWrites/i);

    // 7. Malformed event direction
    expect(() =>
      convertRecordingToReplayEntries({
        id: 'bad-direction',
        provider: 'codex',
        events: [{ direction: 'stderr', atMs: 5, data: 'oops' }],
        exitCode: 0,
      }),
    ).toThrow(/invalid event direction at index 0/i);

    // 8. CLI exits non-zero with a clear diagnostic message on stderr for untrustworthy interactive input
    const dir = makeTempDir('dalang-rec-untrustworthy-');
    fs.writeFileSync(
      path.join(dir, '01-ambiguous.json'),
      JSON.stringify({
        provider: 'codex',
        command: 'codex',
        args: ['app-server'],
        stdinWrites: [{ atMs: 10, data: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n' }],
        stdoutLines: ['{"jsonrpc":"2.0","id":1,"result":{}}'],
        stdoutTimesMs: [10],
        stderrLines: [],
        exitCode: 0,
      }),
    );

    const cliRes = spawnSync(process.execPath, [RECORDINGS_SCRIPT, 'transcript', dir, 'bad-case'], {
      encoding: 'utf8',
    });
    expect(cliRes.status).toBe(1);
    expect(cliRes.stdout).toBe('');
    expect(cliRes.stderr).toMatch(/01-ambiguous\.json.*ambiguous cross-direction ordering at 10ms/i);
  });
});

describe('offline latency comparison', () => {
  const tempDirs: string[] = [];
  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('compares baseline and v0.16 across all three providers, legacy recordings, probes, failures, and redacts all private content', () => {
    const root = makeTempDir('dalang-measure-');
    const baseline = path.join(root, 'baseline');
    const current = path.join(root, 'current');
    fs.mkdirSync(baseline);
    fs.mkdirSync(current);

    const fixture = JSON.parse(
      fs.readFileSync(path.join(here, 'fixtures/replays/session-protocols.json'), 'utf8'),
    ) as {
      turns: Array<{ id: string; match: { provider: string }; entries: Array<{ type: string; frame?: unknown }> }>;
    };

    const argsForFixtureTurn = (turnId: string, provider: string): string[] => {
      if (provider === 'claude-code') {
        return turnId.includes('resume')
          ? ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--resume', 'claude-sess-1']
          : ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'];
      }
      if (provider === 'codex') return ['app-server'];
      return ['acp', '--stdio'];
    };

    const writeFixtureTurn = (
      dir: string,
      fileName: string,
      turn: { id: string; match: { provider: string }; entries: Array<{ type: string; frame?: unknown }> },
      stepMs: number,
      meta: { path?: string; surface?: string },
    ) => {
      let time = 0;
      const events = turn.entries
        .filter((e) => e.type !== 'exit')
        .map((e) => ({
          direction: e.type === 'expect_outbound' ? 'stdin' : 'stdout',
          atMs: (time += stepMs),
          data: JSON.stringify(e.frame) + (e.type === 'expect_outbound' ? '\n' : ''),
        }));
      fs.writeFileSync(
        path.join(dir, fileName),
        JSON.stringify({
          provider: turn.match.provider,
          args: argsForFixtureTurn(turn.id, turn.match.provider),
          events,
          exitCode: 0,
          durationMs: time + stepMs,
          ...meta,
          promptHead: TOKEN,
          stderrLines: [`stderr-${TOKEN}`],
        }),
      );
    };

    // Baseline: all 6 turns from session-protocols.json (all 3 providers, first + resumed) at 20ms/step.
    for (const [i, turn] of fixture.turns.entries()) {
      writeFixtureTurn(baseline, `${i}-${turn.id}-${TOKEN}.json`, turn, 20, { path: 'ask', surface: 'room' });
    }

    // v0.16: matching Codex first + Antigravity resumed turns at faster 10ms/step, plus legacy, probes, failures, invalid.
    const codexNew = fixture.turns.find((t) => t.id === 'codex-new-turn')!;
    const agyResume = fixture.turns.find((t) => t.id === 'antigravity-resume-turn')!;
    writeFixtureTurn(current, '00-codex-fast.json', codexNew, 10, { path: 'ask', surface: 'room' });
    writeFixtureTurn(current, '01-agy-fast.json', agyResume, 10, { path: 'ask', surface: 'room' });

    // Legacy recordings across all 3 providers (no `events` array, no path/surface metadata).
    fs.writeFileSync(
      path.join(current, '02-legacy-codex-unknown-turn.json'),
      JSON.stringify({
        provider: 'codex',
        args: [],
        stdoutLines: [
          '{"type":"thread.started","thread_id":"t-leg-1"}',
          `{"type":"item.completed","item":{"type":"agent_message","text":"${TOKEN}"}}`,
        ],
        stdoutTimesMs: [20, 40],
        firstStdoutMs: 20,
        durationMs: 50,
        exitCode: 0,
      }),
    );
    fs.writeFileSync(
      path.join(current, '03-legacy-agy-resumed.json'),
      JSON.stringify({
        provider: 'antigravity',
        args: ['--output-format', 'stream-json', '--conversation', 'c-9', `-p=${TOKEN}`],
        stdoutLines: [
          '{"type":"thinking","text":"thinking first"}',
          `{"type":"message","role":"assistant","text":"answer ${TOKEN}"}`,
          `{"response":"answer ${TOKEN}"}`,
        ],
        stdoutTimesMs: [15, 35, 45],
        firstStdoutMs: 15,
        durationMs: 55,
        exitCode: 0,
        path: 'quick',
        surface: 'web',
      }),
    );
    fs.writeFileSync(
      path.join(current, '04-legacy-claude-oneshot.json'),
      JSON.stringify({
        provider: 'claude-code',
        args: ['-p', TOKEN, '--output-format', 'stream-json'],
        stdoutLines: [
          '{"type":"system","subtype":"init","session_id":"cl-leg-1"}',
          `{"type":"result","subtype":"success","session_id":"cl-leg-1","result":"${TOKEN}"}`,
        ],
        stdoutTimesMs: [18, 60],
        firstStdoutMs: 18,
        durationMs: 70,
        exitCode: 0,
        path: 'full',
        surface: 'room',
      }),
    );

    // Probes, failures, unknown status, and invalid JSON (including secret values in unallowed fields).
    fs.writeFileSync(
      path.join(current, '05-probe.json'),
      JSON.stringify({ provider: 'codex', args: ['--version'], exitCode: 0, durationMs: 12 }),
    );
    fs.writeFileSync(
      path.join(current, '06-failure-exit.json'),
      JSON.stringify({ provider: 'claude-code', args: ['-p', 'hi'], exitCode: 1, stderrLines: [TOKEN] }),
    );
    fs.writeFileSync(
      path.join(current, '07-failure-protocol.json'),
      JSON.stringify({
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        events: [
          { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { direction: 'stdout', atMs: 15, data: '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"secret"}}' },
        ],
        exitCode: 0,
        durationMs: 25,
      }),
    );
    fs.writeFileSync(
      path.join(current, '08-unknown-fields.json'),
      JSON.stringify({ provider: TOKEN, path: TOKEN, surface: TOKEN, turn: TOKEN }),
    );
    fs.writeFileSync(path.join(current, '09-invalid.json'), '{');
    fs.writeFileSync(path.join(current, '10-array.json'), '["not-a-recording"]');

    const output = execFileSync(process.execPath, [RECORDINGS_SCRIPT, 'measure', baseline, current], {
      encoding: 'utf8',
    });

    // Privacy check: no prompt, raw output, filename, stderr, or secret anywhere in the report.
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain('Start claude');
    expect(output).not.toContain('Codex new turn complete');
    expect(output).not.toContain('Antigravity resumed turn complete');
    expect(output).not.toContain('00-codex-fast.json');
    expect(output).not.toContain('thinking first');

    const report = JSON.parse(output) as LatencyComparisonReport;
    expect(report.timing_origin).toBe('runner_invocation');
    expect(report.d9_threshold_ms).toBe(1500);

    // Baseline covers all 3 providers with both first and resumed turns.
    expect(report.baseline.coverage).toEqual({
      total_files: 6,
      valid: 6,
      invalid: 0,
      by_status: { success: 6, probe: 0, failed: 0, unknown: 0 },
      missing_metadata: { provider: 0, path: 0, surface: 0, turn: 0 },
    });
    expect(report.baseline.groups.map((g) => `${g.provider}:${g.turn}`)).toEqual([
      'antigravity:first',
      'antigravity:resumed',
      'claude-code:first',
      'claude-code:resumed',
      'codex:first',
      'codex:resumed',
    ]);

    // Codex new turn distinguishes handshake (`initialize` @ 40ms, `thread/start` @ 100ms) from first token (`item/agentMessage/delta` @ 200ms).
    const codexBase = report.baseline.groups.find((g) => g.provider === 'codex' && g.turn === 'first')!;
    expect(codexBase.first_output).toEqual({ n: 1, p50_ms: 40, max_ms: 40 });
    expect(codexBase.startup_initialize).toEqual({ n: 1, p50_ms: 40, max_ms: 40 });
    expect(codexBase.startup_ready).toEqual({ n: 1, p50_ms: 100, max_ms: 100 });
    expect(codexBase.startup_signals).toEqual({ initialize_response: 1, session_response: 1 });
    expect(codexBase.first_token.p50_ms).toBeGreaterThan(codexBase.startup_ready.p50_ms!);
    expect(codexBase.first_answer.p50_ms).toBe(codexBase.first_token.p50_ms);

    // Claude non-streaming session fixture: handshake (`system/init`) is distinguished from completed answer; no token delta and no RPC initialize.
    const claudeBase = report.baseline.groups.find((g) => g.provider === 'claude-code' && g.turn === 'first')!;
    expect(claudeBase.first_output).toEqual({ n: 1, p50_ms: 40, max_ms: 40 });
    expect(claudeBase.startup_initialize).toEqual({ n: 0, p50_ms: null, max_ms: null });
    expect(claudeBase.startup_ready).toEqual({ n: 1, p50_ms: 40, max_ms: 40 });
    expect(claudeBase.startup_signals).toEqual({ system_init: 1 });
    expect(claudeBase.first_token).toEqual({ n: 0, p50_ms: null, max_ms: null });
    expect(claudeBase.first_answer.p50_ms).toBeGreaterThan(claudeBase.first_output.p50_ms!);

    // Antigravity resumed turn: initialize @ 40ms, session/resume @ 80ms, first token after session/prompt @ 120ms.
    const agyBase = report.baseline.groups.find((g) => g.provider === 'antigravity' && g.turn === 'resumed')!;
    expect(agyBase.startup_initialize.p50_ms).toBe(40);
    expect(agyBase.startup_ready.p50_ms).toBe(80);
    expect(agyBase.first_token.p50_ms).toBe(120);

    // v0.16 coverage counts probes, failures, unknown status, and invalid JSON files separately.
    expect(report.v016.coverage).toEqual({
      total_files: 11,
      valid: 9,
      invalid: 2,
      by_status: { success: 5, probe: 1, failed: 2, unknown: 1 },
      missing_metadata: { provider: 1, path: 4, surface: 4, turn: 3 },
    });

    // Legacy recordings across all 3 providers preserve honest unknown metadata and extract accurate timings.
    const legacyCodex = report.v016.groups.find(
      (g) => g.provider === 'codex' && g.turn === 'unknown' && g.status === 'success',
    )!;
    expect(legacyCodex).toMatchObject({
      path: 'unknown',
      surface: 'unknown',
      turn: 'unknown',
      status: 'success',
      samples: 1,
      first_output: { n: 1, p50_ms: 20, max_ms: 20 },
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 1, p50_ms: 40, max_ms: 40 },
      total: { n: 1, p50_ms: 50, max_ms: 50 },
      startup_initialize: { n: 0, p50_ms: null, max_ms: null },
      startup_ready: { n: 1, p50_ms: 20, max_ms: 20 },
      startup_signals: { thread_started: 1 },
    });

    const legacyAgy = report.v016.groups.find((g) => g.provider === 'antigravity' && g.path === 'quick')!;
    expect(legacyAgy).toMatchObject({
      surface: 'web',
      turn: 'resumed',
      status: 'success',
      samples: 1,
      first_output: { n: 1, p50_ms: 15, max_ms: 15 },
      first_token: { n: 1, p50_ms: 35, max_ms: 35 },
      first_answer: { n: 1, p50_ms: 35, max_ms: 35 },
      total: { n: 1, p50_ms: 55, max_ms: 55 },
      startup_initialize: { n: 0, p50_ms: null, max_ms: null },
      startup_ready: { n: 0, p50_ms: null, max_ms: null },
      startup_signals: {},
    });

    const legacyClaude = report.v016.groups.find((g) => g.provider === 'claude-code' && g.path === 'full')!;
    expect(legacyClaude).toMatchObject({
      surface: 'room',
      turn: 'first',
      status: 'success',
      samples: 1,
      first_output: { n: 1, p50_ms: 18, max_ms: 18 },
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 1, p50_ms: 60, max_ms: 60 },
      total: { n: 1, p50_ms: 70, max_ms: 70 },
      startup_ready: { n: 1, p50_ms: 18, max_ms: 18 },
      startup_signals: { system_init: 1 },
    });

    // Probes, failures, and unknown groups carry zero timing samples.
    for (const nonSuccess of report.v016.groups.filter((g) => g.status !== 'success')) {
      expect(nonSuccess.first_output).toEqual({ n: 0, p50_ms: null, max_ms: null });
      expect(nonSuccess.first_token).toEqual({ n: 0, p50_ms: null, max_ms: null });
      expect(nonSuccess.total).toEqual({ n: 0, p50_ms: null, max_ms: null });
      expect(nonSuccess.startup_initialize).toEqual({ n: 0, p50_ms: null, max_ms: null });
    }

    // Offline comparison computes negative deltas for faster matched groups and labels unmatched coverage.
    const matchedCodex = report.comparison.find(
      (c) => c.provider === 'codex' && c.path === 'ask' && c.surface === 'room' && c.turn === 'first',
    )!;
    expect(matchedCodex.coverage).toBe('matched');
    expect(matchedCodex.baseline_samples).toBe(1);
    expect(matchedCodex.v016_samples).toBe(1);
    expect(matchedCodex.delta_p50_ms.first_output).toBe(-20);
    expect(matchedCodex.delta_p50_ms.startup_initialize).toBe(-20);
    expect(matchedCodex.delta_p50_ms.startup_ready).toBe(-50);
    expect(matchedCodex.delta_p50_ms.first_token).toBe(-100);
    expect(matchedCodex.delta_p50_ms.total).toBe(-130);

    const baselineOnlyClaude = report.comparison.find(
      (c) => c.provider === 'claude-code' && c.path === 'ask' && c.turn === 'first',
    )!;
    expect(baselineOnlyClaude.coverage).toBe('baseline_only');
    expect(baselineOnlyClaude.delta_p50_ms.total).toBeNull();

    const v016OnlyLegacy = report.comparison.find((c) => c.provider === 'antigravity' && c.path === 'quick')!;
    expect(v016OnlyLegacy.coverage).toBe('v016_only');
    expect(v016OnlyLegacy.delta_p50_ms.total).toBeNull();
  });

  it('distinguishes handshakes, thinking deltas, ACP session/load replay history, same-ms initialize, and missing timestamps', () => {
    const groups = measureRecordings([
      // 1. Antigravity ACP session/load replays a historical agent_message_chunk BEFORE session/prompt.
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        path: 'Ask',
        surface: 'Room',
        events: [
          { direction: 'stdin', atMs: 10, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          // Same-ms initialize response must still be recognized via event order.
          { direction: 'stdout', atMs: 10, data: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}' },
          { direction: 'stdin', atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s1"}}\n' },
          {
            direction: 'stdout',
            atMs: 25,
            data: '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"old history"}}}}',
          },
          { direction: 'stdout', atMs: 30, data: '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}' },
          { direction: 'stdin', atMs: 35, data: '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"now"}]}}\n' },
          {
            direction: 'stdout',
            atMs: 50,
            data: '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","title":"Read"}}}',
          },
          {
            direction: 'stdout',
            atMs: 95,
            data: '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"fresh token"}}}}',
          },
          { direction: 'stdout', atMs: 110, data: '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}' },
        ],
        exitCode: 0,
        durationMs: 120,
      },
      // 2. Claude streaming turn with system/init + thinking_delta + text_delta.
      {
        provider: 'claude-code',
        args: ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages'],
        path: 'ask',
        surface: 'web',
        events: [
          { direction: 'stdin', atMs: 2, data: '{"type":"user","message":{"role":"user","content":"hi"}}\n' },
          { direction: 'stdout', atMs: 40, data: '{"type":"system","subtype":"init","session_id":"c1"}' },
          {
            direction: 'stdout',
            atMs: 60,
            data: '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hmm"}}}',
          },
          {
            direction: 'stdout',
            atMs: 130,
            data: '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}',
          },
          { direction: 'stdout', atMs: 180, data: '{"type":"result","subtype":"success","result":"Hello"}' },
        ],
        exitCode: 0,
        durationMs: 190,
      },
      // 3. Codex handshake-only turn (no answer text) and missing durationMs: first_token/first_answer/total stay null.
      {
        provider: 'codex',
        args: ['app-server'],
        events: [
          { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { direction: 'stdout', atMs: 15, data: '{"jsonrpc":"2.0","id":1,"result":{}}' },
          { direction: 'stdin', atMs: 16, data: '{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}\n' },
          { direction: 'stdout', atMs: 26, data: '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"t1"}}}' },
          { direction: 'stdout', atMs: 36, data: '{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"status":"completed"}}}' },
        ],
        exitCode: 0,
      },
      // 4. Protocol failure despite exitCode 0: ACP stopReason !== 'end_turn'.
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        events: [
          { direction: 'stdin', atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { direction: 'stdout', atMs: 15, data: '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}' },
          { direction: 'stdout', atMs: 40, data: '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"cancelled"}}' },
        ],
        exitCode: 0,
        durationMs: 45,
      },
    ]);

    const agyLoad = groups.find((g) => g.provider === 'antigravity' && g.status === 'success')!;
    expect(agyLoad).toMatchObject({
      path: 'ask',
      surface: 'room',
      turn: 'resumed',
      first_output: { n: 1, p50_ms: 10 },
      startup_initialize: { n: 1, p50_ms: 10 },
      startup_ready: { n: 1, p50_ms: 30 },
      first_token: { n: 1, p50_ms: 95 },
      first_answer: { n: 1, p50_ms: 95 },
      total: { n: 1, p50_ms: 120 },
    });

    const claudeStream = groups.find((g) => g.provider === 'claude-code')!;
    expect(claudeStream).toMatchObject({
      path: 'ask',
      surface: 'web',
      turn: 'first',
      first_output: { n: 1, p50_ms: 40 },
      startup_initialize: { n: 0, p50_ms: null },
      startup_ready: { n: 1, p50_ms: 40 },
      startup_signals: { system_init: 1 },
      first_token: { n: 1, p50_ms: 130 },
      first_answer: { n: 1, p50_ms: 130 },
      total: { n: 1, p50_ms: 190 },
    });

    const codexHandshakeOnly = groups.find((g) => g.provider === 'codex')!;
    expect(codexHandshakeOnly).toMatchObject({
      turn: 'first',
      status: 'success',
      first_output: { n: 1, p50_ms: 15 },
      startup_initialize: { n: 1, p50_ms: 15 },
      startup_ready: { n: 1, p50_ms: 26 },
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 0, p50_ms: null, max_ms: null },
      total: { n: 0, p50_ms: null, max_ms: null },
    });

    const agyCancelled = groups.find((g) => g.provider === 'antigravity' && g.status === 'failed')!;
    expect(agyCancelled.samples).toBe(1);
    expect(agyCancelled.startup_initialize).toEqual({ n: 0, p50_ms: null, max_ms: null });
  });

  it('does not misclassify turns whose prompt text contains probe flags or commands, while still labeling real probes', () => {
    const turnFixtures = [
      {
        provider: 'claude-code',
        args: ['-p', 'explain --version'],
        stdoutLines: [
          '{"type":"system","subtype":"init","session_id":"c-probe-str-1"}',
          '{"type":"result","subtype":"success","session_id":"c-probe-str-1","result":"Explained."}',
        ],
        stdoutTimesMs: [12, 42],
        firstStdoutMs: 12,
        durationMs: 50,
        exitCode: 0,
      },
      {
        provider: 'claude-code',
        args: ['-p', 'check auth status, /usage, --bare, and --resume', '--output-format', 'stream-json'],
        stdoutLines: [
          '{"type":"system","subtype":"init","session_id":"c-probe-str-2"}',
          '{"type":"result","subtype":"success","session_id":"c-probe-str-2","result":"Checked."}',
        ],
        stdoutTimesMs: [14, 44],
        firstStdoutMs: 14,
        durationMs: 52,
        exitCode: 0,
      },
      {
        provider: 'claude-code',
        args: ['-p', '--output-format', 'stream-json', '--', '--version'],
        stdoutLines: [
          '{"type":"system","subtype":"init","session_id":"c-probe-str-3"}',
          '{"type":"result","subtype":"success","session_id":"c-probe-str-3","result":"Handled."}',
        ],
        stdoutTimesMs: [16, 46],
        firstStdoutMs: 16,
        durationMs: 54,
        exitCode: 0,
      },
      {
        provider: 'codex',
        args: ['exec', '--json', 'explain --version, login status, debug models, /usage, --bare'],
        stdoutLines: [
          '{"type":"thread.started","thread_id":"t-probe-str-1"}',
          '{"type":"item.completed","item":{"type":"agent_message","text":"Done."}}',
        ],
        stdoutTimesMs: [20, 60],
        firstStdoutMs: 20,
        durationMs: 70,
        exitCode: 0,
      },
      {
        provider: 'codex',
        args: ['exec', '--json', 'resume'],
        stdoutLines: [
          '{"type":"thread.started","thread_id":"t-probe-str-2"}',
          '{"type":"item.completed","item":{"type":"agent_message","text":"Done."}}',
        ],
        stdoutTimesMs: [22, 62],
        firstStdoutMs: 22,
        durationMs: 72,
        exitCode: 0,
      },
      {
        provider: 'antigravity',
        args: ['--output-format', 'stream-json', '-p=explain --version, /usage, models, --bare, --conversation'],
        stdoutLines: ['{"type":"message","role":"assistant","text":"Explained."}'],
        stdoutTimesMs: [30],
        firstStdoutMs: 30,
        durationMs: 40,
        exitCode: 0,
      },
    ];

    const probeFixtures = [
      { provider: 'claude-code', args: ['--version'], exitCode: 0, durationMs: 5 },
      { provider: 'claude-code', args: ['auth', 'status'], exitCode: 0, durationMs: 5 },
      { provider: 'claude-code', args: ['-p', '/usage', '--no-session-persistence'], exitCode: 0, durationMs: 5 },
      { provider: 'claude-code', args: ['-p', '--bare', '--no-session-persistence', '--input-format', 'stream-json'], exitCode: 0, durationMs: 5 },
      { provider: 'codex', args: ['--version'], exitCode: 0, durationMs: 5 },
      { provider: 'codex', args: ['login', 'status'], exitCode: 0, durationMs: 5 },
      { provider: 'codex', args: ['debug', 'models'], exitCode: 0, durationMs: 5 },
      {
        provider: 'codex',
        args: ['app-server'],
        stdinWrites: [
          { atMs: 1, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 2, data: '{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}\n' },
        ],
        exitCode: 0,
        durationMs: 5,
      },
      { provider: 'antigravity', args: ['--version'], exitCode: 0, durationMs: 5 },
      { provider: 'antigravity', args: ['models'], exitCode: 0, durationMs: 5 },
      { provider: 'antigravity', args: ['-p=/usage', '--output-format', 'json'], exitCode: 0, durationMs: 5 },
    ];

    for (const turn of turnFixtures) {
      expect(isTurnRecording(turn)).toBe(true);
    }
    for (const probe of probeFixtures) {
      expect(isTurnRecording(probe)).toBe(false);
    }

    const groups = measureRecordings([...turnFixtures, ...probeFixtures]);
    const claudeSuccess = groups.find((g) => g.provider === 'claude-code' && g.status === 'success')!;
    expect(claudeSuccess).toMatchObject({
      turn: 'first',
      samples: 3,
      first_output: { n: 3, p50_ms: 14, max_ms: 16 },
      first_answer: { n: 3, p50_ms: 44, max_ms: 46 },
      total: { n: 3, p50_ms: 52, max_ms: 54 },
    });

    const codexSuccess = groups.find((g) => g.provider === 'codex' && g.status === 'success')!;
    expect(codexSuccess).toMatchObject({
      turn: 'first',
      samples: 2,
      first_output: { n: 2, p50_ms: 22, max_ms: 22 },
      first_answer: { n: 2, p50_ms: 62, max_ms: 62 },
      total: { n: 2, p50_ms: 72, max_ms: 72 },
    });

    const agySuccess = groups.find((g) => g.provider === 'antigravity' && g.status === 'success')!;
    expect(agySuccess).toMatchObject({
      turn: 'first',
      samples: 1,
      first_output: { n: 1, p50_ms: 30, max_ms: 30 },
      first_token: { n: 1, p50_ms: 30, max_ms: 30 },
      total: { n: 1, p50_ms: 40, max_ms: 40 },
    });

    const probeCount = groups.filter((g) => g.status === 'probe').reduce((sum, g) => sum + g.samples, 0);
    expect(probeCount).toBe(probeFixtures.length);
  });

  it('leaves affected metrics unavailable when legacy interactive recordings lack recorded event order or unambiguous timestamps', () => {
    const groups = measureRecordings([
      // 1. Legacy Antigravity session/load with an UNTIMED session/prompt and replayed history chunk at 10ms + new answer at 100ms.
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        path: 'ask',
        surface: 'room',
        stdinWrites: [
          { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s1"}}\n' },
          // Missing atMs on session/prompt: cannot separate 10ms history replay from 100ms fresh token.
          { data: '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s1","prompt":[{"type":"text","text":"now"}]}}\n' },
        ],
        stdoutLines: [
          '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"old history"}}}}',
          '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"fresh token"}}}}',
          '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}',
        ],
        stdoutTimesMs: [8, 10, 20, 100, 110],
        firstStdoutMs: 8,
        durationMs: 120,
        exitCode: 0,
      },
      // 2. Legacy Antigravity session/load with UNAMBIGUOUS timestamps (10ms history < 35ms prompt < 100ms answer).
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        path: 'ask',
        surface: 'web',
        stdinWrites: [
          { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s2"}}\n' },
          { atMs: 35, data: '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s2","prompt":[{"type":"text","text":"now"}]}}\n' },
        ],
        stdoutLines: [
          '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s2","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"old history"}}}}',
          '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s2"}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s2","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"fresh token"}}}}',
          '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}',
        ],
        stdoutTimesMs: [8, 10, 20, 100, 110],
        firstStdoutMs: 8,
        durationMs: 120,
        exitCode: 0,
      },
      // 3. Legacy Antigravity session/load with a timestamp TIE at 35ms (without events) -> first_token/first_answer unavailable.
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        path: 'quick',
        surface: 'room',
        stdinWrites: [
          { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s3"}}\n' },
          { atMs: 35, data: '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"s3","prompt":[{"type":"text","text":"now"}]}}\n' },
        ],
        stdoutLines: [
          '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}',
          '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s3"}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s3","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"tied chunk"}}}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s3","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"later chunk"}}}}',
          '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}',
        ],
        stdoutTimesMs: [8, 20, 35, 100, 110],
        firstStdoutMs: 8,
        durationMs: 120,
        exitCode: 0,
      },
      // 4. Legacy Codex app-server with untimed initialize and tied thread/start (without events) -> startup metrics unavailable.
      {
        provider: 'codex',
        args: ['app-server'],
        path: 'ask',
        surface: 'room',
        stdinWrites: [
          { data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 20, data: '{"jsonrpc":"2.0","id":2,"method":"thread/start","params":{}}\n' },
          { atMs: 25, data: '{"jsonrpc":"2.0","id":3,"method":"turn/start","params":{}}\n' },
        ],
        stdoutLines: [
          '{"jsonrpc":"2.0","id":1,"result":{}}',
          '{"jsonrpc":"2.0","id":2,"result":{"thread":{"id":"t1"}}}',
          '{"jsonrpc":"2.0","id":3,"result":{"turn":{"id":"turn1"}}}',
          '{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"delta":"ok"}}',
          '{"jsonrpc":"2.0","method":"turn/completed","params":{"turn":{"status":"completed"}}}',
        ],
        stdoutTimesMs: [10, 20, 30, 50, 60],
        firstStdoutMs: 10,
        durationMs: 70,
        exitCode: 0,
      },
      // 5. Legacy Antigravity session/load without a recorded session/prompt -> replayed history cannot be separated.
      {
        provider: 'antigravity',
        args: ['acp', '--stdio'],
        path: 'full',
        surface: 'room',
        stdinWrites: [
          { atMs: 5, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { atMs: 12, data: '{"jsonrpc":"2.0","id":2,"method":"session/load","params":{"sessionId":"s4"}}\n' },
        ],
        stdoutLines: [
          '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}',
          '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s4","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"old history"}}}}',
          '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s4"}}',
        ],
        stdoutTimesMs: [8, 15, 20],
        firstStdoutMs: 8,
        durationMs: 30,
        exitCode: 0,
      },
    ]);

    const untimedPrompt = groups.find(
      (g) => g.provider === 'antigravity' && g.path === 'ask' && g.surface === 'room',
    )!;
    expect(untimedPrompt).toMatchObject({
      turn: 'resumed',
      status: 'success',
      first_output: { n: 1, p50_ms: 8 },
      startup_initialize: { n: 1, p50_ms: 8 },
      startup_ready: { n: 1, p50_ms: 20 },
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 0, p50_ms: null, max_ms: null },
      total: { n: 1, p50_ms: 120 },
    });

    const timedPrompt = groups.find(
      (g) => g.provider === 'antigravity' && g.path === 'ask' && g.surface === 'web',
    )!;
    expect(timedPrompt).toMatchObject({
      turn: 'resumed',
      status: 'success',
      startup_initialize: { n: 1, p50_ms: 8 },
      startup_ready: { n: 1, p50_ms: 20 },
      first_token: { n: 1, p50_ms: 100 },
      first_answer: { n: 1, p50_ms: 100 },
    });

    const tiedPrompt = groups.find(
      (g) => g.provider === 'antigravity' && g.path === 'quick' && g.surface === 'room',
    )!;
    expect(tiedPrompt).toMatchObject({
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 0, p50_ms: null, max_ms: null },
    });

    const untimedStartup = groups.find((g) => g.provider === 'codex')!;
    expect(untimedStartup).toMatchObject({
      turn: 'first',
      status: 'success',
      startup_initialize: { n: 0, p50_ms: null, max_ms: null },
      startup_ready: { n: 0, p50_ms: null, max_ms: null },
      startup_signals: {},
      first_token: { n: 1, p50_ms: 50 },
      first_answer: { n: 1, p50_ms: 50 },
    });

    const missingPrompt = groups.find(
      (g) => g.provider === 'antigravity' && g.path === 'full' && g.surface === 'room',
    )!;
    expect(missingPrompt).toMatchObject({
      turn: 'resumed',
      startup_initialize: { n: 1, p50_ms: 8 },
      startup_ready: { n: 1, p50_ms: 20 },
      first_token: { n: 0, p50_ms: null, max_ms: null },
      first_answer: { n: 0, p50_ms: null, max_ms: null },
    });
  });

  it('handles empty directories and rejects missing or non-directory measure arguments cleanly', () => {
    const emptyReport = compareRecordings([], []);
    expect(emptyReport.baseline.coverage.total_files).toBe(0);
    expect(emptyReport.v016.coverage.total_files).toBe(0);
    expect(emptyReport.comparison).toEqual([]);

    const root = makeTempDir('dalang-measure-cli-');
    const aDir = path.join(root, 'a');
    fs.mkdirSync(aDir);
    const missingRes = spawnSync(process.execPath, [RECORDINGS_SCRIPT, 'measure', aDir, path.join(root, 'missing')], {
      encoding: 'utf8',
    });
    expect(missingRes.status).toBe(2);
    expect(missingRes.stderr).toMatch(/usage: recordings\.mjs measure/i);
  });
});
