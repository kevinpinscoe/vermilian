/**
 * Export Markdown… (VERM-279, engine VERM-278), in the packaged app on an
 * isolated display: the action sits beside Import from Markdown…; with the
 * Affected host filter hiding tickets it still exports the whole Runway in
 * Runway order, sections and notes at every depth included; the success
 * message gives the path, the counts and the omitted field kinds; the Save
 * As asks before replacing a file; and the file imported into a second
 * workspace reproduces the Runway. With every ticket read failing, export
 * still succeeds from local data and makes no tracker read. Cancel writes
 * nothing and reports nothing; a write into a read-only folder leaves the
 * existing file intact and says why.
 *
 * The native dialogs are replaced in the main process; no real dialog
 * appears. Under per-workspace storage (VERM-279) export also works with the
 * configuration articles unreadable, after a good reading and from a cold
 * start; and adding `.md` to the typed name asks before replacing that file.
 * Save As opens in ~/tmp when that is a folder, else in Documents (VERM-291).
 *
 * Synthetic keys, names and host names only.
 */

import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { PROJECT_FIELD_ENV } from './helpers/projectFieldEnv';
import { waitForWorkspaceReady } from './helpers/workspaceReady';
import { WORKSPACE_SCHEMA_VERSION } from '../src/shared/workspaceSchema';

const ENV = { VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1', ...PROJECT_FIELD_ENV };
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const option = (page: Page, name: string) => page.locator(`[data-testid="runway-host-filter-option"][data-name="${name}"]`);

type Step = { issue: string } | { section: string; depth?: number } | { note: string; depth?: number };

async function seed(page: Page, workspaceId: string, steps: Step[]): Promise<void> {
  for (const step of steps) {
    const r = await page.evaluate(
      ([ws, s]) =>
        'issue' in s
          ? window.vermilian.runwayItemsAddIssue({ workspaceId: ws, issueId: s.issue })
          : 'section' in s
            ? window.vermilian.runwayItemsAddSection({ workspaceId: ws, text: s.section, depth: s.depth })
            : window.vermilian.runwayItemsAddNote({ workspaceId: ws, text: s.note, depth: s.depth }),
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

/** Kind, depth, text and ticket identity, in Runway order. */
const semantic = (items: Awaited<ReturnType<typeof stored>>) => items.map((i) => (i.kind === 'issue' ? `${i.itemId}@${i.depth}` : `${i.kind}@${i.depth} ${i.text}`));

async function patch(page: Page, issueId: string, field: string, value: string | null) {
  const r = await page.evaluate((a) => window.vermilian.patchIssue(a), { issueId, field, value });
  expect(r.ok).toBe(true);
}

/** Replaces Save As in the main process: answers `answer` (null cancels) and records the options it was shown. */
async function stubSave(app: ElectronApplication, answer: string | null): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    const g = globalThis as unknown as { __saveOptions: unknown[] };
    g.__saveOptions = [];
    const stub = async (...args: unknown[]) => {
      g.__saveOptions.push(args[args.length - 1]);
      return target === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: target };
    };
    (dialog as unknown as { showSaveDialog: typeof stub }).showSaveDialog = stub;
  }, answer);
}
const saveOptions = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __saveOptions: Array<{ defaultPath?: string; properties?: string[] }> }).__saveOptions);

async function stubOpen(app: ElectronApplication, file: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    const stub = async () => ({ canceled: false, filePaths: [target] });
    (dialog as unknown as { showOpenDialog: typeof stub }).showOpenDialog = stub;
  }, file);
}

async function openRunway(page: Page) {
  await tid(page, 'nav-runway').click();
  await expect(tid(page, 'runway-view')).toBeVisible();
}

async function newWorkspace(page: Page, name: string) {
  await tid(page, 'workspace-switcher').click();
  await tid(page, 'new-workspace-btn').click();
  await tid(page, 'new-workspace-input').fill(name);
  await tid(page, 'new-workspace-backend-youtrack').click();
  await tid(page, 'new-workspace-submit').click();
  await expect(tid(page, 'workspace-switcher')).toContainText(name);
  await expect(tid(page, 'workspace-rail')).toHaveAttribute('data-workspace-ready', 'true');
}

const scratchDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'verm279-'));

const RUNWAY: Step[] = [
  { note: 'Plan for the week.' },
  { section: 'This week' },
  { issue: 'yt:TEST-1' },
  { note: 'TEST-9 is not scheduled here', depth: 1 },
  { issue: 'yt:TEST-2' },
  { issue: 'yt:TEST-3' },
  { section: 'Deeper', depth: 1 },
  { section: 'Deepest', depth: 4 },
  { note: '# not a heading', depth: 3 },
  { section: 'Later' },
  { issue: 'yt:TEST-4' },
];

test.describe('Export Markdown… (VERM-279)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('beside Import; the whole Runway with a filter active; path, counts and omissions; re-import reproduces it', async () => {
    test.setTimeout(90_000);
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await patch(page, 'TEST-1', 'affectedHost', 'host-a');
    await patch(page, 'TEST-2', 'affectedHost', 'host-b');
    await patch(page, 'TEST-3', 'affectedHost', 'host-b');
    await patch(page, 'TEST-4', 'affectedHost', 'host-a');
    await seed(page, first, RUNWAY);
    const source = await stored(page, first);
    await openRunway(page);

    // The action sits in the header, right after Import from Markdown….
    const actions = await tid(page, 'runway-view')
      .locator('[data-testid="runway-import-markdown"], [data-testid="runway-export-markdown"]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')));
    expect(actions).toEqual(['runway-import-markdown', 'runway-export-markdown']);

    // Show host-a only: TEST-2 and TEST-3 are hidden.
    await tid(page, 'runway-host-filter-button').click();
    await option(page, 'host-a').check();
    await page.keyboard.press('Escape');
    await expect(tid(page, 'runway-host-filter-count')).toHaveText('Showing 2 of 4 tickets');

    const dir = scratchDir();
    const file = path.join(dir, 'exported.md');
    await stubSave(app, file);
    await tid(page, 'runway-export-markdown').click();
    const success = tid(page, 'runway-export-success');
    await expect(success).toContainText(`4 tickets, 4 sections and 3 notes written to ${file}`);
    await expect(tid(page, 'runway-export-details')).toContainText('tracker priority, tracker dependencies and blockers and workspace project associations');

    // Save As suggested <workspace>-runway-<local time>.md and confirms a replacement.
    const [options] = await saveOptions(app);
    expect(path.basename(options.defaultPath ?? '')).toMatch(/^Workspace-runway-\d{8}-\d{6}\.md$/);
    expect(options.properties).toContain('showOverwriteConfirmation');

    // Every ticket, hidden ones included, in Runway order.
    const text = fs.readFileSync(file, 'utf8');
    const order = ['TEST-1', 'TEST-2', 'TEST-3', 'TEST-4'].map((k) => text.indexOf(`/issue/${k}`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toMatch(/^## Workspace\n/);
    expect(text).toContain('\n####### Deepest\n');
    expect(await stored(page, first)).toEqual(source);

    // Import the file into a second, empty workspace: the same Runway.
    await newWorkspace(page, 'Second');
    const second = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    expect(second).not.toBe(first);
    await openRunway(page);
    await stubOpen(app, file);
    await tid(page, 'runway-import-markdown').click();
    const dialog = tid(page, 'runway-markdown-import');
    const group = dialog.locator('[data-testid="import-group"]').first();
    await group.locator('[data-testid="import-workspace"]').selectOption(second);
    await expect(tid(page, 'import-apply')).toBeEnabled({ timeout: 15_000 });
    await tid(page, 'import-apply').click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });
    expect(semantic(await stored(page, second))).toEqual(semantic(source));
    expect(await stored(page, first)).toEqual(source);
  });

  test('offline: every ticket read failing, export succeeds from local data with no tracker read; cancel; a read-only folder', async () => {
    test.setTimeout(90_000);
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, RUNWAY);
    await page.evaluate(() => window.vermilian.debugSetTicketFaults!({ 'TEST-1': 'network', 'TEST-2': 'network', 'TEST-3': 'network', 'TEST-4': 'network', 'projects:list': 'network' }));
    await openRunway(page);
    const dir = scratchDir();

    // The tracker refuses every read; the export reads none.
    const readsBefore = (await page.evaluate(() => window.vermilian.debugGetTicketReads!())).length;
    const file = path.join(dir, 'offline.md');
    await stubSave(app, file);
    await tid(page, 'runway-export-markdown').click();
    await expect(tid(page, 'runway-export-success')).toContainText('4 tickets, 4 sections and 3 notes');
    expect((await page.evaluate(() => window.vermilian.debugGetTicketReads!())).length).toBe(readsBefore);
    expect(fs.readFileSync(file, 'utf8')).toContain('- [ ] http://e2e.local/issue/TEST-4');

    // Cancel: nothing written, nothing reported.
    await tid(page, 'runway-export-result').getByRole('button').first().click();
    await expect(tid(page, 'runway-export-result')).toHaveCount(0);
    await stubSave(app, null);
    await tid(page, 'runway-export-markdown').click();
    await expect(tid(page, 'runway-export-markdown')).toBeEnabled();
    await expect(tid(page, 'runway-export-result')).toHaveCount(0);
    expect(fs.readdirSync(dir)).toEqual(['offline.md']);

    // A read-only folder: the existing file is intact, and the reason is shown.
    const ro = path.join(dir, 'read-only');
    fs.mkdirSync(ro);
    const existing = path.join(ro, 'existing.md');
    fs.writeFileSync(existing, 'keep me');
    fs.chmodSync(ro, 0o500);
    try {
      await stubSave(app, existing);
      await tid(page, 'runway-export-markdown').click();
      await expect(tid(page, 'runway-export-error')).toContainText('existing.md was not written: permission denied');
      expect(fs.readFileSync(existing, 'utf8')).toBe('keep me');
      expect(fs.readdirSync(ro)).toEqual(['existing.md']);
    } finally {
      fs.chmodSync(ro, 0o700);
    }
  });

  test('per-workspace storage with the configuration articles unreadable: after a good reading, then from a cold start', async () => {
    test.setTimeout(120_000);
    const doc = {
      schema: WORKSPACE_SCHEMA_VERSION,
      workspaceId: 'ws-e2eexport279',
      name: 'Exported',
      order: 0,
      backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
      ai: { credentialRef: null },
      folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
      boards: {},
      dismissals: {},
    };
    const env = {
      ...ENV,
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
      VERMILIAN_E2E_WS_ARTICLES: JSON.stringify([{ summary: `_vermilian-ws-${doc.workspaceId}`, content: JSON.stringify(doc) }]),
    };
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, env);
    let page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const active = await page.evaluate(() => window.vermilian.getActiveWorkspace());
    expect(active.storage).toBe('per-workspace');
    await page.evaluate((id) => window.vermilian.setActiveWorkspace(id), active.workspaceId);
    await seed(page, active.workspaceId, [...RUNWAY, { note: '\ttabbed' }]);
    await openRunway(page);
    const dir = scratchDir();

    // The articles stop answering; the view stays open.
    await page.evaluate(() => window.vermilian.debugSetTicketFaults!({ 'articles:list': 'network' }));
    const warm = path.join(dir, 'warm.md');
    await stubSave(app, warm);
    await tid(page, 'runway-export-markdown').click();
    await expect(tid(page, 'runway-export-success')).toContainText('4 tickets, 4 sections and 4 notes');
    await expect(tid(page, 'runway-export-details')).toContainText('as they were read earlier in this session');
    const warmText = fs.readFileSync(warm, 'utf8');
    expect(warmText.startsWith(`## ${active.workspaceName}\n`)).toBe(true);
    expect(warmText).toContain('/issue/TEST-4');
    expect(warmText).toContain('\n\ttabbed\n');

    // A new start with the articles never readable: no workspace is listed, and its Runway still exports.
    await app.close();
    app = await launchAppWithUserDataDir(userData, { ...env, VERMILIAN_E2E_TICKET_FAULTS: JSON.stringify({ 'articles:list': 'network' }) });
    page = await app.firstWindow();
    await openRunway(page);
    expect((await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId).toBe('');
    const cold = path.join(dir, 'cold.md');
    await stubSave(app, cold);
    await tid(page, 'runway-export-markdown').click();
    await expect(tid(page, 'runway-export-success')).toContainText('4 tickets, 4 sections and 4 notes');
    await expect(tid(page, 'runway-export-details')).toContainText('Tickets are written as keys without links');
    const coldText = fs.readFileSync(cold, 'utf8');
    expect(coldText).toContain('\n- [ ] TEST-4\n');
    expect(coldText).not.toContain('://');
  });

  test('.md added to the typed name asks before replacing the file of that name', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [{ issue: 'yt:TEST-1' }]);
    await openRunway(page);
    const dir = scratchDir();
    const existing = path.join(dir, 'plan.md');
    fs.writeFileSync(existing, 'keep me');
    await stubSave(app, path.join(dir, 'plan'));
    const answer = (response: number) =>
      app!.evaluate(({ dialog }, r) => {
        const g = globalThis as unknown as { __asked: string[] };
        g.__asked ??= [];
        const stub = async (...args: unknown[]) => {
          g.__asked.push((args[args.length - 1] as { message: string }).message);
          return { response: r, checkboxChecked: false };
        };
        (dialog as unknown as { showMessageBox: typeof stub }).showMessageBox = stub;
      }, response);

    await answer(0);
    await tid(page, 'runway-export-markdown').click();
    await expect.poll(() => app!.evaluate(() => (globalThis as unknown as { __asked: string[] }).__asked)).toEqual(['“plan.md” already exists. Replace it?']);
    await expect(tid(page, 'runway-export-markdown')).toBeEnabled();
    await expect(tid(page, 'runway-export-result')).toHaveCount(0);
    expect(fs.readFileSync(existing, 'utf8')).toBe('keep me');

    await answer(1);
    await tid(page, 'runway-export-markdown').click();
    await expect(tid(page, 'runway-export-success')).toContainText(existing);
    expect(fs.readFileSync(existing, 'utf8')).toContain('/issue/TEST-1');
    expect(fs.readdirSync(dir)).toEqual(['plan.md']);
  });

  test('Save As opens in ~/tmp when it is a folder, else in Documents; ~/tmp is never created (VERM-291)', async () => {
    // A synthetic home directory: the profile's own, so nothing of the user's is read or made.
    const home = freshUserDataDir();
    app = await launchAppWithUserDataDir(home, { ...ENV, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') });
    const page = await app.firstWindow();
    await waitForWorkspaceReady(page);
    const first = (await page.evaluate(() => window.vermilian.getActiveWorkspace())).workspaceId;
    await seed(page, first, [{ issue: 'yt:TEST-1' }]);
    await openRunway(page);
    const paths = await app.evaluate(({ app: a }) => ({ home: a.getPath('home'), documents: a.getPath('documents') }));
    expect(paths.home).toBe(home);
    const tmp = path.join(home, 'tmp');
    expect(paths.documents).not.toBe(tmp);

    /** Opens Save As, cancels it, and returns the defaultPath it was shown. */
    const shownPath = async () => {
      await stubSave(app!, null);
      await tid(page, 'runway-export-markdown').click();
      await expect.poll(async () => (await saveOptions(app!)).length).toBe(1);
      await expect(tid(page, 'runway-export-markdown')).toBeEnabled();
      await expect(tid(page, 'runway-export-result')).toHaveCount(0);
      return (await saveOptions(app!))[0].defaultPath ?? '';
    };

    // No ~/tmp: Documents, as before, and ~/tmp is not created.
    const absent = await shownPath();
    expect(path.dirname(absent)).toBe(paths.documents);
    expect(path.basename(absent)).toMatch(/^Workspace-runway-\d{8}-\d{6}\.md$/);
    expect(fs.existsSync(tmp)).toBe(false);

    // ~/tmp is a file: Documents.
    fs.writeFileSync(tmp, 'not a folder');
    expect(path.dirname(await shownPath())).toBe(paths.documents);
    fs.rmSync(tmp);

    // ~/tmp is a folder: there, with the same suggested name.
    fs.mkdirSync(tmp);
    const present = await shownPath();
    expect(path.dirname(present)).toBe(tmp);
    expect(path.basename(present)).toMatch(/^Workspace-runway-\d{8}-\d{6}\.md$/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
