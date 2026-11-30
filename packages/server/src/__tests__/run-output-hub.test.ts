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

  it('bounds tail by byte budget, flags late subscribers after eviction, and isolates targeted flushes', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const append = (runId: string, line: string) =>
      hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId, line });

    // Exceed 64 KB byte cap with fewer than 300 lines.
    const bigChunk = 'x'.repeat(8 * 1024);
    for (let i = 0; i < 12; i++) append('heavy', `${i}:${bigChunk}`);

    const lateFrames: string[] = [];
    const lateSink = { bufferedAmount: 0, send: (frame: string) => lateFrames.push(frame) };
    hub.subscribe(lateSink, 'heavy');
    hub.subscribe(lateSink, 'other');
    append('other', 'pending-batch');

    // Targeted flush for 'heavy' sends only 'heavy' and leaves 'other' coalescing for the 100ms tick.
    hub.flush({ runId: 'heavy' });
    expect(lateFrames).toHaveLength(1);
    const heavyPayload = JSON.parse(lateFrames[0]!) as { runId: string; reset: boolean; lines: string[] };
    expect(heavyPayload.runId).toBe('heavy');
    expect(heavyPayload.reset).toBe(true);
    const totalBytes = heavyPayload.lines.reduce((sum, l) => sum + Buffer.byteLength(l), 0);
    expect(totalBytes).toBeLessThanOrEqual(64 * 1024);
    expect(heavyPayload.lines.at(-1)?.startsWith('11:')).toBe(true);

    vi.advanceTimersByTime(100);
    expect(lateFrames).toHaveLength(2);
    expect(JSON.parse(lateFrames[1]!)).toMatchObject({ runId: 'other', reset: false, lines: ['pending-batch'] });

    // A failing sink is unsubscribed and its timer released.
    hub.unsubscribe(lateSink);
    const badSink = {
      bufferedAmount: 0,
      send: () => {
        throw new Error('broken socket');
      },
    };
    hub.subscribe(badSink, 'other');
    append('other', 'trigger-error');
    vi.advanceTimersByTime(100);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops flushing remaining runs if send unsubscribes the sink and clears resources on clear()', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const sent: string[] = [];
    const selfRemovingSink = {
      bufferedAmount: 0,
      send: (frame: string) => {
        sent.push(frame);
        hub.unsubscribe(selfRemovingSink);
      },
    };
    hub.subscribe(selfRemovingSink, 'r1');
    hub.subscribe(selfRemovingSink, 'r2');
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'r1', line: 'a' });
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'r2', line: 'b' });
    vi.advanceTimersByTime(100);
    expect(sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    const sink2 = { bufferedAmount: 0, send: () => {} };
    hub.subscribe(sink2, 'r1');
    expect(vi.getTimerCount()).toBe(1);
    hub.clear();
    expect(vi.getTimerCount()).toBe(0);
  });
});
