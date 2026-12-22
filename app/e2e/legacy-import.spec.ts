/**
 * VERM-254 (ADR-0015 D9, D12): once a computer keeps its own workspaces, no
 * configuration article is read or written except by the explicit, read-only,
 * previewed *Import from old shared configuration…*; the import attaches the
 * Runway rows and preferences kept for a workspace the move left out; and a
 * state database from another computer is detected, its unfinished operations
 * quarantined. The fake YouTrack logs every configuration-article request
 * (debugGetConfigArticleReads; writes as `write:…`). Isolated (VERM-154);
 * synthetic profiles and fictional data only.
 */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { defaultBoardConfig } from '../src/shared/boardConfig';
import { WORKSPACE_SCHEMA_VERSION } from '../src/shared/workspaceSchema';
import { seedOperation } from '../src/main/services/stateTestFixtures';

const A = 'workspace-1700000000001';
const B = 'workspace-1700000000002';
const LEGACY = {
  version: 1,
  activeWorkspaceId: B,
  workspaces: [
    { id: A, name: 'Workspace A', order: 0, folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
    { id: B, name: 'Workspace B', order: 1, folders: [{ id: 'folder-b', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
  ],
  boards: { '0-1': defaultBoardConfig('0-1') },
  dismissals: {},
};
const ENV = { VERMILIAN_E2E_ARTICLE_CONTENT: JSON.stringify(LEGACY, null, 2) };

const requests = (page: Page) => page.evaluate(() => window.vermilian.debugGetConfigArticleReads!());
const runwayTexts = (page: Page, workspaceId: string) =>
  page.evaluate(async (id) => {
    const r = await window.vermilian.runwayItemsList({ workspaceId: id });
    return r.ok ? r.items.map((i) => i.text) : r;
  }, workspaceId);
const names = async (page: Page) => (await page.evaluate(() => window.vermilian.getWorkspaceConfig()))!.workspaces.map((w) => w.name).sort();

/** The Runway answers only for the active workspace, so the test switches as a user does. */
async function switchTo(page: Page, name: string): Promise<void> {
  await page.getByTestId('workspace-switcher').click();
  await page.getByTestId('workspace-menu-item').filter({ hasText: name }).click();
  await expect(page.getByTestId('workspace-switcher')).toContainText(name);
}

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  return page;
}

test.describe('Import from old shared configuration (VERM-254)', () => {
  let app: ElectronApplication | undefined;
  test.afterEach(async () => {
    await app?.close().catch(() => undefined);
    app = undefined;
  });

  test('a workspace left out of the move is imported later with its Runway rows and preferences; no other article request is made', async () => {
    const userData = freshUserDataDir();
    mkdirSync(userData, { recursive: true });
    writeFileSync(path.join(userData, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: A }));

    // Before the move: workspace A has Runway rows and a preference here.
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    await page.evaluate(async (id) => {
      const section = await window.vermilian.runwayItemsAddSection({ workspaceId: id, text: 'Kept section' });
      const note = await window.vermilian.runwayItemsAddNote({ workspaceId: id, text: 'Kept note' });
      if (!section.ok || !note.ok) throw new Error(`not seeded: ${JSON.stringify([section, note])}`);
      await window.vermilian.saveConfig({}, [{ setting: 'defaultAssignees', workspaceId: id, value: 'e2e-user' }]);
    }, A);
    const keptRows = await runwayTexts(page, A);
    expect(keptRows).toEqual(expect.arrayContaining(['Kept section', 'Kept note']));

    // The move, from workspace B, with A deliberately unticked.
    await switchTo(page, 'Workspace B');
    await page.getByTestId('topbar-settings-btn').click();
    await page.getByTestId('move-preview-btn').click();
    await expect(page.getByTestId('move-preview')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('legacy-import-section')).toHaveCount(0); // not before the move
    await page.getByTestId(`move-row-${A}`).locator('label').first().click();
    await expect(page.getByTestId('move-summary')).toHaveText('1 selected, 1 not selected (preserved), 0 invalid (quarantined)');
    await page.getByTestId('move-apply-btn').click();
    await page.getByTestId('move-confirm-btn').click();
    await expect(page.getByText('Workspaces stored on this computer')).toBeVisible({ timeout: 20_000 });
    await app.close();

    // The next start: only B, and no configuration-article request at all.
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    await expect(page.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 15_000 });
    expect(await names(page)).toEqual(['Workspace B']);
    await page.getByTestId('topbar-settings-btn').click();
    await expect(page.getByTestId('legacy-import-section')).toBeVisible();
    expect(await requests(page)).toEqual([]);
    const sources = await page.evaluate(() => window.vermilian.debugGetMigrationSources!());

    // The preview: each workspace with its article's last-change stamp and what is kept here.
    await page.getByTestId('legacy-import-btn').click();
    const rowA = page.getByTestId(`legacy-import-row-${A}`);
    await expect(rowA).toHaveAttribute('data-status', 'importable', { timeout: 20_000 });
    const stamp = new Date(sources[0].updated).toISOString().slice(0, 19).replace('T', ' ');
    await expect(page.getByTestId(`legacy-import-stamp-${A}`)).toContainText(`_vermilian-config (${sources[0].id}), last changed ${stamp} UTC`);
    await expect(page.getByTestId(`legacy-import-local-${A}`)).toContainText('1 sections, 1 notes');
    await expect(page.getByTestId(`legacy-import-local-${A}`)).toContainText('preferences: defaultAssignees');
    await expect(page.getByTestId(`legacy-import-row-${B}`)).toHaveAttribute('data-status', 'on-this-computer');
    await expect(page.getByTestId(`legacy-import-select-${B}`)).toBeDisabled();
    await expect(page.getByTestId('legacy-import-apply-btn')).toBeDisabled(); // nothing pre-selected
    const READS = ['migration-sources', 'storage-marker', 'workspace-articles'];
    expect([...(await requests(page))].sort()).toEqual(READS);
    expect(await names(page)).toEqual(['Workspace B']); // a preview changes nothing

    // The import.
    await rowA.locator('label').first().click();
    await page.getByTestId('legacy-import-apply-btn').click();
    await page.getByTestId('legacy-import-confirm-btn').click();
    await expect(page.getByTestId('legacy-import-outcome')).toHaveAttribute('data-ok', 'true', { timeout: 20_000 });
    expect(await names(page)).toEqual(['Workspace A', 'Workspace B']);
    expect((await page.evaluate(() => window.vermilian.getConfig())).defaultAssignees[A]).toBe('e2e-user');
    expect((await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId).toBe(B); // the active workspace is unchanged
    // The import applied what the preview read: no further request, no write, the articles as they were.
    expect([...(await requests(page))].sort()).toEqual(READS);
    expect(await page.evaluate(() => window.vermilian.debugGetMigrationSources!())).toEqual(sources);
    await app.close();

    // It stays, and the next start is silent again.
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    await switchTo(page, 'Workspace A');
    expect(await runwayTexts(page, A)).toEqual(keptRows);
    expect(await requests(page)).toEqual([]);
  });

  test('refused before the move: the shared configuration is still in use', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await ready(app);
    expect(await page.evaluate(() => window.vermilian.previewLegacyImport())).toMatchObject({ ok: false, message: expect.stringContaining('still uses the shared configuration') });
  });

  test('a state database from another computer is detected, its unfinished operation quarantined, and Settings says so', async () => {
    const env = {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([{
        document: {
          schema: WORKSPACE_SCHEMA_VERSION, workspaceId: 'ws-0a1b2c3d4e5f', name: 'Local A', order: 0,
          backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
          ai: { credentialRef: null }, folders: [], boards: {}, dismissals: {},
        },
      }]),
    };
    const dbOf = (dir: string) => path.join(dir, 'vermilian-state.sqlite');
    const installationOf = (dir: string) => (JSON.parse(readFileSync(path.join(dir, 'vermilian-installation.json'), 'utf8')) as { installationId: string }).installationId;
    // Two computers, each with its own installation.
    const [there, here] = [freshUserDataDir(), freshUserDataDir()];
    for (const dir of [there, here]) {
      app = await launchAppWithUserDataDir(dir, env);
      await ready(app);
      await app.close();
    }
    const [idThere, idHere] = [installationOf(there), installationOf(here)];
    expect(idThere).not.toBe(idHere);
    const db = new DatabaseSync(dbOf(there));
    seedOperation(db, { id: 'theirs', installationId: idThere, status: 'applying' });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    copyFileSync(dbOf(there), dbOf(here));

    app = await launchAppWithUserDataDir(here, env);
    const page = await ready(app);
    expect(await page.evaluate(() => window.vermilian.stateStatus())).toMatchObject({
      ok: true, result: { state: 'ready', installationId: idHere, foreignInstallation: { source: idThere, quarantined: ['theirs'] } },
    });
    await page.getByTestId('topbar-settings-btn').click();
    await expect(page.getByTestId('storage-foreign-database')).toContainText('1 unfinished operation was quarantined');
    expect(await requests(page)).toEqual([]);
    await app.close();
    app = undefined;
    const after = new DatabaseSync(dbOf(here));
    expect(after.prepare("SELECT status FROM operation WHERE operation_id = 'theirs'").get()).toEqual({ status: 'quarantined' });
    after.close();
  });
});
