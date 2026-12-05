/**
 * Jira credential replacement behind the same credential reference (VERM-204
 * assessment, Kevin 2026-12-05). CHARACTERIZATION of the existing connection
 * lifecycle, recorded for VERM-138: these assertions state what Vermilian does
 * today, not what it should do. VERM-138 is to change them.
 *
 * The workspace's Jira provider resolves its token once and keeps it while the
 * workspace's site, account, cloud ID, credential reference and project
 * settings stay the same (main/ipc.ts, workspaceJiraProvider, VERM-33). A token
 * replaced behind the same reference — a file rewritten, or the reference's
 * source pointed elsewhere in Settings — is not read again until a request
 * fails (any failure drops the provider) or the app restarts. The tracker
 * context (VERM-204) observes that same key, so it does not move either.
 *
 * Synthetic tokens in a temporary file only; the fake Jira refuses every issue
 * read made with FAKE_JIRA_LIMITED_TOKEN (403) and reports which kind of token
 * each read used, by label.
 */

import { test, expect, type Page, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { FAKE_JIRA_LIMITED_TOKEN } from '../src/main/api/fakeJira';

const FULL_TOKEN = 'e2e-full-jira-token-fictional';
const REF = 'jira-cr1';

const WS: WorkspaceDocument = {
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId: 'ws-e2ecr1',
  name: 'Credential Replacement',
  order: 0,
  backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: REF },
  ai: { credentialRef: null },
  folders: [{ id: 'folder-j', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
  boards: {},
  dismissals: {},
};

test.describe('Jira credential replaced behind the same reference: current lifecycle (VERM-138 boundary)', () => {
  let app: ElectronApplication;
  let page: Page;
  let dir: string;
  let tokenFile: string;

  test.beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vermilian-e2e-cr-'));
    tokenFile = path.join(dir, 'jira-token');
    fs.writeFileSync(tokenFile, FULL_TOKEN, { mode: 0o600 });
    app = await launchAppWithUserDataDir(freshUserDataDir(), {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'DEMO-901': 404, 'DEMO-102': 'slow' }),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    expect(await page.evaluate(([r, f]) => window.vermilian.setCredentialRefSources(r, { command: '', file: f }), [REF, tokenFile] as const)).toEqual({ ok: true });
    expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), WS)).ok).toBe(true);
  });
  test.afterEach(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const context = () => page.evaluate(() => window.vermilian.getTrackerContext());
  const lastToken = async () => (await page.evaluate(() => window.vermilian.debugGetJiraIssueTokenReads!())).at(-1);
  const detail = (issueKey: string, ctx: string) =>
    page.evaluate(async ([k, c]) => {
      try {
        const r = await window.vermilian.getWorkspaceJiraIssueDetail({ workspaceId: 'ws-e2ecr1', issueKey: k, context: c });
        return r.ok ? { ok: true as const } : { ok: false as const, failure: r.failure ?? null };
      } catch (e) {
        return { thrown: String((e as Error).message) };
      }
    }, [issueKey, ctx] as const);

  test('a replacement with fewer permissions is not used until a request fails; the context does not move', async () => {
    const ctx0 = await context();
    expect(await detail('DEMO-101', ctx0)).toEqual({ ok: true });
    expect(await lastToken()).toBe('other');

    // 1. The token is replaced in place, behind the same reference.
    fs.writeFileSync(tokenFile, FAKE_JIRA_LIMITED_TOKEN);
    expect(await detail('DEMO-101', ctx0)).toEqual({ ok: true }); // still answered
    expect(await lastToken()).toBe('other'); // with the old, broader token
    expect(await context()).toBe(ctx0);

    // 2. The reference's source is saved again, then pointed at another file, in Settings.
    const other = path.join(dir, 'jira-token-2');
    fs.writeFileSync(other, FAKE_JIRA_LIMITED_TOKEN, { mode: 0o600 });
    for (const f of [tokenFile, other]) {
      expect(await page.evaluate(([r, ff]) => window.vermilian.setCredentialRefSources(r, { command: '', file: ff }), [REF, f] as const)).toEqual({ ok: true });
      expect(await detail('DEMO-101', ctx0)).toEqual({ ok: true });
      expect(await lastToken()).toBe('other');
      expect(await context()).toBe(ctx0);
    }

    // 3. Any failed request drops the provider; the next one resolves the new token.
    expect(await detail('DEMO-901', ctx0)).toMatchObject({ ok: false, failure: { state: 'missing-or-unreadable' } });
    expect(await detail('DEMO-101', ctx0)).toMatchObject({ ok: false, failure: { scope: 'ticket', state: 'not-readable', status: 403 } });
    expect(await lastToken()).toBe('limited');
    // The tracker context still has not moved: the renderer's keys are the same,
    // so what the old token read stays cached under them until it is read again.
    expect(await context()).toBe(ctx0);
  });

  test('a late response read with the old token is not discarded once the new token is in use', async () => {
    const ctx0 = await context();
    expect(await detail('DEMO-101', ctx0)).toEqual({ ok: true });
    const late = detail('DEMO-102', ctx0); // slow, on the old provider
    await page.waitForTimeout(300);
    fs.writeFileSync(tokenFile, FAKE_JIRA_LIMITED_TOKEN);
    expect(await detail('DEMO-901', ctx0)).toMatchObject({ ok: false }); // drops the provider
    expect(await detail('DEMO-101', ctx0)).toMatchObject({ ok: false, failure: { status: 403 } }); // new token now in use
    expect(await late).toEqual({ ok: true }); // the old token's answer is still accepted
    expect(await context()).toBe(ctx0);
  });
});
