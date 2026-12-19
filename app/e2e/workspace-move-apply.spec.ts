// Harness (AI-151) for moving workspaces to this computer: apply, commit point
// and crash recovery (ADR-0015 D8 step 5, D13, VERM-252). The packaged app is
// killed (SIGKILL, no clean shutdown) at each step boundary of the move, then
// started again on the same profile, where the recovery banner shows what
// startup found. Isolated (VERM-154); the fake YouTrack; fictional data only.

import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { defaultBoardConfig } from '../src/shared/boardConfig';

const SITE = 'https://example.atlassian.net';
const W1 = 'workspace-1700000000001';
const W2 = 'workspace-1700000000002';
const LEGACY = {
  version: 1,
  activeWorkspaceId: W2,
  workspaces: [
    { id: W1, name: 'Workspace A', order: 0, folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
    { id: W2, name: 'Workspace B', order: 1, folders: [{ id: 'folder-b', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
  ],
  boards: { '0-1': defaultBoardConfig('0-1') },
  dismissals: {},
};
const ENV = {
  VERMILIAN_E2E_ARTICLE_CONTENT: JSON.stringify(LEGACY, null, 2),
  VERMILIAN_E2E_JIRA_ARTICLE_CONTENT: JSON.stringify({ version: 1, profile: { siteUrl: SITE, email: 'user@example.com', cloudId: '' } }),
};

function profile(): string {
  const userData = freshUserDataDir();
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: W2 }));
  return userData;
}

const storageFile = (userData: string) => path.join(userData, 'workspace-storage.json');
const storageOf = (userData: string) => (fs.existsSync(storageFile(userData)) ? JSON.parse(fs.readFileSync(storageFile(userData), 'utf8')) : null);

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  return page;
}

/** Opens the preview and confirms the move of the default selection (the active workspace). */
async function previewAndConfirm(page: Page) {
  await page.locator('[data-testid="topbar-settings-btn"]').click();
  const section = page.getByTestId('move-section');
  await section.getByTestId('move-preview-btn').click();
  await expect(section.getByTestId('move-preview')).toBeVisible({ timeout: 20_000 });
  await expect(section.getByTestId('move-summary')).toHaveText('1 selected, 2 not selected (preserved), 0 invalid (quarantined)');
  await section.getByTestId('move-apply-btn').click();
  await expect(section.getByTestId('move-confirm')).toContainText('Nothing in YouTrack is changed or deleted');
  return section;
}

function exited(app: ElectronApplication): Promise<number | null> {
  const proc = app.process();
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) resolve(proc.exitCode);
    else proc.once('exit', (code) => resolve(code));
  });
}

test.describe('Move workspaces to this computer: apply, commit point and recovery (VERM-252)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    try {
      await app?.close();
    } catch {
      // A killed app is already gone.
    }
    app = undefined;
  });

  test('the move commits, then the next start reads workspaces from this computer and reads no configuration article', async () => {
    const userData = profile();
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    expect(storageOf(userData)).toBeNull(); // legacy: no storage file
    const articlesBefore = await page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!());
    const section = await previewAndConfirm(page);
    await section.getByTestId('move-confirm-btn').click();
    // The section closes once this computer keeps its own workspaces; the outcome stays as a toast.
    await expect(page.getByText('Moved to this computer: 1 selected, 2 not selected (preserved, importable later), 0 invalid (quarantined).')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Workspaces stored on this computer')).toBeVisible();
    await expect(page.getByTestId('move-section')).toHaveCount(0);
    // The commit point: schema 2, machine-local, the operation, the minimum build.
    const committed = storageOf(userData);
    expect(committed).toMatchObject({ schema: 2, mode: 'machine-local', minimum_build: 1 });
    expect(committed.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect((fs.statSync(storageFile(userData)).mode & 0o777).toString(8)).toBe('600');
    // No article was written.
    expect(await page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!())).toEqual(articlesBefore);
    await app.close();

    // The next start: machine-local, the moved workspace on the rail, no configuration article read.
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    await expect(page.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 15_000 });
    expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('machine-local');
    expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
    expect(await page.evaluate(() => window.vermilian.getWorkspaceMoveRecovery())).toEqual({ state: 'none' });
    await expect(page.getByTestId('move-recovery')).toHaveCount(0);
  });

  for (const point of ['before-rows', 'after-rows', 'before-commit'] as const) {
    test(`killed at ${point}: the next start keeps the old storage and offers Complete, Discard and Leave unresolved`, async () => {
      const userData = profile();
      app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_MIGRATION_KILL: point });
      const page = await ready(app);
      const section = await previewAndConfirm(page);
      const gone = exited(app);
      await section.getByTestId('move-confirm-btn').click();
      await gone;
      expect(storageOf(userData)).toBeNull();

      app = await launchAppWithUserDataDir(userData, ENV);
      const next = await ready(app);
      const banner = next.getByTestId('move-recovery');
      await expect(banner).toHaveAttribute('data-state', 'needs-decision', { timeout: 15_000 });
      await expect(banner).toHaveAttribute('data-committed', 'false');
      await expect(banner.getByTestId('move-recovery-explanation')).toContainText('still uses its old workspace storage');
      await expect(banner.getByTestId('move-recovery-step-1')).toHaveAttribute('data-applied', point === 'before-rows' ? 'false' : 'true');
      await expect(banner.getByTestId('move-recovery-step-2')).toHaveAttribute('data-applied', 'false');
      for (const a of ['complete', 'discard', 'leave']) await expect(banner.getByTestId(`move-recovery-${a}`)).toBeEnabled();
      expect((await next.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('legacy');

      // Kevin decides: Complete after one crash, Discard after another, Leave unresolved after the third.
      const choice = { 'before-rows': 'complete', 'after-rows': 'discard', 'before-commit': 'leave' }[point];
      await banner.getByTestId(`move-recovery-${choice}`).click();
      if (choice === 'leave') {
        await expect(banner).toHaveCount(0);
        const s = await next.evaluate(() => window.vermilian.getWorkspaceMoveRecovery());
        expect(s).toMatchObject({ state: 'needs-decision', committed: false });
        expect(storageOf(userData)).toBeNull();
        return;
      }
      // The window reloads; the banner is gone.
      await expect(next.getByTestId('move-recovery')).toHaveCount(0, { timeout: 15_000 });
      expect(await next.evaluate(() => window.vermilian.getWorkspaceMoveRecovery())).toEqual({ state: 'none' });
      if (choice === 'complete') expect(storageOf(userData)).toMatchObject({ schema: 2, mode: 'machine-local' });
      else expect(storageOf(userData)).toBeNull();
    });
  }

  test('killed before the commit point, then the active workspace switched to one the move does not bring: Complete is refused with the reason; Discard still works', async () => {
    const userData = profile();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_MIGRATION_KILL: 'after-rows' });
    const page = await ready(app);
    const section = await previewAndConfirm(page);
    const gone = exited(app);
    await section.getByTestId('move-confirm-btn').click();
    await gone;
    // The move brings only the active workspace, B; A becomes active before the next start.
    fs.writeFileSync(path.join(userData, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: W1 }));

    app = await launchAppWithUserDataDir(userData, ENV);
    const next = await ready(app);
    const banner = next.getByTestId('move-recovery');
    await expect(banner).toHaveAttribute('data-state', 'needs-decision', { timeout: 15_000 });
    await expect(banner).toHaveAttribute('data-committed', 'false');
    await expect(banner.getByTestId('move-recovery-complete')).toBeDisabled();
    await expect(banner.getByTestId('move-recovery-why-complete')).toContainText(`the active workspace is now ${W1}, which this move does not bring to this computer: switch to ${W2} first`);
    await expect(banner.getByTestId('move-recovery-discard')).toBeEnabled();
    await expect(banner.getByTestId('move-recovery-leave')).toBeEnabled();
    // Asked directly, Complete is refused in the write gate, and nothing crosses the commit point.
    const s = await next.evaluate(() => window.vermilian.getWorkspaceMoveRecovery());
    if (s.state !== 'needs-decision') throw new Error('no decision');
    const r = await next.evaluate((id) => window.vermilian.decideWorkspaceMoveRecovery(id, 'complete'), s.operationId);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('switch to');
    expect(storageOf(userData)).toBeNull();
    expect(await next.evaluate(() => window.vermilian.getWorkspaceMoveRecovery())).toMatchObject({ state: 'needs-decision', operationId: s.operationId, committed: false });

    await banner.getByTestId('move-recovery-discard').click();
    await expect(next.getByTestId('move-recovery')).toHaveCount(0, { timeout: 15_000 });
    expect(await next.evaluate(() => window.vermilian.getWorkspaceMoveRecovery())).toEqual({ state: 'none' });
    expect(storageOf(userData)).toBeNull();
  });

  for (const point of ['after-commit', 'before-final'] as const) {
    test(`killed at ${point}: the next start verifies the moved workspaces and finishes the move without replaying it`, async () => {
      const userData = profile();
      app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_MIGRATION_KILL: point });
      const page = await ready(app);
      const section = await previewAndConfirm(page);
      const gone = exited(app);
      await section.getByTestId('move-confirm-btn').click();
      await gone;
      const committed = storageOf(userData);
      expect(committed).toMatchObject({ mode: 'machine-local' });
      const ino = fs.statSync(storageFile(userData)).ino;

      app = await launchAppWithUserDataDir(userData, ENV);
      const next = await ready(app);
      const banner = next.getByTestId('move-recovery');
      await expect(banner).toHaveAttribute('data-state', 'finished', { timeout: 15_000 });
      await expect(banner).toHaveAttribute('data-operation-id', committed.operationId);
      await expect(banner.getByTestId('move-recovery-message')).toContainText('nothing was applied again');
      // The storage file was not written again.
      expect(fs.statSync(storageFile(userData)).ino).toBe(ino);
      expect(storageOf(userData)).toEqual(committed);
      await banner.getByTestId('move-recovery-ok').click();
      await expect(banner).toHaveCount(0);
      await expect(next.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 15_000 });
      expect(await next.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
    });
  }

  test('killed after the commit point: the window opened before startup finished the move shows the moved workspace once it is finished, without a reload', async () => {
    const userData = profile();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_MIGRATION_KILL: 'after-commit' });
    const page = await ready(app);
    const section = await previewAndConfirm(page);
    const gone = exited(app);
    await section.getByTestId('move-confirm-btn').click();
    await gone;
    expect(storageOf(userData)).toMatchObject({ mode: 'machine-local' });

    // Startup's check is held for 8 s, so the window is up and has read its
    // workspaces (the moved one still hidden) before the move is finished.
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_MAINTENANCE_DELAY_MS: '8000' });
    const next = await ready(app);
    // Before startup finishes the move, the moved workspace is still hidden (migrating).
    const early = await next.evaluate(() => window.vermilian.listWorkspaceArticles());
    expect(early.ok && early.workspaces.map((w) => w.workspaceId)).not.toContain(W2);
    const markerBefore = await next.evaluate(() => {
      (window as unknown as { __noReload: boolean }).__noReload = true;
      return true;
    });
    expect(markerBefore).toBe(true);
    const banner = next.getByTestId('move-recovery');
    await expect(banner).toHaveAttribute('data-state', 'finished', { timeout: 20_000 });
    // No click, no reload: the same page shows the moved workspace.
    await expect(next.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 10_000 });
    expect(await next.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  });
});
