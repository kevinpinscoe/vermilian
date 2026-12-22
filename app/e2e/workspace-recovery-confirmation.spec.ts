/**
 * VERM-259 (Kevin's D3, 2026-12-21): a workspace recovered from another
 * computer's state database is unavailable for tracker use until it is
 * confirmed — its identity, tracker and server, whether its credential
 * reference is valid on this computer, and any unresolved operation. Both
 * entry points, in the packaged app, isolated (AI-165):
 *
 *   - start-up: a machine-local profile's database is made to look as if
 *     another computer wrote it (its installation ID) and the app restarts;
 *   - restore: another profile's published backup is previewed and restored
 *     through the recovery interface's own IPC path.
 *
 * Then: nothing is sent to the fake tracker for an unconfirmed workspace;
 * Settings ▸ Recovered workspaces shows what the confirmation covers; a
 * problem must be acknowledged; after the confirmation the tracker is used
 * again; the record survives a restart; the credential reference is never
 * changed. Fictional values and synthetic profiles only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { publishStateBackup } from '../src/main/services/stateBackup';
import { seedOperation } from '../src/main/services/stateTestFixtures';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const OTHER = '11111111-2222-4333-8444-555555555555';
const A = 'ws-0a0a0a0a0a0a';
const B = 'ws-0b0b0b0b0b0b';
const MINE = 'ws-0d0d0d0d0d0d';

function doc(id: string, name: string, order: number, credentialRef: string): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name,
    order,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef },
    ai: { credentialRef: null },
    folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
    boards: {},
    dismissals: {},
  };
}

const stateDb = (dir: string) => path.join(dir, 'vermilian-state.sqlite');
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

async function launch(dir: string, seed: WorkspaceDocument[]): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(dir, {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
    VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(seed.map((document) => ({ document }))),
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="workspace-switcher"]', { timeout: 15_000 });
  return { app, page };
}

/** A tracker write on the active workspace, and how many writes reached the fake tracker. */
async function patch(page: Page) {
  return page.evaluate(async () => {
    const before = await window.vermilian.debugGetIssueWrites!();
    const r = await window.vermilian.patchIssue({ issueId: '2-1', field: 'summary', value: 'Changed by the e2e test' });
    return { r, sent: (await window.vermilian.debugGetIssueWrites!()) - before };
  });
}

const pending = (page: Page) =>
  page.evaluate(async () => {
    const r = await window.vermilian.recoveredWorkspacesList();
    return r.ok ? r.workspaces.map((w) => w.workspaceId) : r.error;
  });

async function openSettings(page: Page) {
  await tid(page, 'topbar-settings-btn').click();
  await expect(tid(page, 'recovered-workspaces')).toBeVisible();
}

test.describe('Workspaces recovered from another computer (VERM-259)', () => {
  // Each case launches the packaged app three times.
  test.describe.configure({ timeout: 120_000 });
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('start-up: another computer\'s database is adopted, but its workspaces are not used with any tracker until confirmed', async () => {
    const dir = freshUserDataDir();
    const seed = [doc(A, 'Alpha', 0, 'youtrack-1'), doc(B, 'Beta', 1, 'e2e-missing-1')];
    let page: Page;

    // This computer's own database: the tracker is used as usual.
    ({ app, page } = await launch(dir, seed));
    expect(await pending(page)).toEqual([]);
    expect(await patch(page)).toEqual({ r: { ok: true }, sent: 1 });
    await app.close();

    // The same file, as if another computer had written it, with one of its operations unfinished.
    const db = new DatabaseSync(stateDb(dir));
    db.prepare('UPDATE installation SET installation_id = ?').run(OTHER);
    seedOperation(db, { id: 'theirs-open', installationId: OTHER, status: 'applying', workspaceId: A, lock: true });
    db.close();

    ({ app, page } = await launch(dir, seed));
    const status = await page.evaluate(() => window.vermilian.stateStatus());
    expect(status).toMatchObject({ ok: true, result: { state: 'ready', foreignInstallation: { source: OTHER, quarantined: ['theirs-open'], recoveredWorkspaces: [A, B] } } });
    expect(await pending(page)).toEqual([A, B]);

    // Unconfirmed: refused before any credential is resolved; nothing reaches the tracker.
    const refused = await patch(page);
    expect(refused.sent).toBe(0);
    expect(refused.r.ok).toBe(false);
    expect(refused.r.error).toMatch(/recovered from another computer's state database and is not confirmed yet/);

    // Settings shows what the confirmation covers.
    await openSettings(page);
    const a = tid(page, `recovered-workspace-${A}`);
    await expect(a).toContainText('Alpha');
    await expect(a).toContainText(`Workspace ID: ${A}`);
    await expect(a).toContainText(`From installation ${OTHER}, found at start-up`);
    await expect(a).toContainText('Tracker: YouTrack at http://e2e.local');
    await expect(tid(page, `recovered-credential-${A}`)).toContainText('"youtrack-1": valid on this computer');
    await expect(a).toContainText('Operation theirs-open (membership-add): quarantined');
    await expect(tid(page, `recovered-credential-${B}`)).toContainText('"e2e-missing-1": not usable on this computer');

    // A problem shown (the quarantined operation) must be acknowledged first.
    await expect(tid(page, `recovered-confirm-${A}`)).toBeDisabled();
    await tid(page, `recovered-ack-${A}`).click();
    await tid(page, `recovered-confirm-${A}`).click();
    await expect(a).toHaveCount(0);
    expect(await pending(page)).toEqual([B]);

    // Confirmed: the tracker is used again.
    expect(await patch(page)).toEqual({ r: { ok: true }, sent: 1 });
    await app.close();

    // The record survives a restart: A stays confirmed, B still waits, its reference unchanged.
    ({ app, page } = await launch(dir, seed));
    expect(await pending(page)).toEqual([B]);
    expect(await patch(page)).toEqual({ r: { ok: true }, sent: 1 });
    const stored = new DatabaseSync(stateDb(dir), { readOnly: true });
    try {
      const row = stored.prepare('SELECT document FROM workspace WHERE id = ?').get(B) as { document: string };
      expect(JSON.parse(row.document).backend).toEqual({ kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'e2e-missing-1' });
    } finally {
      stored.close();
    }
  });

  test('restore: another computer\'s backup lists its workspaces and credential problems, and its workspaces wait for confirmation', async () => {
    // The other computer: its own profile and a backup published from it.
    const srcDir = freshUserDataDir();
    ({ app } = await launch(srcDir, [doc(A, 'Alpha', 0, 'youtrack-1'), doc(B, 'Beta', 1, 'e2e-missing-1')]));
    await app.close();
    app = undefined;
    const out = freshUserDataDir();
    const src = new DatabaseSync(stateDb(srcDir));
    const srcId = (src.prepare('SELECT installation_id FROM installation').get() as { installation_id: string }).installation_id;
    const backup = await publishStateBackup(src, { dir: out, kind: 'daily', installationId: srcId });
    src.close();

    // This computer, with its own workspace.
    const dir = freshUserDataDir();
    let page: Page;
    ({ app, page } = await launch(dir, [doc(MINE, 'Mine', 0, 'youtrack-1')]));
    const preview = await page.evaluate((p) => window.vermilian.stateRecoveryPreview({ path: p }), backup.path);
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.result.foreign).toBe(true);
    expect(preview.result.blockers).toEqual([]);
    expect(preview.result.workspaces).toEqual([
      { id: A, name: 'Alpha' },
      { id: B, name: 'Beta' },
    ]);
    expect(preview.result.credentialProblems.map((c) => c.reference)).toEqual(['e2e-missing-1']);

    // Refused unless exactly those workspaces are confirmed and the credential problem acknowledged.
    const p = preview.result;
    const partial = await page.evaluate((x) => window.vermilian.stateRecoveryApply({ token: x.token, sha256: x.backup.sha256, workspaceIds: [x.workspaces[0].id], acknowledgeCredentialProblems: true }), p);
    expect(partial).toMatchObject({ ok: false });
    const unacknowledged = await page.evaluate((x) => window.vermilian.stateRecoveryApply({ token: x.token, sha256: x.backup.sha256, workspaceIds: x.workspaces.map((w) => w.id) }), p);
    expect(unacknowledged).toMatchObject({ ok: false });
    const applied = await page.evaluate(
      (x) => window.vermilian.stateRecoveryApply({ token: x.token, sha256: x.backup.sha256, workspaceIds: x.workspaces.map((w) => w.id), acknowledgeCredentialProblems: true }),
      p,
    );
    expect(applied).toMatchObject({ ok: true, result: { recoveredWorkspaces: [A, B] } });
    await app.close();

    // Afterwards, on this computer: both wait for confirmation; nothing reaches the tracker.
    ({ app, page } = await launch(dir, []));
    expect(await pending(page)).toEqual([A, B]);
    const refused = await patch(page);
    expect(refused.sent).toBe(0);
    expect(refused.r.error).toMatch(/not confirmed yet/);

    await openSettings(page);
    await expect(tid(page, `recovered-workspace-${A}`)).toContainText('restored from a backup');
    // Alpha has no problem: it is confirmed as shown.
    await tid(page, `recovered-confirm-${A}`).click();
    await expect(tid(page, `recovered-workspace-${A}`)).toHaveCount(0);
    expect(await pending(page)).toEqual([B]);
  });
});
