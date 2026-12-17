import { describe, expect, it } from 'vitest';
import { projectsUnavailable } from './api';
import { leastKnown, membershipSaveRefusal, projectListStateOf } from './AddProjectsModal';
import { trackerIpcError, TrackerReadError, type TicketReadFailure } from '../../../shared/ticketAvailability';

// The project list's failure as the views describe it (VERM-233). Fictional values only.
const crossed = (f: TicketReadFailure) => new Error(trackerIpcError(new TrackerReadError(f)).message); // as it arrives over IPC
const http = (cause: 'unauthorized' | 'forbidden' | 'server' | 'network' | 'timeout', status: number | null): TicketReadFailure =>
  ({ scope: 'connection', cause, status, message: 'summary' });

describe('projectsUnavailable', () => {
  it('a read that succeeded has no failure', () => {
    expect(projectsUnavailable(null)).toBeNull();
    expect(projectsUnavailable(undefined)).toBeNull();
  });

  it('a missing reference and a failed configured source are told apart, each with the main process message', () => {
    const missing = 'YouTrack is unavailable for this workspace: Credential youtrack-home for workspace ws-a has no source configured on this machine.';
    expect(projectsUnavailable(crossed({ scope: 'connection', cause: 'credential', status: null, message: missing, credential: { kind: 'missing', credentialRef: 'youtrack-home', workspaceId: 'ws-a' } })))
      .toMatchObject({ kind: 'credential-missing', message: missing, credential: true, credentialRef: 'youtrack-home' });
    const failed = 'YouTrack is unavailable for this workspace: The file for credential youtrack-home (workspace ws-a) could not be read.';
    const source = projectsUnavailable(crossed({ scope: 'connection', cause: 'credential', status: null, message: failed, credential: { kind: 'source-failed', credentialRef: 'youtrack-home', workspaceId: 'ws-a' } }));
    expect(source).toMatchObject({ kind: 'credential-source', message: failed, credential: true });
    expect(source?.guidance).toMatch(/stored token is not used while it is configured/);
    // No reference chosen: sent to bind one.
    const unbound = projectsUnavailable(crossed({ scope: 'connection', cause: 'credential', status: null, message: 'm', credential: { kind: 'missing', credentialRef: null, workspaceId: 'ws-a' } }));
    expect(unbound).toMatchObject({ kind: 'credential-missing', credentialRef: null });
    expect(unbound?.guidance).toMatch(/Choose the one it uses/);
  });

  it('401, 403, no answer and 5xx are each named; only a rejected or unpermitted token is the reference to fix', () => {
    const ctx = { credentialRef: 'youtrack-home' };
    expect(projectsUnavailable(crossed(http('unauthorized', 401)), ctx)).toMatchObject({ kind: 'unauthorized', credential: true, message: expect.stringContaining('youtrack-home') });
    expect(projectsUnavailable(crossed(http('forbidden', 403)), ctx)).toMatchObject({ kind: 'forbidden', credential: true, message: expect.stringContaining('not permitted to list projects') });
    expect(projectsUnavailable(crossed(http('network', null)), ctx)).toMatchObject({ kind: 'unreachable', credential: false });
    expect(projectsUnavailable(crossed(http('timeout', 504)), ctx)).toMatchObject({ kind: 'unreachable', credential: false });
    expect(projectsUnavailable(crossed(http('server', 503)), ctx)).toMatchObject({ kind: 'server', credential: false, message: expect.stringContaining('HTTP 503') });
  });

  it('per-workspace guidance never sends the user to the Settings YouTrack token; legacy storage does, since that is its own credential', () => {
    for (const f of [http('unauthorized', 401), http('forbidden', 403)]) {
      const p = projectsUnavailable(crossed(f), { credentialRef: 'youtrack-home' });
      expect(`${p?.message} ${p?.guidance}`).not.toMatch(/Settings/);
    }
    expect(projectsUnavailable(crossed(http('unauthorized', 401)), { legacy: true })).toMatchObject({ kind: 'unauthorized', credential: false, message: expect.stringContaining('rejected the stored token') });
  });

  it('a superseded read is not a failure; an untyped error keeps its connection summary', () => {
    expect(projectsUnavailable(crossed({ scope: 'connection', cause: 'superseded', status: null, message: 'm' }))).toBeNull();
    expect(projectsUnavailable(new Error('YouTrack request failed (status none): fetch failed'))).toMatchObject({ kind: 'other', message: expect.stringContaining('Could not reach YouTrack') });
  });
});

describe('a reference refused for its binding (VERM-233 review)', () => {
  it('is its own kind: choose another reference, nothing was resolved', () => {
    const message = 'YouTrack is unavailable for this workspace: The credential reference "youtrack-b" is bound on this computer to YouTrack https://b.example, not YouTrack https://a.example.';
    const f = projectsUnavailable(crossed({ scope: 'connection', cause: 'credential', status: null, message, credential: { kind: 'binding', credentialRef: 'youtrack-b', workspaceId: 'ws-a' } }));
    expect(f).toMatchObject({ kind: 'credential-binding', credential: true, credentialRef: 'youtrack-b', message });
    expect(f?.guidance).toMatch(/not resolved or sent/);
  });
});

describe('projectListStateOf (VERM-233 review)', () => {
  it('a cached success being read again is not known', () => {
    expect(projectListStateOf({ status: 'success', fetchStatus: 'fetching' }, false)).toBe('loading');
    expect(projectListStateOf({ status: 'success', fetchStatus: 'paused' }, false)).toBe('loading');
    expect(projectListStateOf({ status: 'success', fetchStatus: 'idle' }, false)).toBe('ready');
  });

  it('a settled failure is unavailable; a superseded one is read again; nothing yet is loading', () => {
    expect(projectListStateOf({ status: 'error', fetchStatus: 'idle' }, true)).toBe('unavailable');
    expect(projectListStateOf({ status: 'error', fetchStatus: 'idle' }, false)).toBe('loading');
    expect(projectListStateOf({ status: 'error', fetchStatus: 'fetching' }, true)).toBe('loading');
    expect(projectListStateOf({ status: 'pending', fetchStatus: 'idle' }, false)).toBe('loading');
    expect(projectListStateOf(undefined, false)).toBe('loading');
  });

  it('the save goes by the less known of the render and the live query', () => {
    expect(leastKnown('ready', 'loading')).toBe('loading');
    expect(leastKnown('loading', 'unavailable')).toBe('unavailable');
    expect(leastKnown('ready', 'ready')).toBe('ready');
  });
});

describe('membershipSaveRefusal (VERM-233 review)', () => {
  it('saves only from a list that was read', () => {
    expect(membershipSaveRefusal('ready', null)).toBeNull();
    expect(membershipSaveRefusal('unavailable', 'YouTrack could not be reached.')).toMatch(/cannot be saved while the project list cannot be read: YouTrack could not be reached\. Your ticks are kept/);
    expect(membershipSaveRefusal('loading', null)).toMatch(/cannot be saved while the project list is being read/);
  });
});
