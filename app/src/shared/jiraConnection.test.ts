import { describe, expect, it } from 'vitest';
import type { CredentialRefStatus } from './credentialRefs';
import { credentialFixAdvice, e2eFakeJiraTokenAllowed, isJiraUnauthorized, jiraReconnectAdvice, needsJiraReconnect } from './jiraConnection';

const status = (over: Partial<CredentialRefStatus> = {}): CredentialRefStatus =>
  ({ credentialRef: 'jira-1', legacy: false, commandConfigured: false, fileConfigured: false, blobPresent: false, selected: null, ...over }) as CredentialRefStatus;

describe('isJiraUnauthorized', () => {
  it('is true only for a 401', () => {
    expect(isJiraUnauthorized({ status: 401, message: 'x' })).toBe(true);
    for (const e of [{ status: 403 }, { status: 404 }, { message: 'x' }, null, undefined, 'x', 401]) {
      expect(isJiraUnauthorized(e)).toBe(false);
    }
  });
});

describe('needsJiraReconnect', () => {
  it('is true for an unauthorized or unresolved credential, false otherwise', () => {
    expect(needsJiraReconnect({ ok: false, reason: 'unauthorized' })).toBe(true);
    expect(needsJiraReconnect({ ok: false, reason: 'credential' })).toBe(true);
    expect(needsJiraReconnect({ ok: false, reason: 'error' })).toBe(false);
    expect(needsJiraReconnect({ ok: false })).toBe(false);
    expect(needsJiraReconnect({ ok: true, reason: 'unauthorized' })).toBe(false);
    expect(needsJiraReconnect(null)).toBe(false);
    expect(needsJiraReconnect(undefined)).toBe(false);
  });
});

const ready = (over: Partial<CredentialRefStatus> = {}) => ({ state: 'ready' as const, status: status(over) });

describe('e2eFakeJiraTokenAllowed', () => {
  it('allows the fake token only when nothing is configured', () => {
    expect(e2eFakeJiraTokenAllowed({ reason: 'no-source' })).toBe(true);
    for (const reason of ['command-failed', 'file-unreadable', 'blob-unreadable', 'empty', 'invalid', 'not-selected', 'invalid-reference'] as const) {
      expect(e2eFakeJiraTokenAllowed({ reason })).toBe(false);
    }
  });
});

describe('jiraReconnectAdvice', () => {
  it('offers nothing while the status is loading', () => {
    const a = jiraReconnectAdvice({ state: 'loading' }, 'jira-2');
    expect(a).toMatchObject({ canEnterToken: false, statusUnavailable: false });
    expect(a.text).toMatch(/Checking/);
  });

  it('a failed status read offers checking again, never token entry', () => {
    const a = jiraReconnectAdvice({ state: 'error', message: 'Config unreadable.' }, 'jira-2');
    expect(a).toMatchObject({ canEnterToken: false, statusUnavailable: true });
    expect(a.text).toContain('Config unreadable.');
  });

  it("a status for another reference does not establish this one's", () => {
    expect(jiraReconnectAdvice(ready({ credentialRef: 'jira-3' as CredentialRefStatus['credentialRef'] }), 'jira-2')).toMatchObject({
      canEnterToken: false,
      statusUnavailable: true,
    });
  });

  it('offers token entry for a confirmed non-legacy reference with no command or file source', () => {
    const fresh = jiraReconnectAdvice(ready({ credentialRef: 'jira-2' as CredentialRefStatus['credentialRef'] }), 'jira-2');
    expect(fresh).toMatchObject({ canEnterToken: true, statusUnavailable: false });
    expect(fresh.text).toContain('"jira-2"');
    expect(jiraReconnectAdvice(ready({ blobPresent: true, selected: 'safeStorage' }), 'jira-1').canEnterToken).toBe(true);
  });

  it('a command or file source is updated where it is, not typed in', () => {
    const cmd = jiraReconnectAdvice(ready({ commandConfigured: true, blobPresent: true }), 'jira-1');
    expect(cmd).toMatchObject({ canEnterToken: false, statusUnavailable: false });
    expect(cmd.text).toMatch(/command/);
    const file = jiraReconnectAdvice(ready({ fileConfigured: true }), 'jira-1');
    expect(file.canEnterToken).toBe(false);
    expect(file.text).toMatch(/file/);
  });

  it('sends the legacy reference to Settings, and a missing reference to the workspace', () => {
    expect(jiraReconnectAdvice(ready({ legacy: true }), 'jira-1')).toMatchObject({ canEnterToken: false, text: expect.stringContaining('Settings') });
    expect(jiraReconnectAdvice({ state: 'loading' }, null)).toMatchObject({ canEnterToken: false });
  });
});

describe('credentialFixAdvice (VERM-233)', () => {
  const ref = 'youtrack-home' as CredentialRefStatus['credentialRef'];
  it('gives YouTrack the same rules as Jira, in its own words', () => {
    const store = credentialFixAdvice(ready({ credentialRef: ref }), 'youtrack-home', 'YouTrack');
    expect(store).toMatchObject({ canEnterToken: true });
    expect(store.text).toContain('YouTrack permanent token');
    expect(store.text).not.toContain('Jira');
    expect(credentialFixAdvice(ready({ credentialRef: ref, commandConfigured: true }), 'youtrack-home', 'YouTrack'))
      .toMatchObject({ canEnterToken: false, text: expect.stringContaining('command') });
    expect(credentialFixAdvice(ready({ credentialRef: ref, fileConfigured: true }), 'youtrack-home', 'YouTrack'))
      .toMatchObject({ canEnterToken: false, text: expect.stringContaining('file') });
    expect(credentialFixAdvice(ready({ credentialRef: ref, legacy: true }), 'youtrack-home', 'YouTrack').text).toContain('YouTrack token from Settings');
    expect(credentialFixAdvice({ state: 'loading' }, 'youtrack-home', 'YouTrack').canEnterToken).toBe(false);
  });

  it('leaves the Jira wording exactly as it was', () => {
    for (const lookup of [ready(), ready({ legacy: true }), ready({ commandConfigured: true }), { state: 'loading' as const }]) {
      expect(credentialFixAdvice(lookup, 'jira-1', 'Jira')).toEqual(jiraReconnectAdvice(lookup, 'jira-1'));
    }
    expect(jiraReconnectAdvice(ready(), 'jira-1').text).toBe('Create a new Jira API token for this account and enter it here; it is stored encrypted on this host as "jira-1".');
  });
});

describe('credentialFixAdvice follows the resolver\'s selected source (VERM-233 review)', () => {
  it('a reference read from OpenBao is repaired in OpenBao, never by a stored token that would not be used', () => {
    for (const over of [{}, { blobPresent: true }, { commandConfigured: true }] as Partial<CredentialRefStatus>[]) {
      const a = credentialFixAdvice(ready({ credentialRef: 'youtrack-2' as CredentialRefStatus['credentialRef'], ...over, selected: 'openbao' }), 'youtrack-2', 'YouTrack');
      expect(a.canEnterToken).toBe(false);
      expect(a.text).toMatch(/OpenBao/);
      expect(a.text).toMatch(/would not be used/);
      expect(a.text).not.toMatch(/secret\/|kv\/|https?:/); // no OpenBao location
    }
  });

  it('a legacy reference read from OpenBao is OpenBao\'s too; otherwise it is the Settings credential', () => {
    expect(credentialFixAdvice(ready({ credentialRef: 'youtrack-1' as CredentialRefStatus['credentialRef'], legacy: true, selected: 'openbao' }), 'youtrack-1', 'YouTrack').text).toMatch(/OpenBao/);
    const settings = credentialFixAdvice(ready({ credentialRef: 'youtrack-1' as CredentialRefStatus['credentialRef'], legacy: true, selected: 'safeStorage', blobPresent: true }), 'youtrack-1', 'YouTrack');
    expect(settings).toMatchObject({ canEnterToken: false });
    expect(settings.text).toMatch(/from Settings/);
  });

  it('a token is offered only where a stored token is what resolution reads', () => {
    expect(credentialFixAdvice(ready({ credentialRef: 'youtrack-2' as CredentialRefStatus['credentialRef'], selected: 'safeStorage', blobPresent: true }), 'youtrack-2', 'YouTrack').canEnterToken).toBe(true);
    expect(credentialFixAdvice(ready({ credentialRef: 'youtrack-2' as CredentialRefStatus['credentialRef'], selected: null }), 'youtrack-2', 'YouTrack').canEnterToken).toBe(true);
  });
});
