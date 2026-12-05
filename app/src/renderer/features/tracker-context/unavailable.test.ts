import { describe, expect, it } from 'vitest';
import { classifyTicketReadError, type TicketReadFailure } from '../../../shared/ticketAvailability';
import { keepsLastRead, removeLocalReferenceText, sameRemovalBinding, savedRunwayItemId, unavailableView, type RemovalBinding } from './unavailable';

const of = (e: unknown) => unavailableView(classifyTicketReadError(e));

describe('unavailableView (VERM-204): each class has its own state and wording', () => {
  it.each([
    [{ status: 404, message: 'Not found' }, 'missing-or-unreadable', 'Unavailable — deleted, moved, or not visible to this account.', true],
    [{ status: 403, message: 'Forbidden' }, 'not-readable', 'Permission denied.', true],
    [{ status: 410, message: 'Gone' }, 'missing', 'The tracker reports that this resource is gone.', true],
    [{ status: 401, message: 'Unauthorized' }, 'unauthorized', 'Authentication required.', false],
    [{ status: 503, message: 'Unavailable' }, 'server', 'Tracker returned a server error.', false],
    [Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'network', 'Unable to connect to the tracker.', false],
    [{ name: 'TimeoutError', message: 'timed out' }, 'timeout', 'The tracker did not answer in time.', false],
  ])('%o → %s', (err, state, title, ticketScope) => {
    const v = of(err);
    expect(v).toMatchObject({ state, title, ticketScope });
  });

  it('a 404 never reads as "deleted"', () => {
    expect(of({ status: 404, message: 'x' }).title).not.toMatch(/^deleted|was deleted|has been deleted/i);
  });

  it('the detail carries the status and what the tracker said', () => {
    expect(of({ status: 503, message: 'Bad gateway' }).detail).toBe('HTTP 503: Bad gateway');
    expect(of({ status: 404, message: '' }).detail).toBe('HTTP 404');
    expect(of(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })).detail).toBe('fetch failed');
  });

  it('a credential failure keeps its own description', () => {
    expect(of({ reason: 'credential', message: 'op not signed in' })).toMatchObject({ state: 'credential', title: 'No usable credential: op not signed in' });
  });
});

describe('Remove local reference', () => {
  it('names this computer\'s local SQLite database and says the tracker ticket is untouched', () => {
    const t = removeLocalReferenceText('TEST-2', 'YouTrack');
    expect(t).toContain("this computer's local SQLite database");
    expect(t).toContain('The ticket in YouTrack is not changed or deleted.');
  });

  const items = [
    { kind: 'issue', itemId: 'yt:TEST-2' },
    { kind: 'section', itemId: 'sec:1' },
    { kind: 'issue', itemId: 'jira:DEMO-901' },
  ];
  it('is offered only for a saved Runway row', () => {
    expect(savedRunwayItemId(items, 'youtrack', ['0-e1-2', 'TEST-2'])).toBe('yt:TEST-2');
    expect(savedRunwayItemId(items, 'jira', ['DEMO-901'])).toBe('jira:DEMO-901');
    expect(savedRunwayItemId(items, 'youtrack', ['TEST-9'])).toBeNull();
    expect(savedRunwayItemId(items, 'jira', ['TEST-2'])).toBeNull();
    expect(savedRunwayItemId(null, 'youtrack', ['TEST-2'])).toBeNull();
  });
  it('the row the panel was opened from wins, but only while it is still saved', () => {
    expect(savedRunwayItemId(items, 'youtrack', ['x'], 'yt:TEST-2')).toBe('yt:TEST-2');
    expect(savedRunwayItemId(items, 'youtrack', ['TEST-2'], 'yt:GONE-1')).toBeNull();
  });
});

describe('keepsLastRead (VERM-204): what was read before a failed refresh', () => {
  const conn = (cause: string, status: number | null = null) => ({ scope: 'connection', cause, status, message: '' }) as TicketReadFailure;
  const ticket = (state: string, status: number) => ({ scope: 'ticket', state, status, message: '' }) as TicketReadFailure;
  it('is kept, marked out of date, only when the tracker could not be reached or failed itself', () => {
    for (const c of ['network', 'timeout', 'server', 'local']) expect(keepsLastRead(conn(c))).toBe(true);
  });
  it('is withheld after authentication, permission, credential, refusal or ticket failures, and when superseded', () => {
    for (const c of ['unauthorized', 'credential', 'rejected', 'superseded']) expect(keepsLastRead(conn(c, 401))).toBe(false);
    for (const [s, n] of [['not-readable', 403], ['missing-or-unreadable', 404], ['missing', 410]] as const) expect(keepsLastRead(ticket(s, n))).toBe(false);
  });
});

describe('sameRemovalBinding (VERM-204): a confirmation is for exactly one reference', () => {
  const b: RemovalBinding = { workspaceId: 'ws-a', tracker: 'youtrack', itemId: 'yt:TEST-2', context: '3.1' };
  it('holds only while workspace, tracker, row and context are all the same', () => {
    expect(sameRemovalBinding(b, { ...b })).toBe(true);
    expect(sameRemovalBinding(b, { ...b, workspaceId: 'ws-b' })).toBe(false);
    expect(sameRemovalBinding(b, { ...b, tracker: 'jira' })).toBe(false);
    expect(sameRemovalBinding(b, { ...b, itemId: 'yt:TEST-3' })).toBe(false);
    expect(sameRemovalBinding(b, { ...b, context: '3.2' })).toBe(false);
    expect(sameRemovalBinding(null, b)).toBe(false);
    expect(sameRemovalBinding(b, null)).toBe(false);
  });
});
