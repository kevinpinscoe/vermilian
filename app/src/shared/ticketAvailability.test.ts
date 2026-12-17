import { describe, expect, it } from 'vitest';
import {
  classifyTicketReadError,
  classifyTrackerListError,
  describeTicketReadFailure,
  isTicketUnavailable,
  readTracker,
  trackerFailureOf,
  trackerIpcError,
  TrackerReadError,
  type TicketReadFailure,
} from './ticketAvailability';

// The error shapes the two clients throw: YouTrack's request() throws a plain
// { status, message }; Jira's toJiraError() a JiraError { status?, message }.
// A fetch that never got an answer throws a TypeError ('fetch failed') with a
// cause; an abort or timeout a DOMException-like { name }.
const yt = (status: number, message = `YouTrack ${status}`) => ({ status, message });
const jira = (status: number, message = `Jira ${status}`) => ({ status, message });
const offline = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
const timedOut = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

describe('classifyTicketReadError — every class, both trackers', () => {
  for (const [tracker, make] of [['YouTrack', yt], ['Jira', jira]] as const) {
    describe(tracker, () => {
      it('404 → missing-or-unreadable (ticket), never "deleted"', () => {
        const f = classifyTicketReadError(make(404));
        expect(f).toMatchObject({ scope: 'ticket', state: 'missing-or-unreadable', status: 404 });
        expect(describeTicketReadFailure(f)).toBe('Unavailable — deleted, moved, or not visible to this account.');
        expect(describeTicketReadFailure(f)).not.toMatch(/^deleted|was deleted|has been deleted/i);
      });
      it('403 → not-readable (permission denied)', () => {
        const f = classifyTicketReadError(make(403, 'no access'));
        expect(f).toEqual({ scope: 'ticket', state: 'not-readable', status: 403, message: 'no access' });
        expect(describeTicketReadFailure(f)).toBe('Permission denied.');
      });
      it('410 → missing (the tracker says it is gone)', () => {
        const f = classifyTicketReadError(make(410));
        expect(f).toMatchObject({ scope: 'ticket', state: 'missing', status: 410 });
        expect(describeTicketReadFailure(f)).toBe('The tracker reports that this resource is gone.');
      });
      it('401 → unauthorized (connection)', () => {
        const f = classifyTicketReadError(make(401));
        expect(f).toMatchObject({ scope: 'connection', cause: 'unauthorized', status: 401 });
        expect(describeTicketReadFailure(f)).toBe('Authentication required.');
      });
      for (const s of [500, 502, 503]) {
        it(`${s} → server (connection)`, () => {
          const f = classifyTicketReadError(make(s));
          expect(f).toMatchObject({ scope: 'connection', cause: 'server', status: s });
          expect(describeTicketReadFailure(f)).toBe(`Tracker returned a server error (HTTP ${s}).`);
        });
      }
      for (const s of [408, 504]) {
        it(`${s} → timeout (connection)`, () => {
          expect(classifyTicketReadError(make(s))).toMatchObject({ scope: 'connection', cause: 'timeout', status: s });
        });
      }
      for (const s of [400, 409, 429]) {
        it(`${s} → rejected (connection), says nothing about the ticket`, () => {
          expect(classifyTicketReadError(make(s))).toMatchObject({ scope: 'connection', cause: 'rejected', status: s });
        });
      }
    });
  }

  it('no answer (offline, refused, DNS) → network', () => {
    const f = classifyTicketReadError(offline());
    expect(f).toMatchObject({ scope: 'connection', cause: 'network', status: null });
    expect(describeTicketReadFailure(f)).toBe('Unable to connect to the tracker.');
  });
  it('an aborted or timed-out fetch → timeout', () => {
    expect(classifyTicketReadError(timedOut())).toMatchObject({ scope: 'connection', cause: 'timeout', status: null });
    expect(classifyTicketReadError({ name: 'AbortError', message: 'aborted' })).toMatchObject({ cause: 'timeout' });
    expect(classifyTicketReadError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }))).toMatchObject({ cause: 'timeout' });
  });
  it('an unresolved credential → credential, never a ticket state', () => {
    expect(classifyTicketReadError({ reason: 'credential', message: 'op not signed in' })).toMatchObject({ scope: 'connection', cause: 'credential' });
  });
  it('a read discarded because the context changed → superseded, never a ticket state (VERM-204)', () => {
    const f = classifyTicketReadError({ reason: 'superseded', message: 'changed' });
    expect(f).toMatchObject({ scope: 'connection', cause: 'superseded', status: null });
    expect(isTicketUnavailable(f)).toBe(false);
    expect(trackerFailureOf(new Error(`x: ${trackerIpcError({ reason: 'superseded', message: 'c' }).message}`))).toMatchObject({ cause: 'superseded' });
  });
  it("Vermilian's own error (no status, not a fetch failure) → local, never network or a ticket state", () => {
    expect(classifyTicketReadError({ message: 'Invalid Jira project key: "../x"' })).toEqual({ scope: 'connection', cause: 'local', status: null, message: 'Invalid Jira project key: "../x"' });
    expect(classifyTicketReadError(undefined)).toMatchObject({ scope: 'connection', cause: 'local', status: null });
  });
  it('socket, DNS and TLS error codes → network', () => {
    for (const code of ['ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED']) {
      expect(classifyTicketReadError(Object.assign(new Error('x'), { cause: { code } })), code).toMatchObject({ cause: 'network' });
    }
  });

  it('authentication, permission-to-connect, timeouts, network and server failures never mark a ticket unavailable', () => {
    for (const e of [yt(401), jira(401), yt(500), jira(503), yt(408), jira(504), yt(400), jira(429), offline(), timedOut(), { reason: 'credential', message: 'x' }]) {
      expect(isTicketUnavailable(classifyTicketReadError(e))).toBe(false);
    }
    for (const e of [yt(404), jira(404), yt(403), jira(403), yt(410), jira(410)]) {
      expect(isTicketUnavailable(classifyTicketReadError(e))).toBe(true);
    }
  });
});

describe('across Electron IPC', () => {
  // What the renderer receives from an ipcMain.handle rejection: a new Error
  // carrying only the message, prefixed by Electron.
  const overIpc = (thrown: Error, channel = 'youtrack:getIssueDetail') =>
    new Error(`Error invoking remote method '${channel}': ${String(thrown)}`);

  it('a raw client error thrown across IPC loses its status (the defect VERM-203 fixes)', () => {
    const raw = yt(404, 'Entity with id ABC-1 not found');
    const received = new Error(`Error invoking remote method 'x': ${String(raw)}`);
    expect(received.message).toContain('[object Object]');
    expect(trackerFailureOf(received)).toBeNull();
  });

  it('trackerIpcError keeps the status and class through the IPC message', () => {
    for (const [raw, expected] of [
      [yt(404, 'Entity with id ABC-1 not found'), { scope: 'ticket', state: 'missing-or-unreadable', status: 404, message: 'Entity with id ABC-1 not found' }],
      [jira(403, 'nope'), { scope: 'ticket', state: 'not-readable', status: 403, message: 'nope' }],
      [yt(410), { scope: 'ticket', state: 'missing', status: 410, message: 'YouTrack 410' }],
      [jira(401), { scope: 'connection', cause: 'unauthorized', status: 401, message: 'Jira 401' }],
      [yt(503), { scope: 'connection', cause: 'server', status: 503, message: 'YouTrack 503' }],
    ] as const) {
      expect(trackerFailureOf(overIpc(trackerIpcError(raw)))).toEqual(expected);
    }
    expect(trackerFailureOf(overIpc(trackerIpcError(offline())))).toMatchObject({ cause: 'network', status: null });
    expect(trackerFailureOf(overIpc(trackerIpcError(timedOut())))).toMatchObject({ cause: 'timeout' });
  });

  it('the IPC message starts with the plain summary', () => {
    expect(trackerIpcError(yt(404)).message.startsWith('Unavailable — deleted, moved, or not visible to this account.')).toBe(true);
  });

  it('readTracker rethrows a TrackerReadError with a clean message', async () => {
    const err = await readTracker(Promise.reject(overIpc(trackerIpcError(yt(404))))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrackerReadError);
    expect((err as TrackerReadError).message).toBe('Unavailable — deleted, moved, or not visible to this account.');
    expect((err as TrackerReadError).failure).toMatchObject({ scope: 'ticket', state: 'missing-or-unreadable', status: 404 });
    expect(trackerFailureOf(err)).toEqual((err as TrackerReadError).failure);
  });

  it('readTracker passes values and unclassified errors through unchanged', async () => {
    await expect(readTracker(Promise.resolve(42))).resolves.toBe(42);
    const other = new Error('No YouTrack URL configured');
    await expect(readTracker(Promise.reject(other))).rejects.toBe(other);
  });

  it('a malformed or forged marker is ignored', () => {
    expect(trackerFailureOf(new Error('x ⟦vermilian-tracker-failure:{not json}⟧'))).toBeNull();
    expect(trackerFailureOf(new Error('x ⟦vermilian-tracker-failure:{"scope":"ticket","state":"deleted","status":404,"message":""}⟧'))).toBeNull();
    expect(trackerFailureOf(new Error('x ⟦vermilian-tracker-failure:{"scope":"connection","cause":"server","status":"500","message":""}⟧'))).toBeNull();
    expect(trackerFailureOf(new Error('x ⟦vermilian-tracker-failure:{"scope":"ticket"'))).toBeNull();
  });

  it('an already classified error passes through the classifier unchanged', () => {
    const f: TicketReadFailure = { scope: 'ticket', state: 'missing', status: 410, message: 'gone' };
    expect(classifyTicketReadError(new TrackerReadError(f))).toBe(f);
    expect(classifyTicketReadError(trackerIpcError(yt(404)))).toMatchObject({ state: 'missing-or-unreadable' });
  });
});

// A list read (VERM-233 review: the project list) is about the connection, never a ticket.
describe('classifyTrackerListError', () => {
  const http = (status: number) => ({ status, message: `HTTP ${status}` });
  it('types every class of failure, and a 403 is the account not being permitted', () => {
    expect(classifyTrackerListError(http(401))).toMatchObject({ scope: 'connection', cause: 'unauthorized', status: 401 });
    expect(classifyTrackerListError(http(403))).toMatchObject({ scope: 'connection', cause: 'forbidden', status: 403 });
    expect(classifyTrackerListError(http(404))).toMatchObject({ scope: 'connection', cause: 'rejected', status: 404 });
    expect(classifyTrackerListError(http(503))).toMatchObject({ scope: 'connection', cause: 'server', status: 503 });
    expect(classifyTrackerListError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toMatchObject({ cause: 'network' });
    expect(classifyTrackerListError(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))).toMatchObject({ cause: 'timeout' });
  });

  it('keeps a credential failure and its detail across IPC, and the summary names no secret', () => {
    const f: TicketReadFailure = {
      scope: 'connection', cause: 'credential', status: null, message: 'The file for credential youtrack-home (workspace ws-a) could not be read.',
      credential: { kind: 'source-failed', credentialRef: 'youtrack-home', workspaceId: 'ws-a' },
    };
    const crossed = new Error(trackerIpcError(new TrackerReadError(f)).message);
    expect(trackerFailureOf(crossed)).toEqual(f);
    expect(classifyTrackerListError(crossed)).toEqual(f);
    expect(describeTicketReadFailure({ scope: 'connection', cause: 'forbidden', status: 403, message: 'x' })).toBe('The tracker account is not permitted to read this.');
  });

  it('keeps a refused binding typed across IPC (VERM-233 review)', () => {
    const f: TicketReadFailure = {
      scope: 'connection', cause: 'credential', status: null, message: 'The credential reference "youtrack-b" is bound on this computer to YouTrack https://b.example, not YouTrack https://a.example.',
      credential: { kind: 'binding', credentialRef: 'youtrack-b', workspaceId: 'ws-a' },
    };
    expect(trackerFailureOf(new Error(trackerIpcError(new TrackerReadError(f)).message))).toEqual(f);
  });

  it('refuses a malformed credential detail rather than trusting it', () => {
    const bad = `x ⟦vermilian-tracker-failure:${JSON.stringify({ scope: 'connection', cause: 'credential', status: null, message: 'm', credential: { kind: 'leaked', credentialRef: 1 } })}⟧`;
    expect(trackerFailureOf(bad)).toBeNull();
  });
});
