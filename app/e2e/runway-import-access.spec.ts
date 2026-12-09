/**
 * Import from Markdown is always reachable (VERM-242), in the packaged app on
 * an isolated display. The header action is offered, enabled and opens the
 * import preview in every Runway state: a new workspace, a populated Runway,
 * one whose tickets were all removed by hand, one emptied by Clear Runway with
 * its recovery offer showing, one already imported, and one whose Affected host
 * filter shows no tickets. An empty or ticketless Runway also offers its own
 * import shortcut. Repeated imports into the same populated workspace, Replace
 * then Replace again then Add, need no Clear first, name the workspace being
 * replaced, and leave the other workspace alone.
 *
 * Content before any `##` heading maps to the active workspace. The native
 * picker is stubbed in the main process. Synthetic keys, names and hosts only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import { PROJECT_FIELD_ENV } from './helpers/projectFieldEnv';

const RUNWAY_ENV = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1' };
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const runwayRow = (page: Page, itemId: string) => tid(page, 'runway-list').locator(`[data-testid="runway-row"][data-item-id="${itemId}"]`);

type Step = { issue: string } | { section: string } | { note: string };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : 'section' in s
            ? window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section })
            : window.vermilian.runwayItemsAddNote({ workspaceId: ws, text: s.note }),
      [workspaceId, step] as const,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
}

async function stored(page: Page, workspaceId: string) {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), workspaceId);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.items : [];
}

const shape = (items: Awaited<ReturnType<typeof stored>>) => items.map((i) => (i.kind === 'issue' ? i.itemId : `${i.kind} ${i.text}`));

function scratchFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm242-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

async function stubOpenDialog(app: ElectronApplication, filePath: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    const stub = async () => ({ canceled: false, filePaths: [target] });
    (dialog as unknown as { showOpenDialog: typeof stub }).showOpenDialog = stub;
  }, filePath);
}

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

/** Rows seeded through the bridge reach an open Runway view after a reload. */
async function reloadRunway(page: Page) {
  await page.reload();
  await waitForWorkspaceReady(page);
  if ((await tid(page, 'runway-view').count()) === 0) await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

async function newWorkspace(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await tid(page, 'new-workspace-btn').click();
  await tid(page, 'new-workspace-input').fill(name);
  await tid(page, 'new-workspace-backend-youtrack').click();
  await tid(page, 'new-workspace-submit').click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

async function switchTo(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await page.locator(`[data-testid="workspace-menu-item"][data-ws-name="${name}"]`).click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
}

/**
 * The given import action is visible, enabled and opens the preview for the
 * file; Cancel closes it and writes nothing.
 */
async function importOpensAndCancels(app: ElectronApplication, page: Page, workspaceId: string, action: string) {
  const before = await stored(page, workspaceId);
  await expect(tid(page, action)).toBeVisible();
  await expect(tid(page, action)).toBeEnabled();
  await stubOpenDialog(app, scratchFile('probe.md', '### Probe\n\n- [ ] READ-12 - Cache articles locally\n'));
  await tid(page, action).click();
  await expect(tid(page, 'runway-markdown-import')).toBeVisible();
  await tid(page, 'import-cancel').click();
  await expect(tid(page, 'runway-markdown-import')).toHaveCount(0);
  expect(await stored(page, workspaceId)).toEqual(before);
}

const FIRST = ['### Now', '', '- [ ] READ-14 - Sync read state between devices', '- [ ] SYNC-7 - Background sync worker', ''].join('\n');
const SECOND = ['### Next', '', '- [ ] READ-12 - Cache articles locally', '', 'Reader first.', ''].join('\n');
const ADDED = ['### Later', '', '- [ ] READ-20 - Offline reading list', ''].join('\n');

test.describe('Import from Markdown is always reachable (VERM-242)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('offered in a new workspace, a populated Runway, one emptied by hand, one cleared with its recovery offer, and one already imported', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), RUNWAY_ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await openRunway(page);

    // A Runway that was never used: the header action and the empty shortcut.
    await expect(tid(page, 'runway-empty')).toBeVisible();
    await importOpensAndCancels(app, page, first, 'runway-import-markdown');
    await importOpensAndCancels(app, page, first, 'runway-empty-import');

    // A newly created workspace.
    await newWorkspace(page, 'Spare');
    await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
    let spare = '';
    await expect.poll(async () => (spare = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId)).not.toMatch(new RegExp(`^(|${first})$`));
    await openRunway(page);
    await expect(tid(page, 'runway-empty')).toBeVisible();
    await importOpensAndCancels(app, page, spare, 'runway-import-markdown');
    await importOpensAndCancels(app, page, spare, 'runway-empty-import');

    // A populated Runway: the header action, and no empty shortcut.
    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await seed(page, first, [{ section: 'This week' }, { issue: 'yt:READ-12' }, { issue: 'yt:READ-14' }]);
    await reloadRunway(page);
    await expect(runwayRow(page, 'yt:READ-14')).toBeVisible();
    await expect(tid(page, 'runway-empty-import')).toHaveCount(0);
    await importOpensAndCancels(app, page, first, 'runway-import-markdown');

    // Every ticket removed by hand, the heading left: both are still offered.
    for (const id of ['yt:READ-12', 'yt:READ-14']) {
      await runwayRow(page, id).getByTestId('runway-remove').click();
      await runwayRow(page, id).getByTestId('runway-remove-confirm').click();
      await expect(runwayRow(page, id)).toHaveCount(0);
    }
    expect(shape(await stored(page, first))).toEqual(['section This week']);
    await expect(tid(page, 'runway-no-tickets')).toBeVisible();
    await importOpensAndCancels(app, page, first, 'runway-import-markdown');
    await importOpensAndCancels(app, page, first, 'runway-empty-import');

    // Emptied by Clear Runway, with its recovery offer showing.
    await seed(page, first, [{ issue: 'yt:SYNC-7' }]);
    await reloadRunway(page);
    await expect(runwayRow(page, 'yt:SYNC-7')).toBeVisible();
    await tid(page, 'runway-clear').click();
    await tid(page, 'runway-clear-confirm').click();
    await expect(tid(page, 'runway-clear-modal')).toHaveCount(0);
    await expect(tid(page, 'runway-empty')).toBeVisible();
    await expect(tid(page, 'runway-restore-notice')).toBeVisible();
    await importOpensAndCancels(app, page, first, 'runway-import-markdown');
    await importOpensAndCancels(app, page, first, 'runway-empty-import');
    await expect(tid(page, 'runway-restore-notice')).toBeVisible();

    // Imported from the empty shortcut; once imported, still offered.
    await stubOpenDialog(app, scratchFile('first.md', FIRST));
    await tid(page, 'runway-empty-import').click();
    await expect(tid(page, 'import-apply')).toBeEnabled();
    await tid(page, 'import-apply').click();
    await expect(tid(page, 'runway-markdown-import')).toHaveCount(0, { timeout: 15_000 });
    expect(shape(await stored(page, first))).toEqual(['section Now', 'yt:READ-14', 'yt:SYNC-7']);
    await importOpensAndCancels(app, page, first, 'runway-import-markdown');
    expect(await stored(page, spare)).toEqual([]);
  });

  test('repeated imports into a populated workspace: Replace, Replace again, then Add, with no Clear; the other workspace is untouched', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, RUNWAY_ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;

    await newWorkspace(page, 'Other');
    await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
    let other = '';
    await expect.poll(async () => (other = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId)).not.toMatch(new RegExp(`^(|${first})$`));
    await seed(page, other, [{ section: 'Other plan' }, { issue: 'yt:READ-20' }]);
    const otherBefore = await stored(page, other);

    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await seed(page, first, [{ section: 'Old' }, { issue: 'yt:READ-12' }, { note: 'Old note' }, { issue: 'yt:SYNC-3' }]);
    await openRunway(page);
    await expect(runwayRow(page, 'yt:SYNC-3')).toBeVisible();

    const dialog = tid(page, 'runway-markdown-import');
    const group = dialog.locator('[data-testid="import-group"]').first();
    const replaceWith = async (name: string, content: string) => {
      await stubOpenDialog(app!, scratchFile(name, content));
      await tid(page, 'runway-import-markdown').click();
      await expect(group.locator('[data-testid="import-workspace"]')).toHaveValue(first);
      await group.locator('[data-testid="import-mode-replace"]').check();
      // The Replace summary names the workspace whose Runway it replaces.
      await expect(group.locator('[data-testid="import-replace-target"]')).toHaveText('Replace the Runway of workspace “Workspace”');
      await expect(tid(page, 'import-apply')).toBeEnabled();
      await tid(page, 'import-apply').click();
      await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    };

    await replaceWith('first.md', FIRST);
    expect(shape(await stored(page, first))).toEqual(['section Now', 'yt:READ-14', 'yt:SYNC-7']);
    await expect(tid(page, 'runway-restore-notice')).toHaveAttribute('data-cause', 'replace');
    expect(await stored(page, other)).toEqual(otherBefore);

    // Again, straight over the imported Runway, with its recovery offer showing.
    await replaceWith('second.md', SECOND);
    expect(shape(await stored(page, first))).toEqual(['section Next', 'yt:READ-12', 'note Reader first.']);
    expect(await stored(page, other)).toEqual(otherBefore);

    // Add to existing Runway, the default, after both replacements.
    await stubOpenDialog(app, scratchFile('added.md', ADDED));
    await tid(page, 'runway-import-markdown').click();
    await expect(group.locator('[data-testid="import-mode-add"]')).toBeChecked();
    await expect(tid(page, 'import-apply')).toBeEnabled();
    await tid(page, 'import-apply').click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    expect(shape(await stored(page, first))).toEqual(['section Next', 'yt:READ-12', 'note Reader first.', 'section Later', 'yt:READ-20']);
    expect(await stored(page, other)).toEqual(otherBefore);
    // One backup per Apply.
    expect(fs.readdirSync(path.join(userDataDir, 'runway-backups'))).toHaveLength(3);
  });

  test('offered while the Affected host filter shows no tickets', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), PROJECT_FIELD_ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    const r = await page.evaluate(() => window.vermilian.patchIssue({ issueId: 'TEST-1', field: 'affectedHost', value: 'host-a' }));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    await seed(page, first, [{ issue: 'yt:TEST-1' }]);
    await openRunway(page);
    await expect(runwayRow(page, 'yt:TEST-1').getByTestId('runway-affected-host')).toHaveText('host-a');

    await tid(page, 'runway-host-filter-button').click();
    await page.locator('[data-testid="runway-host-filter-option"][data-name="retired-vm"]').check();
    await page.keyboard.press('Escape');
    await expect(tid(page, 'runway-host-filter-empty')).toBeVisible();
    await expect(tid(page, 'runway-empty-import')).toHaveCount(0);

    const before = await stored(page, first);
    await expect(tid(page, 'runway-import-markdown')).toBeEnabled();
    await stubOpenDialog(app, scratchFile('probe.md', '### Probe\n\n- [ ] TEST-2 - Synthetic\n'));
    await tid(page, 'runway-import-markdown').click();
    await expect(tid(page, 'runway-markdown-import')).toBeVisible();
    await tid(page, 'import-cancel').click();
    await expect(tid(page, 'runway-markdown-import')).toHaveCount(0);
    expect(await stored(page, first)).toEqual(before);
  });
});
