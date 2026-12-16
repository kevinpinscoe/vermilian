import { describe, expect, it } from 'vitest';
import {
  checkImportedCredentialRef, credentialRefBindings, exportViolations, matchMembership,
  normaliseTrackerServer, sameTracker, trackerIdentityOf, type TrackerIdentity,
} from './trackerIdentity';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceBackend, type WorkspaceDocument } from './workspaceSchema';

const YT_A: TrackerIdentity = { kind: 'youtrack', server: 'https://youtrack.a.example' };
const YT_B: TrackerIdentity = { kind: 'youtrack', server: 'https://youtrack.b.example' };
const JIRA_A: TrackerIdentity = { kind: 'jira', server: 'https://a.atlassian.net' };

function doc(id: string, backend: WorkspaceBackend): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name: id, order: 0, backend,
    ai: { credentialRef: 'anthropic' }, folders: [], boards: {}, dismissals: {},
  };
}

describe('tracker identity (VERM-248)', () => {
  it.each([
    ['https://YouTrack.A.example/', 'https://youtrack.a.example'],
    ['https://youtrack.a.example//', 'https://youtrack.a.example'],
    [' https://host.example:8443/youtrack/ ', 'https://host.example:8443/youtrack'],
    ['http://localhost:8080', 'http://localhost:8080'],
  ])('normalises %s', (input, out) => {
    expect(normaliseTrackerServer(input)).toBe(out);
  });

  it.each(['', 'not a url', 'ftp://host.example', 'file:///etc/passwd'])('rejects %j', (input) => {
    expect(normaliseTrackerServer(input)).toBeNull();
  });

  it('a path is part of the identity: two YouTracks under one host are different trackers', () => {
    expect(normaliseTrackerServer('https://h.example/a')).not.toBe(normaliseTrackerServer('https://h.example/b'));
  });

  it('identity is kind and server together', () => {
    const yt = trackerIdentityOf({ kind: 'youtrack', serverUrl: 'https://youtrack.a.example/', credentialRef: 'r' });
    expect(yt).toEqual(YT_A);
    expect(sameTracker(yt, YT_A)).toBe(true);
    expect(sameTracker(yt, YT_B)).toBe(false);
    expect(sameTracker(YT_A, { kind: 'jira', server: YT_A.server })).toBe(false);
    expect(sameTracker(null, YT_A)).toBe(false);
  });
});

describe('membership resolution (VERM-248, ADR-0015 D14)', () => {
  const here = [{ internalId: '0-1', shortName: 'VERM' }, { internalId: '0-2', shortName: 'APP' }];

  it('same tracker and internal ID: exact, even after a rename', () => {
    expect(matchMembership({ tracker: YT_A, internalId: '0-1', shortName: 'OLDNAME' }, YT_A, here))
      .toEqual({ kind: 'exact', project: here[0] });
  });

  it('a different server: a short-name match is only a suggestion needing confirmation', () => {
    expect(matchMembership({ tracker: YT_B, internalId: '0-1', shortName: 'VERM' }, YT_A, here))
      .toEqual({ kind: 'suggestion', project: here[0], reason: 'different-server', needsConfirmation: true });
  });

  it('a different server never matches by internal ID alone', () => {
    expect(matchMembership({ tracker: YT_B, internalId: '0-2', shortName: 'OTHER' }, YT_A, here))
      .toEqual({ kind: 'none', reason: 'not-found' });
  });

  it('same tracker, no internal ID match: a short-name match is only a suggestion', () => {
    expect(matchMembership({ tracker: YT_A, internalId: '0-9', shortName: 'app' }, YT_A, here))
      .toMatchObject({ kind: 'suggestion', project: here[1], reason: 'no-internal-id-match', needsConfirmation: true });
    expect(matchMembership({ tracker: YT_A, internalId: null, shortName: 'APP' }, YT_A, here))
      .toMatchObject({ kind: 'suggestion', reason: 'no-internal-id-match' });
  });

  it('another tracker kind never matches, whatever the names', () => {
    expect(matchMembership({ tracker: JIRA_A, internalId: '0-1', shortName: 'VERM' }, YT_A, here))
      .toEqual({ kind: 'none', reason: 'different-kind' });
  });

  it('nothing corresponding: none', () => {
    expect(matchMembership({ tracker: YT_A, internalId: '0-9', shortName: 'NOPE' }, YT_A, here))
      .toEqual({ kind: 'none', reason: 'not-found' });
  });
});

describe('imported credential references (VERM-248, ADR-0015 D14)', () => {
  const local = [
    doc('w1', { kind: 'youtrack', serverUrl: 'https://youtrack.a.example', credentialRef: 'youtrack' }),
    doc('w2', { kind: 'youtrack', serverUrl: 'https://youtrack.a.example/', credentialRef: 'youtrack' }),
    doc('w3', { kind: 'jira', siteUrl: 'https://a.atlassian.net', email: 'u@example.com', cloudId: '', credentialRef: 'jira' }),
    doc('w4', { kind: 'youtrack', serverUrl: 'https://youtrack.b.example', credentialRef: null }),
  ];
  const bindings = credentialRefBindings(local);

  it('bindings come from tracker backends only, one per distinct tracker', () => {
    expect(bindings.get('youtrack')).toEqual([YT_A]);
    expect(bindings.get('jira')).toEqual([JIRA_A]);
    expect(bindings.has('anthropic')).toBe(false);
  });

  it('a reference bound here exclusively to the recorded tracker may be used (same-tracker reuse)', () => {
    expect(checkImportedCredentialRef('youtrack', YT_A, bindings)).toEqual({ ok: true, ref: 'youtrack', binding: 'existing' });
    // the same tracker written differently is the same verified identity
    const written = trackerIdentityOf({ kind: 'youtrack', serverUrl: 'https://YouTrack.A.example/', credentialRef: 'youtrack' });
    expect(written && checkImportedCredentialRef('youtrack', written, bindings)).toMatchObject({ ok: true });
  });

  it('a reference not bound here is unresolved, even with a source configured locally, until explicitly bound', () => {
    // A configured source (a command, file or vault scope for "youtrack-b")
    // is availability, not identity: it is not an input here and binds nothing.
    const r = checkImportedCredentialRef('youtrack-b', YT_B, bindings);
    expect(r).toMatchObject({ ok: false, code: 'unbound', ref: 'youtrack-b', expected: YT_B, boundTo: [] });
    expect(checkImportedCredentialRef('youtrack-b', YT_B, bindings, YT_B)).toEqual({ ok: true, ref: 'youtrack-b', binding: 'explicit' });
    // an explicit binding to another tracker binds nothing for this one
    expect(checkImportedCredentialRef('youtrack-b', YT_B, bindings, YT_A)).toMatchObject({ ok: false, code: 'unbound' });
  });

  it('a same-named reference bound here to a different server is a typed mismatch and is not used', () => {
    const r = checkImportedCredentialRef('youtrack', YT_B, bindings);
    expect(r).toMatchObject({ ok: false, code: 'mismatch', ref: 'youtrack', expected: YT_B, boundTo: [YT_A] });
    expect(!r.ok && r.message).toContain('https://youtrack.b.example');
    // an explicit binding never overrides a mismatch
    expect(checkImportedCredentialRef('youtrack', YT_B, bindings, YT_B)).toMatchObject({ ok: false, code: 'mismatch' });
  });

  it('a same-named reference bound to another tracker kind on the same host is a mismatch', () => {
    expect(checkImportedCredentialRef('jira', { kind: 'youtrack', server: JIRA_A.server }, bindings)).toMatchObject({ ok: false, code: 'mismatch' });
  });

  it('a reference with both a matching and a conflicting binding is ambiguous and is not used', () => {
    const conflicting = credentialRefBindings([
      ...local,
      doc('w5', { kind: 'youtrack', serverUrl: 'https://youtrack.b.example', credentialRef: 'youtrack' }),
    ]);
    expect(conflicting.get('youtrack')).toEqual([YT_A, YT_B]);
    for (const target of [YT_A, YT_B]) {
      const r = checkImportedCredentialRef('youtrack', target, conflicting);
      expect(r).toMatchObject({ ok: false, code: 'ambiguous', ref: 'youtrack', expected: target, boundTo: [YT_A, YT_B] });
      expect(checkImportedCredentialRef('youtrack', target, conflicting, target)).toMatchObject({ ok: false, code: 'ambiguous' });
    }
  });
});

describe('export screening (VERM-248, ADR-0015 D5)', () => {
  it('a workspace document with references only may be exported', () => {
    expect(exportViolations(doc('w1', { kind: 'youtrack', serverUrl: 'https://youtrack.a.example', credentialRef: 'youtrack' }))).toEqual([]);
  });

  it.each([
    ['youtrackTokenCommand', 'op read op://Private/YouTrack/token'],
    ['youtrackTokenFile', '/home/someone/.secrets/youtrack'],
    ['jiraTokenCommand', 'bao kv get -field=token secret/jira'],
    ['jiraTokenFile', '/home/someone/.secrets/jira'],
    ['claudeKeyCommand', 'cat ~/.anthropic'],
    ['claudeKeyFile', '/home/someone/.anthropic'],
  ])('credential-source configuration (%s) is never exported', (key, value) => {
    const v = exportViolations({ settings: { [key]: value } });
    expect(v).toEqual([expect.objectContaining({ path: `settings.${key}`, code: 'credential-source' })]);
  });

  it('per-reference sources and OpenBao scopes are never exported, even when empty', () => {
    expect(exportViolations({ credentialSources: {}, openbaoScopes: {} }).map((v) => v.code)).toEqual(['credential-source', 'credential-source']);
  });

  it('a secret-shaped value anywhere is reported', () => {
    const v = exportViolations({ notes: [{ text: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123' }] });
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ code: 'secret' });
  });

  it('each place is reported once', () => {
    const v = exportViolations({ credentialSources: { youtrack: { command: 'echo perm:abcd.ZWxsbw==.abcdefghijklmnop' } } });
    expect(v).toEqual([expect.objectContaining({ path: 'credentialSources', code: 'credential-source' })]);
  });
});
