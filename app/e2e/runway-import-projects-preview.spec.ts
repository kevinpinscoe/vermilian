// The Markdown import preview's project controls and recovery display
// (VERM-148, VERM-147, VERM-133), in the packaged e2e build.
//
// On a machine-local computer the preview lists each group's verified
// projects with their ticket counts and whether the workspace already has
// them; the option is off for an existing workspace, each project can be
// deselected, the summary counts what will be added, and Apply adds the
// selected projects with the rows as one operation. A new workspace and
// legacy storage show the option disabled with the reason, and the import
// itself is unchanged. An import killed half-way is shown in the preview as
// not complete, blocks another Apply, and is resolved only by Kevin's choice.
//
// Synthetic keys, names and hosts only. Nothing reaches the tracker.

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const WS = 'ws-e2e148a';
const NAME = 'Preview Fixture';
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

function doc(projectIds: string[]): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: WS,
    name: NAME,
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-148', name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
  };
}

// The workspace holds READ (0-e5); SYNC (0-e6) and PLAT (0-e7) are not in it.
const ENV = {
  VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1',
  VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
  VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([{ document: doc(['0-e5']) }]),
};

// No heading: the tickets go to the active workspace.
const FILE = ['- [ ] READ-12 - Cache articles', '- [ ] SYNC-3 - Merge library', '- [ ] PLAT-40 - Platform work', ''].join('\n');

test.describe.configure({ timeout: 180_000 });

let app: ElectronApplication | undefined;
test.afterEach(async () => {
  await app?.close().catch(() => undefined);
  app = undefined;
});

function exited(a: ElectronApplication): Promise<number | null> {
  const proc = a.process();
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) resolve(proc.exitCode);
    else proc.once('exit', (code) => resolve(code));
  });
}

async function stubOpenDialog(a: ElectronApplication, filePath: string): Promise<void> {
  await a.evaluate(({ dialog }, target) => {
    const stub = async () => ({ canceled: false, filePaths: [target] });
    (dialog as unknown as { showOpenDialog: typeof stub }).showOpenDialog = stub;
  }, filePath);
}

function scratchFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm148-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, content);
  return p;
}

async function ready(a: ElectronApplication, name = NAME): Promise<Page> {
  const page = await a.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
  await expect(tid(page, 'workspace-switcher')).toContainText(name, { timeout: 20_000 });
  return page;
}

async function journalReady(page: Page) {
  await expect.poll(() => page.evaluate(() => window.vermilian.runwayImportAssociationAwaiting()), { timeout: 20_000 }).not.toBeNull();
}

async function openImport(a: ElectronApplication, page: Page, content: string) {
  await stubOpenDialog(a, scratchFile('import.md', content));
  await tid(page, 'nav-runway').click();
  await tid(page, 'runway-import-markdown').click();
  await expect(tid(page, 'runway-markdown-import')).toBeVisible();
}

async function projects(page: Page): Promise<string[]> {
  const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), WS);
  if (!r.ok || r.entry.status !== 'ok') throw new Error(`workspace read failed: ${JSON.stringify(r)}`);
  return r.entry.document.folders.flatMap((f) => f.projectIds).sort();
}

async function runway(page: Page): Promise<string[]> {
  const r = await page.evaluate((id) => window.vermilian.runwayItemsList({ workspaceId: id }), WS);
  if (!r.ok) throw new Error(`runway read failed: ${JSON.stringify(r)}`);
  return r.items.map((i) => i.itemId);
}

const project = (page: Page, key: string) => page.locator(`[data-testid="import-project"][data-project="${key}"]`);

test.describe('Markdown import preview: Add referenced projects to workspace (VERM-148)', () => {
  test('existing workspace: off by default; turned on, the missing projects are selected, each can be deselected, the summary counts them, and Apply adds only those', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await ready(app);
    await journalReady(page);
    await openImport(app, page, FILE);

    const panel = tid(page, 'import-projects');
    await expect(panel).toHaveAttribute('data-available', 'true');
    await expect(panel).toHaveAttribute('data-on', 'false');
    await expect(page.locator('[data-testid="import-project"]')).toHaveCount(3);
    await expect(project(page, 'READ')).toHaveAttribute('data-in-workspace', 'true');
    await expect(project(page, 'READ')).toContainText('already in this workspace');
    await expect(project(page, 'SYNC')).toContainText('1 ticket');
    for (const k of ['READ', 'SYNC', 'PLAT']) await expect(project(page, k).getByTestId('import-project-select')).toBeDisabled();
    await expect(tid(page, 'import-projects-summary')).toHaveCount(0);

    await tid(page, 'import-projects-toggle').check();
    await expect(project(page, 'SYNC')).toHaveAttribute('data-selected', 'true');
    await expect(project(page, 'PLAT')).toHaveAttribute('data-selected', 'true');
    await expect(project(page, 'READ').getByTestId('import-project-select')).toBeDisabled();
    await expect(tid(page, 'import-projects-summary')).toHaveText('2 projects to add');

    await project(page, 'PLAT').getByTestId('import-project-select').uncheck();
    await expect(project(page, 'PLAT')).toHaveAttribute('data-selected', 'false');
    await expect(tid(page, 'import-projects-summary')).toHaveText('1 project to add');

    await expect(tid(page, 'import-apply')).toBeEnabled();
    await tid(page, 'import-apply').click();
    await expect(tid(page, 'runway-markdown-import')).toHaveCount(0, { timeout: 120_000 });
    expect(await projects(page)).toEqual(['0-e5', '0-e6']);
    expect(await runway(page)).toEqual(['yt:READ-12', 'yt:SYNC-3', 'yt:PLAT-40']);
  });

  test('a new workspace: the option is refused with its reason; under legacy storage it is disabled with its reason and the import still applies', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    let page = await ready(app);
    await journalReady(page);
    await openImport(app, page, '## Brand New Group\n\n- [ ] SYNC-3 - Merge library\n');
    await expect(tid(page, 'import-projects')).toHaveAttribute('data-available', 'false');
    await expect(tid(page, 'import-projects-unavailable')).toContainText('only to an existing workspace');
    await expect(tid(page, 'import-projects-toggle')).toBeDisabled();
    await tid(page, 'import-cancel').click();
    await app.close();

    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1' });
    page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    await openImport(app, page, '- [ ] SYNC-3 - Merge library\n');
    await expect(tid(page, 'import-projects')).toHaveAttribute('data-available', 'false');
    await expect(tid(page, 'import-projects-unavailable')).toContainText('only where workspaces are stored on this computer');
    await expect(tid(page, 'import-projects-toggle')).toBeDisabled();
    await expect(tid(page, 'import-projects-summary')).toHaveCount(0);
    await expect(tid(page, 'import-apply')).toBeEnabled();
    await tid(page, 'import-apply').click();
    await expect(tid(page, 'runway-markdown-import')).toHaveCount(0, { timeout: 60_000 });
  });

  test('killed half-way: the preview shows the import as not complete, blocks another Apply, and Discard removes only what it added', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_IMPORT_ASSOC_KILL: 'after-runway' });
    let page = await ready(app);
    await journalReady(page);
    await openImport(app, page, '- [ ] SYNC-3 - Merge library\n');
    await tid(page, 'import-projects-toggle').check();
    await expect(tid(page, 'import-projects-summary')).toHaveText('1 project to add');
    const gone = exited(app);
    await tid(page, 'import-apply').click();
    await gone;

    app = await launchAppWithUserDataDir(userData, ENV);
    page = await ready(app);
    await journalReady(page);
    await openImport(app, page, '- [ ] SYNC-3 - Merge library\n');
    const item = tid(page, 'import-recovery-item');
    await expect(item).toHaveCount(1, { timeout: 20_000 });
    await expect(item).toHaveAttribute('data-status', 'applied-unverified');
    await expect(item).toContainText('It is not complete');
    await expect(item).toContainText(NAME);
    await expect(tid(page, 'import-recovery-blocks')).toBeVisible();
    await expect(tid(page, 'import-apply')).toBeDisabled();
    expect(await projects(page)).toEqual(['0-e5']);

    await tid(page, 'import-recovery-discard').click();
    await expect(tid(page, 'import-recovery-message')).toContainText('Discard: the operation is now failed');
    await expect(tid(page, 'import-recovery-item')).toHaveCount(0);
    await expect(tid(page, 'import-recovery-blocks')).toHaveCount(0);
    expect(await projects(page)).toEqual(['0-e5']);
    expect(await runway(page)).toEqual([]);
  });
});
