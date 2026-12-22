// An import's project association through the real Markdown import Apply
// (VERM-147), as a coordinated local operation with its recovery after the
// process is killed (VERM-146, VERM-133, ADR-0015 D13).
//
// The packaged e2e build on a machine-local computer: each case matches the
// file's tickets on the fake YouTrack through the real IPC, then calls
// runwayMarkdownApply with the selected projects, exactly as the preview does.
// The group's Runway rows and its projects are one operation. The process is
// killed (SIGKILL, no clean shutdown) at step boundaries, then the next
// start's settlement, the workspace lock and Kevin's Discard are checked
// through the recovery channels. Nothing reaches the tracker.
//
// Synthetic keys, names and hosts only.

import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { destinationRows, planRunwayAppend } from '../src/shared/runwayImportAppend';
import type { RunwayImportApplyArgs, RunwayImportApplyResult, RunwayImportApplyRow } from '../src/shared/runwayImport';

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

// The workspace holds READ (0-e5); SYNC (0-e6) and PLAT (0-e7) are not in it.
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
  await expect.poll(() => page.evaluate(() => window.vermilian.runwayImportAssociationAwaiting()), { timeout: 20_000 }).not.toBeNull();
}

async function projects(page: Page): Promise<string[]> {
  const r = await page.evaluate((id) => window.vermilian.readWorkspaceArticle(id), WS);
  if (!r.ok || r.entry.status !== 'ok') throw new Error(`workspace read failed: ${JSON.stringify(r)}`);
  return r.entry.document.folders.flatMap((f) => f.projectIds).sort();
}

async function runway(page: Page): Promise<string[]> {
  const r = await page.evaluate((id) => window.vermilian.runwayItemsList({ workspaceId: id }), WS);
  if (!r.ok) throw new Error(`runway read failed: ${JSON.stringify(r)}`);
  return r.items.map((i) => `${i.kind}${i.runwayNumber ? ` #${i.runwayNumber}` : ''} ${i.text ?? i.itemId}`);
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

/**
 * The Apply plan the preview sends for `keys` into the workspace, with the
 * projects selected: matched on the workspace's own connection, compared with
 * its Runway as it is now, appending only what is new (VERM-105).
 */
async function plan(page: Page, keys: string[], selected: string[]): Promise<RunwayImportApplyArgs> {
  const m = await page.evaluate(
    ([w, ks]) => window.vermilian.runwayImportMatch({ groups: [{ groupKey: 'g', workspaceId: w, candidates: ks.map((text, i) => ({ text, line: i + 1, role: 'scheduled' as const, reason: null })) }] }),
    [WS, keys] as const,
  );
  if (!m.ok || !m.groups[0].ok) throw new Error(`match failed: ${JSON.stringify(m)}`);
  const g = m.groups[0];
  const rows: RunwayImportApplyRow[] = [];
  const aliases: (string[] | undefined)[] = [];
  for (const c of g.candidates) {
    if (c.status !== 'matched') throw new Error(`unmatched: ${c.text}`);
    rows.push({ kind: 'ticket', issueId: c.ticket.issueId, text: c.text, line: c.line });
    aliases.push(c.ticket.aliases);
  }
  const list = await page.evaluate((id) => window.vermilian.runwayItemsList({ workspaceId: id }), WS);
  if (!list.ok) throw new Error(JSON.stringify(list));
  const dest = destinationRows(list.items);
  const ids = await page.evaluate(([w, is]) => window.vermilian.runwayImportIdentify({ workspaceId: w, itemIds: is }), [WS, list.items.filter((i) => i.kind === 'issue').map((i) => i.itemId)] as const);
  if (!ids.ok) throw new Error(JSON.stringify(ids));
  const append = planRunwayAppend(rows, aliases, dest, Object.fromEntries(ids.items.map((i) => [i.itemId, i]))).append;
  return {
    groups: [{ groupKey: 'g', target: { kind: 'existing', workspaceId: WS }, connectionKey: g.connectionKey as string, rows, destination: { rows: dest, append }, projects: selected }],
  };
}

async function apply(page: Page, args: RunwayImportApplyArgs): Promise<RunwayImportApplyResult> {
  return page.evaluate((a) => window.vermilian.runwayMarkdownApply(a), args);
}

test.describe('Apply with projects: one coordinated operation, and its recovery (VERM-147, VERM-146)', () => {
  // An Apply with projects writes a verified Runway backup and two verified
  // state-database boundary backups (VERM-176, VERM-244); under the isolated
  // display each takes seconds, and most cases start the app twice.
  test.describe.configure({ timeout: 180_000 });
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    try {
      await app?.close();
    } catch {
      // A killed app is already gone.
    }
    app = undefined;
  });

  test('adds the rows and only the projects the workspace lacks, completes, repeats projects-only, and writes nothing to the tracker', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, ENV);
    let page = await ready(app);
    const writes = await trackerWrites(page);

    // READ-12 (READ, already held) and SYNC-3 (SYNC); READ is selected too and is not duplicated.
    const r = await apply(page, await plan(page, ['READ-12', 'SYNC-3'], ['0-e6', '0-e5']));
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true, workspaces: [{ workspaceId: WS, rows: 2, projectsAdded: ['0-e6'] }] });
    if (!r.ok) return;
    expect(r.workspaces[0].operationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await runway(page)).toEqual(['issue #1 yt:READ-12', 'issue #2 yt:SYNC-3']);
    expect(await projects(page)).toEqual(['0-e5', '0-e6']);
    expect(await page.evaluate(() => window.vermilian.runwayImportAssociationAwaiting())).toEqual([]);
    // Unlocked again: an ordinary save goes through.
    expect((await rename(page, 'Renamed Fixture')).ok).toBe(true);

    // Projects-only repeat: PLAT-40 is put on the Runway by hand first; the file adds nothing new
    // to the Runway, but its project is still added. No row moves, no other PLAT ticket appears.
    const added = await page.evaluate((id) => window.vermilian.runwayItemsAddIssue({ workspaceId: id, issueId: 'yt:PLAT-40' }), WS);
    expect(added?.ok, JSON.stringify(added)).toBe(true);
    const before = await runway(page);
    const again = await apply(page, await plan(page, ['READ-12', 'SYNC-3', 'PLAT-40'], ['0-e7']));
    expect(again, JSON.stringify(again)).toMatchObject({ ok: true, workspaces: [{ rows: 0, projectsAdded: ['0-e7'] }] });
    expect(await runway(page)).toEqual(before);
    expect(await projects(page)).toEqual(['0-e5', '0-e6', '0-e7']);

    // Nothing new and every project already there: Nothing new to add.
    const none = await apply(page, await plan(page, ['READ-12'], ['0-e5']));
    expect(none).toMatchObject({ ok: false, code: 'nothing-new' });
    expect(await trackerWrites(page)).toEqual(writes);
    await app.close();

    // The next start: everything is still there.
    app = await launchAppWithUserDataDir(userData, ENV);
    page = await app.firstWindow();
    await expect(page.getByTestId('workspace-switcher')).toContainText('Renamed Fixture', { timeout: 20_000 });
    await journalReady(page);
    expect(await projects(page)).toEqual(['0-e5', '0-e6', '0-e7']);
    expect(await runway(page)).toEqual(before);
  });

  test('a selected project that is not a verified ticket’s project is refused before anything is written', async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), ENV);
    const page = await ready(app);
    const r = await apply(page, await plan(page, ['SYNC-3'], ['0-e7']));
    expect(r).toMatchObject({ ok: false, code: 'review', problems: [{ reason: 'projects-changed' }] });
    expect(await runway(page)).toEqual([]);
    expect(await projects(page)).toEqual(['0-e5']);
  });

  test('killed after the memberships were written: the next start finds the operation confirmed and complete', async () => {
    const userData = freshUserDataDir();
    app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_IMPORT_ASSOC_KILL: 'after-membership' });
    const page = await ready(app);
    const args = await plan(page, ['SYNC-3'], ['0-e6']);
    const gone = exited(app);
    await apply(page, args).catch(() => null);
    await gone;

    app = await launchAppWithUserDataDir(userData, ENV);
    const next = await ready(app);
    expect(await next.evaluate(() => window.vermilian.runwayImportAssociationAwaiting())).toEqual([]);
    expect(await projects(next)).toEqual(['0-e5', '0-e6']);
    expect(await runway(next)).toEqual(['issue #1 yt:SYNC-3']);
    expect((await rename(next, 'After Kill')).ok).toBe(true);
  });

  for (const point of ['after-runway', 'before-membership'] as const) {
    test(`killed ${point}: never shown as complete; the workspace stays locked until Discard, which removes only what the Apply added`, async () => {
      const userData = freshUserDataDir();
      app = await launchAppWithUserDataDir(userData, { ...ENV, VERMILIAN_E2E_IMPORT_ASSOC_KILL: point });
      const page = await ready(app);
      const args = await plan(page, ['SYNC-3'], ['0-e6']);
      const gone = exited(app);
      await apply(page, args).catch(() => null);
      await gone;

      app = await launchAppWithUserDataDir(userData, ENV);
      const next = await ready(app);
      const writes = await trackerWrites(next);
      const awaiting = await next.evaluate(() => window.vermilian.runwayImportAssociationAwaiting());
      expect(awaiting).toEqual([expect.objectContaining({ status: 'applied-unverified', workspaces: [WS], discard: true })]);
      // The old projects; ordinary writes and another Apply refused while it waits.
      expect(await projects(next)).toEqual(['0-e5']);
      expect((await rename(next, 'While Locked')).ok).toBe(false);
      const again = await apply(next, args).catch((e: Error) => ({ ok: false as const, error: e.message }));
      expect(again.ok).toBe(false);

      const d = await next.evaluate((op) => window.vermilian.runwayImportAssociationDecide(op, 'discard'), awaiting![0].operationId);
      expect(d, JSON.stringify(d)).toEqual({ ok: true, status: 'failed' });
      expect(await projects(next)).toEqual(['0-e5']);
      expect(await runway(next)).toEqual([]);
      expect(await next.evaluate(() => window.vermilian.runwayImportAssociationAwaiting())).toEqual([]);
      // A second Discard changes nothing more.
      const twice = await next.evaluate((op) => window.vermilian.runwayImportAssociationDecide(op, 'discard'), awaiting![0].operationId);
      expect(twice.ok).toBe(false);
      expect(await projects(next)).toEqual(['0-e5']);
      expect((await rename(next, 'After Discard')).ok).toBe(true);
      expect(await trackerWrites(next)).toEqual(writes);
    });
  }
});
