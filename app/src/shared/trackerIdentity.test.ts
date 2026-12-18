import { describe, expect, it } from 'vitest';
import {
  checkImportedCredentialRef, checkTrackerCredentialBinding, credentialRefBindings, trackerBindingChanged, trackerBindingWriteRefusal, exportViolations, matchMembership,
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

describe('trackerBindingWriteRefusal: the write-boundary check (VERM-233 review, A1)', () => {
  const yt = (id: string, server: string, ref: string | null) =>
    ({ ...doc(id, { kind: 'youtrack', serverUrl: server, credentialRef: ref }), ai: { credentialRef: 'anthropic-home' } });
  const legacy = { youtrack: 'https://youtrack.a.example', jira: null };
  const A = 'https://youtrack.a.example';
  const B = 'https://youtrack.b.example';
  // An edit with no concurrent change: the editor's document is the merged one.
  const boundAsEdited = (stored: WorkspaceDocument, merged: WorkspaceDocument) => ({ stored, merged, edited: merged });

  it('the second of two competing bindings of one reference to different trackers is refused against the stored first', () => {
    const x = yt('wx', A, null);
    const y = yt('wy', B, null);
    // First write: nothing binds "youtrack-new" yet.
    expect(trackerBindingWriteRefusal(boundAsEdited(x, { ...x, backend: { ...x.backend, credentialRef: 'youtrack-new' } }), [x, y], legacy)).toBeNull();
    const afterFirst = [{ ...x, backend: { ...x.backend, credentialRef: 'youtrack-new' } }, y];
    expect(trackerBindingWriteRefusal(boundAsEdited(y, { ...y, backend: { ...y.backend, credentialRef: 'youtrack-new' } }), afterFirst, legacy)).toMatch(/youtrack-new/);
  });

  it('two bindings of one reference to the same tracker are both allowed', () => {
    const x = yt('wx', A, null);
    const y = yt('wy', `${A}/`, null);
    const afterFirst = [{ ...x, backend: { ...x.backend, credentialRef: 'youtrack-new' } }, y];
    expect(trackerBindingWriteRefusal(boundAsEdited(y, { ...y, backend: { ...y.backend, credentialRef: 'youtrack-new' } }), afterFirst, legacy)).toBeNull();
  });

  it('a stale edit is checked as merged: the tracker it was made against has since changed', () => {
    // Stored now: wx moved to B. The stale edit adds "youtrack-a", bound to A by wz.
    const stored = yt('wx', B, null);
    const merged = yt('wx', B, 'youtrack-a');
    // As merged, against the other workspaces (the editor saw B, so only the binding rule decides).
    expect(trackerBindingWriteRefusal({ stored, merged, edited: merged }, [stored, yt('wz', A, 'youtrack-a')], legacy)).toMatch(/not YouTrack https:\/\/youtrack\.b\.example/);
  });

  it('a write that leaves the reference and tracker as stored is never held up', () => {
    const stored = yt('wx', B, 'youtrack-a');
    expect(trackerBindingWriteRefusal({ stored, merged: { ...stored, name: 'Renamed' }, edited: { ...yt('wx', A, 'youtrack-a'), name: 'Renamed' } }, [stored, yt('wz', A, 'youtrack-a')], legacy)).toBeNull();
  });

  // Final A1 correction: the binding the editor chose is the one written, or nothing is.
  it('a stale editor binding a reference bound to nothing, after a concurrent move, is refused: the editor chose it for A', () => {
    const stored = yt('wx', B, null);
    const edited = yt('wx', A, 'youtrack-fresh');
    const merged = yt('wx', B, 'youtrack-fresh');
    const r = trackerBindingWriteRefusal({ stored, merged, edited }, [stored], legacy);
    expect(r).toMatch(/youtrack-fresh/);
    expect(r).toMatch(/https:\/\/youtrack\.b\.example/);
    expect(r).toMatch(/[Rr]eopen/);
    expect(r).toMatch(/Nothing was saved/);
  });

  it('a stale editor that moves the tracker under a reference chosen meanwhile is refused too', () => {
    // Meanwhile another edit bound "youtrack-fresh" for A; this editor, unaware, moves to B.
    const stored = yt('wx', A, 'youtrack-fresh');
    const edited = yt('wx', B, null);
    const merged = yt('wx', B, 'youtrack-fresh');
    expect(trackerBindingWriteRefusal({ stored, merged, edited }, [stored], legacy)).toMatch(/youtrack-fresh/);
  });

  it('a deliberate change of tracker and reference together is allowed, and so is clearing the reference', () => {
    const stored = yt('wx', A, null);
    const moved = yt('wx', B, 'youtrack-fresh');
    expect(trackerBindingWriteRefusal({ stored, merged: moved, edited: moved }, [stored], legacy)).toBeNull();
    // Clearing a reference binds nothing, whatever moved meanwhile.
    expect(trackerBindingWriteRefusal({ stored: yt('wx', B, 'youtrack-fresh'), merged: yt('wx', B, null), edited: yt('wx', A, null) }, [], legacy)).toBeNull();
  });

  it('an unrelated rename merged onto a concurrent move and binding passes', () => {
    const stored = yt('wx', B, 'youtrack-fresh');
    const merged = { ...stored, name: 'Renamed' };
    expect(trackerBindingWriteRefusal({ stored, merged, edited: { ...yt('wx', A, null), name: 'Renamed' } }, [stored], legacy)).toBeNull();
  });
});

describe('checkTrackerCredentialBinding (VERM-233 review)', () => {
  const yt = (id: string, server: string, ref: string | null, ai: string | null = 'anthropic-home') =>
    ({ ...doc(id, { kind: 'youtrack', serverUrl: server, credentialRef: ref }), ai: { credentialRef: ai } });
  const jira = (id: string, site: string, ref: string | null) =>
    doc(id, { kind: 'jira', siteUrl: site, email: 'user@example.com', cloudId: '', credentialRef: ref });
  const ctx = (workspaces: WorkspaceDocument[], youtrack: string | null = null, jira: string | null = null) => ({ workspaces, legacy: { youtrack, jira } });
  const A = 'https://youtrack.a.example';
  const B = 'https://youtrack.b.example';

  it('no reference sends nothing and is allowed', () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, null), ctx([]))).toMatchObject({ ok: true, binding: 'none' });
  });

  it('a reference bound to nothing is the user\'s deliberate new binding', () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-new'), ctx([yt('w2', B, 'youtrack-b')]))).toMatchObject({ ok: true, binding: 'explicit', tracker: YT_A });
  });

  it('a reference shared with workspaces on the same tracker is allowed, however the URL is written', () => {
    const peers = [yt('w2', `${A}/`, 'youtrack-shared'), yt('w3', 'https://YOUTRACK.a.example', 'youtrack-shared')];
    expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-shared'), ctx(peers))).toMatchObject({ ok: true, binding: 'existing' });
  });

  it('the workspace\'s own stored copy never counts as a binding', () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-own'), ctx([yt('w1', B, 'youtrack-own')]))).toMatchObject({ ok: true });
  });

  it('a reference bound to another YouTrack instance is refused, naming both servers', () => {
    const r = checkTrackerCredentialBinding(yt('w1', A, 'youtrack-b'), ctx([yt('w2', B, 'youtrack-b')]));
    expect(r).toMatchObject({ ok: false, code: 'mismatch', ref: 'youtrack-b' });
    expect(!r.ok && r.message).toContain(B);
    expect(!r.ok && r.message).toContain(A);
  });

  it('a reference bound to this tracker and another is ambiguous and refused', () => {
    const r = checkTrackerCredentialBinding(yt('w1', A, 'youtrack-x'), ctx([yt('w2', A, 'youtrack-x'), yt('w3', B, 'youtrack-x')]));
    expect(r).toMatchObject({ ok: false, code: 'ambiguous' });
  });

  it("a Jira workspace's reference is never used for YouTrack, nor the reverse", () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, 'jira-work'), ctx([jira('w2', 'https://a.atlassian.net', 'jira-work')])))
      .toMatchObject({ ok: false, code: 'mismatch' });
    expect(checkTrackerCredentialBinding(jira('w1', 'https://a.atlassian.net', 'youtrack-home'), ctx([yt('w2', A, 'youtrack-home')])))
      .toMatchObject({ ok: false, code: 'mismatch' });
  });

  it('an Anthropic reference, any workspace\'s or the legacy one, is never a tracker credential', () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, 'anthropic-home'), ctx([yt('w2', B, 'youtrack-b', 'anthropic-home')])))
      .toMatchObject({ ok: false, code: 'other-service' });
    expect(checkTrackerCredentialBinding(yt('w1', A, 'anthropic-mine', 'anthropic-mine'), ctx([]))).toMatchObject({ ok: false, code: 'other-service' });
    expect(checkTrackerCredentialBinding(yt('w1', A, 'anthropic-1', null), ctx([]))).toMatchObject({ ok: false, code: 'other-service' });
  });

  it('the legacy references keep to their own kind', () => {
    expect(checkTrackerCredentialBinding(yt('w1', A, 'jira-1'), ctx([], A, 'https://a.atlassian.net'))).toMatchObject({ ok: false, code: 'other-service' });
    expect(checkTrackerCredentialBinding(jira('w1', 'https://a.atlassian.net', 'youtrack-1'), ctx([], A, 'https://a.atlassian.net'))).toMatchObject({ ok: false, code: 'other-service' });
  });

  describe('legacy identity (VERM-233 review, A2)', () => {
    it('youtrack-1: matching the Settings server is allowed, another server is refused, an unknown Settings server is unresolved', () => {
      expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-1'), ctx([], `${A}/`))).toMatchObject({ ok: true, binding: 'existing' });
      expect(checkTrackerCredentialBinding(yt('w1', B, 'youtrack-1'), ctx([], A))).toMatchObject({ ok: false, code: 'mismatch' });
      const unknown = checkTrackerCredentialBinding(yt('w1', B, 'youtrack-1'), ctx([]));
      expect(unknown).toMatchObject({ ok: false, code: 'unresolved' });
      expect(!unknown.ok && unknown.message).toMatch(/cannot be established/);
      expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-1'), ctx([], 'not a url'))).toMatchObject({ ok: false, code: 'unresolved' });
    });

    it('youtrack-1: other workspaces never stand in for the Settings server', () => {
      // Every stored workspace agrees on B, but the Settings server is unknown: still unresolved.
      expect(checkTrackerCredentialBinding(yt('w1', B, 'youtrack-1'), ctx([yt('w2', B, 'youtrack-1'), yt('w3', B, 'youtrack-1')]))).toMatchObject({ ok: false, code: 'unresolved' });
      // And with it known as A, B's stored agreement is a mismatch.
      expect(checkTrackerCredentialBinding(yt('w1', B, 'youtrack-1'), ctx([yt('w2', B, 'youtrack-1')], A))).toMatchObject({ ok: false, code: 'mismatch' });
    });

    it('jira-1: matching the Settings Jira site is allowed, another site is refused, an unknown site is unresolved', () => {
      const site = 'https://a.atlassian.net';
      expect(checkTrackerCredentialBinding(jira('w1', `${site}/`, 'jira-1'), ctx([], A, site))).toMatchObject({ ok: true, binding: 'existing' });
      expect(checkTrackerCredentialBinding(jira('w1', 'https://b.atlassian.net', 'jira-1'), ctx([], A, site))).toMatchObject({ ok: false, code: 'mismatch' });
      const unknown = checkTrackerCredentialBinding(jira('w1', site, 'jira-1'), { workspaces: [jira('w2', site, 'jira-1')], legacy: { youtrack: A, jira: null, jiraUnknownBecause: 'Under machine-local storage the Settings Jira site is not recorded on this computer.' } });
      expect(unknown).toMatchObject({ ok: false, code: 'unresolved' });
      expect(!unknown.ok && unknown.message).toMatch(/machine-local/);
    });

    it('legacy storage keeps jira-1 as before: bound only by the workspaces that hold it', () => {
      const legacy = { youtrack: A, jira: null, jiraUnchecked: true };
      expect(checkTrackerCredentialBinding(jira('w1', 'https://a.atlassian.net', 'jira-1'), { workspaces: [], legacy })).toMatchObject({ ok: true, binding: 'explicit' });
      expect(checkTrackerCredentialBinding(jira('w1', 'https://b.atlassian.net', 'jira-1'), { workspaces: [jira('w2', 'https://a.atlassian.net', 'jira-1')], legacy })).toMatchObject({ ok: false, code: 'mismatch' });
    });

    it('a site-specific reference is the deliberate binding that recovers an unresolved jira-1 workspace', () => {
      const site = 'https://a.atlassian.net';
      expect(checkTrackerCredentialBinding(jira('w1', site, 'jira-a'), ctx([jira('w2', site, 'jira-1')]))).toMatchObject({ ok: true, binding: 'explicit' });
    });

    it('moving a youtrack-1 workspace onto the Settings server is allowed: the Settings server alone is its binding', () => {
      expect(checkTrackerCredentialBinding(yt('w1', A, 'youtrack-1'), { ...ctx([], A), previous: yt('w1', B, 'youtrack-1').backend })).toMatchObject({ ok: true });
    });
  });

  it('moving a workspace to another server keeps its old binding until the reference changes', () => {
    const moved = yt('w1', B, 'youtrack-a');
    expect(checkTrackerCredentialBinding(moved, { ...ctx([]), previous: yt('w1', A, 'youtrack-a').backend })).toMatchObject({ ok: false, code: 'mismatch' });
    expect(checkTrackerCredentialBinding(yt('w1', B, 'youtrack-b2'), { ...ctx([]), previous: yt('w1', A, 'youtrack-a').backend })).toMatchObject({ ok: true });
  });

  it('a workspace with no usable server URL uses no reference', () => {
    expect(checkTrackerCredentialBinding(yt('w1', 'not a url', 'youtrack-a'), ctx([]))).toMatchObject({ ok: false, code: 'no-tracker' });
  });

  it('trackerBindingChanged: only the reference or the tracker', () => {
    const base = yt('w1', A, 'youtrack-a');
    const renamed: WorkspaceDocument = { ...base, name: 'Renamed' };
    expect(trackerBindingChanged(base, renamed)).toBe(false);
    expect(trackerBindingChanged(base, yt('w1', `${A}/`, 'youtrack-a'))).toBe(false);
    expect(trackerBindingChanged(base, yt('w1', A, 'youtrack-b'))).toBe(true);
    expect(trackerBindingChanged(base, yt('w1', B, 'youtrack-a'))).toBe(true);
    expect(trackerBindingChanged(null, base)).toBe(true);
  });
});
