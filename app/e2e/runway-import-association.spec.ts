// An import's project association as a coordinated local operation, and its
// recovery after the process is killed (VERM-146, VERM-133, ADR-0015 D13).
//
// The packaged e2e build on a machine-local computer: the association runs
// through the e2e-only hook (VERM-147 wires it into Apply), inside the
// application write gate, over the real state database. The process is
// killed (SIGKILL, no clean shutdown) at each step boundary, then the next
// start's settlement, the workspace lock and Kevin's Discard are checked.
// Nothing reaches the tracker.

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const WS = 'ws-e2e146a';
const NAME = 'Association Fixture';

function doc(projectIds: string[]): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: WS,
    name: NAME,
    order: 0,
    backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: 'folder-146', name: 'Projects', order: 0, parentId: null, projectIds }],
    boards: {},
    dismissals: {},
  };
}

const ENV = {
  VERMILIAN_E2E_YT_RUNWAY_FIXTURES: '1',
  VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
  VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([{ document: doc(['0-e5']) }]),
};

function exited(app: ElectronApplication): Promise<number | null> {
  const proc = app.process();
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) resolve(proc.exitCode);
    else proc.once('exit', (code) => resolve(code));
  });
}

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 20_000 });
  await expect(page.getByTestId('workspace-switcher')).toContainText(NAME, { timeout: 20_000 });
  await journalReady(page);
  return page;
}

/** The journal opens after the window is up (start-up maintenance). */
async function journalReady(page: Page) {
  await expect.poll(() => page.evaluate(() => window.vermilian.debugImportAssociationAwaiting!()), { timeout: 20_000 }).not.toBeNull();
}

async function projects(page: Page): Promise<string[]> {
  const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), WS);
  if (!r.ok || r.entry.status !== 'ok') throw new Error(`workspace read failed: ${JSON.stringify(r)}`);
  return r.entry.document.folders.flatMap((f) => f.projectIds).sort();
}

async function trackerWrites(page: Page): Promise<{ articles: string[]; issues: number }> {
  const reads = await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!());
  const issues = await page.evaluate(() => window.vermilian.debugGetIssueWrites!());
  return { articles: reads.filter((r) => r.startsWith('write')), issues };
}

/** A rename of the workspace through the ordinary save path. */
async function rename(page: Page, name: string) {
  const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), WS);
  if (!r.ok || r.entry.status !== 'ok') throw new Error(`workspace read failed: ${JSON.stringify(r)}`);
  const base = r.entry.document;
  return page.evaluate(([b, n]) => window.vermilian.updateWorkspaceArticle(b, { ...b, name: n }), [base, name] as const);
}

test.describe("An import's project association and its recovery (VERM-146)", () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    try {
      await app?.close();
    } catch {
      // A killed app is already gone.
    }
    app = undefined;
  });

  test('adds only the projects the workspace lacks, completes, and writes nothing to the tracker', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    const writes = await trackerWrites(page);
    const r = await page.evaluate((id) => window.vermilian.debugImportAssociation!(id, ['0-e6', '0-e5', '0-e7', '0-e6']), WS);
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, added: ['0-e6', '0-e7'], alreadyMember: ['0-e5'] });
    expect(r.operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await projects(page)).toEqual(['0-e5', '0-e6', '0-e7']);
    expect(await page.evaluate(() => window.vermilian.debugImportAssociationAwaiting!())).toEqual([]);
    // Unlocked again: an ordinary save goes through.
    expect((await rename(page, 'Renamed Fixture')).ok).toBe(true);
    // A repeat adds nothing and records no operation.
    const again = await page.evaluate((id) => window.vermilian.debugImportAssociation!(id, ['0-e6']), WS);
    expect(again).toMatchObject({ ok: true, operationId: null, added: [], alreadyMember: ['0-e6'] });
    expect(await trackerWrites(page)).toEqual(writes);
    await app.close();

    // The next start: the memberships are still there.
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await app.firstWindow();
    await expect(page.getByTestId('workspace-switcher')).toContainText('Renamed Fixture', { timeout: 20_000 });
    await journalReady(page);
    expect(await projects(page)).toEqual(['0-e5', '0-e6', '0-e7']);
  });

  test('killed after the memberships were written: the next start finds them confirmed and complete', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_IMPORT_ASSOC_KILL: 'after-membership' });
    const page = await ready(app);
    const gone = exited(app);
    await page.evaluate((id) => window.vermilian.debugImportAssociation!(id, ['0-e6']), WS).catch(() => null);
    await gone;

    app = await launchAppWithUserDataDir(userData, ENV);
    const next = await ready(app);
    expect(await next.evaluate(() => window.vermilian.debugImportAssociationAwaiting!())).toEqual([]);
    expect(await projects(next)).toEqual(['0-e5', '0-e6']);
    expect((await rename(next, 'After Kill')).ok).toBe(true);
  });

  test('killed before the memberships were written: the workspace stays locked until Discard, which removes nothing it did not add', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_IMPORT_ASSOC_KILL: 'before-membership' });
    const page = await ready(app);
    const gone = exited(app);
    await page.evaluate((id) => window.vermilian.debugImportAssociation!(id, ['0-e6']), WS).catch(() => null);
    await gone;

    app = await launchAppWithUserDataDir(userData, ENV);
    const next = await ready(app);
    const writes = await trackerWrites(next);
    const awaiting = await next.evaluate(() => window.vermilian.debugImportAssociationAwaiting!());
    expect(awaiting).toEqual([expect.objectContaining({ status: 'applied-unverified', workspaces: [WS], discard: true })]);
    // Never shown as complete: the old projects, and ordinary writes refused while it waits.
    expect(await projects(next)).toEqual(['0-e5']);
    expect((await rename(next, 'While Locked')).ok).toBe(false);
    const again = await next.evaluate((id) => window.vermilian.debugImportAssociation!(id, ['0-e7']), WS);
    expect(again.ok).toBe(false);

    const d = await next.evaluate((op) => window.vermilian.debugImportAssociationDecide!(op, 'discard'), awaiting![0].operationId);
    expect(d, JSON.stringify(d)).toEqual({ ok: true, status: 'failed' });
    expect(await projects(next)).toEqual(['0-e5']);
    expect(await next.evaluate(() => window.vermilian.debugImportAssociationAwaiting!())).toEqual([]);
    expect((await rename(next, 'After Discard')).ok).toBe(true);
    expect(await trackerWrites(next)).toEqual(writes);
  });
});
