import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunOutputHub } from '../run-output-hub.js';

afterEach(() => vi.useRealTimers());

describe('run output hub', () => {
  it('batches output, catches up a slow socket with a bounded tail, and releases timers', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const frames: string[] = [];
    const sink = { bufferedAmount: 0, send: (frame: string) => frames.push(frame) };
    hub.subscribe(sink, 'run');
    const append = (line: string) => hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'run', line });
    append('one');
    append('two');
    vi.advanceTimersByTime(99);
    expect(frames).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(JSON.parse(frames[0]!).lines).toEqual(['one', 'two']);
    sink.bufferedAmount = 300_000;
    for (let i = 0; i < 400; i++) append(String(i));
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(1);
    sink.bufferedAmount = 0;
    vi.advanceTimersByTime(100);
    const tail = JSON.parse(frames[1]!);
    expect(tail.reset).toBe(true);
    expect(tail.lines).toHaveLength(300);
    expect(tail.lines.at(-1)).toBe('399');
    hub.unsubscribe(sink, 'run');
    expect(vi.getTimerCount()).toBe(0);
    append('later');
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(2);
  });

  it('resets a subscriber if its retained run is evicted', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const frames: string[] = [];
    const sink = { bufferedAmount: 0, send: (frame: string) => frames.push(frame) };
    hub.subscribe(sink, 'first');
    const append = (runId: string, line: string) => hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId, line });
    append('first', 'old');
    vi.advanceTimersByTime(100);
    for (let i = 0; i < 100; i++) append(`other-${i}`, 'noise');
    append('first', 'new');
    vi.advanceTimersByTime(100);
    expect(JSON.parse(frames[1]!)).toMatchObject({ reset: true, lines: ['new'] });
    hub.unsubscribe(sink);
    expect(vi.getTimerCount()).toBe(0);
  });

});
