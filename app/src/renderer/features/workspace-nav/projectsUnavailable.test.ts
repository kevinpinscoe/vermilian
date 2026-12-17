import { describe, expect, it } from 'vitest';
import { projectsUnavailable } from './api';
import { trackerIpcError } from '../../../shared/ticketAvailability';

// The project list's failure as the views describe it (VERM-233). Fictional values only.
describe('projectsUnavailable', () => {
  it('a read that succeeded has no failure', () => {
    expect(projectsUnavailable(null)).toBeNull();
    expect(projectsUnavailable(undefined)).toBeNull();
  });

  it('a credential that did not resolve is typed, with the main process message (it names the reference only)', () => {
    const message = 'YouTrack is unavailable for this workspace: credential youtrack-home has no source configured on this machine.';
    const crossed = new Error(trackerIpcError({ reason: 'credential', message }).message); // as it arrives over IPC
    expect(projectsUnavailable(crossed)).toEqual({ message, credential: true });
  });

  it('other failures keep their connection summary and are not credential failures', () => {
    const rejected = new Error('YouTrack request failed (status 401): Unauthorized');
    expect(projectsUnavailable(rejected)).toEqual({ message: expect.stringContaining('rejected the stored token'), credential: false });
    const local = new Error(trackerIpcError({ message: 'The active workspace could not be found, so nothing was read.' }).message);
    expect(projectsUnavailable(local)?.credential).toBe(false);
  });
});
