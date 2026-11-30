import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * R5(d): a web call with no terminal room counterpart fails here. The parity inventory is typed by
 * hand, so on its own it cannot notice a new web action.
 */

/** "METHOD /api/path/*" for every API path literal in a client source file. */
function apiCalls(relPath: string): Set<string> {
  const source = fs.readFileSync(new URL(relPath, import.meta.url), 'utf8');
  const calls = new Set<string>();
  const literal = /(['"`])(\/api\/(?:\$\{(?:[^{}]|\{[^{}]*\})*\}|(?!\1)[^\n$])*)\1/g;
  for (const match of source.matchAll(literal)) {
    const route = match[2]
      .replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '*')
      .replace(/\?.*$/, '')
      // A trailing "*" with no slash before it is a query string held in a variable.
      .replace(/(?<=[^/])\*+$/, '');
    // The method, if any, sits in the options object before the next client function starts.
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 200);
    const method = after.split(/\n {2}(?:async )?\w+[:(]/)[0].match(/method:\s*['"](\w+)['"]/)?.[1];
    calls.add(`${method ?? 'GET'} ${route}`);
  }
  return calls;
}

/** Web calls the room does not make, each with the reason the capability is still there or exempt. */
const WEB_ONLY: Record<string, string> = {
  'GET /api/auth/login': 'Approved exception: app password (R5c).',
  'PUT /api/auth/settings': 'Approved exception: app password (R5c).',
  'POST /api/auth/logout': 'Approved exception: app password (R5c).',
  'POST /api/factory-reset': 'Approved exception: factory reset (R5c).',
  'GET /api/health': 'Page liveness probe, not a user action.',
  'GET /api/projects/*': 'The room reads the project list.',
  'GET /api/projects/*/discuss': 'The room reads messages from the session detail.',
  'POST /api/projects/*/discuss/message': 'The room sends every message through /chat.',
  'GET /api/projects/*/briefs': 'The room reads briefs from the session detail (/brief).',
  'GET /api/projects/*/plan': 'The room reads the plan from the session detail (/plan).',
  'POST /api/projects/*/tasks/*/stop': 'The room stops one task through /execution/stop with taskId.',
  'POST /api/projects/*/tasks/*/steer': 'The room steers through "@profile message" sent to /chat.',
};

describe('web and terminal room API parity (PRD v0.15 R5d)', () => {
  const web = apiCalls('../../../web/src/lib/api.ts');
  const room = apiCalls('../tui/client.ts');

  it('has a room counterpart or a written reason for every web API call', () => {
    expect(web.size).toBeGreaterThan(60);
    const missing = [...web].filter((call) => !room.has(call) && !(call in WEB_ONLY)).sort();
    expect(missing, 'add the room command, or a reason in WEB_ONLY').toEqual([]);
  });

  it('keeps no stale reason', () => {
    const stale = Object.keys(WEB_ONLY).filter((call) => !web.has(call) || room.has(call));
    expect(stale).toEqual([]);
  });
});
