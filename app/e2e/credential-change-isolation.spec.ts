/**
 * A credential changed behind a workspace (VERM-204, Kevin 2026-12-05): what
 * was read under the old authorization is never shown under the new one.
 *
 * An explicit change — a credential reference's source saved in Settings, or
 * a workspace's tracker connection edited — drops every cached Jira provider
 * and moves the tracker context on. Reads in flight under the old credential
 * are discarded whether they answered or failed, a read sent with the old
 * context is refused before the tracker is asked, cached ticket data is not
 * shown, and the next read uses the replacement, which answers 403 when it has
 * fewer permissions and 401 when it was revoked.
 *
 * A credential replaced OUTSIDE Vermilian (the file rewritten, nothing
 * saved) is seen on the next read for both trackers: YouTrack resolves its
 * credential on every read, and since VERM-248 (ADR-0015 D14) Jira does too,
 * keying its cached provider by the credential's fingerprint, so the next
 * read moves the context on and the old token's late answer is discarded.
 *
 * Synthetic tokens in temporary files and the fake trackers only. Each fake
 * ticket read is logged with the kind of synthetic token it used (a label,
 * never a token or a fingerprint); "hold" keeps a read in flight until the
 * spec releases it, so no step depends on a sleep.
 */

import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { E2E_LIMITED_TOKEN, E2E_REVOKED_TOKEN } from '../src/main/api/fakeTicketFaults';

const FULL_TOKEN = 'e2e-full-token-fictional';
const YT_REF = 'youtrack-cc';
const J_REF = 'jira-cc';
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const failureIn = (text: unknown): Record<string, unknown> | null => {
  const m = /⟦vermilian-tracker-failure:(.*)⟧/.exec(String(text));
  return m ? (JSON.parse(m[1]) as Record<string, unknown>) : null;
};

const YT_WS: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-cc-yt',
  name: 'Credential Change YouTrack',
  order: 0,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: YT_REF },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-yt', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
};
const J_WS: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-cc-j',
  name: 'Credential Change Jira',
  order: 1,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: J_REF },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
  boards: {},
  dismissals: {},
};

test.describe('Credential changes: no answer or cached data from the old authorization (VERM-204)', () => {
  let app: ElectronApplication;
  let page: Page;
  let dir: string;
  let ytFile: string;
  let jFile: string;

  test.beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-cc-'));
    ytFile = path.join(dir, 'youtrack-token');
    jFile = path.join(dir, 'jira-token');
    fs.writeFileSync(ytFile, FULL_TOKEN, { mode: 0o600 });
    fs.writeFileSync(jFile, FULL_TOKEN, { mode: 0o600 });
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({
        'TEST-1': 'hold', 'TEST-3': 'hold-fail', 'DEMO-102': 'hold', 'DEMO-109': 'hold-fail', 'DEMO-901': 404,
      }),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    await setSource(YT_REF, ytFile);
    await setSource(J_REF, jFile);
    for (const d of [YT_WS, J_WS]) expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d)).ok).toBe(true);
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toBeVisible({ timeout: 15_000 });
    expect((await page.evaluate(() => window.vermilian.setActiveWorkspace('ws-cc-yt'))).ok).toBe(true);
  });
  test.afterEach(async () => {
    await page.evaluate(() => window.vermilian.debugReleaseTicketReads?.()).catch(() => {});
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function setSource(ref: string, file: string) {
    expect(await page.evaluate(([r, f]) => window.vermilian.setCredentialRefSources(r, { command: '', file: f }), [ref, file] as const)).toEqual({ ok: true });
  }
  const context = () => page.evaluate(() => window.vermilian.getTrackerContext());
  const held = () => page.evaluate(() => window.vermilian.debugHeldTicketReads!());
  const release = () => page.evaluate(() => window.vermilian.debugReleaseTicketReads!());
  const reads = () => page.evaluate(() => window.vermilian.debugGetTicketReads!());
  // The latest read of one ticket (VERM-213): the board's own background reads
  // (another tracker, project keys) can land after the read under test, so the
  // latest read of any ticket is not the one a step is checking.
  const lastReadOf = async (key: string) => (await reads()).filter((r) => r.key === key).at(-1);
  // Reads of one ticket: the board's own background reads are not counted.
  const readsOf = async (key: string) => (await reads()).filter((r) => r.key === key).length;
  const ytDetail = (id: string, ctx: string) =>
    page.evaluate(async ([issueId, c]) => {
      try {
        await window.vermilian.getIssueDetail(issueId, c);
        return 'resolved';
      } catch (e) {
        return String((e as Error).message);
      }
    }, [id, ctx] as const);
  const jiraDetail = (issueKey: string, ctx: string) =>
    page.evaluate(async ([k, c]) => {
      try {
        const r = await window.vermilian.getWorkspaceJiraIssueDetail({ workspaceId: 'ws-cc-j', issueKey: k, context: c });
        return r.ok ? { ok: true as const } : { ok: false as const, failure: r.failure ?? null };
      } catch (e) {
        return { thrown: String((e as Error).message) };
      }
    }, [issueKey, ctx] as const);

  test('YouTrack: a credential saved in Settings discards answers and failures in flight, refuses the old context, and the replacement is used (403, then 401)', async () => {
    const ctx0 = await context();
    expect(await ytDetail('TEST-2', ctx0)).toBe('resolved');
    expect(await lastReadOf('TEST-2')).toEqual({ tracker: 'youtrack', key: 'TEST-2', token: 'other' });

    const lateOk = ytDetail('TEST-1', ctx0);
    const lateFail = ytDetail('TEST-3', ctx0);
    await expect.poll(held).toBe(2); // both are at the tracker, sent with the old credential

    fs.writeFileSync(ytFile, E2E_LIMITED_TOKEN);
    await setSource(YT_REF, ytFile); // saved again in Settings
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    await release();
    expect(failureIn(await lateOk)).toMatchObject({ scope: 'connection', cause: 'superseded' });
    expect(failureIn(await lateFail)).toMatchObject({ scope: 'connection', cause: 'superseded' });

    // The old context is refused before the tracker is asked.
    const before = await readsOf('TEST-2');
    expect(failureIn(await ytDetail('TEST-2', ctx0))).toMatchObject({ cause: 'superseded' });
    expect(await readsOf('TEST-2')).toBe(before);

    // The replacement, with fewer permissions: an authorization failure.
    expect(failureIn(await ytDetail('TEST-2', ctx1))).toMatchObject({ scope: 'ticket', state: 'not-readable', status: 403 });
    expect(await lastReadOf('TEST-2')).toEqual({ tracker: 'youtrack', key: 'TEST-2', token: 'limited' });
    expect(await context()).toBe(ctx1); // one change, one move

    // A revoked credential: an authentication failure.
    const revoked = path.join(dir, 'youtrack-revoked');
    fs.writeFileSync(revoked, E2E_REVOKED_TOKEN, { mode: 0o600 });
    await setSource(YT_REF, revoked);
    const ctx2 = await context();
    expect(ctx2).not.toBe(ctx1);
    expect(failureIn(await ytDetail('TEST-2', ctx2))).toMatchObject({ scope: 'connection', cause: 'unauthorized', status: 401 });
    expect(await lastReadOf('TEST-2')).toEqual({ tracker: 'youtrack', key: 'TEST-2', token: 'revoked' });

    // The context id the renderer sees carries no fingerprint or credential.
    expect(ctx2).toMatch(/^\d+\.\d+$/);
  });

  test('YouTrack: a token rewritten outside Vermilian is used on the next read, which moves the context on first', async () => {
    const ctx0 = await context();
    expect(await ytDetail('TEST-2', ctx0)).toBe('resolved');
    fs.writeFileSync(ytFile, E2E_LIMITED_TOKEN); // nothing saved in Settings
    const before = await readsOf('TEST-2');
    // Resolution finds a different credential: refused before dispatch.
    expect(failureIn(await ytDetail('TEST-2', ctx0))).toMatchObject({ cause: 'superseded' });
    expect(await readsOf('TEST-2')).toBe(before);
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    expect(failureIn(await ytDetail('TEST-2', ctx1))).toMatchObject({ scope: 'ticket', state: 'not-readable', status: 403 });
  });

  test('YouTrack panel: after a credential change, the ticket read before is not shown', async () => {
    await page.locator('[data-testid="nav-project"]').first().click();
    await page.locator('[data-task-id="0-e1-2"] [data-testid="issue-id"]').click();
    await expect(tid(page, 'detail-body')).toHaveAttribute('data-stale', 'false');
    const summary = await page.locator('[data-testid="detail-body"] [data-field="summary"]').textContent();
    expect(summary).toBeTruthy();

    fs.writeFileSync(ytFile, E2E_LIMITED_TOKEN);
    await setSource(YT_REF, ytFile);
    // Read again under the new context: refused, and what was shown is gone.
    await expect(tid(page, 'ticket-unavailable')).toHaveAttribute('data-state', 'not-readable', { timeout: 10_000 });
    await expect(tid(page, 'detail-body')).toHaveCount(0);
    await expect(tid(page, 'detail-delete')).toBeDisabled();
    await expect(tid(page, 'detail-project')).toHaveCount(0);
    await expect(tid(page, 'task-detail-panel')).not.toContainText(summary ?? '');
  });

  test('YouTrack board: issues read under one credential are not shown under another, even when replaced outside Vermilian (VERM-248, no cross-connection cache hit)', async () => {
    // The project board's list is not keyed by the context: the cache reset
    // on a context change is what keeps it from crossing the boundary.
    await tid(page, 'nav-project').first().click();
    const rows = page.locator('[data-testid="task-row"]');
    await expect(rows.first()).toBeVisible({ timeout: 15_000 });
    expect(await lastReadOf('project:TEST')).toMatchObject({ token: 'other' });
    const ctx0 = await context();

    // Connection B: the same reference now resolves to a different (limited)
    // credential. Nothing is saved in Settings.
    fs.writeFileSync(ytFile, E2E_LIMITED_TOKEN);
    expect(failureIn(await ytDetail('TEST-2', ctx0))).toMatchObject({ cause: 'superseded' });
    await expect.poll(context).not.toBe(ctx0);

    // What connection A read is gone, and the list is read again under B, which may not see it (403).
    await expect(rows).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(async () => (await lastReadOf('project:TEST'))?.token).toBe('limited');
  });

  test('Jira: a credential saved in Settings drops the provider, discards answers and failures in flight, and the replacement is used (403, then 401)', async () => {
    const ctx0 = await context();
    expect(await jiraDetail('DEMO-101', ctx0)).toEqual({ ok: true });
    expect(await lastReadOf('DEMO-101')).toMatchObject({ tracker: 'jira', key: 'DEMO-101', token: 'other' });

    // A Jira detail read is two issue reads (fields and content), each held.
    const lateOk = jiraDetail('DEMO-102', ctx0);
    await expect.poll(held).toBe(2);
    const lateFail = jiraDetail('DEMO-109', ctx0);
    await expect.poll(held).toBe(4);

    fs.writeFileSync(jFile, E2E_LIMITED_TOKEN);
    await setSource(J_REF, jFile); // saved again in Settings: the cached provider is dropped
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    await release();
    const [okAnswer, failAnswer] = [await lateOk, await lateFail];
    expect(failureIn((okAnswer as { thrown?: string }).thrown), JSON.stringify(okAnswer)).toMatchObject({ scope: 'connection', cause: 'superseded' });
    expect(failureIn((failAnswer as { thrown?: string }).thrown), JSON.stringify(failAnswer)).toMatchObject({ scope: 'connection', cause: 'superseded' });

    const before = await readsOf('DEMO-101');
    expect(failureIn((await jiraDetail('DEMO-101', ctx0) as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
    expect(await readsOf('DEMO-101')).toBe(before);

    expect(await jiraDetail('DEMO-101', ctx1)).toMatchObject({ ok: false, failure: { scope: 'ticket', state: 'not-readable', status: 403 } });
    expect(await lastReadOf('DEMO-101')).toMatchObject({ tracker: 'jira', key: 'DEMO-101', token: 'limited' });
    expect(await context()).toBe(ctx1);

    const revoked = path.join(dir, 'jira-revoked');
    fs.writeFileSync(revoked, E2E_REVOKED_TOKEN, { mode: 0o600 });
    await setSource(J_REF, revoked);
    const ctx2 = await context();
    expect(ctx2).not.toBe(ctx1);
    expect(await jiraDetail('DEMO-101', ctx2)).toMatchObject({ ok: false, failure: { scope: 'connection', cause: 'unauthorized', status: 401 } });
    expect(await lastReadOf('DEMO-101')).toMatchObject({ tracker: 'jira', key: 'DEMO-101', token: 'revoked' });
  });

  test('Jira: a credential saved in Settings is used by the very next read, with no failure in between to drop the provider', async () => {
    const ctx0 = await context();
    expect(await jiraDetail('DEMO-101', ctx0)).toEqual({ ok: true });
    fs.writeFileSync(jFile, E2E_LIMITED_TOKEN);
    await setSource(J_REF, jFile);
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    expect(await jiraDetail('DEMO-101', ctx1)).toMatchObject({ ok: false, failure: { scope: 'ticket', state: 'not-readable', status: 403 } });
    expect(await lastReadOf('DEMO-101')).toMatchObject({ tracker: 'jira', key: 'DEMO-101', token: 'limited' });
  });

  // A provider build in flight when the credential changes (VERM-204 review):
  // the token probe every build makes is held at the fake ("probe:jira"), the
  // credential is saved, a replacement is built and cached, and only then is
  // the old build released — to succeed, or to fail.
  for (const outcome of ['succeeds', 'fails'] as const) {
    test(`Jira: an obsolete provider build that ${outcome} is never used, observed or cached, and never removes the replacement`, async () => {
      const setFaults = (m: Record<string, unknown>) => page.evaluate((x) => window.vermilian.debugSetTicketFaults!(x as never), m);
      const probes = async () => (await page.evaluate(() => window.vermilian.debugGetJiraCalls!())).filter((c) => c.fn === 'jiraApiBase').length;
      const search = (ctx: string) =>
        page.evaluate(async (c) => {
          try {
            return (await window.vermilian.searchWorkspaceJiraIssues({ workspaceId: 'ws-cc-j', query: 'DEMO', context: c })).ok;
          } catch (e) {
            return String((e as Error).message);
          }
        }, ctx);

      const ctx0 = await context();
      await setFaults({ 'probe:jira': outcome === 'succeeds' ? 'hold' : 'hold-fail' });
      const late = jiraDetail('DEMO-101', ctx0); // 1. a build with the original credential
      await expect.poll(held).toBe(1);
      await setFaults({});

      fs.writeFileSync(jFile, E2E_LIMITED_TOKEN);
      await setSource(J_REF, jFile); // 2. the credential changes in Settings
      const ctx1 = await context();
      expect(ctx1).not.toBe(ctx0);
      expect(await search(ctx1)).toBe(true); // 3. a replacement is built and cached (search is not refused to the limited token)
      const builds = await probes();

      await release(); // 4. the obsolete build completes, or fails
      expect(failureIn((await late as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
      expect(await context()).toBe(ctx1); // no change from an obsolete credential observation
      expect(await search(ctx1)).toBe(true);
      expect(await probes()).toBe(builds); // the replacement is still the cached provider
      // The current provider is the replacement, and nothing was sent with the old credential.
      expect(await jiraDetail('DEMO-101', ctx1)).toMatchObject({ ok: false, failure: { status: 403 } });
      expect(await lastReadOf('DEMO-101')).toMatchObject({ key: 'DEMO-101', token: 'limited' });
      expect((await reads()).filter((r) => r.tracker === 'jira' && r.token === 'other')).toEqual([]);
    });
  }

  // The connection itself changes while the old build is held (VERM-204
  // review of f4de338): the old acquisition must end as superseded, never
  // rebuild connection A over the cached connection B.
  for (const outcome of ['succeeds', 'fails'] as const) {
    test(`Jira: connection A's build that ${outcome} after the workspace moved to connection B is superseded and never rebuilt; B stays cached`, async () => {
      const setFaults = (m: Record<string, unknown>) => page.evaluate((x) => window.vermilian.debugSetTicketFaults!(x as never), m);
      const probes = async () => (await page.evaluate(() => window.vermilian.debugGetJiraCalls!())).filter((c) => c.fn === 'jiraApiBase').length;
      const search = (ctx: string) =>
        page.evaluate(async (c) => (await window.vermilian.searchWorkspaceJiraIssues({ workspaceId: 'ws-cc-j', query: 'DEMO', context: c })).ok, ctx);

      const ctx0 = await context();
      await setFaults({ 'probe:jira': outcome === 'succeeds' ? 'hold' : 'hold-fail' });
      const late = jiraDetail('DEMO-101', ctx0); // 1. connection A begins
      await expect.poll(held).toBe(1);
      await setFaults({});

      const read = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-cc-j')); // 2. connection key -> B
      if (!read.ok || read.entry.status !== 'ok') throw new Error('workspace article not readable');
      const base = read.entry.document;
      if (base.backend.kind !== 'jira') throw new Error('not a Jira workspace');
      const edited: WorkspaceDocument = { ...base, backend: { ...base.backend, email: 'other-user@example.com' } };
      expect((await page.evaluate(([b, e]) => window.vermilian.updateWorkspaceArticle(b, e), [base, edited] as const)).ok).toBe(true);
      const ctx1 = await context();
      expect(ctx1).not.toBe(ctx0);
      expect(await search(ctx1)).toBe(true); // 3. B is built and cached
      const builds = await probes();

      await release(); // 4. A completes, or fails
      expect(failureIn((await late as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' }); // 5.
      expect(await probes()).toBe(builds); // A was not rebuilt
      expect(await context()).toBe(ctx1); // and not observed
      expect(await search(ctx1)).toBe(true); // 6. B is still cached and usable
      expect(await probes()).toBe(builds);
    });
  }

  test('Jira: a token rewritten outside Vermilian is used on the next read, which moves the context on first; the old late answer is discarded (VERM-248)', async () => {
    const ctx0 = await context();
    expect(await jiraDetail('DEMO-101', ctx0)).toEqual({ ok: true });
    // A read in flight on the provider built with the old token…
    const heldBefore = await held();
    const late = jiraDetail('DEMO-102', ctx0);
    await expect.poll(held).toBeGreaterThan(heldBefore);

    // …then the file is rewritten and nothing is saved in Settings. The next
    // read resolves the credential again, finds a different fingerprint, and
    // is refused before dispatch, as YouTrack's is.
    fs.writeFileSync(jFile, E2E_LIMITED_TOKEN);
    const before = await readsOf('DEMO-101');
    expect(failureIn((await jiraDetail('DEMO-101', ctx0) as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
    expect(await readsOf('DEMO-101')).toBe(before);
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    // The old token's late answer is discarded.
    await release();
    expect(failureIn((await late as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
    // The replacement is in use, with no failure needed to drop the old provider.
    expect(await jiraDetail('DEMO-101', ctx1)).toMatchObject({ ok: false, failure: { status: 403 } });
    expect(await lastReadOf('DEMO-101')).toMatchObject({ key: 'DEMO-101', token: 'limited' });
  });

  test('Jira: a credential that stops resolving outside Vermilian drops the provider and moves the context on (VERM-248)', async () => {
    const ctx0 = await context();
    expect(await jiraDetail('DEMO-101', ctx0)).toEqual({ ok: true });
    fs.rmSync(jFile);
    const before = await readsOf('DEMO-101');
    // The failed resolution moves the context on, so the read that saw it is discarded as superseded.
    expect(failureIn((await jiraDetail('DEMO-101', ctx0) as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
    const ctx1 = await context();
    expect(ctx1).not.toBe(ctx0);
    // Under the new context the credential failure itself is reported; nothing is sent.
    expect(await jiraDetail('DEMO-101', ctx1)).toMatchObject({ ok: false, failure: { cause: 'credential' } });
    expect(await readsOf('DEMO-101')).toBe(before);
    expect(await context()).toBe(ctx1);
    // Put back: the token is used again only through a new provider and a new context.
    fs.writeFileSync(jFile, FULL_TOKEN, { mode: 0o600 });
    expect(failureIn((await jiraDetail('DEMO-101', ctx1) as { thrown?: string }).thrown)).toMatchObject({ cause: 'superseded' });
    const ctx2 = await context();
    expect(ctx2).not.toBe(ctx1);
    expect(await jiraDetail('DEMO-101', ctx2)).toEqual({ ok: true });
  });
});
