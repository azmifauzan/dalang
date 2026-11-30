import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDalangServer } from '../app.js';
import { openDatabase } from '@dalang/core';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(here, '../../../web/dist');

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function findChromeBinary(): string | null {
  if (process.platform === 'win32') {
    for (const root of [process.env['PROGRAMFILES(X86)'], process.env.PROGRAMFILES, process.env.LOCALAPPDATA]) {
      if (!root) continue;
      for (const relative of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']) {
        const candidate = path.join(root, relative);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  const cacheRoot = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (fs.existsSync(cacheRoot)) {
    const entries = fs.readdirSync(cacheRoot).filter((e) => e.startsWith('chromium-')).sort().reverse();
    for (const dir of entries) {
      const candidate = path.join(cacheRoot, dir, 'chrome-linux64', 'chrome');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const sys of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) {
    if (fs.existsSync(sys)) return sys;
  }
  return null;
}

class SimpleCdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const detail = msg.params?.exceptionDetails as { text?: string } | undefined;
        this.pageErrors.push(detail?.text || 'Uncaught exception');
      }
    });
    const rejectAll = () => {
      for (const p of this.pending.values()) p.reject(new Error('CDP socket closed'));
      this.pending.clear();
    };
    ws.addEventListener('close', rejectAll);
    ws.addEventListener('error', rejectAll);
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket failed')), { once: true });
    });
    const client = new SimpleCdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs<T = unknown>(expression: string): Promise<T> {
    const res = (await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${res.exceptionDetails.text ?? 'unknown'}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

async function launchHeadlessChrome(binary: string): Promise<{
  child: ChildProcess;
  cdp: SimpleCdpClient;
  close: () => Promise<void>;
}> {
  const userDataDir = makeTempDir('dalang-ws-chrome-');
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--lang=en-US',
      '--window-size=1280,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let debugPort = 0;
  let stderrBuf = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${stderrBuf}`)), 15_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        debugPort = Number(m[1]);
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderrBuf}`));
    });
  });

  let pageWsUrl = '';
  for (let i = 0; i < 40; i++) {
    const targets = (await fetch(`http://127.0.0.1:${debugPort}/json`).then((r) => r.json())) as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page?.webSocketDebuggerUrl) {
      pageWsUrl = page.webSocketDebuggerUrl;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!pageWsUrl) throw new Error('Could not find Chrome page target');

  const cdp = await SimpleCdpClient.connect(pageWsUrl);
  return {
    child,
    cdp,
    close: async () => {
      cdp.close();
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

/**
 * Opens a raw TCP WebSocket connection that completes the RFC 6455 upgrade handshake
 * and deliberately ignores incoming ping frames (never replies with pong).
 */
async function connectSilentWebSocket(port: number): Promise<{
  socket: net.Socket;
  sawPing: () => boolean;
  closed: Promise<void>;
}> {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  await once(socket, 'connect');

  let upgraded = false;
  let headerBuf = Buffer.alloc(0);
  let pingReceived = false;
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
  });

  const checkFrames = (buf: Buffer) => {
    // WebSocket ping frame has opcode 0x9 in the low nibble of the first byte.
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x89) {
        pingReceived = true;
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    socket.once('error', onError);
    socket.on('data', (chunk: Buffer) => {
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const end = headerBuf.indexOf('\r\n\r\n');
        if (end !== -1) {
          const head = headerBuf.subarray(0, end).toString('utf8');
          const rest = headerBuf.subarray(end + 4);
          if (!head.startsWith('HTTP/1.1 101')) {
            reject(new Error(`Unexpected WS upgrade response: ${head}`));
            return;
          }
          upgraded = true;
          socket.off('error', onError);
          if (rest.length > 0) checkFrames(rest);
          resolve();
        }
        return;
      }
      checkFrames(chunk);
    });

    const key = randomBytes(16).toString('base64');
    socket.write(
      [
        'GET /ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '',
        '',
      ].join('\r\n'),
    );
  });

  return {
    socket,
    sawPing: () => pingReceived,
    closed,
  };
}

describe('WebSocket heartbeat and reconnect (R7)', () => {
  it('isolates project and run subscriptions through switches and reconnects', async () => {
    const dbPath = path.join(makeTempDir('ws-scope-'), 'test.db');
    const db = openDatabase(dbPath);
    db.sqlite.pragma('foreign_keys = OFF');
    const project = db.sqlite.prepare("INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')");
    project.run('p1', 'one', '/one');
    project.run('p2', 'two', '/two');
    const run = db.sqlite.prepare("INSERT INTO runs (id, project_id, task_id, profile_id, provider, started_at, log_path) VALUES (?, ?, 'task', 'profile', 'test', 'now', 'log')");
    run.run('r1', 'p1');
    run.run('r2', 'p2');
    db.close();
    const server = await createDalangServer({ dbPath, enableScheduler: false });
    cleanups.push(server.close);
    // Mark seeded runs active after server startup recovery so they represent live running runs.
    const markRunning = openDatabase(dbPath);
    markRunning.sqlite.prepare("UPDATE runs SET status = 'running' WHERE id IN ('r1', 'r2')").run();
    markRunning.close();
    await server.app.ready();
    const a = await server.app.injectWS('/ws', { headers: { host: 'localhost' } });
    const b = await server.app.injectWS('/ws', { headers: { host: 'localhost' } });
    const framesA: string[] = [];
    const framesB: string[] = [];
    a.on('message', (data: Buffer) => framesA.push(data.toString()));
    b.on('message', (data: Buffer) => framesB.push(data.toString()));
    const send = (socket: typeof a, command: object) => socket.send(JSON.stringify(command));
    send(a, { type: 'project.subscribe', projectId: 'p1' });
    send(b, { type: 'project.subscribe', projectId: 'p2' });
    send(a, { type: 'run.subscribe', runId: 'r2' });
    send(b, { type: 'run.subscribe', runId: 'r1' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const log = (projectId: string, runId: string, line: string) => server.events.emitEvent({ type: 'run.log', projectId, taskId: 'task', runId, line });
    log('p1', 'r1', 'secret-one');
    log('p2', 'r2', 'secret-two');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(framesA).toHaveLength(0);
    expect(framesB).toHaveLength(0);
    // Project-scoped lead logs stay isolated across projects too.
    server.events.emitEvent({ type: 'lead.log', projectId: 'p1', sessionId: 's1', phase: 'ask', line: 'lead-one' });
    server.events.emitEvent({ type: 'lead.log', projectId: 'p2', sessionId: 's2', phase: 'ask', line: 'lead-two' });
    await waitFor(() => framesA.join('').includes('lead-one') && framesB.join('').includes('lead-two'));
    expect(framesA.join('')).not.toContain('lead-two');
    expect(framesB.join('')).not.toContain('lead-one');
    // Another project's session change notifies the sidebar with a log-free projects.updated frame only.
    const framesBBeforeP1Session = framesB.length;
    server.events.emitEvent({ type: 'sessions.updated', projectId: 'p1', sessionId: 's1' });
    await waitFor(() => framesB.length > framesBBeforeP1Session);
    expect(JSON.parse(framesB.at(-1)!)).toEqual({ type: 'projects.updated' });
    // Another project's automation event notifies global automation views with a log-free automations.updated frame only.
    const framesBBeforeP1Auto = framesB.length;
    server.events.emitEvent({ type: 'automation.triggered', projectId: 'p1', automationId: 'a1', automationRunId: 'ar1', triggerSource: 'schedule' });
    await waitFor(() => framesB.length > framesBBeforeP1Auto);
    expect(JSON.parse(framesB.at(-1)!)).toEqual({ type: 'automations.updated' });
    // Subscribing to a valid run in the subscribed project delivers only that run's log.
    send(a, { type: 'run.subscribe', runId: 'r1' });
    send(b, { type: 'run.subscribe', runId: 'r2' });
    await waitFor(() => framesA.join('').includes('secret-one') && framesB.join('').includes('secret-two'));
    expect(framesA.join('')).not.toContain('secret-two');
    expect(framesB.join('')).not.toContain('secret-one');
    // Unsubscribing from a run stops further log delivery for that run.
    send(a, { type: 'run.unsubscribe', runId: 'r1' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    log('p1', 'r1', 'after-unsubscribe');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(framesA.join('')).not.toContain('after-unsubscribe');
    // Re-subscribe to r1, then switch projects WITHOUT unsubscribing r1 first: zero bytes from p1/r1 must leak.
    send(a, { type: 'run.subscribe', runId: 'r1' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    send(a, { type: 'project.subscribe', projectId: 'p2' });
    send(a, { type: 'run.subscribe', runId: 'r2' });
    await waitFor(() => framesA.join('').includes('secret-two'));
    const countBeforeP1Emit = framesA.length;
    log('p1', 'r1', 'after-switch');
    server.events.emitEvent({ type: 'lead.log', projectId: 'p1', sessionId: 's1', phase: 'ask', line: 'lead-after-switch' });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(framesA).toHaveLength(countBeforeP1Emit);
    expect(framesA.join('')).not.toContain('after-switch');
    expect(framesA.join('')).not.toContain('lead-after-switch');
    // Project unsubscribe drops both project and run subscriptions while keeping global events.
    send(a, { type: 'project.unsubscribe' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const countAfterUnsub = framesA.length;
    log('p2', 'r2', 'after-project-unsub');
    await waitFor(() => framesB.join('').includes('after-project-unsub'));
    expect(framesA).toHaveLength(countAfterUnsub);
    server.events.emitEvent({ type: 'provider.updated', provider: 'codex' });
    await waitFor(() => framesA.join('').includes('provider.updated'));
    // Subscribing to a missing project clears prior subscriptions and rejects runs.
    send(a, { type: 'project.subscribe', projectId: 'p2' });
    send(a, { type: 'run.subscribe', runId: 'r2' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    send(a, { type: 'project.subscribe', projectId: 'missing' });
    send(a, { type: 'run.subscribe', runId: 'r2' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    log('p2', 'r2', 'after-invalid-project');
    await waitFor(() => framesB.join('').includes('after-invalid-project'));
    expect(framesA.join('')).not.toContain('after-invalid-project');
    a.close();
    const update = openDatabase(dbPath);
    update.sqlite.prepare("UPDATE runs SET status = 'completed' WHERE id = 'r2'").run();
    update.close();
    const reconnected = await server.app.injectWS('/ws', { headers: { host: 'localhost' } });
    const framesC: string[] = [];
    reconnected.on('message', (data: Buffer) => framesC.push(data.toString()));
    send(reconnected, { type: 'project.subscribe', projectId: 'p2' });
    send(reconnected, { type: 'run.subscribe', runId: 'r2' });
    send(reconnected, { type: 'run.unsubscribe', runId: 'r2' });
    await waitFor(() => framesC.join('').includes('secret-two'));
    expect(framesC.join('')).not.toContain('secret-one');
    reconnected.close();
    b.close();
  });

  it('closes unresponsive sockets on missed heartbeat, keeps responsive sockets alive, and clears timers on shutdown', async () => {
    const HEARTBEAT_MS = 50;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const createdTimers = new Set<ReturnType<typeof setInterval>>();
    const activeTimers = new Set<ReturnType<typeof setInterval>>();

    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = origSetInterval(...args);
      if (args[1] === HEARTBEAT_MS) {
        createdTimers.add(handle);
        activeTimers.add(handle);
      }
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
      if (handle) activeTimers.delete(handle as ReturnType<typeof setInterval>);
      return origClearInterval(handle);
    }) as typeof clearInterval;

    try {
      const server = await createDalangServer({
        dbPath: ':memory:',
        enableScheduler: false,
        wsHeartbeatIntervalMs: HEARTBEAT_MS,
      });
      await server.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = server.app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      expect(port).toBeGreaterThan(0);

      let closedServer = false;
      cleanups.push(async () => {
        if (!closedServer) await server.close();
      });

      // Responsive client (standard WebSocket automatically replies to ping with pong).
      const liveWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const received: Array<{ type: string; projectId?: string }> = [];
      let liveCloseCode: number | null = null;
      const liveClosed = new Promise<number>((resolve) => {
        liveWs.addEventListener('close', (ev) => {
          liveCloseCode = ev.code;
          resolve(ev.code);
        });
      });
      liveWs.addEventListener('message', (ev) => {
        received.push(JSON.parse(String(ev.data)) as { type: string; projectId?: string });
      });
      await new Promise<void>((resolve, reject) => {
        liveWs.addEventListener('open', () => resolve(), { once: true });
        liveWs.addEventListener('error', () => reject(new Error('liveWs failed')), { once: true });
      });

      // Unresponsive client (completes upgrade, ignores ping frames).
      const silent = await connectSilentWebSocket(port);
      cleanups.push(async () => {
        silent.socket.destroy();
      });

      expect(createdTimers.size).toBeGreaterThanOrEqual(1);
      expect(activeTimers.size).toBe(1);

      // Server pings and terminates the unresponsive socket after a missed heartbeat.
      await Promise.race([
        silent.closed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Unresponsive socket was not closed by heartbeat')), 2000),
        ),
      ]);
      expect(silent.sawPing()).toBe(true);

      // Responsive socket remains open across several heartbeat intervals and still receives events.
      await new Promise((r) => setTimeout(r, HEARTBEAT_MS * 4));
      expect(liveWs.readyState).toBe(WebSocket.OPEN);
      server.events.emitEvent({ type: 'provider.updated', provider: 'test' });
      await waitFor(() => received.some((e) => e.type === 'provider.updated'), 2000, 'live event after heartbeats');

      // Shutdown closes remaining sockets with 1001 and clears the heartbeat interval timer.
      closedServer = true;
      await server.close();
      await liveClosed;
      expect(liveCloseCode).toBe(1001);
      expect(activeTimers.size).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it('closes sockets with 4401 on access revocation while heartbeat is enabled and stops idle heartbeat and hub timers', async () => {
    const HEARTBEAT_MS = 60;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const activeTimers = new Set<ReturnType<typeof setInterval>>();
    const activeHubTimers = new Set<ReturnType<typeof setInterval>>();

    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = origSetInterval(...args);
      if (args[1] === HEARTBEAT_MS) activeTimers.add(handle);
      if (args[1] === 100) activeHubTimers.add(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
      if (handle) {
        activeTimers.delete(handle as ReturnType<typeof setInterval>);
        activeHubTimers.delete(handle as ReturnType<typeof setInterval>);
      }
      return origClearInterval(handle);
    }) as typeof clearInterval;

    try {
      const dbPath = path.join(makeTempDir('ws-auth-'), 'auth.db');
      const seeded = openDatabase(dbPath);
      seeded.sqlite.pragma('foreign_keys = OFF');
      seeded.sqlite.prepare("INSERT INTO projects (id, name, path, created_at, updated_at) VALUES ('p-auth', 'auth', '/auth', 'now', 'now')").run();
      seeded.sqlite.prepare("INSERT INTO runs (id, project_id, task_id, profile_id, provider, started_at, log_path) VALUES ('r-auth', 'p-auth', 'task', 'profile', 'test', 'now', 'log')").run();
      seeded.close();

      const server = await createDalangServer({
        dbPath,
        enableScheduler: false,
        wsHeartbeatIntervalMs: HEARTBEAT_MS,
      });
      let serverClosed = false;
      cleanups.push(async () => {
        if (!serverClosed) await server.close();
      });
      // Mark seeded run active after startup recovery so subscribing keeps the hub timer alive until logout.
      const markRunning = openDatabase(dbPath);
      markRunning.sqlite.prepare("UPDATE runs SET status = 'running' WHERE id = 'r-auth'").run();
      markRunning.close();
      const { app } = server;
      await app.ready();

      const ws1 = await app.injectWS('/ws', { headers: { host: 'localhost' } });
      const ws1Closed = once(ws1, 'close');
      expect(activeTimers.size).toBe(1);

      const password = 'a long local password';
      const enabled = await app.inject({
        method: 'PUT',
        url: '/api/auth/settings',
        payload: { enabled: true, password },
      });
      expect(enabled.statusCode).toBe(200);
      expect((await ws1Closed)[0]).toBe(4401);
      expect(activeTimers.size).toBe(0);

      // Unauthenticated WS upgrade is rejected once auth is enabled.
      await expect(app.injectWS('/ws', { headers: { host: 'localhost' } })).rejects.toThrow();

      const cookie = String(enabled.headers['set-cookie']).split(';')[0];
      const ws2 = await app.injectWS('/ws', { headers: { host: 'localhost', cookie } });
      const ws2Frames: string[] = [];
      ws2.on('message', (data: Buffer) => ws2Frames.push(data.toString()));
      const ws2Closed = once(ws2, 'close');
      expect(activeTimers.size).toBe(1);

      ws2.send(JSON.stringify({ type: 'project.subscribe', projectId: 'p-auth' }));
      ws2.send(JSON.stringify({ type: 'run.subscribe', runId: 'r-auth' }));
      await waitFor(() => activeHubTimers.size === 1, 2000, 'hub timer active for subscribed socket');

      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie },
      });
      expect(logout.statusCode).toBe(200);
      expect((await ws2Closed)[0]).toBe(4401);
      expect(activeTimers.size).toBe(0);
      expect(activeHubTimers.size).toBe(0);

      server.events.emitEvent({ type: 'run.log', projectId: 'p-auth', taskId: 'task', runId: 'r-auth', line: 'after-logout' });
      await new Promise((r) => setTimeout(r, 150));
      expect(ws2Frames.join('')).not.toContain('after-logout');

      // A revoked socket whose peer stalls the close handshake must still be terminated promptly on server shutdown.
      const disableAuth = await app.inject({
        method: 'PUT',
        url: '/api/auth/settings',
        headers: { cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { password } })).headers['set-cookie']).split(';')[0] },
        payload: { enabled: false },
      });
      expect(disableAuth.statusCode).toBe(200);
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const silentRevoked = await connectSilentWebSocket(port);
      cleanups.push(async () => {
        silentRevoked.socket.destroy();
      });
      const reEnabled = await app.inject({
        method: 'PUT',
        url: '/api/auth/settings',
        payload: { enabled: true, password },
      });
      expect(reEnabled.statusCode).toBe(200);
      // Heartbeat stopped because openSockets is empty, yet silentRevoked ignores close frames.
      expect(activeTimers.size).toBe(0);
      serverClosed = true;
      await Promise.race([
        server.close(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('server.close() hung waiting on revoked WebSocket')), 2000),
        ),
      ]);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it(
    'web UI reconnects after local server restart, reloads active state, and cleans up connections and listeners on project switch and close',
    async (ctx) => {
      if (!fs.existsSync(WEB_DIST_DIR)) {
        throw new Error(`Missing web build at ${WEB_DIST_DIR}. Run "pnpm build" before running this test.`);
      }
      const chrome = findChromeBinary();
      if (!chrome) {
        ctx.skip();
        return;
      }

      const dbDir = makeTempDir('dalang-ws-web-db-');
      const dbPath = path.join(dbDir, 'dalang.db');
      const repo1 = makeTempDir('dalang-ws-web-p1-');
      const repo2 = makeTempDir('dalang-ws-web-p2-');

      const server1 = await createDalangServer({
        dbPath,
        staticDir: WEB_DIST_DIR,
        enableScheduler: false,
        wsHeartbeatIntervalMs: 1000,
      });
      let server1Closed = false;
      cleanups.push(async () => {
        if (!server1Closed) await server1.close();
      });

      const p1Res = await server1.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { mode: 'create', name: 'Project Alpha', path: repo1, initGitIfMissing: true },
      });
      expect(p1Res.statusCode).toBe(201);
      const p1 = p1Res.json().project as { id: string };

      const p2Res = await server1.app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { mode: 'create', name: 'Project Beta', path: repo2, initGitIfMissing: true },
      });
      expect(p2Res.statusCode).toBe(201);

      const s1Res = await server1.app.inject({
        method: 'POST',
        url: `/api/projects/${p1.id}/sessions`,
        payload: { mode: 'ask', title: 'Before Restart' },
      });
      expect(s1Res.statusCode).toBe(201);
      const s1 = s1Res.json().session as { id: string };

      const sWorkRes = await server1.app.inject({
        method: 'POST',
        url: `/api/projects/${p1.id}/sessions`,
        payload: { mode: 'full', title: 'Alpha Active Run' },
      });
      expect(sWorkRes.statusCode).toBe(201);
      const sWork = sWorkRes.json().session as { id: string };

      // Seed an approved plan + running task + running run on Alpha so we can verify A -> B -> A replay without duplication.
      const seedDb = openDatabase(dbPath);
      const profileRow = seedDb.sqlite.prepare('SELECT id FROM agent_profiles LIMIT 1').get() as { id: string };
      const nowIso = new Date().toISOString();
      seedDb.sqlite
        .prepare("INSERT INTO briefs (id, project_id, session_id, version, status, file_path, created_at, approved_at) VALUES ('brief-a', ?, ?, 1, 'approved', '.dalang/brief.v1.json', ?, ?)")
        .run(p1.id, sWork.id, nowIso, nowIso);
      seedDb.sqlite
        .prepare("INSERT INTO plans (id, project_id, session_id, brief_id, version, status, file_path, created_at, approved_at) VALUES ('plan-a', ?, ?, 'brief-a', 1, 'approved', '.dalang/plan.json', ?, ?)")
        .run(p1.id, sWork.id, nowIso, nowIso);
      seedDb.sqlite
        .prepare("INSERT INTO tasks (id, plan_id, external_id, title, milestone, role, complexity, status, position, goal, created_at, updated_at) VALUES ('task-a', 'plan-a', 'T-1', 'Stream logs cleanly', 'M1', 'engineer', 'low', 'running', 0, 'Test live replay', ?, ?)")
        .run(nowIso, nowIso);
      seedDb.sqlite
        .prepare("INSERT INTO runs (id, project_id, task_id, profile_id, provider, status, started_at, log_path) VALUES ('run-a', ?, 'task-a', ?, 'claude-code', 'running', ?, '.dalang/logs/run-a.log')")
        .run(p1.id, profileRow.id, nowIso);
      seedDb.close();

      await server1.app.listen({ host: '127.0.0.1', port: 0 });
      const addr = server1.app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      expect(port).toBeGreaterThan(0);

      const browser = await launchHeadlessChrome(chrome);
      cleanups.push(browser.close);
      const { cdp } = browser;

      // Instrument WebSocket and window lifecycle listeners before app scripts run.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            const probe = { sockets: [], activeWindowListeners: 0 };
            window.__wsProbe = probe;
            const OrigWS = window.WebSocket;
            function TrackedWS(url, protocols) {
              const ws = protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
              const rec = { url: String(url), listeners: 0 };
              probe.sockets.push(rec);
              const origAdd = ws.addEventListener.bind(ws);
              const origRemove = ws.removeEventListener.bind(ws);
              ws.addEventListener = function(type, fn, opts) {
                rec.listeners += 1;
                return origAdd(type, fn, opts);
              };
              ws.removeEventListener = function(type, fn, opts) {
                rec.listeners = Math.max(0, rec.listeners - 1);
                return origRemove(type, fn, opts);
              };
              return ws;
            }
            TrackedWS.prototype = OrigWS.prototype;
            Object.assign(TrackedWS, {
              CONNECTING: OrigWS.CONNECTING,
              OPEN: OrigWS.OPEN,
              CLOSING: OrigWS.CLOSING,
              CLOSED: OrigWS.CLOSED,
            });
            window.WebSocket = TrackedWS;

            const trackedEvents = new Set(['online', 'pagehide', 'pageshow']);
            const origWinAdd = window.addEventListener.bind(window);
            const origWinRemove = window.removeEventListener.bind(window);
            window.addEventListener = function(type, fn, opts) {
              if (trackedEvents.has(type)) probe.activeWindowListeners += 1;
              return origWinAdd(type, fn, opts);
            };
            window.removeEventListener = function(type, fn, opts) {
              if (trackedEvents.has(type)) {
                probe.activeWindowListeners = Math.max(0, probe.activeWindowListeners - 1);
              }
              return origWinRemove(type, fn, opts);
            };
          })();
        `,
      });

      await cdp.send('Page.navigate', {
        url: `http://127.0.0.1:${port}/?project=${encodeURIComponent(p1.id)}&session=${encodeURIComponent(s1.id)}`,
      });

      await waitFor(
        async () =>
          server1.app.websocketServer.clients.size === 1 &&
          (await cdp.evalJs<boolean>(
            `document.body.innerText.includes('Project Alpha') && document.body.innerText.includes('Before Restart')`,
          )),
        12_000,
        'initial web UI load and WS connection',
      );

      const baselineWindowListeners = await cdp.evalJs<number>(`window.__wsProbe.activeWindowListeners`);
      expect(baselineWindowListeners).toBeGreaterThanOrEqual(3);

      // Open Alpha's active Full session so WorkView displays live logs & activity, and emit initial run logs.
      await cdp.evalJs<boolean>(`
        (() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Alpha Active Run'),
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('Stream logs cleanly')`),
        8000,
        'Alpha WorkView loaded',
      );
      const writeToolLine = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: 'src/no-dup-target.ts' } }] },
      });
      server1.events.emitEvent({
        type: 'run.log',
        projectId: p1.id,
        sessionId: sWork.id,
        taskId: 'task-a',
        runId: 'run-a',
        line: writeToolLine,
      });
      server1.events.emitEvent({
        type: 'run.log',
        projectId: p1.id,
        sessionId: sWork.id,
        taskId: 'task-a',
        runId: 'run-a',
        line: 'ALPHA_UNIQUE_LOG_LINE',
      });
      await waitFor(
        () =>
          cdp.evalJs<boolean>(
            `document.body.innerText.includes('src/no-dup-target.ts') && document.body.innerText.includes('ALPHA_UNIQUE_LOG_LINE')`,
          ),
        8000,
        'initial run log and activity rendered on Alpha',
      );

      // Project changes reuse the same socket and listeners.
      const clickedBeta = await cdp.evalJs<boolean>(`
        (() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Project Beta'),
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      expect(clickedBeta).toBe(true);

      await waitFor(
        async () => {
          const stats = await cdp.evalJs<{ total: number; prevListeners: number[]; winListeners: number }>(
            `({
              total: window.__wsProbe.sockets.length,
              prevListeners: window.__wsProbe.sockets.slice(0, -1).map((s) => s.listeners),
              winListeners: window.__wsProbe.activeWindowListeners,
            })`,
          );
          return (
            stats.total === 1 &&
            stats.prevListeners.every((n) => n === 0) &&
            stats.winListeners === baselineWindowListeners &&
            server1.app.websocketServer.clients.size === 1
          );
        },
        8000,
        'project switch keeps one WS',
      );

      // While viewing Beta, Alpha changes (session rename + working status) within React Query's 10s staleTime.
      // projects.updated must refresh Alpha's sidebar working dot even while Beta is active.
      const renamedWhileOnBeta = await server1.app.inject({
        method: 'PATCH',
        url: `/api/projects/${p1.id}/sessions/${s1.id}`,
        payload: { title: 'Updated While On Beta' },
      });
      expect(renamedWhileOnBeta.statusCode).toBe(200);
      const markWorkingDb = openDatabase(dbPath);
      markWorkingDb.sqlite.prepare("UPDATE sessions SET work_state = 'working' WHERE id = ?").run(sWork.id);
      markWorkingDb.close();
      server1.events.emitEvent({ type: 'sessions.updated', projectId: p1.id, sessionId: sWork.id });
      await waitFor(
        () => cdp.evalJs<boolean>(`Boolean(document.querySelector('[aria-label="Working"], [aria-label="Bekerja"]'))`),
        8000,
        'sidebar working dot updated for inactive project via projects.updated',
      );

      // Switch back to Project Alpha: cached sessions must refetch immediately (showing 'Updated While On Beta'),
      // and replaying run-a's retained tail must NOT duplicate the log line or activity feed entry.
      await cdp.evalJs<boolean>(`
        (() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Project Alpha'),
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('Updated While On Beta')`),
        8000,
        'Project Alpha sidebar refetched after A -> B -> A switch',
      );
      await cdp.evalJs<boolean>(`
        (() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Alpha Active Run'),
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('ALPHA_UNIQUE_LOG_LINE')`),
        8000,
        'Alpha run tail replayed after switch',
      );
      server1.events.emitEvent({
        type: 'run.log',
        projectId: p1.id,
        sessionId: sWork.id,
        taskId: 'task-a',
        runId: 'run-a',
        line: 'ALPHA_AFTER_RETURN_LINE',
      });
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('ALPHA_AFTER_RETURN_LINE')`),
        8000,
        'Alpha live log continues after switch',
      );
      const replayCounts = await cdp.evalJs<{ logCount: number; rawToolLogCount: number; activityCount: number }>(`
        (() => {
          const preText = Array.from(document.querySelectorAll('pre')).map((el) => el.innerText).join('\\n');
          const allText = document.body.innerText;
          const totalTool = allText.split('src/no-dup-target.ts').length - 1;
          const rawToolLogCount = preText.split('src/no-dup-target.ts').length - 1;
          return {
            logCount: preText.split('ALPHA_UNIQUE_LOG_LINE').length - 1,
            rawToolLogCount,
            activityCount: totalTool - rawToolLogCount,
          };
        })()
      `);
      expect(replayCounts.logCount).toBe(1);
      expect(replayCounts.rawToolLogCount).toBe(1);
      expect(replayCounts.activityCount).toBe(1);

      // Open the Ask session ('Updated While On Beta') before restarting the server.
      await cdp.evalJs<boolean>(`
        (() => {
          const btn = Array.from(document.querySelectorAll('button')).find((b) =>
            (b.textContent || '').includes('Updated While On Beta'),
          );
          if (!btn) return false;
          btn.click();
          return true;
        })()
      `);
      await waitFor(
        async () =>
          server1.app.websocketServer.clients.size === 1 &&
          (await cdp.evalJs<boolean>(
            `window.__wsProbe.activeWindowListeners === ${baselineWindowListeners} && window.__wsProbe.sockets.slice(0, -1).every((s) => s.listeners === 0)`,
          )),
        8000,
        'clean single WS after returning to Project Alpha',
      );

      // Shut down server #1 so the browser experiences a real disconnect.
      server1Closed = true;
      await server1.close();
      await new Promise((r) => setTimeout(r, 250));

      // Start server #2 on the same port and DB. Update the session title BEFORE listening
      // so no WebSocket event is broadcast for it: the UI can only see it by reloading on reconnect.
      const server2 = await createDalangServer({
        dbPath,
        staticDir: WEB_DIST_DIR,
        enableScheduler: false,
        wsHeartbeatIntervalMs: 1000,
      });
      cleanups.push(server2.close);

      const renamed = await server2.app.inject({
        method: 'PATCH',
        url: `/api/projects/${p1.id}/sessions/${s1.id}`,
        payload: { title: 'Reloaded After Reconnect' },
      });
      expect(renamed.statusCode).toBe(200);

      await server2.app.listen({ host: '127.0.0.1', port });

      await waitFor(
        async () =>
          server2.app.websocketServer.clients.size === 1 &&
          (await cdp.evalJs<boolean>(`document.body.innerText.includes('Reloaded After Reconnect')`)),
        12_000,
        'web UI reconnect and active-state reload',
      );

      // Confirm live events continue flowing on the reconnected socket.
      const renamedLive = await server2.app.inject({
        method: 'PATCH',
        url: `/api/projects/${p1.id}/sessions/${s1.id}`,
        payload: { title: 'Live Update After Reconnect' },
      });
      expect(renamedLive.statusCode).toBe(200);
      server2.events.emitEvent({ type: 'sessions.updated', projectId: p1.id });
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('Live Update After Reconnect')`),
        8000,
        'live update after reconnect',
      );

      // Turn 1 populates liveBySession, finishes, then socket drops while Turn 2 starts.
      // After reconnect, stale Turn 1 text/logs must NOT reappear or prepend to Turn 2's live output.
      const agentDeltaLine = (text: string) =>
        JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: text },
        });
      server2.events.emitEvent({
        type: 'lead.turn_started',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        provider: 'claude-code',
      });
      server2.events.emitEvent({ type: 'sessions.updated', projectId: p1.id });
      server2.events.emitEvent({
        type: 'lead.log',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        line: agentDeltaLine('OLD_TURN_LIVE_ANSWER'),
      });
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('OLD_TURN_LIVE_ANSWER')`),
        8000,
        'Turn 1 live text rendered',
      );
      server2.events.emitEvent({
        type: 'lead.turn_finished',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        ok: true,
      });
      server2.events.emitEvent({ type: 'sessions.updated', projectId: p1.id });
      await waitFor(
        () => cdp.evalJs<boolean>(`!document.body.innerText.includes('OLD_TURN_LIVE_ANSWER')`),
        8000,
        'Turn 1 finished and cleared from view',
      );

      // Drop the live WebSocket and start Turn 2 while disconnected so lead.turn_started is missed.
      let projectResubscribed = false;
      server2.app.websocketServer.once('connection', (client: { on: (event: string, listener: (data: Buffer) => void) => void }) => {
        client.on('message', (data) => {
          try {
            const message = JSON.parse(data.toString()) as { type?: string; projectId?: string };
            if (message.type === 'project.subscribe' && message.projectId === p1.id) projectResubscribed = true;
          } catch {
            // Ignore unrelated frames.
          }
        });
      });
      for (const client of server2.app.websocketServer.clients) {
        client.terminate();
      }
      await waitFor(() => server2.app.websocketServer.clients.size === 0, 5000, 'WS dropped before Turn 2');

      server2.events.emitEvent({
        type: 'lead.turn_started',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        provider: 'claude-code',
      });

      // Wait for browser reconnect, then stream Turn 2's live text.
      await waitFor(() => server2.app.websocketServer.clients.size === 1 && projectResubscribed, 8000, 'WS reconnected and subscribed during Turn 2');
      server2.events.emitEvent({
        type: 'lead.log',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        line: agentDeltaLine('NEW_TURN_LIVE_ANSWER'),
      });
      await waitFor(
        () => cdp.evalJs<boolean>(`document.body.innerText.includes('NEW_TURN_LIVE_ANSWER')`),
        8000,
        'Turn 2 live text rendered after reconnect',
      );
      expect(await cdp.evalJs<boolean>(`document.body.innerText.includes('OLD_TURN_LIVE_ANSWER')`)).toBe(false);
      server2.events.emitEvent({
        type: 'lead.turn_finished',
        projectId: p1.id,
        sessionId: s1.id,
        phase: 'ask',
        ok: true,
      });

      // Closing the view cleans up the WebSocket connection on the server.
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await waitFor(() => server2.app.websocketServer.clients.size === 0, 8000, 'WS closed after view close');
      expect(cdp.pageErrors).toEqual([]);
    },
    30_000,
  );
});
