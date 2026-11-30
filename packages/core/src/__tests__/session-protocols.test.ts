import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DALANG_VERSION } from '@dalang/shared';
import { ClaudeCodeAdapter } from '../adapters/claude.js';
import { CodexAdapter } from '../adapters/codex.js';
import { AntigravityAdapter } from '../adapters/antigravity.js';
import type { ActiveTurnControls, CliRunner, RunCommandResult } from '../adapters/types.js';
import { loadReplayTranscript, ReplayCliRunner } from '../testing/replay-runner.js';

type Request = { id?: number; method: string; params: Record<string, unknown> };

function protocolRunner(
  binary: string,
  expectedCommand: string,
  handle: (request: Request, emit: (message: unknown) => void) => void,
): CliRunner {
  return {
    supportsInteractiveStdin: true,
    async which(name) { return name === binary ? binary : null; },
    async run(_command, args, options) {
      expect(args[0]).toBe(expectedCommand);
      return new Promise<RunCommandResult>((resolve) => {
        const close = () => resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false });
        options.onSpawn?.({
          writeStdin: (data) => handle(JSON.parse(data) as Request,
            (message) => options.onStdoutLine?.(JSON.stringify(message))),
          endStdin: close,
          kill: close,
        });
      });
    },
  };
}

it('steers and interrupts a Codex turn, then resumes the returned thread ID', async () => {
  const seen: Request[] = [];
  const runner = protocolRunner('codex', 'app-server', (request, emit) => {
    seen.push(request);
    const { id, method } = request;
    if (id === undefined) return;
    if (method === 'thread/start' || method === 'thread/resume') {
      emit({ id, result: { thread: { id: 'thread-1' } } });
    } else if (method === 'turn/start') {
      emit({ id, result: { turn: { id: 'turn-1' } } });
      if (seen.some((entry) => entry.method === 'thread/resume')) {
        emit({ method: 'item/completed', params: {
          threadId: 'thread-1', item: { type: 'agentMessage', text: 'resumed' },
        } });
        emit({ method: 'turn/completed', params: {
          threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' },
        } });
      }
    } else {
      emit({ id, result: {} });
      if (method === 'turn/interrupt') {
        emit({ method: 'turn/completed', params: {
          threadId: 'thread-1', turn: { id: 'turn-1', status: 'interrupted' },
        } });
      }
    }
  });
  const adapter = new CodexAdapter(runner);
  let ready!: (value: ActiveTurnControls) => void;
  const active = new Promise<ActiveTurnControls>((resolve) => { ready = resolve; });
  const running = adapter.runTurn({
    projectPath: process.cwd(), prompt: 'Start', onControls: (controls) => { if (controls) ready(controls); },
  });
  const controls = await active;
  await controls.steer?.('Keep the existing tests');
  await controls.interrupt();
  const interrupted = await running;
  expect(interrupted).toMatchObject({ sessionId: 'thread-1', aborted: true });
  expect(seen.find((entry) => entry.method === 'turn/steer')?.params).toMatchObject({
    threadId: 'thread-1', expectedTurnId: 'turn-1', input: [{ text: 'Keep the existing tests' }],
  });
  const resumed = await adapter.runTurn({ projectPath: process.cwd(), sessionId: interrupted.sessionId, prompt: 'Continue' });
  expect(resumed).toMatchObject({ sessionId: 'thread-1', aborted: false, text: 'resumed' });
});

it('keeps a Codex turn running after a retryable provider error', async () => {
  const logs: string[] = [];
  const runner = protocolRunner('codex', 'app-server', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: {} });
    if (method === 'thread/start') emit({ id, result: { thread: { id: 'thread-1' } } });
    if (method === 'turn/start') {
      emit({ id, result: { turn: { id: 'turn-1' } } });
      emit({ method: 'error', params: {
        threadId: 'thread-1', turnId: 'turn-1', willRetry: true,
        error: { message: 'Reconnecting', additionalDetails: 'Model at capacity' },
      } });
      emit({ method: 'item/completed', params: {
        threadId: 'thread-1', item: { type: 'agentMessage', text: 'Hello' },
      } });
      emit({ method: 'turn/completed', params: {
        threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' },
      } });
    }
  });
  const result = await new CodexAdapter(runner).runTurn({
    projectPath: process.cwd(), prompt: 'Hello', permissionMode: 'read-only',
    onLogLine: (line) => logs.push(line),
  });
  expect(result).toMatchObject({ exitCode: 0, text: 'Hello' });
  expect(logs.map((line) => JSON.parse(line))).toContainEqual({
    type: 'provider.error', message: 'Reconnecting Model at capacity', retrying: true,
  });
});

it('returns a Codex rate limit for read-only fallback', async () => {
  const runner = protocolRunner('codex', 'app-server', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: {} });
    if (method === 'thread/start') emit({ id, result: { thread: { id: 'thread-1' } } });
    if (method === 'turn/start') {
      emit({ id, result: { turn: { id: 'turn-1' } } });
      emit({ method: 'error', params: {
        threadId: 'thread-1', turnId: 'turn-1', willRetry: true,
        error: { message: 'Reconnecting', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } },
      } });
    }
  });
  const result = await new CodexAdapter(runner).runTurn({
    projectPath: process.cwd(), prompt: 'Hello', permissionMode: 'read-only',
  });
  expect(result).toMatchObject({ exitCode: 1, rateLimitReason: 'Codex rate limited the request (HTTP 429).' });
});

it('reports a rejected Codex turn without signaling start', async () => {
  let starts = 0;
  const runner = protocolRunner('codex', 'app-server', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: {} });
    if (method === 'thread/start') emit({ id, result: { thread: { id: 'thread-1' } } });
    if (method === 'turn/start') emit({ id, error: { code: -32000, message: 'Start rejected' } });
  });
  const result = await new CodexAdapter(runner).runTurn({
    projectPath: process.cwd(), prompt: 'Hello', onTurnStarted: () => { starts++; },
  });
  expect(starts).toBe(0);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain('Start rejected');
});

it('redacts split command secrets in live output and keeps deltas out of the turn log', async () => {
  const token = 'secret-token-123';
  const logs: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalang-delta-'));
  const logFilePath = path.join(dir, 'turn.log');
  const runner = protocolRunner('codex', 'app-server', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: {} });
    if (method === 'thread/start') emit({ id, result: { thread: { id: 'thread-1' } } });
    if (method === 'turn/start') {
      emit({ id, result: { turn: { id: 'turn-1' } } });
      for (const delta of ['before secret-', 'token-123 after sec']) {
        emit({ method: 'item/commandExecution/outputDelta', params: { threadId: 'thread-1', itemId: 'cmd', delta } });
      }
      emit({ method: 'item/completed', params: { threadId: 'thread-1', item: {
        id: 'cmd', type: 'commandExecution', aggregatedOutput: `before ${token} after sec`,
      } } });
      emit({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    }
  });
  try {
    await new CodexAdapter(runner).runTurn({ projectPath: process.cwd(), prompt: 'Start', logFilePath,
      mcp: { url: 'http://localhost/mcp', bearerToken: token }, onLogLine: (line) => logs.push(line) });
    const events = logs.map((line) => JSON.parse(line));
    expect(events.filter((event) => event.type === 'item.command_output.delta').map((event) => event.delta).join(''))
      .toBe('before [REDACTED] after sec');
    expect(logs.join('')).not.toContain(token);
    const stored = fs.readFileSync(logFilePath, 'utf8');
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('item.command_output.delta');
    expect(stored).toContain('[REDACTED]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('cancels an ACP prompt and keeps the Antigravity session available to resume', async () => {
  let starts = 0;
  let finish!: (message: unknown) => void;
  let promptId: number | undefined;
  const runner = protocolRunner('agy', 'acp', ({ id, method, params }, emit) => {
    if (method === 'initialize') emit({ id, result: { protocolVersion: 1 } });
    if (method === 'session/new') emit({ id, result: { sessionId: 'agy-1', modes: {} } });
    if (method === 'session/set_mode') emit({ id, result: {} });
    if (method === 'session/prompt') {
      promptId = id;
      finish = emit;
      emit({ method: 'session/update', params: {
        sessionId: 'agy-1', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'working' } },
      } });
      emit({ method: 'session/update', params: {
        sessionId: 'agy-1', update: { sessionUpdate: 'tool_call_update' },
      } });
    }
    if (method === 'session/cancel') {
      expect(params.sessionId).toBe('agy-1');
      finish({ id: promptId, result: { stopReason: 'cancelled' } });
    }
  });
  let ready!: (value: ActiveTurnControls) => void;
  const active = new Promise<ActiveTurnControls>((resolve) => { ready = resolve; });
  const adapter = new AntigravityAdapter(runner, { antigravityKeyringAccess: () => false });
  const running = adapter.runTurn({
    projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; }, onControls: (controls) => { if (controls) ready(controls); },
  });
  const controls = await active;
  expect(controls.steer).toBeUndefined();
  await controls.interrupt();
  expect(await running).toMatchObject({ sessionId: 'agy-1', text: 'working', aborted: true });
  expect(starts).toBe(1);
});

it.each([
  [{ stopReason: 'end_turn' }, 1, 0],
  [{ stopReason: 'refusal' }, 0, 1],
] as const)('signals an empty ACP turn only when it succeeds', async (reply, expectedStarts, exitCode) => {
  let starts = 0;
  const runner = protocolRunner('agy', 'acp', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: { protocolVersion: 1 } });
    if (method === 'session/new') emit({ id, result: { sessionId: 'agy-1', modes: {} } });
    if (method === 'session/set_mode') emit({ id, result: {} });
    if (method === 'session/prompt') {
      emit({ method: 'session/update', params: { sessionId: 'other', update: { sessionUpdate: 'tool_call' } } });
      emit({ id, result: reply });
    }
  });
  const result = await new AntigravityAdapter(runner, { antigravityKeyringAccess: () => false }).runTurn({
    projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; },
  });
  expect(starts).toBe(expectedStarts);
  expect(result.exitCode).toBe(exitCode);
});

it('does not signal ACP start for metadata or user echoes before a rejected prompt', async () => {
  let starts = 0;
  const runner = protocolRunner('agy', 'acp', ({ id, method }, emit) => {
    if (method === 'initialize') emit({ id, result: { protocolVersion: 1 } });
    if (method === 'session/new') emit({ id, result: { sessionId: 'agy-1', modes: {} } });
    if (method === 'session/set_mode') emit({ id, result: {} });
    if (method === 'session/prompt') {
      for (const sessionUpdate of ['available_commands_update', 'current_mode_update', 'user_message_chunk']) {
        emit({ method: 'session/update', params: { sessionId: 'agy-1', update: { sessionUpdate } } });
      }
      emit({ id, error: { code: -32000, message: 'quota rejected' } });
    }
  });
  const result = await new AntigravityAdapter(runner, { antigravityKeyringAccess: () => false }).runTurn({
    projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; },
  });
  expect(starts).toBe(0);
  expect(result).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('quota rejected') });
});

it('steers and interrupts a Claude session over stream-json input', async () => {
  let starts = 0;
  const written: Record<string, any>[] = [];
  const runner: CliRunner = {
    supportsInteractiveStdin: true,
    async which(name) { return name === 'claude' ? '/usr/bin/claude' : null; },
    async run(_command, args, options) {
      expect(args).toContain('--input-format');
      expect(args).not.toContain('Start');
      return new Promise<RunCommandResult>((resolve) => {
        const emit = (event: unknown) => options.onStdoutLine?.(JSON.stringify(event));
        const finish = () => resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false });
        options.onSpawn?.({
          writeStdin: (data) => {
            const message = JSON.parse(data) as Record<string, any>;
            written.push(message);
            if (written.length === 1) {
              emit({ type: 'system', subtype: 'init', session_id: 'claude-1' });
              emit({ type: 'system', subtype: 'init', session_id: 'claude-1' });
            }
            if (message.request?.subtype === 'interrupt') {
              emit({ type: 'result', is_error: true, result: 'interrupted', session_id: 'claude-1' });
            }
          },
          endStdin: finish,
          kill: finish,
        });
      });
    },
  };
  let ready!: (value: ActiveTurnControls) => void;
  const active = new Promise<ActiveTurnControls>((resolve) => { ready = resolve; });
  const running = new ClaudeCodeAdapter(runner).runTurn({
    projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; }, onControls: (controls) => { if (controls) ready(controls); },
  });
  const controls = await active;
  await controls.steer?.('Keep the tests');
  await controls.interrupt();
  expect(await running).toMatchObject({ sessionId: 'claude-1', aborted: true });
  expect(starts).toBe(1);
  expect(written[0].message.content[0].text).toBe('Start');
  expect(written[1]).toMatchObject({ type: 'user', priority: 'now', message: { content: 'Keep the tests' } });
  expect(written[2]).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
});

it.each(['codex', 'agy'] as const)('%s legacy fallback signals only its own start event', async (binary) => {
  for (const succeeds of [false, true]) {
    let starts = 0;
    const resultFor = (exitCode: number) => ({ exitCode, stdout: '', stderr: succeeds ? '' : 'startup failed', timedOut: false, idleTimedOut: false });
    const runner: CliRunner = {
      supportsInteractiveStdin: true,
      async which(name) { return name === binary ? binary : null; },
      async run(_command, args, options) {
        if (args[0] === 'app-server' || args[0] === 'acp') {
          return new Promise<RunCommandResult>((resolve) => {
            options.onSpawn?.({
              writeStdin: (data) => {
                const request = JSON.parse(data) as Request;
                if (request.id !== undefined) options.onStdoutLine?.(JSON.stringify({ id: request.id, error: { code: -32601, message: 'unsupported' } }));
              },
              endStdin: () => resolve(resultFor(0)),
              kill: () => resolve(resultFor(0)),
            });
          });
        }
        if (succeeds) {
          const event = binary === 'codex' ? { type: 'turn.started' } : { type: 'init' };
          options.onStdoutLine?.(JSON.stringify(event));
          options.onStdoutLine?.(JSON.stringify(event));
        }
        return resultFor(succeeds ? 0 : 1);
      },
    };
    const adapter = binary === 'codex' ? new CodexAdapter(runner) : new AntigravityAdapter(runner, { antigravityKeyringAccess: () => false });
    const result = await adapter.runTurn({ projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; } });
    expect(starts).toBe(succeeds ? 1 : 0);
    expect(result.exitCode).toBe(succeeds ? 0 : 1);
    if (!succeeds) expect(result.stderr).toContain('startup failed');
  }
});

it('reports Claude failure before initialization without signaling start', async () => {
  let starts = 0;
  const runner: CliRunner = {
    async which(name) { return name === 'claude' ? 'claude' : null; },
    async run() { return { exitCode: 1, stdout: '', stderr: 'startup failed', timedOut: false, idleTimedOut: false }; },
  };
  const result = await new ClaudeCodeAdapter(runner).runTurn({
    projectPath: process.cwd(), prompt: 'Start', onTurnStarted: () => { starts++; },
  });
  expect(starts).toBe(0);
  expect(result).toMatchObject({ exitCode: 1, stderr: 'startup failed' });
});

describe('R1 linear session protocol replay across all three providers', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.resolve(here, './fixtures/replays/session-protocols.json');
  const recordingsScript = path.resolve(here, '../../scripts/recordings.mjs');

  it('replays new and resumed interactive turns for Claude, Codex, and Antigravity from the sanitized linear fixture', async () => {
    // DALANG sends its own version when a session starts; the fixture must not pin one.
    const transcript: ReturnType<typeof loadReplayTranscript> = JSON.parse(
      JSON.stringify(loadReplayTranscript(fixturePath)).replaceAll('{{DALANG_VERSION}}', DALANG_VERSION),
    );
    const runner = new ReplayCliRunner(transcript);

    // 1. Claude new turn (with interactive steering) + resume turn
    const claude = new ClaudeCodeAdapter(runner);
    let claudeControlsReady!: (controls: ActiveTurnControls) => void;
    const claudeControlsPromise = new Promise<ActiveTurnControls>((resolve) => { claudeControlsReady = resolve; });
    const claudeNewRun = claude.runTurn({
      projectPath: '/replay/workspace',
      prompt: 'Start claude protocol replay',
      onControls: (controls) => { if (controls) claudeControlsReady(controls); },
    });
    const claudeControls = await claudeControlsPromise;
    await claudeControls.steer?.('Keep changes minimal');
    const claudeNew = await claudeNewRun;
    expect(claudeNew).toMatchObject({ exitCode: 0, sessionId: 'claude-sess-1', text: 'Claude new turn complete.' });

    const claudeResumed = await claude.runTurn({
      projectPath: '/replay/workspace',
      sessionId: claudeNew.sessionId,
      prompt: 'Resume claude protocol replay',
    });
    expect(claudeResumed).toMatchObject({ exitCode: 0, sessionId: 'claude-sess-1', text: 'Claude resumed turn complete.' });

    // 2. Codex new turn (with interactive steering + streamed delta) + resume turn
    const codex = new CodexAdapter(runner);
    const codexDeltas: string[] = [];
    const codexLogs: Array<Record<string, any>> = [];
    let codexStarts = 0;
    let codexControlsReady!: (controls: ActiveTurnControls) => void;
    const codexControlsPromise = new Promise<ActiveTurnControls>((resolve) => { codexControlsReady = resolve; });
    const codexNewRun = codex.runTurn({
      projectPath: '/replay/workspace',
      prompt: 'Start codex protocol replay',
      onTextDelta: (delta) => codexDeltas.push(delta),
      onLogLine: (line) => codexLogs.push(JSON.parse(line)),
      onTurnStarted: () => { codexStarts++; },
      onControls: (controls) => { if (controls) codexControlsReady(controls); },
    });
    const codexControls = await codexControlsPromise;
    await codexControls.steer?.('Focus on tests');
    const codexNew = await codexNewRun;
    expect(codexNew).toMatchObject({ exitCode: 0, sessionId: 'codex-thread-1', text: 'Codex new turn complete.' });
    expect(codexDeltas.join('')).toBe('Codex new ');
    expect(codexStarts).toBe(1);
    expect(codexLogs.filter((event) => event.item?.id === 'cmd-1' || event.item_id === 'cmd-1')).toMatchObject([
      { type: 'item.started' },
      { type: 'item.command_output.delta', delta: 'first\n' },
      { type: 'item.command_output.delta', delta: 'second\n' },
      { type: 'item.completed', item: { aggregated_output: 'first\nsecond\n' } },
    ]);

    const codexResumed = await codex.runTurn({
      projectPath: '/replay/workspace',
      sessionId: codexNew.sessionId,
      prompt: 'Resume codex protocol replay',
    });
    expect(codexResumed).toMatchObject({ exitCode: 0, sessionId: 'codex-thread-1', text: 'Codex resumed turn complete.' });

    // 3. Antigravity ACP new turn (with tool_call update + streamed chunk) + resume turn
    const agy = new AntigravityAdapter(runner, { antigravityKeyringAccess: () => false });
    const agyLogs: string[] = [];
    const agyNew = await agy.runTurn({
      projectPath: '/replay/workspace',
      prompt: 'Start antigravity protocol replay',
      onLogLine: (line) => agyLogs.push(line),
    });
    expect(agyNew).toMatchObject({ exitCode: 0, sessionId: 'agy-sess-1', text: 'Antigravity new turn complete.' });
    expect(agyLogs.some((line) => line.includes('tool_call') && line.includes('Read package.json'))).toBe(true);

    const agyResumed = await agy.runTurn({
      projectPath: '/replay/workspace',
      sessionId: agyNew.sessionId,
      prompt: 'Resume antigravity protocol replay',
    });
    expect(agyResumed).toMatchObject({ exitCode: 0, sessionId: 'agy-sess-1', text: 'Antigravity resumed turn complete.' });
  });

  it('produces compatible linear entries via recordings.mjs converter', async () => {
    const mod = (await import(pathToFileURL(recordingsScript).href)) as {
      buildTranscriptFromRecordings: (
        recordings: Array<Record<string, unknown>>,
        options?: { name?: string },
      ) => { turns: Array<{ entries?: Array<{ type: string }> }> };
    };
    const converted = mod.buildTranscriptFromRecordings([
      {
        provider: 'codex',
        command: 'codex',
        args: ['app-server'],
        exitCode: 0,
        events: [
          { direction: 'stdin', atMs: 0, data: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n' },
          { direction: 'stdout', atMs: 10, data: '{"jsonrpc":"2.0","id":1,"result":{}}' },
        ],
      },
    ], { name: 'converter-check' });
    expect(converted.turns[0].entries?.map((e) => e.type)).toEqual(['expect_outbound', 'emit_inbound', 'exit']);
  });
});
