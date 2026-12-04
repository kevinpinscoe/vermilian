import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContowerConfig } from '../../shared/config';
import type { HandoffOutcome } from '../../shared/contowerHandoff';
import type { ContowerWorkArgs } from '../../shared/ipc';
import { createContowerClient, defaultContowerSocketPath, type ContowerClientDeps, type ContowerWorkspaceTarget } from './contowerClient';

const FIXTURES = path.join(__dirname, '..', '..', 'shared', 'fixtures', 'contower');
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8'));
const UID = process.getuid ? process.getuid() : -1;
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const YT_WS: ContowerWorkspaceTarget = { kind: 'youtrack', serverUrl: 'https://YouTrack.example.test/' };
const JIRA_WS: ContowerWorkspaceTarget = { kind: 'jira', cloudId: '0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e' };

const args = (over: Partial<ContowerWorkArgs> = {}): ContowerWorkArgs => ({
  workspaceId: 'ws-yt',
  issue: { nativeId: '2-45', key: 'READ-12', summary: 'Synthetic reader ticket', url: 'https://youtrack.example.test/issue/READ-12' },
  requestId: REQUEST_ID,
  ...over,
});

type Handler = (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void;

let dir: string;
let sock: string;
let server: http.Server | null;
let received: Array<{ method?: string; url?: string; body: string }>;

function json(res: http.ServerResponse, value: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** A ConTower stand-in: health answers, and work answers with `work`. */
async function serve(work: Handler, health: unknown = fixture('health.json')): Promise<void> {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body });
      if (req.url === '/v1/health') json(res, health);
      else if (req.url === '/v1/work') work(req, body, res);
      else json(res, {}, 404);
    });
  });
  await new Promise<void>((r) => server!.listen(sock, r));
  chmodSync(sock, 0o600);
}

/** Answers with a result fixture, echoing the request's ID. */
const answer = (name: string): Handler => (_req, body, res) => json(res, { ...fixture(name), requestId: JSON.parse(body).requestId });

function client(over: Partial<ContowerClientDeps> = {}, cfg: Partial<ContowerConfig> = {}) {
  return createContowerClient({
    config: async () => ({ enabled: true, socketPath: sock, ...cfg }),
    platform: 'linux',
    env: {},
    homedir: '/home/user',
    uid: UID,
    appVersion: '1.9.0',
    resolveWorkspace: async (id) => (id === 'ws-yt' ? YT_WS : id === 'ws-jira' ? JIRA_WS : id === 'ws-jira-nocloud' ? { kind: 'jira', cloudId: '' } : null),
    now: () => new Date('2026-12-01T15:00:00Z'),
    healthTimeoutMs: 300,
    workTimeoutMs: 300,
    ...over,
  });
}

const outcomeOf = (o: HandoffOutcome) => (o.outcome === 'unavailable' || o.outcome === 'not-sent' ? `${o.outcome}:${o.reason}` : o.outcome);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'verm-ct-')); // 0700
  sock = path.join(dir, 'api.sock');
  server = null;
  received = [];
});

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

describe('defaultContowerSocketPath', () => {
  it('uses XDG_RUNTIME_DIR on Linux, else ~/.local/state', () => {
    expect(defaultContowerSocketPath('linux', { XDG_RUNTIME_DIR: '/run/user/1000' }, '/home/u')).toBe('/run/user/1000/contower/api.sock');
    expect(defaultContowerSocketPath('linux', {}, '/home/u')).toBe('/home/u/.local/state/contower/api.sock');
    expect(defaultContowerSocketPath('linux', { XDG_RUNTIME_DIR: 'relative' }, '/home/u')).toBe('/home/u/.local/state/contower/api.sock');
  });

  it('uses Application Support on macOS', () => {
    expect(defaultContowerSocketPath('darwin', {}, '/Users/u')).toBe('/Users/u/Library/Application Support/ConTower/api.sock');
  });
});

describe('when it must not connect', () => {
  it('is not-configured when disabled, and touches nothing', async () => {
    await serve(answer('result-started.json'));
    const c = client({}, { enabled: false });
    expect(outcomeOf(await c.work(args()))).toBe('unavailable:not-configured');
    expect((await c.health()).ok).toBe(false);
    expect(received).toEqual([]);
  });

  it('is unsupported-platform on Windows', async () => {
    expect(outcomeOf(await client({ platform: 'win32' }).work(args()))).toBe('unavailable:unsupported-platform');
  });

  it('is socket-missing when nothing listens at the path', async () => {
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:socket-missing');
  });

  it('is socket-missing when the path is a regular file', async () => {
    writeFileSync(sock, 'x', { mode: 0o600 });
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:socket-missing');
  });

  it('refuses a socket others can open', async () => {
    await serve(answer('result-started.json'));
    chmodSync(sock, 0o666);
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:socket-not-owned');
    expect(received).toEqual([]);
  });

  it('refuses a socket in a directory others can open', async () => {
    await serve(answer('result-started.json'));
    chmodSync(dir, 0o755);
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:socket-not-owned');
  });

  it('refuses a socket owned by another user', async () => {
    await serve(answer('result-started.json'));
    expect(outcomeOf(await client({ uid: UID + 1 }).work(args()))).toBe('unavailable:socket-not-owned');
  });

  it('is connection-refused when ConTower refuses the connection', async () => {
    await serve(answer('result-started.json'));
    const refuse = async () => {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    };
    expect(outcomeOf(await client({ request: refuse }).work(args()))).toBe('unavailable:connection-refused');
  });
});

describe('health', () => {
  it('reports the ConTower version and socket path', async () => {
    await serve(answer('result-started.json'));
    expect(await client().health()).toEqual({ ok: true, appVersion: '0.3.0', socketPath: sock });
  });

  it('a Settings test probes the given path even while the integration is off', async () => {
    await serve(answer('result-started.json'));
    const c = client({}, { enabled: false, socketPath: '/nowhere/api.sock' });
    expect(await c.health({ socketPath: ` ${sock} ` })).toEqual({ ok: true, appVersion: '0.3.0', socketPath: sock });
    expect(outcomeOf(await c.work(args()))).toBe('unavailable:not-configured');
  });

  it('is incompatible-version when no version this Vermilian speaks is accepted, and sends no work', async () => {
    await serve(answer('result-started.json'), { contract: 'vermilian-contower', versions: [3], app: 'contower', appVersion: '9.0.0' });
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:incompatible-version');
    expect(received.map((r) => r.url)).toEqual(['/v1/health']);
  });

  it('is bad-response when health is malformed', async () => {
    await serve(answer('result-started.json'), { hello: 'world' });
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
  });

  it('times out', async () => {
    server = http.createServer(() => undefined); // never answers
    await new Promise<void>((r) => server!.listen(sock, r));
    chmodSync(sock, 0o600);
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:timeout');
  });
});

describe('work requests', () => {
  it('sends the contract request with the instance from the workspace configuration', async () => {
    await serve(answer('result-started.json'));
    const out = await client().work(args());
    expect(outcomeOf(out)).toBe('started');
    const sent = JSON.parse(received.find((r) => r.url === '/v1/work')!.body);
    expect(sent).toEqual({
      contract: 'vermilian-contower',
      version: 1,
      requestId: REQUEST_ID,
      createdAt: '2026-12-01T15:00:00.000Z',
      ticket: {
        tracker: 'youtrack',
        instance: 'https://youtrack.example.test',
        nativeId: '2-45',
        key: 'READ-12',
        summary: 'Synthetic reader ticket',
        url: 'https://youtrack.example.test/issue/READ-12',
      },
      client: { app: 'vermilian', version: '1.9.0' },
    });
    expect(received.map((r) => `${r.method} ${r.url}`)).toEqual(['GET /v1/health', 'POST /v1/work']);
  });

  it('ignores any instance the renderer tries to supply', async () => {
    await serve(answer('result-started.json'));
    const sneaky = { ...args(), issue: { ...args().issue, instance: 'https://evil.example.test' } } as ContowerWorkArgs;
    await client().work(sneaky);
    expect(JSON.parse(received[1].body).ticket.instance).toBe('https://youtrack.example.test');
  });

  it('identifies a Jira ticket by cloudId', async () => {
    await serve(answer('result-focused.json'));
    const out = await client().work(args({ workspaceId: 'ws-jira', issue: { nativeId: '10042', key: 'PLAT-7' } }));
    expect(outcomeOf(out)).toBe('focused');
    expect(JSON.parse(received[1].body).ticket).toEqual({ tracker: 'jira', instance: '0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e', nativeId: '10042', key: 'PLAT-7' });
  });

  it('does not send for a Jira workspace with no cloudId', async () => {
    await serve(answer('result-started.json'));
    const out = await client().work(args({ workspaceId: 'ws-jira-nocloud', issue: { nativeId: '10042', key: 'PLAT-7' } }));
    expect(outcomeOf(out)).toBe('not-sent:jira-cloud-id-missing');
    expect(received).toEqual([]);
  });

  // VERM-127: detection runs on the click; on success the click carries on.
  const NOCLOUD_SITE: ContowerWorkspaceTarget = { kind: 'jira', cloudId: '', siteUrl: 'https://example.atlassian.net' };

  it('detects a missing Jira cloudId on the click and sends with it', async () => {
    await serve(answer('result-started.json'));
    const detect = vi.fn(async () => '0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e');
    const out = await client({ resolveWorkspace: async () => NOCLOUD_SITE, detectJiraCloudId: detect }).work(
      args({ workspaceId: 'ws-jira-nocloud', issue: { nativeId: '10042', key: 'PLAT-7' } }),
    );
    expect(outcomeOf(out)).toBe('started');
    expect(detect).toHaveBeenCalledWith('ws-jira-nocloud', 'https://example.atlassian.net');
    expect(JSON.parse(received[1].body).ticket.instance).toBe('0b9e7c1a-5d3f-4e2a-9c61-7f0a2b3c4d5e');
  });

  it('sends nothing and names the step when detection fails', async () => {
    await serve(answer('result-started.json'));
    const out = await client({ resolveWorkspace: async () => NOCLOUD_SITE, detectJiraCloudId: async () => null }).work(
      args({ workspaceId: 'ws-jira-nocloud', issue: { nativeId: '10042', key: 'PLAT-7' } }),
    );
    expect(outcomeOf(out)).toBe('not-sent:jira-cloud-id-missing');
    expect(out.outcome === 'not-sent' && out.message).toContain('https://example.atlassian.net');
    expect(out.outcome === 'not-sent' && out.message).toContain('site URL');
    expect(received).toEqual([]);
  });

  it('does not detect when the workspace already has a cloudId', async () => {
    await serve(answer('result-focused.json'));
    const detect = vi.fn(async () => 'other');
    await client({ detectJiraCloudId: detect }).work(args({ workspaceId: 'ws-jira', issue: { nativeId: '10042', key: 'PLAT-7' } }));
    expect(detect).not.toHaveBeenCalled();
  });

  it('does not send for an unknown workspace, a bad request id or a bad native id', async () => {
    await serve(answer('result-started.json'));
    const c = client();
    expect(outcomeOf(await c.work(args({ workspaceId: 'nope' })))).toBe('not-sent:ticket-identity-incomplete');
    expect(outcomeOf(await c.work(args({ requestId: 'click-1' })))).toBe('not-sent:ticket-identity-incomplete');
    expect(outcomeOf(await c.work(args({ issue: { nativeId: 'READ-12', key: 'READ-12' } })))).toBe('not-sent:ticket-identity-incomplete');
    expect(outcomeOf(await c.work(null as unknown as ContowerWorkArgs))).toBe('not-sent:ticket-identity-incomplete');
    expect(received).toEqual([]);
  });

  it('carries a choice and the request it follows', async () => {
    await serve(answer('result-started.json'));
    await client().work(args({ requestId: '00000000-0000-4000-8000-000000000002', followsRequestId: REQUEST_ID, choice: { kind: 'start-fresh' } }));
    const sent = JSON.parse(received[1].body);
    expect(sent.choice).toEqual({ kind: 'start-fresh' });
    expect(sent.followsRequestId).toBe(REQUEST_ID);
  });

  it('a retry reuses the request id it was given', async () => {
    await serve(answer('result-started.json'));
    const c = client();
    await c.work(args());
    await c.work(args());
    const ids = received.filter((r) => r.url === '/v1/work').map((r) => JSON.parse(r.body).requestId);
    expect(ids).toEqual([REQUEST_ID, REQUEST_ID]);
  });

  it.each([
    'result-focused.json',
    'result-focused-via-mapping.json',
    'result-started.json',
    'result-choose-lane.json',
    'result-no-capacity.json',
    'result-ended-session-known.json',
    'result-refused-mapping-ambiguous.json',
    'result-refused-mapping-lookup-failed.json',
  ])('passes %s through', async (name) => {
    await serve(answer(name));
    const out = await client().work(args());
    expect(out.outcome).toBe(fixture(name).outcome);
  });

  it('is bad-response for an answer to a different request', async () => {
    await serve((_r, _b, res) => json(res, fixture('result-started.json')));
    const out = await client().work(args({ requestId: '00000000-0000-4000-8000-000000000077' }));
    expect(outcomeOf(out)).toBe('unavailable:bad-response');
  });

  it('is bad-response for an answer in a different version from the request (VERM-130)', async () => {
    await serve(answer('result-resumed.json'));
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
    await new Promise<void>((r) => server!.close(() => r()));
    await serve((_r, body, res) => json(res, { ...fixture('result-started.json'), version: 2, requestId: JSON.parse(body).requestId }));
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
  });

  // VERM-131: version 2 when ConTower lists it.
  it('sends version 2 to a ConTower that lists it, and passes the version 2 outcomes through', async () => {
    for (const name of ['result-resumed.json', 'result-choose-session.json', 'result-session-unavailable.json']) {
      received = [];
      await serve(answer(name), fixture('health-v2.json'));
      const out = await client().work(args());
      expect(out.outcome).toBe(fixture(name).outcome);
      expect(JSON.parse(received.find((r) => r.url === '/v1/work')!.body).version).toBe(2);
      await new Promise<void>((r) => server!.close(() => r()));
    }
    server = null;
  });

  it('sends a resume choice in version 2, linked to the request that asked', async () => {
    await serve(answer('result-resumed.json'), fixture('health-v2.json'));
    const sessionId = '00000000-0000-4000-8000-0000000000a1';
    const out = await client().work(
      args({ requestId: '00000000-0000-4000-8000-000000000002', followsRequestId: REQUEST_ID, choice: { kind: 'resume', sessionId } }),
    );
    expect(out.outcome).toBe('resumed');
    const sent = JSON.parse(received.find((r) => r.url === '/v1/work')!.body);
    expect(sent).toMatchObject({ version: 2, followsRequestId: REQUEST_ID, choice: { kind: 'resume', sessionId } });
  });

  it('never sends a resume choice to a version 1 ConTower', async () => {
    await serve(answer('result-resumed.json'));
    const out = await client().work(
      args({ requestId: '00000000-0000-4000-8000-000000000002', followsRequestId: REQUEST_ID, choice: { kind: 'resume', sessionId: '00000000-0000-4000-8000-0000000000a1' } }),
    );
    expect(outcomeOf(out)).toBe('unavailable:incompatible-version');
    expect(received.map((r) => r.url)).toEqual(['/v1/health']);
  });

  it('is not-sent for a resume choice without a session ID', async () => {
    await serve(answer('result-resumed.json'), fixture('health-v2.json'));
    const out = await client().work(
      args({ requestId: '00000000-0000-4000-8000-000000000002', followsRequestId: REQUEST_ID, choice: { kind: 'resume', sessionId: 'not-a-uuid' } }),
    );
    expect(outcomeOf(out)).toBe('not-sent:ticket-identity-incomplete');
    expect(received).toEqual([]);
  });

  it('is bad-response for a malformed, non-JSON or non-200 answer', async () => {
    await serve((_r, _b, res) => json(res, { outcome: 'queued' }));
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
    await new Promise<void>((r) => server!.close(() => r()));
    await serve((_r, _b, res) => {
      res.writeHead(200);
      res.end('not json');
    });
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
    await new Promise<void>((r) => server!.close(() => r()));
    await serve((_r, _b, res) => json(res, {}, 500));
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
  });

  it('is bad-response for an answer over 16 KiB', async () => {
    await serve((_r, _b, res) => {
      res.writeHead(200);
      res.end('x'.repeat(20 * 1024));
    });
    expect(outcomeOf(await client().work(args()))).toBe('unavailable:bad-response');
  });

  it('counts every call', async () => {
    let n = 0;
    const c = client({ onCall: () => (n += 1) }, { enabled: false });
    await c.health();
    await c.work(args());
    expect(n).toBe(2);
  });
});
