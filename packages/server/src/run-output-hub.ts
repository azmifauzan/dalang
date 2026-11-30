import type { DalangEvent } from '@dalang/core';

type Log = Extract<DalangEvent, { type: 'run.log' }>;
type Sink = { bufferedAmount: number; send: (data: string) => void };
type Tail = { events: Log[]; first: number; next: number; bytes: number };
const MAX_BYTES = 64 * 1024;
const MAX_LINES = 300;
const MAX_RUNS = 100;
const MAX_BUFFERED = 256 * 1024;

export class RunOutputHub {
  private tails = new Map<string, Tail>();
  private subscribers = new Map<Sink, Map<string, number>>();
  private timer: ReturnType<typeof setInterval> | undefined;

  append(event: Log): void {
    let tail = this.tails.get(event.runId);
    if (!tail) {
      tail = { events: [], first: 0, next: 0, bytes: 0 };
      this.tails.set(event.runId, tail);
      if (this.tails.size > MAX_RUNS) {
        const oldest = this.tails.keys().next().value!;
        this.tails.delete(oldest);
        for (const runs of this.subscribers.values()) {
          if (runs.has(oldest)) runs.set(oldest, -1);
        }
      }
    }
    const bounded = { ...event, line: event.line.slice(-MAX_BYTES / 4) };
    tail.events.push(bounded);
    tail.bytes += Buffer.byteLength(bounded.line);
    tail.next++;
    while (tail.events.length > MAX_LINES || tail.bytes > MAX_BYTES) {
      tail.bytes -= Buffer.byteLength(tail.events.shift()!.line);
      tail.first++;
    }
  }

  subscribe(sink: Sink, runId: string): void {
    let runs = this.subscribers.get(sink);
    if (!runs) this.subscribers.set(sink, runs = new Map());
    if (!runs.has(runId)) runs.set(runId, 0);
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), 100);
      this.timer.unref?.();
    }
  }

  unsubscribe(sink: Sink, runId?: string): void {
    const runs = this.subscribers.get(sink);
    if (runId) runs?.delete(runId);
    if (!runId || runs?.size === 0) this.subscribers.delete(sink);
    if (this.subscribers.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  clear(): void {
    this.subscribers.clear();
    this.tails.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  flush(filter?: { sink?: Sink; runId?: string }): void {
    const entries: Array<[Sink, Map<string, number>]> = filter?.sink
      ? (this.subscribers.has(filter.sink) ? [[filter.sink, this.subscribers.get(filter.sink)!]] : [])
      : Array.from(this.subscribers.entries());
    for (const [sink, runs] of entries) {
      if (sink.bufferedAmount > MAX_BUFFERED) continue;
      const targets: Array<[string, number]> = filter?.runId
        ? (runs.has(filter.runId) ? [[filter.runId, runs.get(filter.runId)!]] : [])
        : Array.from(runs.entries());
      for (const [runId, cursor] of targets) {
        if (!this.subscribers.has(sink) || sink.bufferedAmount > MAX_BUFFERED) break;
        const tail = this.tails.get(runId);
        if (!tail || cursor >= tail.next) continue;
        const reset = cursor < tail.first;
        const events = tail.events.slice(Math.max(0, cursor - tail.first));
        if (events.length === 0) continue;
        const first = events[0]!;
        try {
          sink.send(JSON.stringify({
            type: 'run.output',
            runId,
            projectId: first.projectId,
            ...(first.sessionId ? { sessionId: first.sessionId } : {}),
            taskId: first.taskId,
            lines: events.map((event) => event.line),
            reset,
          }));
          if (!this.subscribers.has(sink)) break;
          runs.set(runId, tail.next);
        } catch {
          this.unsubscribe(sink);
          break;
        }
      }
    }
  }
}
