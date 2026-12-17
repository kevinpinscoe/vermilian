import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type AppConfig } from '../../shared/config';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { refFromE2eFakeYouTrackToken } from '../../shared/e2eFakeCredentials';
import type { CredentialSourceIO } from './credentialResolver';
import { JIRA_NO_YOUTRACK_MESSAGE, NO_WORKSPACE_MESSAGE, resolveWorkspaceYouTrackConnection } from './workspaceYouTrack';

// Fictional values only.
const doc = (credentialRef: string | null, serverUrl = 'https://yt.example.com'): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-a1b2c3d4e5f6',
  name: 'Home',
  order: 0,
  backend: { kind: 'youtrack', serverUrl, credentialRef },
  ai: { credentialRef: null },
  folders: [],
  boards: {},
  dismissals: {},
});

const CFG: AppConfig = {
  ...DEFAULT_CONFIG,
  youtrackTokenCommand: 'show settings token',
  credentialSources: {
    'youtrack-home': { command: 'show home', file: '' },
    'youtrack-broken': { command: 'show broken', file: '/fictional/fallback.token' },
  },
};

function io() {
  const calls: string[] = [];
  const fake: CredentialSourceIO = {
    async runCommand(c) { calls.push(`command:${c}`); return c === 'show home' ? { ok: true, stdout: 'fictional-home-token\n' } : c === 'show settings token' ? { ok: true, stdout: 'fictional-settings-token' } : { ok: false }; },
    async readFile(f) { calls.push(`file:${f}`); return { ok: true, content: 'fictional-fallback-token' }; },
    async blobPresent() { return false; },
    async readBlob() { return { ok: false }; },
  };
  return { fake, calls };
}

describe('resolveWorkspaceYouTrackConnection', () => {
  it("uses the workspace's own server and reference", async () => {
    const h = io();
    await expect(resolveWorkspaceYouTrackConnection(doc('youtrack-home', 'https://other.example.com'), CFG, h.fake, false))
      .resolves.toEqual({ ok: true, url: 'https://other.example.com', token: 'fictional-home-token' });
    expect(h.calls).toEqual(['command:show home']);
  });

  it('a failing source stops: no lower source, no Settings token', async () => {
    const h = io();
    const r = await resolveWorkspaceYouTrackConnection(doc('youtrack-broken'), CFG, h.fake, false);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/youtrack-broken/);
      expect(r.error).not.toMatch(/fictional|show broken|\/fictional\//);
    }
    expect(h.calls).toEqual(['command:show broken']);
  });

  it("never falls back to another workspace's reference (VERM-53)", async () => {
    const { fake, calls } = io();
    // Workspace A resolves; workspace B names a reference that does not.
    const a = await resolveWorkspaceYouTrackConnection(doc('youtrack-home'), CFG, fake, false);
    expect(a).toEqual({ ok: true, url: 'https://yt.example.com', token: 'fictional-home-token' });
    const b = await resolveWorkspaceYouTrackConnection({ ...doc('youtrack-broken'), workspaceId: 'ws-b1b2c3d4e5f6' }, CFG, fake, false);
    expect(b.ok).toBe(false);
    if (!b.ok) {
      expect(b.error).toContain('youtrack-broken');
      expect(b.error).not.toContain('fictional-home-token');
    }
    // B's failure read only its own configured source: not A's, not Settings'.
    expect(calls.filter((c) => c === 'command:show home')).toHaveLength(1);
    expect(calls).not.toContain('command:show settings token');
    expect(calls).not.toContain('file:/fictional/fallback.token');
  });

  it('refuses no reference, a missing workspace and a Jira workspace', async () => {
    const h = io();
    expect((await resolveWorkspaceYouTrackConnection(doc(null), CFG, h.fake, false)).ok).toBe(false);
    expect(await resolveWorkspaceYouTrackConnection(null, CFG, h.fake, false)).toEqual({ ok: false, error: NO_WORKSPACE_MESSAGE, code: 'no-workspace' });
    const jira = { ...doc(null), backend: { kind: 'jira' as const, siteUrl: 'https://example.atlassian.net', email: 'u@example.com', cloudId: '', credentialRef: 'jira-1' } };
    expect(await resolveWorkspaceYouTrackConnection(jira, CFG, h.fake, false)).toEqual({ ok: false, error: JIRA_NO_YOUTRACK_MESSAGE, code: 'not-youtrack' });
    expect(h.calls).toEqual([]);
  });

  it('says why no connection opened (VERM-233): only a Jira workspace has genuinely no YouTrack data', async () => {
    const h = io();
    const codeOf = async (d: WorkspaceDocument | null) => {
      const r = await resolveWorkspaceYouTrackConnection(d, CFG, h.fake, false);
      return r.ok ? 'ok' : r.code;
    };
    expect(await codeOf(doc('youtrack-home'))).toBe('ok');
    expect(await codeOf(doc('youtrack-broken'))).toBe('credential'); // a configured source failed
    expect(await codeOf(doc('youtrack-unbound'))).toBe('credential'); // no source here at all
    expect(await codeOf(doc(null))).toBe('credential'); // no reference named
    expect(await codeOf(null)).toBe('no-workspace');
    const jira = { ...doc(null), backend: { kind: 'jira' as const, siteUrl: 'https://example.atlassian.net', email: 'u@example.com', cloudId: '', credentialRef: 'jira-1' } };
    expect(await codeOf(jira)).toBe('not-youtrack');
  });

  it('a credential failure says whether the reference is missing or its configured source failed, naming the workspace and reference only (VERM-233 review)', async () => {
    const h = io();
    const detailOf = async (d: WorkspaceDocument) => {
      const r = await resolveWorkspaceYouTrackConnection(d, CFG, h.fake, false);
      return r.ok ? null : r.credential;
    };
    const ws = doc(null).workspaceId;
    expect(await detailOf(doc('youtrack-broken'))).toEqual({ kind: 'source-failed', credentialRef: 'youtrack-broken', workspaceId: ws });
    expect(await detailOf(doc('youtrack-unbound'))).toEqual({ kind: 'missing', credentialRef: 'youtrack-unbound', workspaceId: ws });
    expect(await detailOf(doc(null))).toEqual({ kind: 'missing', credentialRef: null, workspaceId: ws });
    expect(JSON.stringify(await detailOf(doc('youtrack-broken')))).not.toMatch(/\/|token-value/);
  });

  it('e2e: an unconfigured reference gets a fictional token naming it; e2e-missing ones do not', async () => {
    const h = io();
    const ok = await resolveWorkspaceYouTrackConnection(doc('youtrack-e2e'), CFG, h.fake, true);
    expect(ok.ok && refFromE2eFakeYouTrackToken(ok.token)).toBe('youtrack-e2e');
    expect((await resolveWorkspaceYouTrackConnection(doc('e2e-missing-yt'), CFG, h.fake, true)).ok).toBe(false);
  });
});

describe('a refused credential binding (VERM-233 review)', () => {
  it('resolves nothing: no source is run or read, and the failure is typed', async () => {
    const h = io();
    const r = await resolveWorkspaceYouTrackConnection(doc('youtrack-home'), CFG, h.fake, false, 'The credential reference "youtrack-home" is bound on this computer to YouTrack https://other.example.com.');
    expect(r).toMatchObject({ ok: false, code: 'credential', credential: { kind: 'binding', credentialRef: 'youtrack-home', workspaceId: 'ws-a1b2c3d4e5f6' } });
    expect(h.calls).toEqual([]);
  });

  it('is refused even under e2e, where a missing source would otherwise get the fake token', async () => {
    const h = io();
    const r = await resolveWorkspaceYouTrackConnection(doc('e2e-missing-x'), CFG, h.fake, true, 'refused');
    expect(r.ok).toBe(false);
  });
});
