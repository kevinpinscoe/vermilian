/**
 * A damaged settings file or workspace layout cache (VERM-166): nothing is
 * overwritten, the user is told, and each recovery action works.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { readAppConfig } from './helpers/appConfig';

const DAMAGED = '{"youtrackUrl":"http://e2e.local","dailyNotesFolder":"/precious"';
const GOOD = JSON.stringify({ youtrackUrl: 'http://e2e.local', dailyNotesFolder: '/last-good' });
const shot = process.env.VERMILIAN_E2E_SCREENSHOT_DIR;

let app: ElectronApplication | undefined;
let dir: string;
const at = (name: string) => path.join(dir, name);
const text = (name: string) => fs.readFileSync(at(name), 'utf8');
const kept = (mark: string) => fs.readdirSync(dir).filter((n) => n.includes(mark));

async function start(files: Record<string, string>, env: Record<string, string> = {}): Promise<Page> {
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(at(name), body);
  app = await launchAppWithUserDataDir(dir, env);
  return app.firstWindow();
}
const picture = async (page: Page, name: string) => {
  if (shot) await page.screenshot({ path: path.join(shot, `${name}.png`) });
};

test.beforeEach(() => {
  dir = freshUserDataDir();
  fs.mkdirSync(dir, { recursive: true });
});
test.afterEach(async () => {
  await app?.close();
  app = undefined;
});

test.describe('settings file', () => {
  test('damaged with no copy: named, not a first launch, saves refused, Restore disabled', async () => {
    const page = await start({ 'app-config.json': DAMAGED });
    await expect(page.getByTestId('settings-damage-file')).toHaveText(at('app-config.json'));
    await expect(page.getByTestId('settings-damage-reason')).toContainText('it is not complete, valid JSON');
    await expect(page.getByTestId('settings-damage-in-use')).toContainText('have not been loaded');
    await expect(page.getByTestId('settings-damage-backup')).toContainText('no copy has been made yet');
    await expect(page.getByTestId('settings-restore')).toBeDisabled();
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(page.getByText('Connect your YouTrack instance to get started')).toHaveCount(0);
    await picture(page, '1-banner-no-copy');

    const refused = await page.evaluate(() => window.vermilian.saveConfig({ theme: 'dark' }).then(() => '', (e: Error) => e.message));
    expect(refused).toContain('nothing was saved');
    // The real Save button too.
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Settings not saved')).toBeVisible();

    // Unconfirmed defaults are refused by the main process, not only hidden.
    const unconfirmed = await page.evaluate(() => window.vermilian.recoverSettings('defaults'));
    expect(unconfirmed.ok).toBe(false);
    expect(text('app-config.json')).toBe(DAMAGED);
  });

  test('Try again reads a file repaired outside', async () => {
    const page = await start({ 'app-config.json': DAMAGED });
    await page.getByTestId('settings-retry').click();
    await expect(page.getByTestId('settings-damage-error')).toContainText('still cannot be read');
    fs.writeFileSync(at('app-config.json'), `${DAMAGED}}`);
    await page.getByTestId('settings-retry').click();
    await expect(page.getByTestId('settings-damage')).toHaveCount(0);
    await expect(page.getByTestId('topbar-settings-btn')).toBeVisible();
    expect(readAppConfig(dir)?.dailyNotesFolder).toBe('/precious');
  });

  test('Restore uses the last good copy and keeps the damaged file', async () => {
    const page = await start({ 'app-config.json': DAMAGED, 'app-config.json.last-good': GOOD });
    await expect(page.getByTestId('settings-damage-backup')).toContainText(/Last good copy: .*\d{4}.*\d:\d\d/);
    await picture(page, '2-banner-with-copy');
    await page.getByTestId('settings-restore').click();
    await expect(page.getByTestId('settings-damage')).toHaveCount(0);
    await expect(page.getByTestId('topbar-settings-btn')).toBeVisible();
    expect(readAppConfig(dir)?.dailyNotesFolder).toBe('/last-good');
    expect(kept('.damaged-').map(text)).toEqual([DAMAGED]);
    await page.evaluate(() => window.vermilian.saveConfig({ theme: 'dark' }));
    expect(readAppConfig(dir)).toMatchObject({ dailyNotesFolder: '/last-good', theme: 'dark' });
  });

  test('Start with defaults asks first, and keeps both earlier files', async () => {
    const page = await start({ 'app-config.json': DAMAGED, 'app-config.json.last-good': GOOD }, { VERMILIAN_E2E_UNCONFIGURED: '1' });
    await page.getByTestId('settings-defaults').click();
    await picture(page, '3-confirm-defaults');
    await page.getByTestId('settings-defaults-cancel').click();
    expect(text('app-config.json')).toBe(DAMAGED);
    await page.getByTestId('settings-defaults').click();
    await page.getByTestId('settings-defaults-confirm-btn').click();
    await expect(page.getByTestId('settings-damage')).toHaveCount(0);
    // Now it really is a first launch.
    await expect(page.getByText('Connect your YouTrack instance to get started')).toBeVisible();
    expect(readAppConfig(dir)?.dailyNotesFolder).toBe('');
    expect(kept('.damaged-').map(text)).toEqual([DAMAGED]);
    expect(kept('.last-good.kept-').map(text)).toEqual([GOOD]);
  });

  test('damage during a session: the board and the gear stay, the settings in use are kept', async () => {
    const page = await start({ 'app-config.json': GOOD });
    await expect(page.getByTestId('topbar-settings-btn')).toBeVisible();
    await expect.poll(() => fs.existsSync(at('app-config.json.last-good'))).toBe(true);
    fs.writeFileSync(at('app-config.json'), DAMAGED);
    const cfg = await page.evaluate(() => window.vermilian.getConfig());
    expect(cfg.dailyNotesFolder).toBe('/last-good');
    await expect(page.getByTestId('settings-damage-in-use')).toContainText('read earlier in this session');
    await picture(page, '4-mid-session');
    await page.getByTestId('topbar-settings-btn').click();
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    await expect(page.getByTestId('settings-damage')).toBeVisible();
    expect(text('app-config.json')).toBe(DAMAGED);
  });

  test('missing settings with no damage are a first launch, without a banner', async () => {
    const page = await start({}, { VERMILIAN_E2E_UNCONFIGURED: '1' });
    await expect(page.getByText('Connect your YouTrack instance to get started')).toBeVisible();
    await expect(page.getByTestId('settings-damage')).toHaveCount(0);
  });
});

test.describe('workspace layout cache', () => {
  const BROKEN = '{"version":1,"workspaces":[{"id":"mine"';
  const layout = (id: string, name: string) => ({
    version: 1,
    workspaces: [{ id, name, order: 0, folders: [{ id: 'folder-unassigned', name: 'Unassigned', order: 0, parentId: null, projectIds: [] }] }],
    activeWorkspaceId: id,
  });
  const article = (page: Page) => page.evaluate(async () =>
    (await window.vermilian.debugGetMigrationSources!()).find((s) => s.id === 'e2e-article')?.content ?? '');

  test('damaged with no shared layout: an error, and no default is made or shared', async () => {
    const page = await start({ 'workspace-config.json': BROKEN });
    await expect(page.getByTestId('layout-unreadable')).toContainText('cannot be read');
    await expect(page.getByTestId('layout-unreadable')).not.toContainText('remote method');
    await picture(page, '5-layout-unreadable');
    // A save sent anyway is refused.
    const saved = await page.evaluate((l) => window.vermilian.saveWorkspaceConfig(l as never, null as never), layout('other', 'Other'));
    expect(saved.ok).toBe(false);
    // Longer than the shared article's 1.5 s save delay.
    await page.waitForTimeout(3000);
    const shared = await article(page);
    expect(shared).not.toContain('workspace-default');
    expect(shared).not.toContain('"other"');
    expect(text('workspace-config.json')).toBe(BROKEN);

    fs.writeFileSync(at('workspace-config.json'), JSON.stringify(layout('mine', 'My own')));
    await page.getByTestId('layout-unreadable-retry').click();
    await expect(page.getByTestId('layout-unreadable')).toHaveCount(0);
    await expect(page.getByText('My own').first()).toBeVisible();
  });

  test('damaged with a shared layout: the shared one is used and the damaged file kept', async () => {
    const shared = JSON.stringify({ ...layout('ws-shared', 'Shared one'), boards: {}, dismissals: {} });
    const page = await start({ 'workspace-config.json': BROKEN }, { VERMILIAN_E2E_ARTICLE_CONTENT: shared });
    await expect(page.getByText('Shared one').first()).toBeVisible();
    await expect.poll(() => kept('workspace-config.json.damaged-').map(text)).toEqual([BROKEN]);
    await expect.poll(() => text('workspace-config.json')).toContain('ws-shared');
    expect(await article(page)).toContain('ws-shared');
  });

  test('offline, a valid cache is still used; a damaged one is an error and is left alone', async () => {
    fs.writeFileSync(at('token'), 'test-token');
    const settings = JSON.stringify({ youtrackUrl: 'http://127.0.0.1:9', youtrackLogin: 'tester', youtrackTokenFile: at('token') });
    const env = { VERMILIAN_E2E: '', HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') };
    const valid = JSON.stringify(layout('mine', 'My own'));
    let page = await start({ 'app-config.json': settings, 'workspace-config.json': valid }, env);
    expect((await page.evaluate(() => window.vermilian.getWorkspaceConfig()))?.workspaces[0].id).toBe('mine');
    await app!.close();
    page = await start({ 'workspace-config.json': BROKEN }, env);
    const error = await page.evaluate(() => window.vermilian.getWorkspaceConfig().then(() => '', (e: Error) => e.message));
    expect(error).toContain('cannot be read');
    expect(text('workspace-config.json')).toBe(BROKEN);
  });
});
