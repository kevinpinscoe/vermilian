import { describe, expect, it } from 'vitest';
import { credentialRefForBackend, formForBackend, jiraFormDefaults } from './newWorkspaceDefaults';
import type { Workspace } from './workspace';

// Fictional values only (ADR-0011 §10).
function ws(id: string, order: number, jira?: Workspace['jiraConnection']): Workspace {
  return {
    id,
    name: `Workspace ${id}`,
    order,
    folders: [],
    ...(jira ? { jiraConnection: jira } : {}),
  };
}

const A = { siteUrl: 'https://example-a.atlassian.net', email: 'a@example.com', credentialRef: 'jira-alpha' };
const B = { siteUrl: 'https://example-b.atlassian.net', email: 'b@example.com', credentialRef: 'jira-beta' };
const PROFILE = { siteUrl: 'https://example-profile.atlassian.net', email: 'p@example.com', cloudId: '' };

describe('jiraFormDefaults (VERM-215)', () => {
  it('uses the active workspace when it is a Jira workspace', () => {
    const list = [ws('y', 0), ws('a', 1, A), ws('b', 2, B)];
    expect(jiraFormDefaults(list, 'b', PROFILE)).toEqual({ ...B, source: 'workspace' });
  });

  it('otherwise uses the first Jira workspace in rail order', () => {
    const list = [ws('y', 0), ws('b', 2, B), ws('a', 1, A)];
    expect(jiraFormDefaults(list, 'y', PROFILE)).toEqual({ ...A, source: 'workspace' });
  });

  it('falls back to the shared Jira profile, without a credential reference', () => {
    expect(jiraFormDefaults([ws('y', 0)], 'y', PROFILE)).toEqual({
      siteUrl: 'https://example-profile.atlassian.net',
      email: 'p@example.com',
      credentialRef: null,
      source: 'profile',
    });
  });

  it('is empty with neither a Jira workspace nor a profile', () => {
    expect(jiraFormDefaults([ws('y', 0)], 'y', null)).toEqual({
      siteUrl: '',
      email: '',
      credentialRef: null,
      source: 'none',
    });
  });

  it('skips a Jira workspace whose connection is incomplete', () => {
    const broken = { siteUrl: '', email: '', credentialRef: null };
    expect(jiraFormDefaults([ws('x', 0, broken), ws('a', 1, A)], 'x', null)).toEqual({ ...A, source: 'workspace' });
  });
});

describe('credentialRefForBackend (VERM-215)', () => {
  it('starts each backend at its first credential when nothing was typed', () => {
    expect(credentialRefForBackend('', 'youtrack', null)).toBe('youtrack-1');
    expect(credentialRefForBackend('', 'jira', null)).toBe('jira-1');
  });

  it("takes the carried-forward Jira credential reference", () => {
    expect(credentialRefForBackend('', 'jira', 'jira-alpha')).toBe('jira-alpha');
    expect(credentialRefForBackend('youtrack-1', 'jira', 'jira-alpha')).toBe('jira-alpha');
  });

  it('does not leak the Jira reference into a YouTrack workspace', () => {
    expect(credentialRefForBackend('jira-alpha', 'youtrack', 'jira-alpha')).toBe('youtrack-1');
  });

  it('keeps a reference the user typed', () => {
    expect(credentialRefForBackend('my-own', 'jira', 'jira-alpha')).toBe('my-own');
    expect(credentialRefForBackend('my-own', 'youtrack', 'jira-alpha')).toBe('my-own');
  });
});

describe('formForBackend (VERM-215)', () => {
  const blank = { siteUrl: '', email: '', credentialRef: '' };
  const fromA = jiraFormDefaults([ws('a', 0, A)], 'a', null);
  const fromProfile = jiraFormDefaults([ws('y', 0)], 'y', PROFILE);

  it('fills an empty Jira form from the chosen source', () => {
    expect(formForBackend(blank, 'jira', fromA)).toEqual({
      siteUrl: 'https://example-a.atlassian.net', email: 'a@example.com', credentialRef: 'jira-alpha',
    });
  });

  it('uses jira-1 with the Settings profile, which has no credential reference', () => {
    expect(formForBackend(blank, 'jira', fromProfile)).toEqual({
      siteUrl: 'https://example-profile.atlassian.net', email: 'p@example.com', credentialRef: 'jira-1',
    });
  });

  it('keeps manually entered values', () => {
    const typed = { siteUrl: 'https://example.atlassian.net', email: 'typed@example.com', credentialRef: 'my-own' };
    expect(formForBackend(typed, 'jira', fromA)).toEqual(typed);
  });

  it('carries no Jira credential reference to YouTrack, and restores it on switching back', () => {
    const jira = formForBackend(blank, 'jira', fromA);
    const yt = formForBackend(jira, 'youtrack', fromA);
    expect(yt.credentialRef).toBe('youtrack-1');
    expect(formForBackend(yt, 'jira', fromA).credentialRef).toBe('jira-alpha');
  });

  it('copies only reference names: the result holds no other keys', () => {
    expect(Object.keys(formForBackend(blank, 'jira', fromA)).sort()).toEqual(['credentialRef', 'email', 'siteUrl']);
  });
});
