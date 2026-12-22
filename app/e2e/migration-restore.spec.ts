// Harness (AI-151) for Restore to before migration (VERM-253, ADR-0015 D10):
// the packaged app moves its workspaces to this computer, its data is changed
// as later use and an incompatible older build would, and Settings restores it.
// Every restored file is compared byte for byte with the migration source at
// the moment the restart has replaced them all and opened none (the process is
// killed there). Isolated (VERM-154); the fake YouTrack; fictional data only.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir, launchSecondInstance, startInstance } from './helpers/launch';
import { defaultBoardConfig } from '../src/shared/boardConfig';
import { RESTORE_ORDER } from '../src/shared/migrationRestore';

const W1 = 'workspace-1700000000001';
const W2 = 'workspace-1700000000002';
const LAYOUT = {
  activeWorkspaceId: W2,
  workspaces: [
    { id: W1, name: 'Workspace A', order: 0, folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
    { id: W2, name: 'Workspace B', order: 1, folders: [{ id: 'folder-b', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
  ],
};
const ENV = { VERMILIAN_E2E_ARTICLE_CONTENT: JSON.stringify({ version: 1, ...LAYOUT, boards: { '0-1': defaultBoardConfig('0-1') }, dismissals: {} }, null, 2) };
const OLDER_BUILD_CACHE = JSON.stringify({ activeWorkspaceId: 'older', workspaces: [{ id: 'older', name: 'Written by an older build', order: 0, folders: [] }] });

const file = (d: string, n: string) => path.join(d, n);
const sha = (f: string) => (fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null);
const bytes = (d: string) => Object.fromEntries(RESTORE_ORDER.map((n) => [n, sha(file(d, n))]));
const storageMode = (d: string) => (fs.existsSync(file(d, 'workspace-storage.json')) ? JSON.parse(fs.readFileSync(file(d, 'workspace-storage.json'), 'utf8')).mode : null);

/** The source the move recorded: the one directory whose seal the pending request names. */
function sourceDir(userData: string): string {
  const root = file(userData, 'migration-sources');
  const request = JSON.parse(fs.readFileSync(file(userData, 'pre-migration-restore/request.json'), 'utf8'));
  return path.join(root, request.sourceId);
}

function displaced(userData: string): string {
  const root = file(userData, 'pre-migration-restore');
  const dirs = fs.readdirSync(root).filter((n) => n.startsWith('displaced-'));
  expect(dirs).toHaveLength(1);
  return path.join(root, dirs[0]);
}

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  return page;
}

function exited(app: ElectronApplication): Promise<void> {
  const proc = app.process();
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) resolve();
    else proc.once('exit', () => resolve());
  });
}

test.describe('Restore to before migration (VERM-253)', () => {
  // Each test starts the app several times.
  test.setTimeout(120_000);
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    try {
      await app?.close();
    } catch {
      // A killed app is already gone.
    }
    app = undefined;
  });

  /** A profile moved to this computer, with a cache an older build then rewrote. */
  async function movedProfile(cache: 'present' | 'absent'): Promise<string> {
    const userData = freshUserDataDir();
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(file(userData, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: W2 }));
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    await expect(page.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 15_000 });
    // An ordinary save, so a settings file exists before the move.
    await page.evaluate(async () => window.vermilian.saveConfig({ ...(await window.vermilian.getConfig()), theme: 'dark' }));
    await app.close();
    if (cache === 'present') fs.writeFileSync(file(userData, 'workspace-config.json'), JSON.stringify(LAYOUT));
    else fs.rmSync(file(userData, 'workspace-config.json'), { force: true });

    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    if (cache === 'absent') fs.rmSync(file(userData, 'workspace-config.json'), { force: true });
    await page.getByTestId('topbar-settings-btn').click();
    const move = page.getByTestId('move-section');
    await move.getByTestId('move-preview-btn').click();
    await expect(move.getByTestId('move-preview')).toBeVisible({ timeout: 20_000 });
    await move.getByTestId('move-apply-btn').click();
    await move.getByTestId('move-confirm-btn').click();
    await expect(page.getByTestId('restore-section')).toBeVisible({ timeout: 20_000 });
    await app.close();
    expect(storageMode(userData)).toBe('machine-local');
    fs.writeFileSync(file(userData, 'workspace-config.json'), OLDER_BUILD_CACHE);
    return userData;
  }

  /** Settings ▸ Restore to before migration…, confirmed; Vermilian closes by itself. */
  async function confirmInSettings(userData: string, cache: 'present' | 'absent'): Promise<void> {
    app = await launchAppWithUserDataDir(userData, ENV);
    const page = await ready(app);
    await page.getByTestId('topbar-settings-btn').click();
    await page.getByTestId('restore-preview-btn').click();
    const files = page.getByTestId('restore-files');
    await expect(files).toContainText('workspace-storage.json: removed (it did not exist before the move)', { timeout: 15_000 });
    await expect(files).toContainText(cache === 'present' ? 'workspace-config.json: put back as it was' : 'workspace-config.json: removed');
    await expect(page.getByTestId('restore-notes')).toContainText('A restore never reverses them');
    const gone = exited(app);
    await page.getByTestId('restore-confirm-btn').click();
    await gone;
    expect(storageMode(userData)).toBe('machine-local'); // nothing is replaced before the restart
  }

  /** A start killed at `point` of the restore. */
  async function startKilledAt(userData: string, point: string): Promise<void> {
    const p = startInstance(userData, { ...ENV, VERMILIAN_E2E_RESTORE_KILL: point });
    expect((await p.exited).signal).toBe('SIGKILL');
  }

  for (const cache of ['present', 'absent'] as const) {
    test(`legacy cache ${cache} before the move: migrate, restore, and every file is byte-identical to the source; the older build's cache is only evidence`, async () => {
      const userData = await movedProfile(cache);
      await confirmInSettings(userData, cache);
      const source = sourceDir(userData);
      const before = bytes(userData);
      // Interrupted part-way, then again once every file is replaced and none is opened.
      await startKilledAt(userData, 'after-runway-metadata.sqlite');
      expect(storageMode(userData)).toBe('machine-local');
      await startKilledAt(userData, 'before-finish');
      expect(bytes(userData)).toEqual(bytes(source));
      expect(bytes(userData)['app-config.json']).not.toBeNull();
      expect(fs.existsSync(file(userData, 'workspace-config.json'))).toBe(cache === 'present');
      expect(bytes(displaced(userData))).toEqual(before);
      expect(fs.readFileSync(file(displaced(userData), 'workspace-config.json'), 'utf8')).toBe(OLDER_BUILD_CACHE);

      // The next start finishes, reports it, and reads the shared configuration again.
      app = await launchAppWithUserDataDir(userData, ENV);
      const page = await ready(app);
      const banner = page.getByTestId('migration-restore');
      await expect(banner).toHaveAttribute('data-outcome', 'restored', { timeout: 15_000 });
      await expect(banner.getByTestId('migration-restore-displaced')).toContainText('displaced-');
      expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('legacy');
      await expect(page.getByTestId('workspace-switcher')).toContainText('Workspace B', { timeout: 15_000 });
      await expect(page.getByText('Written by an older build')).toHaveCount(0);
      expect(await page.evaluate(() => window.vermilian.getWorkspaceMoveRecovery())).toEqual({ state: 'none' });
      await banner.getByTestId('migration-restore-ok').click();
      await expect(banner).toHaveCount(0);
      expect(fs.existsSync(displaced(userData))).toBe(true);
    });
  }

  test('a held worklog refuses the restore in Settings and at the restart; the data stays as it was', async () => {
    const userData = await movedProfile('present');
    const held = file(userData, 'timer-recovery-0123456789abcdef.json');
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    await page.getByTestId('topbar-settings-btn').click();
    fs.writeFileSync(held, '{}');
    await page.getByTestId('restore-preview-btn').click();
    await expect(page.getByTestId('restore-refusals')).toContainText('held or uncertain', { timeout: 15_000 });
    await expect(page.getByTestId('restore-confirm')).toHaveCount(0);
    fs.rmSync(held);
    await app.close();

    await confirmInSettings(userData, 'present');
    fs.writeFileSync(held, '{}');
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    const banner = page.getByTestId('migration-restore');
    await expect(banner).toHaveAttribute('data-outcome', 'refused', { timeout: 15_000 });
    await expect(banner.getByTestId('migration-restore-message')).toContainText('held or uncertain');
    expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('machine-local');
  });

  test('a restore whose progress is not known stops the start before anything is opened', async () => {
    const userData = freshUserDataDir();
    fs.mkdirSync(file(userData, 'pre-migration-restore'), { recursive: true });
    fs.writeFileSync(file(userData, 'pre-migration-restore/request.json'), '{');
    const r = await launchSecondInstance(userData);
    expect({ code: r.code, signal: r.signal }).toEqual({ code: 4, signal: null });
    expect(fs.existsSync(file(userData, 'vermilian-state.sqlite'))).toBe(false);
  });
});
