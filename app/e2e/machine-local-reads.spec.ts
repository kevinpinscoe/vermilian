/**
 * VERM-246 (ADR-0015 I3a): on a machine-local computer every workspace read —
 * the rail, Settings, board settings, dismissals, the master-plan pointer —
 * comes from the state database, and no configuration article is read. The
 * fake YouTrack logs every configuration-article read (debugGetConfigArticleReads).
 *
 * Hidden states (importing, migrating, quarantined) are never listed or
 * activatable. Since VERM-247 writes go to the local store too; deletion,
 * a coordinated operation, is refused.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchApp, launchAppWithUserDataDir } from './helpers/launch';
import { defaultBoardConfig, dismissalKey } from '../src/shared/boardConfig';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const A = 'ws-0a1b2c3d4e5f';
const LEGACY_ID = 'workspace-default';

// Fictional values only.
function doc(id: string, name: string, order: number, projectIds: string[], extra: Partial<WorkspaceDocument> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name,
    order,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
    ...extra,
  };
}

const BOARD = { ...defaultBoardConfig('0-e1'), colors: { status: { Open: '#00aa00' } } };
const DISMISSAL = { workspace: A, issueId: '2-7', dismissedWeekOf: '2026-12-07' };
const SEED = [
  { document: doc(A, 'Local A', 0, ['0-e1', '0-e2'], { boards: { '0-e1': BOARD }, dismissals: { [dismissalKey(A, '2-7')]: DISMISSAL } }) },
  { document: doc(LEGACY_ID, 'Local legacy ID', 1, ['0-e3']) },
  { document: doc('ws-111111111111', 'Hidden importing', 2, []), state: 'importing' },
  { document: doc('ws-222222222222', 'Hidden migrating', 3, []), state: 'migrating' },
  { document: doc('ws-333333333333', 'Hidden quarantined', 4, []), state: 'quarantined' },
];

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const reads = (page: Page) => page.evaluate(() => window.vermilian.debugGetConfigArticleReads!());

async function launchMachineLocal(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchAppWithUserDataDir(freshUserDataDir(), {
    VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
    VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(SEED),
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
  return { app, page };
}

test.describe('Machine-local workspace reads (VERM-246)', () => {
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('rail, board settings, dismissals and Settings come from the local store; no configuration article is read', async () => {
    let page: Page;
    ({ app, page } = await launchMachineLocal());

    // The rail: the first ready workspace, its own projects.
    await expect(tid(page, 'workspace-switcher')).toContainText('Local A');
    await expect(page.locator('[data-testid="rail-tree"] [data-testid="nav-project"]')).toHaveCount(2);

    const ipc = await page.evaluate(async ({ a, hidden }) => ({
      board: await window.vermilian.getBoardConfig('0-e1', a),
      dismissals: await window.vermilian.getDismissals(),
      status: await window.vermilian.getStorageStatus(),
      listing: await window.vermilian.listWorkspaceArticles(),
      readHidden: await window.vermilian.readWorkspaceArticle(hidden),
      activateHidden: await window.vermilian.setActiveWorkspace(hidden),
      masterPlan: await window.vermilian.getMasterPlan(a),
    }), { a: A, hidden: 'ws-111111111111' });
    expect(ipc.board).toEqual(BOARD);
    expect(ipc.dismissals).toEqual({ [dismissalKey(A, '2-7')]: DISMISSAL });
    expect(ipc.status).toMatchObject({ mode: 'machine-local', guard: { allowed: false, reason: 'machine-local' } });
    expect(ipc.listing.ok && ipc.listing.workspaces.map((w) => w.workspaceId).sort()).toEqual([A, LEGACY_ID].sort());
    expect(ipc.readHidden).toMatchObject({ ok: false, reason: 'not-found' });
    expect(ipc.activateHidden.ok).toBe(false);
    expect(ipc.masterPlan).toEqual({ kind: 'none' });

    // Hidden states are never listed; switching to the workspace with a
    // legacy ID reads its own projects.
    await tid(page, 'workspace-switcher').click();
    await expect(tid(page, 'workspace-menu-item')).toHaveText(['Local A', 'Local legacy ID'].map((n) => new RegExp(n)));
    await page.locator('[data-testid="workspace-menu-item"]').filter({ hasText: 'Local legacy ID' }).click();
    await expect(tid(page, 'workspace-switcher')).toContainText('Local legacy ID');
    // A folder first seen after start-up starts collapsed (stores/workspace.ts).
    await tid(page, 'rail-tree').getByRole('button', { name: 'Projects', exact: true }).first().click();
    await expect(page.locator('[data-testid="rail-tree"] [data-testid="nav-project"]')).toHaveCount(1);
    await expect(page.locator('[data-nav-project-name="Team Inbox"]')).toBeVisible();

    // Settings opens and describes local storage.
    await tid(page, 'topbar-settings-btn').click();
    await expect(page.getByText('Workspaces stored on this computer')).toBeVisible();

    expect(await reads(page)).toEqual([]);
  });

  test('VERM-247: board settings, dismissals and the layout save to the local store; deletion is refused; no article is read', async () => {
    let page: Page;
    ({ app, page } = await launchMachineLocal());
    const edited = { ...BOARD, colors: {} };
    const r = await page.evaluate(({ board, edited }) => window.vermilian.saveBoardConfig(edited, board, 'ws-0a1b2c3d4e5f'), { board: BOARD, edited });
    expect(r).toEqual({ ok: true });
    await expect.poll(() => page.evaluate(() => window.vermilian.getBoardConfig('0-e1', 'ws-0a1b2c3d4e5f'))).toEqual(edited);

    const entry = { workspace: A, issueId: '2-9', dismissedWeekOf: '2026-12-14' };
    await page.evaluate((e) => window.vermilian.saveDismissal(e), entry);
    await expect.poll(() => page.evaluate(() => window.vermilian.getDismissals())).toMatchObject({ [dismissalKey(A, '2-9')]: entry });

    // A rename through the rail's layout save, kept across a restart of the read.
    const cfg = await page.evaluate(() => window.vermilian.getWorkspaceConfig());
    const renamed = { ...cfg!, workspaces: cfg!.workspaces.map((w) => (w.id === A ? { ...w, name: 'Local A renamed' } : w)) };
    expect(await page.evaluate(({ renamed, cfg }) => window.vermilian.saveWorkspaceConfig(renamed, cfg), { renamed, cfg })).toEqual({ ok: true });
    await expect.poll(async () => (await page.evaluate(() => window.vermilian.getWorkspaceConfig()))!.workspaces.find((w) => w.id === 'ws-0a1b2c3d4e5f')?.name).toBe('Local A renamed');

    const del = await page.evaluate(() => window.vermilian.deleteWorkspace('workspace-default', null));
    expect(del).toMatchObject({ ok: false, error: expect.stringMatching(/not available in this build yet/) });
    expect(await page.evaluate(() => window.vermilian.listWorkspaceArticles())).toMatchObject({ ok: true, workspaces: expect.arrayContaining([expect.objectContaining({ workspaceId: 'workspace-default' })]) });

    expect(await reads(page)).toEqual([]);
    expect(await page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!())).toEqual([]);
  });

  test('positive control: legacy storage reads its configuration article, so the log sees reads', async () => {
    app = await launchApp();
    const page = await app.firstWindow();
    await page.waitForSelector('[data-testid="nav-project"]', { timeout: 15_000 });
    await expect.poll(() => reads(page)).toContain('_vermilian-config');
  });
});
