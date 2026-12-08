/**
 * Replace existing Runway through Markdown import (VERM-225), in the packaged
 * app on an isolated display: Add to existing Runway stays the default; the
 * Replace preview lists the tickets retained, added, removed and reordered and
 * the sections and notes the Runway ends with; Cancel changes nothing; Apply
 * makes the Runway exactly the file's rows, keeps the retained rows, writes a
 * recovery copy and leaves the other workspace alone; the result survives a
 * relaunch; Restore puts the earlier Runway back exactly, which survives a
 * relaunch too. A file that cannot be read, a saved ticket that cannot be read
 * and a write that fails each leave the Runway as it was.
 *
 * Content before any `##` heading maps to the active workspace. The fake
 * YouTrack's Runway projects are switched on; the native picker is stubbed in
 * the main process. Synthetic keys, names and hosts only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';

const RUNWAY_ENV = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1' };
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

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

/** The stored rows exactly as the store has them (IDs, kinds, positions, depth, text, timestamps). */
async function stored(page: Page, workspaceId: string) {
  const r = await page.evaluate((ws) => window.vermilian.runwayItemsList({ workspaceId: ws }), workspaceId);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.items : [];
}

const shape = (items: Awaited<ReturnType<typeof stored>>) => items.map((i) => (i.kind === 'issue' ? i.itemId : `${i.kind} ${i.text}`));

function scratchFile(name: string, content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm225-'));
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

async function openImport(app: ElectronApplication, page: Page, name: string, content: string | Buffer) {
  await stubOpenDialog(app, scratchFile(name, content));
  await tid(page, 'runway-import-markdown').click();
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

/** A new workspace has no projects, so the rail never shows nav-project: wait for readiness and the switch. */
async function activeOtherThan(page: Page, previous: string): Promise<string> {
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
  let id = '';
  await expect
    .poll(async () => (id = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId))
    .not.toMatch(new RegExp(`^(|${previous})$`));
  return id;
}

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

const backups = (userDataDir: string) => {
  const dir = path.join(userDataDir, 'runway-backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

// This week / A-3 / A-1 / new / note / Done, as a file with no `##`: it maps to the active workspace.
const FILE = [
  '### This week',
  '',
  '- [ ] READ-14 - Sync read state between devices',
  '- [ ] READ-12 - Cache articles locally',
  '- [ ] SYNC-7 - Background sync worker',
  '',
  'Reader before sync.',
  '',
  '### Done',
  '',
].join('\n');

const REPLACED = ['section This week', 'yt:READ-14', 'yt:READ-12', 'yt:SYNC-7', 'note Reader before sync.', 'section Done'];

test.describe('Replace existing Runway through Markdown import (VERM-225)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('preview, cancel, replace exactly, restart, restore exactly, restart; the other workspace is untouched', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, RUNWAY_ENV);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [
      { section: 'This week' },
      { issue: 'yt:READ-12' },
      { note: 'Old note' },
      { issue: 'yt:READ-14' },
      { issue: 'yt:SYNC-3' },
      { section: 'Later' },
      { issue: 'yt:READ-20' },
    ]);

    await newWorkspace(page, 'Second');
    const second = await activeOtherThan(page, first);
    await seed(page, second, [{ issue: 'yt:SYNC-7' }, { note: 'Second workspace note' }]);
    const secondBefore = await stored(page, second);

    await switchTo(page, 'Workspace');
    await waitForWorkspaceReady(page);
    await openRunway(page);
    const firstBefore = await stored(page, first);

    // Add to existing Runway is the default; Replace shows what it would do.
    await openImport(app, page, 'replace.md', FILE);
    const dialog = tid(page, 'runway-markdown-import');
    const group = dialog.locator('[data-testid="import-group"]').first();
    await expect(group.locator('[data-testid="import-mode"]')).toHaveAttribute('data-mode', 'add');
    await expect(group.locator('[data-testid="import-mode-add"]')).toBeChecked();
    await expect(group.locator('[data-testid="import-not-in-file"]')).toBeVisible();
    await group.locator('[data-testid="import-mode-replace"]').check();
    const summary = group.locator('[data-testid="import-replace-summary"]');
    await expect(summary).toBeVisible();
    await expect(summary.locator('[data-testid="import-replace-retained-key"]')).toHaveText(['READ-14', 'READ-12']);
    await expect(summary.locator('[data-testid="import-replace-added-key"]')).toHaveText(['SYNC-7']);
    await expect(summary.locator('[data-testid="import-replace-removed-key"]')).toHaveText(['SYNC-3', 'READ-20']);
    await expect(summary.locator('[data-testid="import-replace-reordered-key"]')).toHaveText(['READ-14']);
    await expect(summary.locator('[data-testid="import-replace-structure"]')).toContainText('2 sections and 1 note, as in the file; 1 section and 1 note now on this Runway are removed');
    await expect(summary.locator('[data-testid="import-replace-export"]')).toBeVisible();
    await expect(group.locator('[data-testid="import-not-in-file"]')).toHaveCount(0);
    await expect(group.locator('[data-testid="import-row-placement"]')).toHaveText(['Kept', 'Kept', 'Kept', 'Added', 'Added', 'Added']);
    await expect(tid(page, 'import-apply')).toBeEnabled();

    // Cancel changes nothing: no rows, no backup, no recovery record.
    await tid(page, 'import-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect(await stored(page, first)).toEqual(firstBefore);
    expect(backups(userDataDir)).toEqual([]);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);

    // Replace.
    await openImport(app, page, 'replace.md', FILE);
    await group.locator('[data-testid="import-mode-replace"]').check();
    await expect(tid(page, 'import-apply')).toBeEnabled();
    await tid(page, 'import-apply').click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    const after = await stored(page, first);
    expect(shape(after)).toEqual(REPLACED);
    // The retained rows are the same stored rows.
    const was = new Map(firstBefore.map((r) => [r.itemId, r]));
    for (const id of ['yt:READ-14', 'yt:READ-12']) expect(after.find((r) => r.itemId === id)?.addedAt).toBe(was.get(id)?.addedAt);
    expect(after[0].itemId).toBe(firstBefore[0].itemId);
    expect(await stored(page, second)).toEqual(secondBefore);
    expect(backups(userDataDir)).toHaveLength(1);
    await expect(tid(page, 'runway-restore-notice')).toHaveAttribute('data-cause', 'replace');
    await expect(tid(page, 'runway-restore-notice')).toContainText('4 tickets, 2 sections and 1 note');

    // The replaced Runway, and the Restore offer, survive a relaunch.
    await app.close();
    app = await launchAppWithUserDataDir(userDataDir, RUNWAY_ENV);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    expect(await stored(page, first)).toEqual(after);
    await expect(tid(page, 'runway-restore')).toBeEnabled();

    // Restore asks first, then puts the earlier Runway back exactly.
    await tid(page, 'runway-restore').click();
    await expect(tid(page, 'runway-restore-confirm-box')).toContainText('removes the 6 rows');
    await tid(page, 'runway-restore-confirm').click();
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
    expect(await stored(page, first)).toEqual(firstBefore);
    expect(await stored(page, second)).toEqual(secondBefore);

    await app.close();
    app = await launchAppWithUserDataDir(userDataDir, RUNWAY_ENV);
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openRunway(page);
    expect(await stored(page, first)).toEqual(firstBefore);
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
  });

  test('an unreadable file, an unreadable saved ticket and a failed write each leave the Runway as it was', async () => {
    const userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, {
      ...RUNWAY_ENV,
      // yt:READ-101 is READ-12's old key; its reads fail until the test clears that.
      VERMILIAN_E2E_YT_MOVED_KEYS: JSON.stringify({ 'READ-101': 'READ-12' }),
      VERMILIAN_E2E_YT_UNREADABLE: 'READ-101',
      VERMILIAN_E2E_RUNWAY_APPLY_FAIL_WRITE: '1',
    });
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [{ issue: 'yt:READ-101' }, { issue: 'yt:SYNC-3' }, { note: 'Keep me' }]);
    await openRunway(page);
    const before = await stored(page, first);

    // Not UTF-8: refused before any preview.
    await openImport(app, page, 'binary.md', Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x41]));
    await expect(tid(page, 'runway-import-error')).toContainText('not UTF-8');
    await expect(tid(page, 'runway-markdown-import')).toHaveCount(0);
    expect(await stored(page, first)).toEqual(before);

    // A saved ticket that cannot be read blocks Replace.
    await openImport(app, page, 'moved.md', '- READ-12 Cache articles locally\n- READ-14 Sync read state\n');
    const dialog = tid(page, 'runway-markdown-import');
    const group = dialog.locator('[data-testid="import-group"]').first();
    await group.locator('[data-testid="import-mode-replace"]').check();
    await expect(group.locator('[data-testid="import-group-blocker"][data-reason="replace-unable-to-verify"]')).toContainText('READ-101');
    await expect(tid(page, 'import-apply')).toBeDisabled();

    // Once it reads (as READ-12), Replace is offered: READ-101 retained, READ-14 added, SYNC-3 removed.
    await page.evaluate(() => window.vermilian.debugSetUnreadableIssues?.([]));
    await group.locator('[data-testid="import-runway-retry"]').click();
    await expect(group.locator('[data-testid="import-group-blocker"]')).toHaveCount(0);
    await expect(group.locator('[data-testid="import-replace-removed-key"]')).toHaveText(['SYNC-3']);
    await expect(tid(page, 'import-apply')).toBeEnabled();

    // The write fails: the Runway and its (absent) recovery record are as they were.
    await tid(page, 'import-apply').click();
    await expect(dialog.locator('[data-testid="import-apply-error"]')).toContainText('could not be written');
    expect(await stored(page, first)).toEqual(before);
    expect(await page.evaluate((ws) => window.vermilian.runwayClearRecovery({ workspaceId: ws }), first)).toEqual({ ok: true, recovery: null });
    await tid(page, 'import-cancel').click();
    await expect(tid(page, 'runway-restore-notice')).toHaveCount(0);
    expect(await stored(page, first)).toEqual(before);
  });
});
