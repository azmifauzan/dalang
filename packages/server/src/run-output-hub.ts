import type { DalangEvent } from '@dalang/core';

type Log = Extract<DalangEvent, { type: 'run.log' }>;
type Sink = { bufferedAmount: number; send: (data: string) => void };
type Tail = { events: Log[]; first: number; next: number; bytes: number };
type Subscription = { cursor: number; finishing: boolean; onFinished?: () => void };

const MAX_BYTES = 64 * 1024;
const MAX_LINES = 300;
const MAX_RUNS = 100;
const MAX_BUFFERED = 256 * 1024;
const TRUNCATED_SUFFIX = ' ... [truncated]';

function boundLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= MAX_BYTES) return line;
  const budget = Math.max(0, MAX_BYTES - Buffer.byteLength(TRUNCATED_SUFFIX, 'utf8'));
  let end = 0;
  let used = 0;
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    used += chBytes;
    end += ch.length;
  }
  return `${line.slice(0, end)}${TRUNCATED_SUFFIX}`;
}

export class RunOutputHub {
  private tails = new Map<string, Tail>();
  private subscribers = new Map<Sink, Map<string, Subscription>>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private seqFloor = 0;

  private stopTimerIfIdle(): void {
    if (this.subscribers.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private removeRunSubscription(sink: Sink, runId: string): void {
    const runs = this.subscribers.get(sink);
    if (!runs) return;
    runs.delete(runId);
    if (runs.size === 0) this.subscribers.delete(sink);
    this.stopTimerIfIdle();
  }

  hasSubscription(sink: Sink, runId: string): boolean {
    return this.subscribers.get(sink)?.has(runId) ?? false;
  }

  append(event: Log): void {
    let tail = this.tails.get(event.runId);
    if (!tail) {
      // Seed new tails from seqFloor so re-created tails after eviction keep monotonic startSeq.
      tail = { events: [], first: this.seqFloor, next: this.seqFloor, bytes: 0 };
      this.tails.set(event.runId, tail);
      if (this.tails.size > MAX_RUNS) {
        const oldest = this.tails.keys().next().value!;
        const evicted = this.tails.get(oldest)!;
        this.seqFloor = Math.max(this.seqFloor, evicted.next);
        this.tails.delete(oldest);
        for (const runs of this.subscribers.values()) {
          const sub = runs.get(oldest);
          if (sub) sub.cursor = -1;
        }
      }
    }
    const line = boundLine(event.line);
    const bounded = line === event.line ? event : { ...event, line };
    tail.events.push(bounded);
    tail.bytes += Buffer.byteLength(bounded.line, 'utf8');
    tail.next++;
    while (tail.events.length > MAX_LINES || tail.bytes > MAX_BYTES) {
      tail.bytes -= Buffer.byteLength(tail.events.shift()!.line, 'utf8');
      tail.first++;
    }
  }

  subscribe(sink: Sink, runId: string): void {
    let runs = this.subscribers.get(sink);
    if (!runs) this.subscribers.set(sink, runs = new Map());
    const existing = runs.get(runId);
    if (!existing) {
      // Start cursor at -1 so the first frame of every new subscription sets reset=true.
      runs.set(runId, { cursor: -1, finishing: false });
    } else {
      existing.finishing = false;
      existing.onFinished = undefined;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), 100);
      this.timer.unref?.();
    }
  }

  finishRun(runId: string, sink?: Sink, onFinished?: () => void): void {
    if (sink) {
      const sub = this.subscribers.get(sink)?.get(runId);
      if (!sub) {
        onFinished?.();
        return;
      }
      sub.finishing = true;
      if (onFinished) sub.onFinished = onFinished;
      this.flush({ sink, runId });
      return;
    }
    for (const [, runs] of Array.from(this.subscribers.entries())) {
      const sub = runs.get(runId);
      if (sub) {
        sub.finishing = true;
        if (onFinished) sub.onFinished = onFinished;
      }
    }
    this.flush({ runId });
  }

  unsubscribe(sink: Sink, runId?: string): void {
    const runs = this.subscribers.get(sink);
    if (!runs) return;
    if (!runId) {
      this.subscribers.delete(sink);
      this.stopTimerIfIdle();
      return;
    }
    const sub = runs.get(runId);
    if (!sub) return;
    const onFinished = sub.onFinished;
    this.removeRunSubscription(sink, runId);
    onFinished?.();
  }

  clear(): void {
    this.subscribers.clear();
    this.tails.clear();
    this.seqFloor = 0;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  flush(filter?: { sink?: Sink; runId?: string }): void {
    const entries: Array<[Sink, Map<string, Subscription>]> = filter?.sink
      ? (this.subscribers.has(filter.sink) ? [[filter.sink, this.subscribers.get(filter.sink)!]] : [])
      : Array.from(this.subscribers.entries());
    for (const [sink, runs] of entries) {
      if (!this.subscribers.has(sink)) continue;
      const targets: Array<[string, Subscription]> = filter?.runId
        ? (runs.has(filter.runId) ? [[filter.runId, runs.get(filter.runId)!]] : [])
        : Array.from(runs.entries());
      for (const [runId, sub] of targets) {
        if (!this.subscribers.has(sink)) break;
        const tail = this.tails.get(runId);
        if (!tail || sub.cursor >= tail.next) {
          if (sub.finishing) {
            const onFinished = sub.onFinished;
            this.removeRunSubscription(sink, runId);
            onFinished?.();
          }
          continue;
        }
        if (sink.bufferedAmount > MAX_BUFFERED) break;
        const reset = sub.cursor < tail.first;
        const offset = Math.max(0, sub.cursor - tail.first);
        const events = tail.events.slice(offset);
        if (events.length === 0) {
          if (sub.finishing) {
            const onFinished = sub.onFinished;
            this.removeRunSubscription(sink, runId);
            onFinished?.();
          }
          continue;
        }
        const first = events[0]!;
        const startSeq = tail.first + offset;
        try {
          sink.send(JSON.stringify({
            type: 'run.output',
            runId,
            projectId: first.projectId,
            ...(first.sessionId ? { sessionId: first.sessionId } : {}),
            taskId: first.taskId,
            startSeq,
            lines: events.map((event) => event.line),
            reset,
          }));
          if (!this.subscribers.has(sink)) break;
          sub.cursor = tail.next;
          if (sub.finishing) {
            const onFinished = sub.onFinished;
            this.removeRunSubscription(sink, runId);
            onFinished?.();
          }
        } catch {
          this.unsubscribe(sink);
          break;
        }
      }
    }
  }
}
