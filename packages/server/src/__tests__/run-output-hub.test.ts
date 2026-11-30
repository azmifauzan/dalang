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
    expect(JSON.parse(frames[0]!)).toMatchObject({ reset: true, startSeq: 0, lines: ['one', 'two'] });
    append('three');
    vi.advanceTimersByTime(100);
    expect(JSON.parse(frames[1]!)).toMatchObject({ reset: false, startSeq: 2, lines: ['three'] });
    sink.bufferedAmount = 300_000;
    for (let i = 0; i < 400; i++) append(String(i));
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(2);
    sink.bufferedAmount = 0;
    vi.advanceTimersByTime(100);
    const tail = JSON.parse(frames[2]!) as { reset: boolean; startSeq: number; lines: string[] };
    expect(tail.reset).toBe(true);
    expect(tail.startSeq).toBe(103);
    expect(tail.lines).toHaveLength(300);
    expect(tail.lines.at(-1)).toBe('399');
    hub.unsubscribe(sink, 'run');
    expect(vi.getTimerCount()).toBe(0);
    append('later');
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(3);
  });

  it('defers run completion until a lagging subscriber drains, while explicit unsubscribe removes immediately', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const order: string[] = [];
    const frames: string[] = [];
    const sink = {
      bufferedAmount: 300_000,
      send: (frame: string) => {
        order.push('output');
        frames.push(frame);
      },
    };
    hub.subscribe(sink, 'run');
    const append = (line: string) => hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'run', line });
    for (let i = 0; i < 350; i++) append(`line-${i}`);
    append('final-error-line');

    // Run finishes while socket is over bufferedAmount: onFinished is deferred so client does not unsubscribe prematurely.
    hub.finishRun('run', sink, () => order.push('finished'));
    // Repeated run.subscribe (e.g. from query refetches) must preserve the pending finishing state and completion callback.
    hub.subscribe(sink, 'run');
    hub.finishRun('run', sink);
    expect(frames).toHaveLength(0);
    expect(order).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    // Once backpressure drains, the next tick delivers the bounded final tail, releases subscription/timer, and then fires onFinished.
    sink.bufferedAmount = 0;
    vi.advanceTimersByTime(100);
    expect(frames).toHaveLength(1);
    expect(order).toEqual(['output', 'finished']);
    const payload = JSON.parse(frames[0]!) as { reset: boolean; startSeq: number; lines: string[] };
    expect(payload.reset).toBe(true);
    expect(payload.lines).toHaveLength(300);
    expect(payload.lines.at(-1)).toBe('final-error-line');
    expect(vi.getTimerCount()).toBe(0);

    // Explicit run.unsubscribe removes the subscription immediately, stops the timer, and delivers zero log frames even after drain.
    const unsubFrames: string[] = [];
    let unsubFinished = 0;
    const unsubSink = { bufferedAmount: 300_000, send: (frame: string) => unsubFrames.push(frame) };
    hub.subscribe(unsubSink, 'run-unsub');
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'run-unsub', line: 'must-not-deliver' });
    hub.finishRun('run-unsub', unsubSink, () => {
      unsubFinished += 1;
    });
    hub.unsubscribe(unsubSink, 'run-unsub');
    expect(vi.getTimerCount()).toBe(0);
    expect(unsubFinished).toBe(1);
    unsubSink.bufferedAmount = 0;
    vi.advanceTimersByTime(100);
    expect(unsubFrames).toHaveLength(0);

    // Full sink unsubscribe (e.g. project switch or socket close) cancels both pending logs and deferred completion immediately.
    const otherFrames: string[] = [];
    let otherFinished = 0;
    const otherSink = { bufferedAmount: 300_000, send: (frame: string) => otherFrames.push(frame) };
    hub.subscribe(otherSink, 'run-2');
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'run-2', line: 'secret-old-project' });
    hub.finishRun('run-2', otherSink, () => {
      otherFinished += 1;
    });
    hub.unsubscribe(otherSink);
    expect(vi.getTimerCount()).toBe(0);
    expect(otherFinished).toBe(0);
    otherSink.bufferedAmount = 0;
    vi.advanceTimersByTime(100);
    expect(otherFrames).toHaveLength(0);
  });

  it('preserves long structured lines up to 64 KB and safely truncates larger UTF-8 lines with a marker', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const frames: string[] = [];
    const sink = { bufferedAmount: 0, send: (frame: string) => frames.push(frame) };
    hub.subscribe(sink, 'long');

    // A 32 KB structured JSON line stays completely intact.
    const intactJson = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'a.ts', content: 'a'.repeat(32 * 1024) } }] },
    });
    expect(Buffer.byteLength(intactJson, 'utf8')).toBeGreaterThan(16 * 1024);
    expect(Buffer.byteLength(intactJson, 'utf8')).toBeLessThan(64 * 1024);
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'long', line: intactJson });
    vi.advanceTimersByTime(100);
    const first = JSON.parse(frames[0]!) as { lines: string[] };
    expect(first.lines[0]).toBe(intactJson);
    expect(() => JSON.parse(first.lines[0]!)).not.toThrow();

    // A >64 KB line containing 4-byte emoji surrogate pairs keeps the prefix, fits <=64 KB, has no split surrogates, and adds a marker.
    const oversized = `{"prefix":"keep-me","body":"${'😀'.repeat(20_000)}"}`;
    hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId: 'long', line: oversized });
    vi.advanceTimersByTime(100);
    const second = JSON.parse(frames[1]!) as { lines: string[] };
    const line = second.lines[0]!;
    expect(line.startsWith('{"prefix":"keep-me","body":"')).toBe(true);
    expect(line.endsWith(' ... [truncated]')).toBe(true);
    expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(64 * 1024);
    // Round-tripping through UTF-8 is lossless only when there are no lone surrogates.
    expect(Buffer.from(line, 'utf8').toString('utf8')).toBe(line);

    hub.unsubscribe(sink);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resets a subscriber with monotonic startSeq if its retained run is evicted', () => {
    vi.useFakeTimers();
    const hub = new RunOutputHub();
    const frames: string[] = [];
    const sink = { bufferedAmount: 0, send: (frame: string) => frames.push(frame) };
    hub.subscribe(sink, 'first');
    const append = (runId: string, line: string) => hub.append({ type: 'run.log', projectId: 'p', taskId: 't', runId, line });
    append('first', 'old-0');
    append('first', 'old-1');
    append('first', 'old-2');
    vi.advanceTimersByTime(100);
    const firstBatch = JSON.parse(frames[0]!) as { startSeq: number; lines: string[] };
    const highestBeforeEvict = firstBatch.startSeq + firstBatch.lines.length - 1;
    expect(highestBeforeEvict).toBe(2);

    for (let i = 0; i < 100; i++) append(`other-${i}`, 'noise');
    append('first', 'new');
    vi.advanceTimersByTime(100);
    const afterEvict = JSON.parse(frames[1]!) as { reset: boolean; startSeq: number; lines: string[] };
    expect(afterEvict).toMatchObject({ reset: true, lines: ['new'] });
    expect(afterEvict.startSeq).toBeGreaterThan(highestBeforeEvict);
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
    const totalBytes = heavyPayload.lines.reduce((sum, l) => sum + Buffer.byteLength(l, 'utf8'), 0);
    expect(totalBytes).toBeLessThanOrEqual(64 * 1024);
    expect(heavyPayload.lines.at(-1)?.startsWith('11:')).toBe(true);

    vi.advanceTimersByTime(100);
    expect(lateFrames).toHaveLength(2);
    expect(JSON.parse(lateFrames[1]!)).toMatchObject({ runId: 'other', reset: true, startSeq: 0, lines: ['pending-batch'] });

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
