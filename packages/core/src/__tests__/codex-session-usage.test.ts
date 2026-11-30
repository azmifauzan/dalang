import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../adapters/codex.js';
import type { CliRunner } from '../adapters/types.js';

/** `thread/tokenUsage/updated` as Codex 0.172.0 sent it: [input, cached input, output]. */
type Counts = [number, number, number];
const breakdown = ([inputTokens, cachedInputTokens, outputTokens]: Counts) => ({
  totalTokens: inputTokens + outputTokens,
  inputTokens,
  cachedInputTokens,
  cacheWriteInputTokens: 0,
  outputTokens,
  reasoningOutputTokens: 0,
});

function sessionWithUsage(updates: Array<{ last: Counts; total?: Counts }>): CliRunner {
  return {
    supportsInteractiveStdin: true,
    which: async () => 'codex',
    run: async (_command, _args, options) =>
      new Promise((resolve) => {
        const emit = (value: object) => options.onStdoutLine?.(JSON.stringify(value));
        const finish = () => resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, idleTimedOut: false });
        options.onSpawn?.({
          kill: finish,
          endStdin: finish,
          writeStdin(data) {
            const request = JSON.parse(data) as { id?: number; method: string };
            if (!request.id) return;
            queueMicrotask(() => {
              if (request.method === 'initialize') emit({ id: request.id, result: {} });
              else if (request.method === 'thread/resume') emit({ id: request.id, result: { thread: { id: 'thread-1' } } });
              else if (request.method === 'turn/start') {
                emit({ id: request.id, result: { turn: { id: 'turn-2' } } });
                for (const { last, total } of updates) {
                  emit({
                    method: 'thread/tokenUsage/updated',
                    params: { threadId: 'thread-1', tokenUsage: { last: breakdown(last), ...(total ? { total: breakdown(total) } : {}) } },
                  });
                }
                emit({ method: 'item/completed', params: { threadId: 'thread-1', item: { type: 'agentMessage', text: 'two files' } } });
                emit({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-2', status: 'completed' } } });
              }
            });
          },
        });
      }),
  };
}

const run = (updates: Parameters<typeof sessionWithUsage>[0]) =>
  new CodexAdapter(sessionWithUsage(updates)).runTurn({ projectPath: process.cwd(), prompt: 'hello', sessionId: 'thread-1' });

describe('Codex interactive session token usage', () => {
  // Recorded from the second turn of a real thread. `total` also counts the first turn.
  const first = { last: [30655, 22528, 46] as Counts, total: [98627, 79232, 128] as Counts };
  const second = { last: [30730, 30464, 5] as Counts, total: [129357, 109696, 133] as Counts };

  it('counts every model request of this turn, none of earlier turns, with cached input apart', async () => {
    const result = await run([first, second]);
    // 30655 + 30730 input, of which 22528 + 30464 came from cache; 46 + 5 output.
    expect(result.usage).toMatchObject({ inputTokens: 8393, cacheReadTokens: 52992, outputTokens: 51 });
  });

  it('does not count an update twice when Codex repeats it', async () => {
    const result = await run([first, second, second]);
    expect(result.usage).toMatchObject({ inputTokens: 8393, cacheReadTokens: 52992, outputTokens: 51 });
  });

  it('uses the last request when a CLI version sends no total', async () => {
    const result = await run([{ last: [100, 40, 7] }]);
    expect(result.usage).toMatchObject({ inputTokens: 60, cacheReadTokens: 40, outputTokens: 7 });
  });
});
