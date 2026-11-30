#!/usr/bin/env node
// Reads CLI recordings saved with DALANG_RECORD_DIR.
//   node packages/core/scripts/recordings.mjs summary <dir>
//   node packages/core/scripts/recordings.mjs transcript <dir> <name> [--provider codex] > transcript.json
//   node packages/core/scripts/recordings.mjs measure <baseline-dir> <v0.16-dir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function isFiniteNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseFrame(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return line;
    }
  }
  return line;
}

function recordingLabel(recording) {
  if (typeof recording?.file === 'string' && recording.file.length > 0) {
    return recording.file;
  }
  if (typeof recording?.id === 'string' && recording.id.length > 0) {
    return recording.id;
  }
  return 'recording';
}

/**
 * Reassembles chunked stdin writes into complete newline-delimited frames.
 * A frame inherits the `atMs` of the write chunk that completed it (never fabricating a missing timestamp).
 */
export function reassembleStdinWrites(rawWrites) {
  if (!Array.isArray(rawWrites) || rawWrites.length === 0) return [];

  const frames = [];
  let buffer = '';
  let lastWriteAtMs;

  for (const write of rawWrites) {
    if (!write || typeof write.data !== 'string') continue;
    const atMs = isFiniteNonNegativeNumber(write.atMs) ? write.atMs : undefined;
    lastWriteAtMs = atMs;
    buffer += write.data;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? '';
    for (const part of parts) {
      if (part.trim().length > 0) {
        frames.push({
          data: part,
          ...(atMs !== undefined ? { atMs } : {}),
        });
      }
    }
  }

  const trailing = buffer.trim();
  if (trailing.length > 0) {
    frames.push({
      data: trailing,
      ...(lastWriteAtMs !== undefined ? { atMs: lastWriteAtMs } : {}),
    });
  }

  return frames;
}

const OPTION_FLAG_TOKEN = /^--?[a-zA-Z0-9][a-zA-Z0-9_-]*(?:=.*)?$/;

const VALUE_FLAGS_BY_PROVIDER = {
  'claude-code': new Set([
    '--input-format',
    '--output-format',
    '--setting-sources',
    '--permission-mode',
    '--resume',
    '-r',
    '--model',
    '--effort',
    '--mcp-config',
    '--max-turns',
    '--append-system-prompt',
    '--system-prompt',
    '--allowedTools',
    '--disallowedTools',
    '--add-dir',
  ]),
  codex: new Set([
    '-c',
    '--config',
    '-m',
    '--model',
    '-o',
    '--output-last-message',
    '-s',
    '--sandbox',
    '-i',
    '--image',
    '--output-schema',
    '-C',
    '--cd',
    '-p',
    '--profile',
  ]),
  antigravity: new Set([
    '--output-format',
    '--mode',
    '--conversation',
    '--model',
    '--effort',
    '--settings',
  ]),
};

const COMMON_VALUE_FLAGS = new Set([
  '--input-format',
  '--output-format',
  '--setting-sources',
  '--permission-mode',
  '--resume',
  '--model',
  '--effort',
  '--mcp-config',
  '--mode',
  '--conversation',
  '--settings',
  '-c',
  '--config',
  '-m',
  '-o',
  '--image',
]);

function parseCliArgs(provider, rawArgs) {
  const args = Array.isArray(rawArgs) ? rawArgs.filter((a) => typeof a === 'string') : [];
  const valueFlags = VALUE_FLAGS_BY_PROVIDER[provider] ?? COMMON_VALUE_FLAGS;
  const supportsPrintPrompt = provider !== 'codex';
  const flags = new Set();
  const positionals = [];
  let promptValue = null;
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (afterDoubleDash) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (supportsPrintPrompt && (arg.startsWith('-p=') || arg.startsWith('--print='))) {
      const eq = arg.indexOf('=');
      flags.add(arg.slice(0, eq));
      promptValue = arg.slice(eq + 1);
      continue;
    }
    if (supportsPrintPrompt && (arg === '-p' || arg === '--print')) {
      flags.add(arg);
      const next = args[i + 1];
      if (next !== undefined && next !== '--' && !OPTION_FLAG_TOKEN.test(next)) {
        promptValue = next;
        i += 1;
      }
      continue;
    }
    if (OPTION_FLAG_TOKEN.test(arg)) {
      const eq = arg.indexOf('=');
      const flagName = eq >= 0 ? arg.slice(0, eq) : arg;
      flags.add(flagName);
      if (eq < 0 && valueFlags.has(flagName) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
  }

  return { args, flags, positionals, promptValue };
}

function collectStdinMethods(recording) {
  const writes = Array.isArray(recording?.events)
    ? recording.events.filter((e) => e && e.direction === 'stdin')
    : Array.isArray(recording?.stdinWrites) && recording.stdinWrites.length > 0
      ? recording.stdinWrites
      : typeof recording?.stdinData === 'string' && recording.stdinData.trim().length > 0
        ? [{ data: recording.stdinData }]
        : [];
  return reassembleStdinWrites(writes)
    .map((w) => parseFrame(w.data))
    .filter((f) => Boolean(f) && typeof f === 'object' && !Array.isArray(f) && typeof f.method === 'string')
    .map((f) => f.method);
}

// Health checks (version, models, auth, usage, codex rate-limit probes) are short probes, not turns.
export function isTurnRecording(recording) {
  const provider = typeof recording?.provider === 'string' ? recording.provider : '';
  const { flags, positionals, promptValue } = parseCliArgs(provider, recording?.args);
  const hasPrintFlag = flags.has('-p') || flags.has('--print');

  if (flags.has('--version') || flags.has('--bare')) {
    return false;
  }

  if (promptValue !== null && promptValue.trim() === '/usage') {
    return false;
  }
  if (hasPrintFlag && promptValue === null && positionals.length === 1 && positionals[0].trim() === '/usage') {
    return false;
  }

  if (!hasPrintFlag) {
    if (positionals.length === 1 && positionals[0] === 'models') {
      return false;
    }
    if (positionals[0] === 'auth' && positionals[1] === 'status') {
      return false;
    }
    if (positionals[0] === 'login' && positionals[1] === 'status') {
      return false;
    }
    if (positionals[0] === 'debug' && positionals[1] === 'models') {
      return false;
    }
  }

  if (provider === 'codex' && positionals[0] === 'app-server') {
    const methods = collectStdinMethods(recording);
    if (
      methods.includes('account/rateLimits/read') &&
      !methods.includes('thread/start') &&
      !methods.includes('thread/resume')
    ) {
      return false;
    }
  }

  return true;
}

function buildExitEntry(recording) {
  return {
    type: 'exit',
    exitCode: typeof recording?.exitCode === 'number' ? recording.exitCode : 0,
    ...(recording?.timedOut ? { timedOut: true } : {}),
    ...(recording?.idleTimedOut ? { idleTimedOut: true } : {}),
    ...(recording?.aborted ? { aborted: true } : {}),
  };
}

function hasNonEmptyStdinWrites(recording) {
  return reassembleStdinWrites(recording?.stdinWrites).length > 0;
}

function hasNonEmptyEventsStdin(events) {
  let buffer = '';
  for (const event of events) {
    if (event.direction !== 'stdin') continue;
    buffer += event.data;
    if (buffer.trim().length > 0) return true;
  }
  return false;
}

function validateEventsArray(recording) {
  const label = recordingLabel(recording);
  const events = recording.events;
  if (!Array.isArray(events)) {
    throw new Error(`Cannot convert recording "${label}": events must be an array.`);
  }

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (!event || typeof event !== 'object') {
      throw new Error(`Cannot convert recording "${label}": invalid event at index ${i}.`);
    }
    if (event.direction !== 'stdin' && event.direction !== 'stdout' && event.direction !== 'stdin_end') {
      throw new Error(
        `Cannot convert recording "${label}": invalid event direction at index ${i} (expected "stdin", "stdout", or "stdin_end").`,
      );
    }
    if (event.direction === 'stdin_end') {
      if (event.data !== undefined && event.data !== '') {
        throw new Error(`Cannot convert recording "${label}": stdin_end event at index ${i} must not carry data.`);
      }
    } else if (typeof event.data !== 'string') {
      throw new Error(`Cannot convert recording "${label}": event data at index ${i} must be a string.`);
    }
    if (event.atMs !== undefined && !isFiniteNonNegativeNumber(event.atMs)) {
      throw new Error(
        `Cannot convert recording "${label}": invalid event timestamp at index ${i} (expected non-negative finite number).`,
      );
    }
  }

  const hasStdinInWrites = hasNonEmptyStdinWrites(recording);
  const eventsStdinText = events
    .filter((event) => event.direction === 'stdin')
    .map((event) => event.data)
    .join('');
  if (hasStdinInWrites) {
    const writesStdinText = recording.stdinWrites
      .filter((write) => write && typeof write.data === 'string')
      .map((write) => write.data)
      .join('');
    if (eventsStdinText !== writesStdinText) {
      throw new Error(
        `Cannot convert interactive recording "${label}": events stdin payload does not match stdinWrites.`,
      );
    }
  }

  const stdoutLines = Array.isArray(recording.stdoutLines) ? recording.stdoutLines : [];
  const eventsStdoutLines = events
    .filter((event) => event.direction === 'stdout')
    .map((event) => event.data);
  if (
    stdoutLines.length > 0 &&
    (eventsStdoutLines.length !== stdoutLines.length ||
      eventsStdoutLines.some((line, index) => line !== stdoutLines[index]))
  ) {
    throw new Error(
      `Cannot convert recording "${label}": events stdout lines do not match stdoutLines.`,
    );
  }

  return events;
}

function convertOrderedEventsToEntries(events, recording) {
  const label = recordingLabel(recording);
  const entries = [];
  let stdinBuffer = '';
  let lastStdinAtMs;
  let lastEmittedAtMs = 0;
  let sawStdoutAfterPendingStdin = false;

  const pushInbound = (line, atMs) => {
    if (stdinBuffer.trim().length > 0) {
      sawStdoutAfterPendingStdin = true;
    }
    let afterMs;
    if (atMs !== undefined && lastEmittedAtMs !== undefined) {
      const delta = atMs - lastEmittedAtMs;
      if (Number.isFinite(delta) && delta > 0) {
        afterMs = delta;
      }
    }
    entries.push({
      type: 'emit_inbound',
      frame: parseFrame(line),
      ...(afterMs !== undefined ? { afterMs } : {}),
    });
    lastEmittedAtMs = atMs;
  };

  for (const event of events) {
    const atMs = event.atMs !== undefined ? event.atMs : undefined;
    if (event.direction === 'stdin') {
      lastStdinAtMs = atMs;
      stdinBuffer += event.data;
      const parts = stdinBuffer.split(/\r?\n/);
      stdinBuffer = parts.pop() ?? '';
      let emittedAny = false;
      for (const part of parts) {
        if (part.trim().length > 0) {
          entries.push({
            type: 'expect_outbound',
            frame: parseFrame(part),
          });
          emittedAny = true;
        }
      }
      if (emittedAny) {
        lastEmittedAtMs = atMs;
      }
      if (parts.length > 0 || stdinBuffer.trim().length === 0) {
        sawStdoutAfterPendingStdin = false;
      }
    } else if (event.direction === 'stdin_end') {
      const trailing = stdinBuffer.trim();
      stdinBuffer = '';
      sawStdoutAfterPendingStdin = false;
      if (trailing.length > 0) {
        entries.push({
          type: 'expect_outbound',
          frame: parseFrame(trailing),
        });
        lastEmittedAtMs = atMs;
      }
    } else {
      pushInbound(event.data, atMs);
    }
  }

  const trailing = stdinBuffer.trim();
  if (trailing.length > 0) {
    if (sawStdoutAfterPendingStdin) {
      throw new Error(
        `Cannot convert interactive recording "${label}": unterminated stdin frame is followed by stdout without a newline or stdin_end event, so its cross-direction position cannot be determined.`,
      );
    }
    entries.push({
      type: 'expect_outbound',
      frame: parseFrame(trailing),
    });
    lastEmittedAtMs = lastStdinAtMs;
  }

  entries.push(buildExitEntry(recording));
  return entries;
}

function findUnterminatedTrailingStdinStartMs(rawWrites) {
  if (!Array.isArray(rawWrites) || rawWrites.length === 0) return null;
  let buffer = '';
  let pendingStartAtMs = null;
  for (const write of rawWrites) {
    if (!write || typeof write.data !== 'string') continue;
    const atMs = isFiniteNonNegativeNumber(write.atMs) ? write.atMs : undefined;
    const prevHadContent = buffer.trim().length > 0;
    buffer += write.data;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? '';
    if (parts.length > 0) {
      pendingStartAtMs = buffer.trim().length > 0 ? (atMs ?? 0) : null;
    } else if (!prevHadContent && buffer.trim().length > 0) {
      pendingStartAtMs = atMs ?? 0;
    }
  }
  return buffer.trim().length > 0 ? pendingStartAtMs : null;
}

function mergeLegacyInteractiveStreams(recording) {
  const label = recordingLabel(recording);
  const rawWrites = Array.isArray(recording.stdinWrites) ? recording.stdinWrites : [];
  const stdinFrames = reassembleStdinWrites(rawWrites);
  const stdoutLines = Array.isArray(recording.stdoutLines) ? recording.stdoutLines : [];

  // Single-direction interactive recording (e.g. client wrote stdin then process exited with no stdout).
  if (stdoutLines.length === 0) {
    let prevStdinAtMs;
    for (let i = 0; i < rawWrites.length; i++) {
      const w = rawWrites[i];
      if (!w || typeof w.data !== 'string' || w.atMs === undefined) continue;
      if (!isFiniteNonNegativeNumber(w.atMs)) {
        throw new Error(
          `Cannot convert interactive recording "${label}": invalid stdinWrites[${i}].atMs without an ordered events log.`,
        );
      }
      if (prevStdinAtMs !== undefined && w.atMs < prevStdinAtMs) {
        throw new Error(
          `Cannot convert interactive recording "${label}": non-monotonic stdinWrites timestamps (${w.atMs}ms < ${prevStdinAtMs}ms) without an ordered events log.`,
        );
      }
      prevStdinAtMs = w.atMs;
    }
    return stdinFrames.map((frame) => ({
      direction: 'stdin',
      data: `${frame.data}\n`,
      ...(frame.atMs !== undefined ? { atMs: frame.atMs } : {}),
    }));
  }

  // Both stdin and stdout are present without an explicit `events` log: require complete,
  // monotonic, non-colliding timestamps so we never guess cross-direction ordering.
  const stdoutTimesMs = recording.stdoutTimesMs;
  if (!Array.isArray(stdoutTimesMs) || stdoutTimesMs.length !== stdoutLines.length) {
    throw new Error(
      `Cannot convert interactive recording "${label}": missing or incomplete stdoutTimesMs without an ordered events log.`,
    );
  }

  const stdoutTimestampSet = new Set();
  for (let i = 0; i < stdoutTimesMs.length; i++) {
    const t = stdoutTimesMs[i];
    if (!isFiniteNonNegativeNumber(t)) {
      throw new Error(
        `Cannot convert interactive recording "${label}": invalid stdoutTimesMs[${i}] without an ordered events log.`,
      );
    }
    if (i > 0 && t < stdoutTimesMs[i - 1]) {
      throw new Error(
        `Cannot convert interactive recording "${label}": non-monotonic stdoutTimesMs timestamps (${t}ms < ${stdoutTimesMs[i - 1]}ms) without an ordered events log.`,
      );
    }
    stdoutTimestampSet.add(t);
  }

  let prevRawWriteAtMs;
  for (let i = 0; i < rawWrites.length; i++) {
    const w = rawWrites[i];
    if (!w || typeof w.data !== 'string') continue;
    if (!isFiniteNonNegativeNumber(w.atMs)) {
      throw new Error(
        `Cannot convert interactive recording "${label}": missing or invalid stdinWrites[${i}].atMs without an ordered events log.`,
      );
    }
    if (prevRawWriteAtMs !== undefined && w.atMs < prevRawWriteAtMs) {
      throw new Error(
        `Cannot convert interactive recording "${label}": non-monotonic stdinWrites timestamps (${w.atMs}ms < ${prevRawWriteAtMs}ms) without an ordered events log.`,
      );
    }
    prevRawWriteAtMs = w.atMs;
  }

  for (let i = 0; i < stdinFrames.length; i++) {
    const frame = stdinFrames[i];
    if (!isFiniteNonNegativeNumber(frame.atMs)) {
      throw new Error(
        `Cannot convert interactive recording "${label}": missing timestamp for assembled stdin frame ${i} without an ordered events log.`,
      );
    }
    if (stdoutTimestampSet.has(frame.atMs)) {
      throw new Error(
        `Cannot convert interactive recording "${label}": ambiguous cross-direction ordering at ${frame.atMs}ms (stdin and stdout share the same timestamp without an ordered events log).`,
      );
    }
  }

  const unterminatedStartMs = findUnterminatedTrailingStdinStartMs(rawWrites);
  if (unterminatedStartMs !== null && stdinFrames.length > 0) {
    const hasStdoutAtOrAfter = stdoutTimesMs.some((t) => t >= unterminatedStartMs);
    if (hasStdoutAtOrAfter) {
      throw new Error(
        `Cannot convert interactive recording "${label}": unterminated stdin frame is followed by stdout without a newline or stdin_end event, so its cross-direction position cannot be determined.`,
      );
    }
  }

  const merged = [];
  let si = 0;
  let oi = 0;
  while (si < stdinFrames.length && oi < stdoutLines.length) {
    if (stdinFrames[si].atMs < stdoutTimesMs[oi]) {
      merged.push({
        direction: 'stdin',
        data: `${stdinFrames[si].data}\n`,
        atMs: stdinFrames[si].atMs,
      });
      si += 1;
    } else {
      merged.push({
        direction: 'stdout',
        data: stdoutLines[oi],
        atMs: stdoutTimesMs[oi],
      });
      oi += 1;
    }
  }
  while (si < stdinFrames.length) {
    merged.push({
      direction: 'stdin',
      data: `${stdinFrames[si].data}\n`,
      atMs: stdinFrames[si].atMs,
    });
    si += 1;
  }
  while (oi < stdoutLines.length) {
    merged.push({
      direction: 'stdout',
      data: stdoutLines[oi],
      atMs: stdoutTimesMs[oi],
    });
    oi += 1;
  }

  return merged;
}

/**
 * Converts one CLI recording into a linear replay script of `expect_outbound`, `emit_inbound`
 * (with optional `afterMs`), and `exit` entries following T3 Code's linear replay format.
 * Throws a clear error when an interactive recording lacks a trustworthy cross-direction order.
 */
export function convertRecordingToReplayEntries(recording) {
  if (recording?.events !== undefined) {
    const events = validateEventsArray(recording);
    return convertOrderedEventsToEntries(events, recording);
  }

  if (hasNonEmptyStdinWrites(recording)) {
    const merged = mergeLegacyInteractiveStreams(recording);
    return convertOrderedEventsToEntries(merged, recording);
  }

  const stdoutLines = Array.isArray(recording?.stdoutLines) ? recording.stdoutLines : [];
  const stdoutTimesMs = Array.isArray(recording?.stdoutTimesMs) ? recording.stdoutTimesMs : [];
  const events = stdoutLines.map((line, i) => ({
    direction: 'stdout',
    data: line,
    ...(isFiniteNonNegativeNumber(stdoutTimesMs[i]) ? { atMs: stdoutTimesMs[i] } : {}),
  }));
  return convertOrderedEventsToEntries(events, recording);
}

function isInteractiveRecording(recording) {
  if (recording?.events !== undefined) {
    const events = validateEventsArray(recording);
    return hasNonEmptyEventsStdin(events);
  }
  return hasNonEmptyStdinWrites(recording);
}

function deriveStdoutLines(recording) {
  if (Array.isArray(recording?.stdoutLines)) {
    return recording.stdoutLines;
  }
  if (Array.isArray(recording?.events)) {
    return recording.events
      .filter((event) => event && event.direction === 'stdout' && typeof event.data === 'string')
      .map((event) => event.data);
  }
  return [];
}

/**
 * Converts one recording into a ReplayTranscript turn entry.
 * Interactive recordings include the linear `entries` script (`expect_outbound`, `emit_inbound`, `exit`).
 * Non-interactive recordings preserve the existing `stdoutLines`/`stderrLines`/`exitCode` turn format.
 */
export function recordingToTranscriptTurn(recording) {
  const id =
    typeof recording?.file === 'string'
      ? recording.file.replace(/\.json$/, '')
      : (recording?.id ?? 'recorded-turn');
  const match = recording?.match ?? (recording?.provider ? { provider: recording.provider } : undefined);
  const interactive = isInteractiveRecording(recording);
  const stdoutLines = deriveStdoutLines(recording);
  const stderrLines = Array.isArray(recording?.stderrLines) ? recording.stderrLines : [];
  const exitCode = typeof recording?.exitCode === 'number' ? recording.exitCode : 0;

  return {
    id,
    ...(match ? { match } : {}),
    ...(recording?.files ? { files: recording.files } : {}),
    ...(recording?.deleteFiles ? { deleteFiles: recording.deleteFiles } : {}),
    ...(typeof recording?.delayMs === 'number' ? { delayMs: recording.delayMs } : {}),
    ...(recording?.reusable ? { reusable: true } : {}),
    ...(interactive ? { entries: convertRecordingToReplayEntries(recording) } : {}),
    stdoutLines,
    stderrLines,
    exitCode,
  };
}

export function buildTranscriptFromRecordings(recordings, options = {}) {
  const { name = 'recorded', description = 'Recorded transcript', provider = null } =
    typeof options === 'string'
      ? { name: options, description: 'Recorded transcript', provider: null }
      : options;

  const turns = recordings
    .filter((r) => isTurnRecording(r) && (!provider || r.provider === provider))
    .map(recordingToTranscriptTurn);

  return {
    name,
    description,
    turns,
  };
}

const KNOWN_PROVIDERS = ['claude-code', 'codex', 'antigravity'];
const KNOWN_PATHS = ['ask', 'quick', 'full'];
const KNOWN_SURFACES = ['room', 'web'];
const KNOWN_TURNS = ['first', 'resumed'];
const D9_COLD_START_THRESHOLD_MS = 1500;
const SESSION_START_METHODS = new Set(['thread/start', 'session/new']);
const SESSION_RESUME_METHODS = new Set(['thread/resume', 'session/resume', 'session/load']);

function normalizeAllowed(value, allowed) {
  if (typeof value !== 'string') return 'unknown';
  const lower = value.trim().toLowerCase();
  return allowed.includes(lower) ? lower : 'unknown';
}

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasMonotonicOptionalTimestamps(values) {
  let prev;
  for (const t of values) {
    if (t === undefined) continue;
    if (!isFiniteNonNegativeNumber(t)) return false;
    if (prev !== undefined && t < prev) return false;
    prev = t;
  }
  return true;
}

function extractMeasurementStreams(recording) {
  if (Array.isArray(recording.events)) {
    const stdinFrames = [];
    const outputs = [];
    let buffer = '';
    let lastStdinAtMs;
    let lastStdinOrder = null;
    let sawStdoutAfterPendingStdin = false;

    for (let i = 0; i < recording.events.length; i++) {
      const event = recording.events[i];
      if (!event || typeof event !== 'object') continue;
      const atMs = isFiniteNonNegativeNumber(event.atMs) ? event.atMs : undefined;
      if (event.direction === 'stdin' && typeof event.data === 'string') {
        lastStdinAtMs = atMs;
        lastStdinOrder = i;
        buffer += event.data;
        const parts = buffer.split(/\r?\n/);
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          if (part.trim().length > 0) {
            stdinFrames.push({ data: part, frame: parseFrame(part), atMs, order: i });
          }
        }
        if (parts.length > 0 || buffer.trim().length === 0) {
          sawStdoutAfterPendingStdin = false;
        }
      } else if (event.direction === 'stdin_end') {
        const trailing = buffer.trim();
        buffer = '';
        sawStdoutAfterPendingStdin = false;
        if (trailing.length > 0) {
          stdinFrames.push({ data: trailing, frame: parseFrame(trailing), atMs, order: i });
        }
      } else if (event.direction === 'stdout' && typeof event.data === 'string') {
        if (buffer.trim().length > 0) {
          sawStdoutAfterPendingStdin = true;
        }
        outputs.push({ data: event.data, frame: parseFrame(event.data), atMs, order: i });
      }
    }

    const trailing = buffer.trim();
    if (trailing.length > 0) {
      stdinFrames.push({
        data: trailing,
        frame: parseFrame(trailing),
        atMs: sawStdoutAfterPendingStdin ? undefined : lastStdinAtMs,
        order: sawStdoutAfterPendingStdin ? null : lastStdinOrder,
      });
    }

    return { stdinFrames, outputs, timestampsTrustworthy: true };
  }

  const rawWrites =
    Array.isArray(recording.stdinWrites) && recording.stdinWrites.length > 0
      ? recording.stdinWrites
      : typeof recording.stdinData === 'string' && recording.stdinData.trim().length > 0
        ? [{ data: recording.stdinData }]
        : [];
  const stdinFrames = reassembleStdinWrites(rawWrites).map((w) => ({
    data: w.data,
    frame: parseFrame(w.data),
    atMs: isFiniteNonNegativeNumber(w.atMs) ? w.atMs : undefined,
    order: null,
  }));
  const stdoutLines = Array.isArray(recording.stdoutLines) ? recording.stdoutLines : [];
  const stdoutTimesMs = Array.isArray(recording.stdoutTimesMs) ? recording.stdoutTimesMs : [];
  const outputs = stdoutLines
    .map((data, i) =>
      typeof data === 'string'
        ? {
            data,
            frame: parseFrame(data),
            atMs: isFiniteNonNegativeNumber(stdoutTimesMs[i]) ? stdoutTimesMs[i] : undefined,
            order: null,
          }
        : null,
    )
    .filter(Boolean);

  const unterminatedStartMs = findUnterminatedTrailingStdinStartMs(rawWrites);
  if (unterminatedStartMs !== null && stdinFrames.length > 0) {
    const hasStdoutAtOrAfter = outputs.some((o) => o.atMs !== undefined && o.atMs >= unterminatedStartMs);
    if (hasStdoutAtOrAfter) {
      stdinFrames[stdinFrames.length - 1].atMs = undefined;
    }
  }

  const timestampsTrustworthy =
    hasMonotonicOptionalTimestamps(rawWrites.map((w) => (w && typeof w.data === 'string' ? w.atMs : undefined))) &&
    hasMonotonicOptionalTimestamps(stdoutTimesMs);

  return { stdinFrames, outputs, timestampsTrustworthy };
}

function compareOutputToRequest(output, req, timestampsTrustworthy) {
  if (!req) return 'after';
  if (output.order !== null && req.order !== null) {
    return output.order > req.order ? 'after' : 'before';
  }
  if (!timestampsTrustworthy || output.atMs === undefined || req.atMs === undefined) {
    return 'ambiguous';
  }
  if (output.atMs > req.atMs) return 'after';
  if (output.atMs < req.atMs) return 'before';
  return 'ambiguous';
}

function classifyTurn(recording, provider, stdinFrames) {
  const explicit = normalizeAllowed(recording.turn, KNOWN_TURNS);
  if (explicit !== 'unknown') return explicit;

  const methods = stdinFrames
    .map((w) => (isPlainRecord(w.frame) && typeof w.frame.method === 'string' ? w.frame.method : null))
    .filter(Boolean);
  if (methods.some((m) => SESSION_RESUME_METHODS.has(m))) return 'resumed';
  if (methods.some((m) => SESSION_START_METHODS.has(m))) return 'first';

  const { args, flags, positionals } = parseCliArgs(provider, recording.args);
  if (args.length === 0) return 'unknown';

  if (provider === 'claude-code') {
    if (flags.has('--resume') || flags.has('-r')) return 'resumed';
    if (flags.has('-p') || flags.has('--print') || flags.has('--output-format') || flags.has('--input-format')) {
      return 'first';
    }
  } else if (provider === 'codex') {
    if (positionals[0] === 'exec') {
      const execIndex = args.indexOf('exec');
      return args[execIndex + 1] === 'resume' ? 'resumed' : 'first';
    }
  } else if (provider === 'antigravity') {
    if (flags.has('--conversation')) return 'resumed';
    if (positionals[0] !== 'acp' && (flags.has('--output-format') || flags.has('-p') || flags.has('--print'))) {
      return 'first';
    }
  }

  return 'unknown';
}

function isProtocolFailureFrame(frame) {
  if (!isPlainRecord(frame)) return false;
  if (
    frame.type === 'result' &&
    (frame.is_error === true || (typeof frame.subtype === 'string' && frame.subtype.startsWith('error')))
  ) {
    return true;
  }
  if (frame.type === 'turn.failed') return true;
  if (
    frame.method === 'turn/completed' &&
    isPlainRecord(frame.params?.turn) &&
    typeof frame.params.turn.status === 'string' &&
    frame.params.turn.status !== 'completed'
  ) {
    return true;
  }
  if ((frame.jsonrpc === '2.0' || frame.id !== undefined) && frame.error !== undefined && frame.error !== null) {
    return true;
  }
  if (
    isPlainRecord(frame.result) &&
    typeof frame.result.stopReason === 'string' &&
    frame.result.stopReason !== 'end_turn'
  ) {
    return true;
  }
  return false;
}

function isTokenDeltaFrame(provider, frame) {
  if (!isPlainRecord(frame)) return false;
  if (provider === 'claude-code') {
    return (
      frame.type === 'stream_event' &&
      frame.event?.type === 'content_block_delta' &&
      frame.event?.delta?.type === 'text_delta' &&
      typeof frame.event.delta.text === 'string' &&
      frame.event.delta.text.length > 0
    );
  }
  if (provider === 'codex') {
    return (
      frame.method === 'item/agentMessage/delta' &&
      typeof frame.params?.delta === 'string' &&
      frame.params.delta.length > 0
    );
  }
  if (provider === 'antigravity') {
    if (
      frame.method === 'session/update' &&
      frame.params?.update?.sessionUpdate === 'agent_message_chunk' &&
      typeof frame.params.update.content?.text === 'string' &&
      frame.params.update.content.text.length > 0
    ) {
      return true;
    }
    return (
      frame.method === undefined &&
      frame.jsonrpc === undefined &&
      typeof frame.text === 'string' &&
      frame.text.length > 0 &&
      frame.type !== 'thinking' &&
      frame.role !== 'user'
    );
  }
  return false;
}

function isCompletedAnswerFrame(provider, frame) {
  if (!isPlainRecord(frame)) return false;
  if (provider === 'claude-code') {
    if (
      frame.type === 'assistant' &&
      Array.isArray(frame.message?.content) &&
      frame.message.content.some((c) => isPlainRecord(c) && c.type === 'text' && typeof c.text === 'string' && c.text.length > 0)
    ) {
      return true;
    }
    return (
      frame.type === 'result' &&
      frame.subtype === 'success' &&
      frame.is_error !== true &&
      typeof frame.result === 'string' &&
      frame.result.length > 0
    );
  }
  if (provider === 'codex') {
    if (
      frame.type === 'item.completed' &&
      frame.item?.type === 'agent_message' &&
      typeof frame.item.text === 'string' &&
      frame.item.text.length > 0
    ) {
      return true;
    }
    return (
      frame.method === 'item/completed' &&
      frame.params?.item?.type === 'agentMessage' &&
      typeof frame.params.item.text === 'string' &&
      frame.params.item.text.length > 0
    );
  }
  if (provider === 'antigravity') {
    if (frame.method !== undefined || frame.jsonrpc !== undefined) return false;
    if (typeof frame.response === 'string' && frame.response.length > 0) return true;
    return isPlainRecord(frame.result) && typeof frame.result.response === 'string' && frame.result.response.length > 0;
  }
  return false;
}

function findMatchingRpcResponse(outputs, request, timestampsTrustworthy) {
  if (!request || !isPlainRecord(request.frame) || request.frame.id === undefined) return null;
  for (const output of outputs) {
    if (
      !isPlainRecord(output.frame) ||
      output.frame.id !== request.frame.id ||
      output.frame.result === undefined ||
      (output.frame.error !== undefined && output.frame.error !== null)
    ) {
      continue;
    }
    const relation = compareOutputToRequest(output, request, timestampsTrustworthy);
    if (relation === 'before') continue;
    if (relation === 'ambiguous') return null;
    return output;
  }
  return null;
}

function summarizeMetric(values) {
  const sorted = values.filter(isFiniteNonNegativeNumber).sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50_ms: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    max_ms: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

function compareGroupKeys(a, b) {
  for (const field of ['provider', 'path', 'surface', 'turn', 'status']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  return 0;
}

// All timings are elapsed from runner invocation, not from the user action.
export function summarizeRecordingSet(recordings) {
  const items = Array.isArray(recordings) ? recordings : [];
  const groups = new Map();
  const byStatus = { success: 0, probe: 0, failed: 0, unknown: 0 };
  const missingMetadata = { provider: 0, path: 0, surface: 0, turn: 0 };
  let valid = 0;
  let invalid = 0;

  for (const r of items) {
    if (!isPlainRecord(r)) {
      invalid += 1;
      continue;
    }
    valid += 1;

    const provider = normalizeAllowed(r.provider, KNOWN_PROVIDERS);
    const recPath = normalizeAllowed(r.path, KNOWN_PATHS);
    const surface = normalizeAllowed(r.surface, KNOWN_SURFACES);
    const { stdinFrames, outputs, timestampsTrustworthy } = extractMeasurementStreams(r);
    const probe = !isTurnRecording(r);
    const protocolFailed = outputs.some((output) => isProtocolFailureFrame(output.frame));
    const status = probe
      ? 'probe'
      : protocolFailed ||
          r.timedOut === true ||
          r.idleTimedOut === true ||
          r.aborted === true ||
          (typeof r.exitCode === 'number' && r.exitCode !== 0)
        ? 'failed'
        : r.exitCode === 0
          ? 'success'
          : 'unknown';
    const turn = probe ? 'unknown' : classifyTurn(r, provider, stdinFrames);

    byStatus[status] += 1;
    if (provider === 'unknown') missingMetadata.provider += 1;
    if (!probe) {
      if (recPath === 'unknown') missingMetadata.path += 1;
      if (surface === 'unknown') missingMetadata.surface += 1;
      if (turn === 'unknown') missingMetadata.turn += 1;
    }

    const key = { provider, path: recPath, surface, turn, status };
    const id = JSON.stringify(key);
    if (!groups.has(id)) {
      groups.set(id, {
        ...key,
        samples: 0,
        first_output: [],
        first_token: [],
        first_answer: [],
        startup_initialize: [],
        startup_ready: [],
        startup_signals: {},
        total_values: [],
      });
    }
    const group = groups.get(id);
    group.samples += 1;
    if (status !== 'success') continue;

    const firstOutputMs = isFiniteNonNegativeNumber(r.firstStdoutMs) ? r.firstStdoutMs : outputs[0]?.atMs;
    group.first_output.push(firstOutputMs);

    const promptSubmitMethod =
      provider === 'antigravity' ? 'session/prompt' : provider === 'codex' ? 'turn/start' : null;
    const promptSubmitRequest = promptSubmitMethod
      ? (stdinFrames.find((w) => isPlainRecord(w.frame) && w.frame.method === promptSubmitMethod) ?? null)
      : null;
    const hasUnboundedAcpReplayRisk =
      provider === 'antigravity' &&
      !promptSubmitRequest &&
      stdinFrames.some(
        (w) =>
          isPlainRecord(w.frame) &&
          (w.frame.method === 'session/load' || w.frame.method === 'session/resume'),
      );

    if (!hasUnboundedAcpReplayRisk) {
      let answerFound = false;
      let tokenFound = false;
      for (const output of outputs) {
        const isDelta = isTokenDeltaFrame(provider, output.frame);
        const isCompleted = !isDelta && isCompletedAnswerFrame(provider, output.frame);
        if (!isDelta && !isCompleted) continue;

        const relation = compareOutputToRequest(output, promptSubmitRequest, timestampsTrustworthy);
        if (relation === 'before') continue;
        if (relation === 'ambiguous') {
          if (!answerFound && (isDelta || isCompleted)) {
            group.first_answer.push(undefined);
            answerFound = true;
          }
          if (!tokenFound && isDelta) {
            group.first_token.push(undefined);
            tokenFound = true;
          }
          if (answerFound && tokenFound) break;
          continue;
        }

        if (!answerFound && (isDelta || isCompleted)) {
          group.first_answer.push(output.atMs);
          answerFound = true;
        }
        if (!tokenFound && isDelta) {
          group.first_token.push(output.atMs);
          tokenFound = true;
        }
        if (answerFound && tokenFound) break;
      }
    }

    const initRequest =
      stdinFrames.find(
        (w) => isPlainRecord(w.frame) && w.frame.method === 'initialize' && w.frame.id !== undefined,
      ) ?? null;
    const initResponse = findMatchingRpcResponse(outputs, initRequest, timestampsTrustworthy);
    if (initResponse && isFiniteNonNegativeNumber(initResponse.atMs)) {
      group.startup_initialize.push(initResponse.atMs);
      group.startup_signals.initialize_response = (group.startup_signals.initialize_response ?? 0) + 1;
    }

    const sessionSetupRequest =
      stdinFrames.find(
        (w) =>
          isPlainRecord(w.frame) &&
          typeof w.frame.method === 'string' &&
          (SESSION_START_METHODS.has(w.frame.method) || SESSION_RESUME_METHODS.has(w.frame.method)) &&
          w.frame.id !== undefined,
      ) ?? null;
    const sessionSetupResponse = findMatchingRpcResponse(outputs, sessionSetupRequest, timestampsTrustworthy);
    if (sessionSetupResponse && isFiniteNonNegativeNumber(sessionSetupResponse.atMs)) {
      group.startup_ready.push(sessionSetupResponse.atMs);
      group.startup_signals.session_response = (group.startup_signals.session_response ?? 0) + 1;
    } else if (provider === 'claude-code') {
      const systemInit = outputs.find(
        (output) =>
          isPlainRecord(output.frame) && output.frame.type === 'system' && output.frame.subtype === 'init',
      );
      if (systemInit && isFiniteNonNegativeNumber(systemInit.atMs)) {
        group.startup_ready.push(systemInit.atMs);
        group.startup_signals.system_init = (group.startup_signals.system_init ?? 0) + 1;
      }
    } else if (provider === 'codex') {
      const threadStarted = outputs.find(
        (output) => isPlainRecord(output.frame) && output.frame.type === 'thread.started',
      );
      if (threadStarted && isFiniteNonNegativeNumber(threadStarted.atMs)) {
        group.startup_ready.push(threadStarted.atMs);
        group.startup_signals.thread_started = (group.startup_signals.thread_started ?? 0) + 1;
      }
    }

    group.total_values.push(r.durationMs);
  }

  const summarizedGroups = [...groups.values()]
    .sort(compareGroupKeys)
    .map(
      ({
        first_output,
        first_token,
        first_answer,
        startup_initialize,
        startup_ready,
        startup_signals,
        total_values,
        ...group
      }) => ({
        ...group,
        first_output: summarizeMetric(first_output),
        first_token: summarizeMetric(first_token),
        first_answer: summarizeMetric(first_answer),
        total: summarizeMetric(total_values),
        startup_initialize: summarizeMetric(startup_initialize),
        startup_ready: summarizeMetric(startup_ready),
        startup_signals,
      }),
    );

  return {
    coverage: {
      total_files: items.length,
      valid,
      invalid,
      by_status: byStatus,
      missing_metadata: missingMetadata,
    },
    groups: summarizedGroups,
  };
}

export function measureRecordings(recordings) {
  return summarizeRecordingSet(recordings).groups;
}

function diffOrNull(before, after) {
  return typeof before === 'number' && typeof after === 'number' ? after - before : null;
}

export function compareRecordings(baselineRecordings, v016Recordings) {
  const baseline = summarizeRecordingSet(baselineRecordings);
  const v016 = summarizeRecordingSet(v016Recordings);

  const byKey = new Map();
  const metricNames = ['first_output', 'first_token', 'first_answer', 'total', 'startup_initialize', 'startup_ready'];

  for (const group of baseline.groups) {
    if (group.status !== 'success') continue;
    const key = { provider: group.provider, path: group.path, surface: group.surface, turn: group.turn };
    const id = JSON.stringify(key);
    byKey.set(id, { key, baseline: group, v016: null });
  }
  for (const group of v016.groups) {
    if (group.status !== 'success') continue;
    const key = { provider: group.provider, path: group.path, surface: group.surface, turn: group.turn };
    const id = JSON.stringify(key);
    const existing = byKey.get(id);
    if (existing) {
      existing.v016 = group;
    } else {
      byKey.set(id, { key, baseline: null, v016: group });
    }
  }

  const comparison = [...byKey.values()]
    .sort((a, b) => compareGroupKeys({ ...a.key, status: '' }, { ...b.key, status: '' }))
    .map(({ key, baseline: base, v016: curr }) => {
      const delta_p50_ms = {};
      const delta_max_ms = {};
      for (const m of metricNames) {
        delta_p50_ms[m] = diffOrNull(base?.[m]?.p50_ms, curr?.[m]?.p50_ms);
        delta_max_ms[m] = diffOrNull(base?.[m]?.max_ms, curr?.[m]?.max_ms);
      }
      return {
        ...key,
        coverage: base && curr ? 'matched' : base ? 'baseline_only' : 'v016_only',
        baseline_samples: base?.samples ?? 0,
        v016_samples: curr?.samples ?? 0,
        delta_p50_ms,
        delta_max_ms,
      };
    });

  return {
    timing_origin: 'runner_invocation',
    d9_threshold_ms: D9_COLD_START_THRESHOLD_MS,
    baseline,
    v016,
    comparison,
  };
}

function readRecordingDirectorySafe(directory) {
  return fs
    .readdirSync(directory)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      try {
        const fullPath = path.join(directory, f);
        if (!fs.statSync(fullPath).isFile()) return null;
        return JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        return null;
      }
    });
}

function isExistingDirectory(targetPath) {
  if (!targetPath) return false;
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function main() {
  const [cmd, dir, name, ...rest] = process.argv.slice(2);
  if (!cmd || !dir || !isExistingDirectory(dir)) {
    console.error(
      'usage: recordings.mjs summary <dir> | transcript <dir> <name> [--provider <id>] | measure <baseline-dir> <v0.16-dir>',
    );
    process.exit(2);
  }

  const recordings =
    cmd === 'measure'
      ? []
      : fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .sort()
          .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) }));

  const pct = (values, p) => {
    const v = values.filter((x) => typeof x === 'number').sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor((p / 100) * v.length))] : null;
  };

  if (cmd === 'measure') {
    if (!isExistingDirectory(name)) {
      console.error('usage: recordings.mjs measure <baseline-dir> <v0.16-dir>');
      process.exit(2);
    }
    const baseline = readRecordingDirectorySafe(dir);
    const current = readRecordingDirectorySafe(name);
    process.stdout.write(`${JSON.stringify(compareRecordings(baseline, current), null, 2)}\n`);
  } else if (cmd === 'summary') {
    const groups = new Map();
    for (const r of recordings) {
      const args = Array.isArray(r.args) ? r.args : [];
      const key = `${r.provider} ${isTurnRecording(r) ? `${r.command ?? ''} ${args[0] ?? ''}`.trim() : 'health'}`;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const rows = [...groups].map(([key, rs]) => ({
      key,
      n: rs.length,
      failed: rs.filter((r) => r.exitCode !== 0 || r.timedOut || r.idleTimedOut).length,
      first_out_p50_ms: pct(rs.map((r) => r.firstStdoutMs), 50),
      first_out_max_ms: pct(rs.map((r) => r.firstStdoutMs), 100),
      total_p50_s: (pct(rs.map((r) => r.durationMs), 50) ?? 0) / 1000,
      total_max_s: (pct(rs.map((r) => r.durationMs), 100) ?? 0) / 1000,
    }));
    console.table(rows);
    const bad = recordings.filter((r) => r.exitCode !== 0 || r.timedOut || r.idleTimedOut);
    for (const r of bad) {
      console.log(`\n${r.file}: exit=${r.exitCode} timedOut=${r.timedOut} idle=${r.idleTimedOut}`);
      for (const line of (r.stderrLines ?? []).slice(-3)) console.log(`  stderr: ${line.slice(0, 240)}`);
    }
  } else if (cmd === 'transcript') {
    const tail = name !== undefined ? [name, ...rest] : [];
    const pi = tail.indexOf('--provider');
    const only = pi >= 0 ? (tail[pi + 1] ?? null) : null;
    const positionalName = pi === 0 ? 'recorded' : (name ?? 'recorded');
    try {
      const transcript = buildTranscriptFromRecordings(recordings, {
        name: positionalName,
        description: `Recorded from ${dir}`,
        provider: only,
      });
      process.stdout.write(`${JSON.stringify(transcript, null, 2)}\n`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  } else {
    console.error(`unknown command ${cmd}`);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
