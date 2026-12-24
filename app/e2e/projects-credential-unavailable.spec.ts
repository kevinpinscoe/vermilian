/**
 * A workspace whose YouTrack credential does not resolve is told so; it never
 * looks like a workspace with no projects (VERM-233).
 *
 * Under per-workspace storage, getProjects used to answer [] when the active
 * workspace's credential reference did not resolve here, so the rail, the Add
 * projects picker and the Priority Desk showed an empty workspace with no
 * reason. The read now fails with a typed credential failure that names the
 * reference (never a value, command or path), and the views show that reason
 * and offer to fix the reference. A Jira workspace has no YouTrack projects,
 * which is a genuine empty answer, not a failure.
 *
 * Review corrections (VERM-233, PR 338): every class of project-list failure
 * is typed and named (missing or unbound reference, failed configured source,
 * 401, 403, no answer, 5xx) and kept apart from a YouTrack that genuinely has
 * no projects; both Priority Desk modes, Settings and the picker say why and
 * recover; a replacement token is stored against the intended reference and
 * used without a restart, and never outranks a configured source; a missing
 * reference can be bound in the workspace editor; and membership is never
 * saved while the project list is unknown, by Save or by Save and quit.
 *
 * Final corrections (VERM-233, PR 338): (A) a reference bound on this computer
 * to another YouTrack, to Jira or to Anthropic is refused by the main process,
 * when it is saved and before any connection, so the credential is never read
 * or sent; sharing a reference on the same tracker and a new binding are
 * allowed. (B) The reference editor works under machine-local storage, through
 * the state database only. (C) The reconnect advice follows the resolver's
 * selected source: a reference read from OpenBao is repaired there, and no
 * token is offered that resolution would not use. (D) A read of the list in
 * flight over a cached one makes it unknown: Save and Save and quit are
 * refused during it, then the staged tick saves.
 *
 * Fake YouTrack and fictional references only; nothing leaves the machine.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { holdIpc, releaseIpc } from './helpers/ipcHold';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';

const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);
const BROKEN_FILE = '/nonexistent/vermilian-e2e/pc.token';

const yt = (workspaceId: string, name: string, order: number, credentialRef: string): WorkspaceDocument => ({
  schema: WORKSPACE_SCHEMA_VERSION,
  workspaceId,
  name,
  order,
  backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef },
  ai: { credentialRef: 'anthropic-e2e' },
  masterPlan: { articleId: null },
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-e1'] }],
  boards: {},
  dismissals: {},
});

const SEEDS: WorkspaceDocument[] = [
  yt('ws-e2epc1', 'Resolving PC', 0, 'youtrack-pc-good'),
  // No source on this machine at all (the e2e stand-in never covers e2e-missing*).
  yt('ws-e2epc2', 'Unbound PC', 1, 'e2e-missing-pc'),
  // A configured source that fails.
  yt('ws-e2epc3', 'Broken PC', 2, 'youtrack-pc-broken'),
  // No reference chosen at all: bound in the workspace editor.
  { ...yt('ws-e2epc5', 'Unchosen PC', 4, 'unused'), backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: null } },
  {
    ...yt('ws-e2epc4', 'Jira PC', 3, 'jira-pc'),
    folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
    backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-pc' },
  },
];

let app: ElectronApplication;
let page: Page;
let userDataDir: string;

// A fictional replacement token (fakeTicketFaults.ts E2E_REPLACEMENT_TOKEN): the
// fake YouTrack labels a read made with it, never recording the value.
const REPLACEMENT = 'e2e-replacement-token-fictional';

async function start(env: Record<string, string> = {}, preseed?: (dir: string) => void) {
  userDataDir = freshUserDataDir();
  preseed?.(userDataDir);
  app = await launchAppWithUserDataDir(userDataDir, { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace', ...env });
  page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  for (const d of SEEDS) {
    const r = await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d);
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
  await page.evaluate((f) => window.vermilian.setCredentialRefSources('youtrack-pc-broken', { command: '', file: f }), BROKEN_FILE);
}

const setFaults = (map: Record<string, number | string> | null) => page.evaluate((m) => window.vermilian.debugSetTicketFaults?.(m), map);

/** The typed failure a getProjects rejection carries, parsed out of its message. */
async function projectsFailure(): Promise<Record<string, unknown> | 'listed'> {
  const r = await projectsAnswer();
  if (r.ok) return 'listed';
  const m = /⟦vermilian-tracker-failure:(.*)⟧/.exec(r.message);
  expect(m, r.message).not.toBeNull();
  return JSON.parse(m![1]) as Record<string, unknown>;
}

async function showWorkspace(workspaceId: string, name: string) {
  await activate(workspaceId);
  await page.reload();
  await expect(tid(page, 'workspace-switcher')).toContainText(name, { timeout: 15_000 });
}

async function activate(workspaceId: string) {
  const r = await page.evaluate((id) => window.vermilian.setActiveWorkspace(id), workspaceId);
  expect(r.ok).toBe(true);
}

/** getProjects as the renderer calls it: the list, or the message it failed with. */
const projectsAnswer = () =>
  page.evaluate(() =>
    window.vermilian.getProjects().then(
      (list) => ({ ok: true as const, count: list.length }),
      (e: unknown) => ({ ok: false as const, message: (e as Error).message }),
    ),
  );

test.describe('per-workspace storage (e2e gate)', () => {
  test.beforeEach(async () => { await start(); });

  test.afterEach(async () => { await app.close(); });

  test('the project list fails with a typed credential failure, never an empty list', async () => {
    await activate('ws-e2epc1');
    expect(await projectsAnswer()).toMatchObject({ ok: true });
    expect((await projectsAnswer() as { count: number }).count).toBeGreaterThan(0);

    for (const [id, ref] of [['ws-e2epc2', 'e2e-missing-pc'], ['ws-e2epc3', 'youtrack-pc-broken']] as const) {
      await activate(id);
      const answer = await projectsAnswer();
      expect(answer.ok, `${id} must not answer a list`).toBe(false);
      const message = (answer as { message: string }).message;
      expect(message).toContain(ref); // names the reference
      expect(message).toMatch(/"cause":"credential"/); // typed, for the renderer
      expect(message).not.toContain(BROKEN_FILE); // never the source's path
    }

    // A Jira workspace genuinely has no YouTrack projects.
    await activate('ws-e2epc4');
    expect(await projectsAnswer()).toEqual({ ok: true, count: 0 });
  });

  test('the banner, the rail, the picker and Settings say why, and offer to fix the reference', async () => {
    await activate('ws-e2epc2');
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toContainText('Unbound PC', { timeout: 15_000 });

    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('e2e-missing-pc');
    // Nothing configured here outranks a stored token: it can be entered now.
    await expect(banner.locator('[data-testid="tracker-reconnect-token"]')).toBeVisible();

    // The rail says why instead of "No projects in this workspace yet."
    await expect(tid(page, 'rail-projects-unavailable')).toContainText('e2e-missing-pc');
    await expect(page.getByText('No projects in this workspace yet.')).toHaveCount(0);

    // The picker says why instead of offering an empty list.
    await tid(page, 'add-projects-btn').click();
    await expect(tid(page, 'add-projects-unavailable')).toContainText('e2e-missing-pc');
    await page.keyboard.press('Escape');

    // Settings shows the same reason, with the same fix.
    await tid(page, 'topbar-settings-btn').click();
    const inSettings = tid(page, 'settings-workspace-youtrack-unavailable');
    await expect(inSettings).toContainText('e2e-missing-pc');
    await expect(inSettings.locator('[data-testid="tracker-reconnect-token"]')).toBeVisible();
  });

  test('a configured source that fails is named as such, and no token entry is offered over it', async () => {
    await activate('ws-e2epc3');
    await page.reload();
    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toContainText('youtrack-pc-broken', { timeout: 15_000 });
    await expect(banner).toContainText(/reads its token from a file on this host/);
    await expect(banner.locator('[data-testid="tracker-reconnect-token"]')).toHaveCount(0);
    await expect(banner).not.toContainText(BROKEN_FILE);
  });

  test('the Priority Desk says why it cannot load, rather than showing an empty workspace', async () => {
    await activate('ws-e2epc2');
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toContainText('Unbound PC', { timeout: 15_000 });
    await tid(page, 'nav-priority-desk').click();
    await tid(page, 'priority-desk-mode-choose-next').click();
    await expect(tid(page, 'priority-desk-candidates-error')).toContainText('e2e-missing-pc');
  });

  test('a Jira workspace shows no YouTrack connection banner', async () => {
    await activate('ws-e2epc4');
    await page.reload();
    await expect(tid(page, 'workspace-switcher')).toContainText('Jira PC', { timeout: 15_000 });
    await expect(tid(page, 'connection-error-banner')).toHaveCount(0);
  });
});

// ── Review corrections (VERM-233, PR 338) ────────────────────────────────────

const HTTP_CASES = [
  { fault: 401, cause: 'unauthorized', kind: 'unauthorized', text: /rejected the token/i },
  { fault: 403, cause: 'forbidden', kind: 'forbidden', text: /not permitted to list/i },
  { fault: 'network', cause: 'network', kind: 'unreachable', text: /could not be reached/i },
  { fault: 503, cause: 'server', kind: 'server', text: /HTTP 503/ },
] as const;

test.describe('every project-list failure is typed and named; a genuine empty list is not a failure', () => {
  test.beforeEach(async () => { await start(); });
  test.afterEach(async () => { await app.close(); });

  test('getProjects: missing and unbound references, a failed source, 401, 403, no answer and 5xx are distinct; zero projects is a list', async () => {
    await activate('ws-e2epc2');
    expect(await projectsFailure()).toMatchObject({ cause: 'credential', credential: { kind: 'missing', credentialRef: 'e2e-missing-pc', workspaceId: 'ws-e2epc2' } });
    await activate('ws-e2epc5');
    expect(await projectsFailure()).toMatchObject({ cause: 'credential', credential: { kind: 'missing', credentialRef: null, workspaceId: 'ws-e2epc5' } });
    await activate('ws-e2epc3');
    const source = await projectsFailure();
    expect(source).toMatchObject({ cause: 'credential', credential: { kind: 'source-failed', credentialRef: 'youtrack-pc-broken' } });
    expect(JSON.stringify(source)).not.toContain(BROKEN_FILE);

    await activate('ws-e2epc1');
    for (const c of HTTP_CASES) {
      await setFaults({ 'projects:list': c.fault });
      expect(await projectsFailure(), String(c.fault)).toMatchObject({ scope: 'connection', cause: c.cause });
    }
    // A healthy connection with no projects: an empty list, not a failure.
    await setFaults({ 'projects:list': 'empty' });
    expect(await projectsAnswer()).toEqual({ ok: true, count: 0 });

    // A Jira workspace never reads the YouTrack list, whatever it would answer.
    await setFaults({ 'projects:list': 401 });
    await activate('ws-e2epc4');
    expect(await projectsAnswer()).toEqual({ ok: true, count: 0 });
  });

  test('the banner, the rail and Settings name each HTTP failure for this workspace and its reference, never the Settings token', async () => {
    for (const c of HTTP_CASES) {
      await setFaults({ 'projects:list': c.fault });
      await showWorkspace('ws-e2epc1', 'Resolving PC');
      const banner = tid(page, 'connection-error-banner');
      await expect(banner, String(c.fault)).toHaveAttribute('data-cause', c.kind);
      await expect(banner).toContainText(c.text);
      await expect(banner).toContainText('youtrack-pc-good');
      await expect(tid(page, 'rail-projects-unavailable')).toContainText(c.text);
      // Token entry only where a token is the fix: never for no answer or a 5xx.
      const tokenEntry = banner.locator('[data-testid="tracker-reconnect-token"]');
      await expect(tokenEntry).toHaveCount(c.kind === 'unreachable' || c.kind === 'server' ? 0 : 1);

      await tid(page, 'topbar-settings-btn').click();
      const inSettings = tid(page, 'settings-workspace-youtrack-unavailable');
      await expect(inSettings).toHaveAttribute('data-cause', c.kind);
      await expect(inSettings).toContainText('Resolving PC');
      await expect(inSettings).toContainText('youtrack-pc-good');
      await expect(inSettings).toContainText(c.text);
      await expect(inSettings).not.toContainText(/token from Settings|Settings token/i);
    }
  });

  test('a healthy YouTrack with zero projects shows no failure anywhere', async () => {
    await setFaults({ 'projects:list': 'empty' });
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    await expect(tid(page, 'connection-error-banner')).toHaveCount(0);
    await expect(tid(page, 'rail-projects-unavailable')).toHaveCount(0);
    await tid(page, 'add-projects-btn').click();
    await expect(tid(page, 'add-projects-unavailable')).toHaveCount(0);
    await expect(page.getByText('No YouTrack projects available.')).toBeVisible();
    await page.keyboard.press('Escape');
    await tid(page, 'nav-priority-desk').click();
    await expect(tid(page, 'priority-desk-now-error')).toHaveCount(0);
    await expect(tid(page, 'priority-desk-all-empty')).toBeVisible();
    await tid(page, 'topbar-settings-btn').click();
    await expect(tid(page, 'settings-workspace-youtrack-unavailable')).toHaveCount(0);
  });

  for (const c of [{ name: 'an unresolved credential', ws: 'ws-e2epc2', wsName: 'Unbound PC', faults: null, reason: 'e2e-missing-pc' }, { name: 'a 5xx', ws: 'ws-e2epc1', wsName: 'Resolving PC', faults: { 'projects:list': 503 }, reason: 'HTTP 503' }] as const) {
    test(`both Priority Desk modes show ${c.name} as a failure, never as empty slots or zero candidates, and recover`, async () => {
      if (c.faults) await setFaults(c.faults);
      await showWorkspace(c.ws, c.wsName);
      await tid(page, 'nav-priority-desk').click();

      // Now
      await expect(tid(page, 'priority-desk-now-error')).toContainText(c.reason);
      await expect(tid(page, 'priority-desk-all-empty')).toHaveCount(0);
      await expect(page.locator('[data-testid^="priority-desk-slot-"]')).toHaveCount(0);
      // Choose next
      await tid(page, 'priority-desk-mode-choose-next').click();
      await expect(tid(page, 'priority-desk-candidates-error')).toContainText(c.reason);
      await expect(tid(page, 'priority-desk-no-candidates')).toHaveCount(0);
      await expect(tid(page, 'priority-desk-mode-choose-next')).not.toContainText('(0)');

      // The connection is restored: the 5xx clears and Try again reads again;
      // the reference gets a working source (a file with a synthetic token),
      // which moves the tracker context and reads again by itself.
      if (c.faults) {
        await setFaults(null);
        await tid(page, 'priority-desk-candidates-error').locator('[data-testid="priority-desk-retry"]').click();
      } else {
        const file = path.join(userDataDir, 'restored.token');
        fs.writeFileSync(file, REPLACEMENT, { mode: 0o600 });
        await page.evaluate((f) => window.vermilian.setCredentialRefSources('e2e-missing-pc', { command: '', file: f }), file);
      }
      await expect(tid(page, 'priority-desk-candidates-error')).toHaveCount(0);
      await expect(tid(page, 'priority-desk-choose-next')).toBeVisible();
      await tid(page, 'priority-desk-mode-now').click();
      await expect(tid(page, 'priority-desk-now-error')).toHaveCount(0);
      await expect(page.locator('[data-testid^="priority-desk-slot-"]')).toHaveCount(3);
    });
  }
});

test.describe('binding a reference and reconnecting', () => {
  test.afterEach(async () => { await app.close(); });

  test('a token entered for an unresolved reference is stored against it, moves the tracker context, and every view recovers without a restart', async () => {
    await start({ VERMILIAN_E2E_SECURE_STORAGE: '1' });
    await showWorkspace('ws-e2epc2', 'Unbound PC');
    const before = await page.evaluate(() => window.vermilian.getTrackerContext());
    const otherBefore = await page.evaluate(() => window.vermilian.getCredentialRefStatus('youtrack-pc-good'));

    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toHaveAttribute('data-cause', 'credential-missing');
    await banner.locator('[data-testid="tracker-reconnect-token"]').fill(REPLACEMENT);
    await banner.locator('[data-testid="tracker-reconnect-save"]').click();

    // Every view recovers, in this same window.
    await expect(tid(page, 'connection-error-banner')).toHaveCount(0, { timeout: 15_000 });
    await expect(tid(page, 'rail-projects-unavailable')).toHaveCount(0);
    await expect(tid(page, 'nav-project').first()).toBeVisible();

    // Stored against the intended reference only, and used for the list.
    const status = await page.evaluate(() => window.vermilian.getCredentialRefStatus('e2e-missing-pc'));
    expect(status).toMatchObject({ ok: true, status: { credentialRef: 'e2e-missing-pc', selected: 'safeStorage', blobPresent: true } });
    expect(await page.evaluate(() => window.vermilian.getCredentialRefStatus('youtrack-pc-good'))).toEqual(otherBefore);
    expect(await page.evaluate(() => window.vermilian.getTrackerContext())).not.toBe(before);
    const reads = await page.evaluate(() => window.vermilian.debugGetTicketReads?.());
    expect(reads?.filter((r) => r.key === 'projects:list').at(-1)).toEqual({ tracker: 'youtrack', key: 'projects:list', token: 'replacement' });

    await tid(page, 'add-projects-btn').click();
    await expect(tid(page, 'add-projects-unavailable')).toHaveCount(0);
    await expect(tid(page, 'add-projects-row').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await tid(page, 'nav-priority-desk').click();
    await expect(tid(page, 'priority-desk-now-error')).toHaveCount(0);
    await tid(page, 'priority-desk-mode-choose-next').click();
    await expect(tid(page, 'priority-desk-candidates-error')).toHaveCount(0);
    await tid(page, 'topbar-settings-btn').click();
    await expect(tid(page, 'settings-workspace-youtrack-unavailable')).toHaveCount(0);
  });

  test('a stored token never outranks a configured source that fails', async () => {
    await start({ VERMILIAN_E2E_SECURE_STORAGE: '1' });
    await activate('ws-e2epc3');
    const saved = await page.evaluate((v) => window.vermilian.saveCredentialRefSecret('youtrack-pc-broken', v), REPLACEMENT);
    expect(saved).toEqual({ ok: true });
    expect(await projectsFailure()).toMatchObject({ cause: 'credential', credential: { kind: 'source-failed', credentialRef: 'youtrack-pc-broken' } });
    const reads = await page.evaluate(() => window.vermilian.debugGetTicketReads?.());
    expect(reads?.some((r) => r.token === 'replacement')).toBe(false);
  });

  test('a workspace that names no reference is sent to the workspace editor to bind one, and then lists its projects', async () => {
    await start();
    await showWorkspace('ws-e2epc5', 'Unchosen PC');
    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toHaveAttribute('data-cause', 'credential-missing');
    await banner.locator('[data-testid="tracker-reconnect-bind"]').click();
    await tid(page, 'workspace-tracker-credential-input').fill('youtrack-pc-good');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(tid(page, 'connection-error-banner')).toHaveCount(0, { timeout: 15_000 });
    await expect(tid(page, 'nav-project').first()).toBeVisible();
    const doc = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epc5'));
    expect(doc).toMatchObject({ ok: true, entry: { status: 'ok', document: { backend: { credentialRef: 'youtrack-pc-good' } } } });

    // The same editor is in Manage workspaces, for any workspace.
    await tid(page, 'workspace-switcher').click();
    await tid(page, 'manage-workspaces-btn').click();
    await page.locator('[data-testid="workspace-row"][data-ws-name="Unbound PC"] [data-testid="workspace-tracker-credential-btn"]').click();
    await expect(tid(page, 'workspace-tracker-credential-current')).toHaveText('Current: e2e-missing-pc');
    // A malformed name is refused, not saved.
    await tid(page, 'workspace-tracker-credential-input').fill('Not A Ref');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(tid(page, 'workspace-tracker-credential-save-error')).toBeVisible();
    const unchanged = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epc2'));
    expect(unchanged).toMatchObject({ ok: true, entry: { document: { backend: { credentialRef: 'e2e-missing-pc' } } } });
  });
});

test.describe('membership is never saved while the project list is unknown', () => {
  test.beforeEach(async () => { await start(); });
  test.afterEach(async () => { await app.close().catch(() => undefined); });

  const members = () => page.evaluate(async () => {
    const c = await window.vermilian.getWorkspaceConfig();
    return c?.workspaces.find((w) => w.id === 'ws-e2epc1')?.folders.flatMap((f) => f.projectIds).sort() ?? null;
  });

  test('a list failure after ticks are staged refuses Save and Save and quit, keeps the ticks and the membership, and saves once the list is back', async () => {
    let exited = false;
    app.on('close', () => { exited = true; });
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    const persisted = await members();
    expect(persisted).toEqual(['0-e1']);

    await tid(page, 'add-projects-btn').click();
    const tst2 = page.locator('[data-testid="add-projects-row"][data-project-key="TST2"] input');
    await tst2.check();

    // The list becomes unknown while the dialog is open: the reference's
    // configured source now fails, which moves the tracker context.
    await page.evaluate((f) => window.vermilian.setCredentialRefSources('youtrack-pc-good', { command: '', file: f }), BROKEN_FILE);
    await expect(tid(page, 'add-projects-unavailable')).toContainText('youtrack-pc-good');

    // Save is refused inside the save itself, with the reason.
    await tid(page, 'add-projects-save').click();
    await expect(tid(page, 'add-projects-save-error')).toContainText(/cannot be saved while the project list cannot be read/i);
    await expect(tid(page, 'add-projects-unavailable')).toBeVisible();
    expect(await members()).toEqual(persisted);

    // Save and quit goes through the same save, and is refused the same way.
    void app.evaluate(({ app: a }) => { setTimeout(() => a.quit(), 0); }).catch(() => undefined);
    await expect(tid(page, 'unsaved-quit-dialog')).toBeVisible();
    await tid(page, 'unsaved-quit-save').click();
    await expect(tid(page, 'unsaved-quit-error')).toBeVisible();
    expect(exited).toBe(false);
    await tid(page, 'unsaved-quit-cancel').click();
    expect(await members()).toEqual(persisted);

    // The list comes back: the staged tick is still there, and now saves.
    await page.evaluate(() => window.vermilian.setCredentialRefSources('youtrack-pc-good', { command: '', file: '' }));
    await expect(tid(page, 'add-projects-unavailable')).toHaveCount(0, { timeout: 15_000 });
    await expect(tst2).toBeChecked();
    await tid(page, 'add-projects-save').click();
    await expect(tid(page, 'add-projects-save')).toHaveCount(0);
    expect(await members()).toEqual(['0-e1', '0-e2']);
  });

  test('cancelling while the list is unknown leaves the membership as it was', async () => {
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    await tid(page, 'add-projects-btn').click();
    await page.locator('[data-testid="add-projects-row"][data-project-key="TST2"] input').check();
    await page.evaluate((f) => window.vermilian.setCredentialRefSources('youtrack-pc-good', { command: '', file: f }), BROKEN_FILE);
    await expect(tid(page, 'add-projects-unavailable')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(tid(page, 'add-projects-save')).toHaveCount(0);
    expect(await members()).toEqual(['0-e1']);
  });
});

// ─── Final corrections (VERM-233, PR 338) ────────────────────────────────────

/** The fake YouTrack's own record of each tracker read, by key and token label (never the value). */
const ticketReads = () => page.evaluate(() => window.vermilian.debugGetTicketReads!());

/**
 * The same reads, each with the server it went to and the credential reference its fictional
 * stand-in token names (VERM-146): a name, never a value.
 */
const attributedReads = () => page.evaluate(() => window.vermilian.debugGetAttributedTicketReads!());
type AttributedRead = Awaited<ReturnType<typeof attributedReads>>[number];

/**
 * A read Resolving PC makes for itself: its own reference, bound only to its own server. A
 * switch moves the tracker context before it writes the new choice (VERM-248), so the renderer
 * can read once more while the stored choice still names Resolving PC; that read is legitimate
 * and is set aside by what it was made with, never by when it arrived.
 */
const ownRead = (r: AttributedRead) => r.tracker === 'youtrack' && r.credentialRef === 'youtrack-pc-good' && r.serverUrl === 'http://e2e.local';

/**
 * Holds the write of the active-workspace choice (userData/active-workspace.json) until released,
 * as a slow disk would, so a switch stays between its two context moves (VERM-248). Wrapped in
 * the main process of the app under test, like holdIpc; `reached` says the write was held.
 */
async function holdActiveWorkspaceWrite() {
  await app.evaluate(() => {
    type Fsp = Record<string, (...a: unknown[]) => Promise<unknown>>;
    const fsp = (process as never as { getBuiltinModule(n: string): { promises: Fsp } }).getBuiltinModule('node:fs').promises;
    const rename = fsp.rename;
    let open!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    const state = { reached: false, open };
    (globalThis as never as Record<string, unknown>).__vermActiveWrite = state;
    fsp.rename = async (from: unknown, to: unknown) => {
      if (String(to).endsWith('active-workspace.json')) {
        state.reached = true;
        fsp.rename = rename;
        await opened;
      }
      return rename.call(fsp, from, to);
    };
  });
  type Held = Record<string, { reached: boolean; open: () => void }>;
  return {
    reached: () => app.evaluate(() => (globalThis as never as Held).__vermActiveWrite.reached),
    release: () => app.evaluate(() => (globalThis as never as Held).__vermActiveWrite.open()),
  };
}

/** Overwrites a workspace's article as another computer would (no binding check runs there). */
async function writeElsewhere(workspaceId: string, change: (d: WorkspaceDocument) => WorkspaceDocument) {
  const articles = await page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!());
  const article = articles.find((a) => { try { return (JSON.parse(a.content) as WorkspaceDocument).workspaceId === workspaceId; } catch { return false; } });
  expect(article, workspaceId).toBeDefined();
  const next = change(JSON.parse(article!.content) as WorkspaceDocument);
  expect(await page.evaluate(([id, c]) => window.vermilian.debugWriteWorkspaceArticle!(id, c), [article!.id, JSON.stringify(next, null, 2)] as const)).toBe(true);
}

/**
 * Shows Resolving PC with every start-up read answered, then stores three mismatched
 * bindings as another computer would (VERM-233).
 */
async function settleThenWriteMismatches() {
  // The renderer reads the active workspace's projects (Resolving PC, bound to its own
  // server) twice at start-up, both legitimately: once at once, and again when main's
  // tracker context id arrives, because a list read before the context was known is
  // dropped (VERM-248). It then reads the board. All of it must have answered before a
  // test takes its baseline. The id is held until the first list is on screen, so the second
  // read always comes after the project rows, as it once did on a slow runner (VERM-268); the
  // board's tickets are read only from the second list, so they show that it is all done.
  // After this, only a switch away can begin one more of Resolving PC's own reads (ownRead).
  await holdIpc(app, 'tracker:getContext');
  await showWorkspace('ws-e2epc1', 'Resolving PC');
  await expect(tid(page, 'nav-project').first()).toBeVisible();
  await expect(tid(page, 'ws-issue-row')).toHaveCount(0);
  await releaseIpc(app, 'tracker:getContext');
  await expect(tid(page, 'ws-issue-row').first()).toBeVisible();

  // Written by "another computer": a reference bound here to another YouTrack server,
  // an Anthropic reference, and that other server's YouTrack reference on a Jira workspace.
  await writeElsewhere('ws-e2epc2', (d) => ({ ...d, backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'youtrack-other' } }));
  await writeElsewhere('ws-e2epc3', (d) => ({ ...d, backend: { kind: 'youtrack', serverUrl: 'http://e2e.local', credentialRef: 'anthropic-e2e' } }));
  await writeElsewhere('ws-e2epc4', (d) => ({ ...d, backend: { ...(d.backend as Extract<WorkspaceDocument['backend'], { kind: 'jira' }>), credentialRef: 'youtrack-other' } }));
}

test.describe('A: a tracker credential is bound to its own tracker, checked in the main process', () => {
  test.beforeEach(async () => {
    await start();
    // Another YouTrack instance, with its own reference.
    const other = { ...yt('ws-e2epc6', 'Other server PC', 5, 'youtrack-other'), backend: { kind: 'youtrack' as const, serverUrl: 'http://other.e2e.local', credentialRef: 'youtrack-other' } };
    expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), other)).ok).toBe(true);
  });
  test.afterEach(async () => { await app.close(); });

  test('the editor shows the intended tracker and refuses another YouTrack\'s, Jira\'s or Anthropic\'s reference before saving; a new binding saves', async () => {
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    await tid(page, 'workspace-switcher').click();
    await tid(page, 'manage-workspaces-btn').click();
    await page.locator('[data-testid="workspace-row"][data-ws-name="Unbound PC"] [data-testid="workspace-tracker-credential-btn"]').click();
    await expect(tid(page, 'workspace-tracker-credential-tracker')).toHaveText('For: YouTrack http://e2e.local');

    for (const [ref, says] of [['youtrack-other', 'http://other.e2e.local'], ['jira-pc', 'Jira'], ['anthropic-e2e', 'Anthropic'], ['anthropic-1', 'Anthropic'], ['jira-1', 'Jira']] as const) {
      await tid(page, 'workspace-tracker-credential-input').fill(ref);
      await tid(page, 'workspace-tracker-credential-save').click();
      await expect(tid(page, 'workspace-tracker-credential-save-error')).toContainText(says);
      expect(await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epc2'))).toMatchObject({ ok: true, entry: { document: { backend: { credentialRef: 'e2e-missing-pc' } } } });
    }

    // Deliberate new binding: a reference bound to nothing yet.
    await tid(page, 'workspace-tracker-credential-input').fill('youtrack-pc-new');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(page.locator('#workspace-tracker-credential-modal')).toHaveCount(0);
    expect(await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epc2'))).toMatchObject({ ok: true, entry: { document: { backend: { credentialRef: 'youtrack-pc-new' } } } });
  });

  test('the main process refuses a mismatched binding sent straight over IPC, for an update and a create; sharing on the same tracker is allowed', async () => {
    const r = await page.evaluate(async () => {
      const read = await window.vermilian.readWorkspaceArticle('ws-e2epc2');
      if (!read.ok || read.entry.status !== 'ok') throw new Error('unreadable');
      const base = read.entry.document;
      const ref = (credentialRef: string) => ({ ...base, backend: { ...base.backend, credentialRef } });
      return {
        otherServer: await window.vermilian.updateWorkspaceArticle(base, ref('youtrack-other')),
        jira: await window.vermilian.updateWorkspaceArticle(base, ref('jira-pc')),
        anthropic: await window.vermilian.updateWorkspaceArticle(base, ref('anthropic-e2e')),
        // Moving the workspace to another server keeps its reference bound to the old one.
        moved: await window.vermilian.updateWorkspaceArticle(base, { ...base, backend: { kind: 'youtrack', serverUrl: 'http://other.e2e.local', credentialRef: base.backend.credentialRef } }),
        created: await window.vermilian.createWorkspaceArticle({ ...base, workspaceId: 'ws-e2epc7', name: 'Created PC', backend: { ...base.backend, credentialRef: 'youtrack-other' } }),
        shared: await window.vermilian.updateWorkspaceArticle(base, ref('youtrack-pc-good')),
        after: await window.vermilian.readWorkspaceArticle('ws-e2epc2'),
      };
    });
    for (const k of ['otherServer', 'jira', 'anthropic', 'moved', 'created'] as const) {
      expect(r[k], k).toMatchObject({ ok: false, reason: 'invalid-edit' });
    }
    expect(r.shared.ok).toBe(true);
    expect(r.after).toMatchObject({ ok: true, entry: { document: { backend: { serverUrl: 'http://e2e.local', credentialRef: 'youtrack-pc-good' } } } });
    expect(await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epc7'))).toMatchObject({ ok: false });
  });

  test('a mismatched binding stored elsewhere is refused before any credential is resolved or sent, to YouTrack or Jira', async () => {
    await settleThenWriteMismatches();

    const before = (await attributedReads()).length;
    for (const [id, ref, says] of [['ws-e2epc2', 'youtrack-other', 'http://other.e2e.local'], ['ws-e2epc3', 'anthropic-e2e', 'Anthropic']] as const) {
      await activate(id);
      const f = await projectsFailure();
      expect(f, id).toMatchObject({ cause: 'credential', credential: { kind: 'binding', credentialRef: ref, workspaceId: id } });
      expect(String((f as { message: string }).message)).toContain(says);
    }
    // Jira: the YouTrack reference is never resolved for the Jira site.
    const jira = await page.evaluate(() => window.vermilian.workspaceLinkTypes('ws-e2epc4'));
    expect(jira).toMatchObject({ ok: false, message: expect.stringContaining('youtrack-other') });
    // Its owner on the other server is now refused too: the reference is bound here to other trackers as well, so it fails closed.
    await activate('ws-e2epc6');
    expect(await projectsFailure()).toMatchObject({ cause: 'credential', credential: { kind: 'binding', credentialRef: 'youtrack-other' }, message: expect.stringContaining('Jira https://example.atlassian.net') });
    // No tracker read was made with any of them. Only Resolving PC's own reads, made with its own
    // reference to its own server, are set aside: one can begin during the first switch (VERM-146).
    expect((await attributedReads()).slice(before).filter((r) => !ownRead(r))).toEqual([]);

    // The banner names it as a binding, offers another reference, and no token entry.
    await showWorkspace('ws-e2epc2', 'Unbound PC');
    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toHaveAttribute('data-cause', 'credential-binding');
    await expect(banner.locator('[data-testid="tracker-reconnect-token"]')).toHaveCount(0);
    await expect(banner.locator('[data-testid="tracker-reconnect-bind"]')).toBeVisible();

    // Positive control: a workspace whose reference is bound only to its own server still reads,
    // and the read is attributed to that reference and server.
    await activate('ws-e2epc1');
    expect(await projectsFailure()).toBe('listed');
    expect((await attributedReads()).filter((r) => r.key === 'projects:list').at(-1)).toEqual({ tracker: 'youtrack', key: 'projects:list', token: 'other', credentialRef: 'youtrack-pc-good', serverUrl: 'http://e2e.local' });
  });

  test('a read that begins while a switch is being written is the previous workspace\'s own, never one with a mismatched reference (VERM-146)', async () => {
    await settleThenWriteMismatches();
    const before = (await attributedReads()).length;

    // The switch moves the tracker context, then writes the choice; the write is held between the
    // two, as a slow disk would (the main CI failure of d607fc0). The renderer reads the project
    // list again at the first move, while the stored choice still names Resolving PC.
    const write = await holdActiveWorkspaceWrite();
    const switching = page.evaluate(() => window.vermilian.setActiveWorkspace('ws-e2epc2'));
    await expect.poll(async () => (await attributedReads()).slice(before).some((r) => r.key === 'projects:list')).toBe(true);
    expect(await write.reached()).toBe(true);
    const during = (await attributedReads()).slice(before);
    // That read is legitimate: Resolving PC's own reference, sent to its own server, and nothing else.
    expect(during.find((r) => r.key === 'projects:list')).toEqual({ tracker: 'youtrack', key: 'projects:list', token: 'other', credentialRef: 'youtrack-pc-good', serverUrl: 'http://e2e.local' });
    expect(during.filter((r) => !ownRead(r))).toEqual([]);
    await write.release();
    expect((await switching).ok).toBe(true);

    // Once the switch is written, the mismatched reference is refused, and nothing is ever sent with
    // it or with any reference but Resolving PC's own.
    const f = await projectsFailure();
    expect(f).toMatchObject({ cause: 'credential', credential: { kind: 'binding', credentialRef: 'youtrack-other', workspaceId: 'ws-e2epc2' } });
    await activate('ws-e2epc6');
    expect(await projectsFailure()).toMatchObject({ cause: 'credential', credential: { kind: 'binding', credentialRef: 'youtrack-other' } });
    const after = (await attributedReads()).slice(before);
    expect(after.filter((r) => !ownRead(r))).toEqual([]);
    expect(after.filter((r) => r.credentialRef === 'youtrack-other' || r.credentialRef === 'anthropic-e2e')).toEqual([]);

    // Positive control: Resolving PC still reads, attributed to its own reference and server.
    await activate('ws-e2epc1');
    expect(await projectsFailure()).toBe('listed');
    expect((await attributedReads()).filter((r) => r.key === 'projects:list').at(-1)).toEqual({ tracker: 'youtrack', key: 'projects:list', token: 'other', credentialRef: 'youtrack-pc-good', serverUrl: 'http://e2e.local' });
  });
});

test.describe('B: the reference editor under machine-local storage', () => {
  test.afterEach(async () => { await app.close(); });

  test('Manage workspaces edits only the intended workspace in the state database, increments its revision, merges a concurrent edit, and reads or writes no configuration article', async () => {
    userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(SEEDS.map((document) => ({ document }))),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    const listing = () => page.evaluate(async () => {
      const l = await window.vermilian.listWorkspaceArticles();
      return l.ok ? Object.fromEntries(l.workspaces.flatMap((e) => (e.status === 'ok' ? [[e.workspaceId, e.document]] : []))) : null;
    });
    const before = (await listing())!;

    await tid(page, 'workspace-switcher').click();
    await tid(page, 'manage-workspaces-btn').click();
    await page.locator('[data-testid="workspace-row"][data-ws-name="Unchosen PC"] [data-testid="workspace-tracker-credential-btn"]').click();
    await expect(tid(page, 'workspace-tracker-credential-tracker')).toHaveText('For: YouTrack http://e2e.local');
    await tid(page, 'workspace-tracker-credential-input').fill('anthropic-e2e');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(tid(page, 'workspace-tracker-credential-save-error')).toContainText('Anthropic');
    // Sharing the reference of another workspace on the same tracker.
    await tid(page, 'workspace-tracker-credential-input').fill('youtrack-pc-good');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(page.locator('#workspace-tracker-credential-modal')).toHaveCount(0);

    const after = (await listing())!;
    const target = SEEDS.find((d) => d.workspaceId === 'ws-e2epc5')!;
    expect(after['ws-e2epc5']).toEqual({ ...target, backend: { ...target.backend, credentialRef: 'youtrack-pc-good' } });
    for (const id of Object.keys(before)) if (id !== 'ws-e2epc5') expect(after[id], id).toEqual(before[id]);

    // Revision and concurrent-edit protection, through the same storage-aware handler.
    const r = await page.evaluate(async () => {
      const read = await window.vermilian.readWorkspaceArticle('ws-e2epc5');
      if (!read.ok || read.entry.status !== 'ok') throw new Error('unreadable');
      const base = read.entry.document;
      const one = await window.vermilian.updateWorkspaceArticle(base, { ...base, backend: { ...base.backend, credentialRef: 'youtrack-pc-new' } });
      const renamed = await window.vermilian.updateWorkspaceArticle(base, { ...base, name: 'Renamed elsewhere' });
      // The editor's base predates the rename; the rename is kept.
      const two = await window.vermilian.updateWorkspaceArticle(base, { ...base, backend: { ...base.backend, credentialRef: 'youtrack-pc-new2' } });
      const now = await window.vermilian.readWorkspaceArticle('ws-e2epc5');
      return { one, renamed, two, now };
    });
    expect(r.one.ok && r.renamed.ok).toBe(true);
    // The stale base's reference was changed meanwhile: a conflict, nothing written.
    expect(r.two).toMatchObject({ ok: false });
    expect(r.one.ok && r.renamed.ok && r.renamed.updated).toBe((r.one.ok ? r.one.updated : 0) + 1);
    expect(r.now).toMatchObject({ ok: true, entry: { document: { name: 'Renamed elsewhere', backend: { credentialRef: 'youtrack-pc-new' } } } });

    expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
  });
});

test.describe('C: the reconnect advice follows the resolver\'s selected source', () => {
  test.afterEach(async () => { await app.close(); });

  test('a reference read from OpenBao is repaired in OpenBao; a stored token, which would not be used, is never offered or used', async () => {
    // An OpenBao binding for the workspace's reference, with no server set:
    // resolution selects OpenBao and fails without any network.
    await start({ VERMILIAN_E2E_SECURE_STORAGE: '1' }, (dir) => {
      fs.writeFileSync(path.join(dir, 'app-config.json'), JSON.stringify({
        openbaoScopes: {
          'ws-e2epc1': {
            url: '', namespace: '', kvMount: '', pathPrefix: 'e2e-fictional-prefix',
            auth: { method: 'approle', approleMount: '', roleId: '', secretCommand: '', secretFile: '' },
            credentials: { 'youtrack-pc-good': { path: 'e2e-fictional-path', field: 'token' } },
          },
        },
      }));
    });
    // A stored token for the same reference: outranked, so never used.
    expect(await page.evaluate((v) => window.vermilian.saveCredentialRefSecret('youtrack-pc-good', v), REPLACEMENT)).toEqual({ ok: true });
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    expect(await page.evaluate(() => window.vermilian.getCredentialRefStatus('youtrack-pc-good'))).toMatchObject({ ok: true, status: { selected: 'openbao', blobPresent: true } });

    const banner = tid(page, 'connection-error-banner');
    await expect(banner).toHaveAttribute('data-cause', 'credential-source');
    await expect(banner.locator('[data-testid="tracker-reconnect-advice"]')).toContainText('read from OpenBao');
    await expect(banner.locator('[data-testid="tracker-reconnect-advice"]')).toContainText('would not be used');
    await expect(banner.locator('[data-testid="tracker-reconnect-token"]')).toHaveCount(0);
    await expect(banner.locator('[data-testid="tracker-reconnect-open-settings"]')).toBeVisible();
    // No OpenBao location, command or value is shown.
    await expect(banner).not.toContainText('e2e-fictional-path');
    await expect(banner).not.toContainText('e2e-fictional-prefix');
    await expect(banner).not.toContainText(REPLACEMENT);
    expect((await ticketReads()).some((x) => x.token === 'replacement')).toBe(false);

    // Settings says the same for this workspace.
    await tid(page, 'topbar-settings-btn').click();
    const settings = tid(page, 'settings-workspace-youtrack-unavailable');
    await expect(settings.locator('[data-testid="tracker-reconnect-advice"]')).toContainText('read from OpenBao');
    await expect(settings.locator('[data-testid="tracker-reconnect-token"]')).toHaveCount(0);
  });
});

test.describe('D: membership during a project-list read in flight', () => {
  test.afterEach(async () => { await app.close().catch(() => undefined); });

  test('a read in flight over a cached list refuses Save and Save and quit, keeps the tick and the membership, then saves once it settles', async () => {
    await start();
    // The fake clock, so the cached list can be made stale without waiting.
    await page.clock.install();
    await page.reload();
    await showWorkspace('ws-e2epc1', 'Resolving PC');
    const members = () => page.evaluate(async () => {
      const c = await window.vermilian.getWorkspaceConfig();
      return c?.workspaces.find((w) => w.id === 'ws-e2epc1')?.folders.flatMap((f) => f.projectIds).sort() ?? null;
    });
    expect(await members()).toEqual(['0-e1']);
    let exited = false;
    app.on('close', () => { exited = true; });

    await tid(page, 'add-projects-btn').click();
    const tst2 = page.locator('[data-testid="add-projects-row"][data-project-key="TST2"] input');
    await tst2.check();

    // The next list read is held until released: deterministic, not timed.
    await setFaults({ 'projects:list': 'hold' });
    await page.clock.fastForward(2 * 60_000);
    // React Query's focus manager listens on window (refetchOnWindowFocus).
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect.poll(() => page.evaluate(() => window.vermilian.debugHeldTicketReads!())).toBeGreaterThan(0);
    // The cached list is still shown, with the tick.
    await expect(tid(page, 'add-projects-row').first()).toBeVisible();
    await expect(tst2).toBeChecked();

    await tid(page, 'add-projects-save').click();
    await expect(tid(page, 'add-projects-save-error')).toContainText(/being read/i);
    expect(await members()).toEqual(['0-e1']);

    void app.evaluate(({ app: a }) => { setTimeout(() => a.quit(), 0); }).catch(() => undefined);
    await expect(tid(page, 'unsaved-quit-dialog')).toBeVisible();
    await tid(page, 'unsaved-quit-save').click();
    await expect(tid(page, 'unsaved-quit-error')).toBeVisible();
    expect(exited).toBe(false);
    await tid(page, 'unsaved-quit-cancel').click();
    expect(await members()).toEqual(['0-e1']);
    await expect(tst2).toBeChecked();

    // The read settles: the tick saves.
    await setFaults(null);
    await page.evaluate(() => window.vermilian.debugReleaseTicketReads!());
    await expect(tst2).toBeEnabled();
    await tid(page, 'add-projects-save').click();
    await expect(tid(page, 'add-projects-save')).toHaveCount(0);
    expect(await members()).toEqual(['0-e1', '0-e2']);
  });
});

// ─── Final binding corrections A1/A2 (VERM-233, PR 338) ──────────────────────

const JIRA_SITE = 'https://example.atlassian.net';
const jiraDoc = (workspaceId: string, name: string, order: number, siteUrl: string, credentialRef: string | null): WorkspaceDocument => ({
  ...yt(workspaceId, name, order, 'unused'),
  folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
  backend: { kind: 'jira', siteUrl, email: 'user@example.com', cloudId: '', credentialRef },
});
const UNBOUND_A = yt('ws-e2epa1', 'Unbound on A', 10, 'unused');
const UNBOUND_B = { ...yt('ws-e2epa2', 'Unbound on B', 11, 'unused'), backend: { kind: 'youtrack' as const, serverUrl: 'http://other.e2e.local', credentialRef: null } };
const UNBOUND_A2 = yt('ws-e2epa3', 'Unbound on A too', 12, 'unused');
const STALE = yt('ws-e2epa4', 'Stale editor target', 13, 'unused');
const A1_SEEDS: WorkspaceDocument[] = [
  { ...UNBOUND_A, backend: { ...UNBOUND_A.backend, credentialRef: null } },
  UNBOUND_B,
  { ...UNBOUND_A2, backend: { ...UNBOUND_A2.backend, credentialRef: null } },
  { ...STALE, backend: { ...STALE.backend, credentialRef: null } },
];

/** Concurrent binding writes from the renderer, as two editors would send them, and the stored result. */
async function competingBindings() {
  return page.evaluate(async () => {
    const read = async (id: string) => {
      const r = await window.vermilian.readWorkspaceArticle(id);
      if (!r.ok || r.entry.status !== 'ok') throw new Error(`unreadable ${id}`);
      return r.entry.document;
    };
    const bind = async (id: string, credentialRef: string) => {
      const base = await read(id);
      return { base, edited: { ...base, backend: { ...base.backend, credentialRef } } };
    };
    // Each editor validated against the same state: "youtrack-contested" is bound to nothing.
    const [a, b, a2] = await Promise.all([bind('ws-e2epa1', 'youtrack-contested'), bind('ws-e2epa2', 'youtrack-contested'), bind('ws-e2epa3', 'youtrack-same')]);
    const [ra, rb] = await Promise.all([
      window.vermilian.updateWorkspaceArticle(a.base, a.edited),
      window.vermilian.updateWorkspaceArticle(b.base, b.edited),
    ]);
    const contestedA = await read('ws-e2epa1');
    const contestedB = await read('ws-e2epa2');
    const aSame = await bind('ws-e2epa1', 'youtrack-same');
    const [s1, s2] = await Promise.all([
      window.vermilian.updateWorkspaceArticle(aSame.base, aSame.edited),
      window.vermilian.updateWorkspaceArticle(a2.base, a2.edited),
    ]);
    return { ra, rb, s1, s2, afterA: contestedA, afterB: contestedB, sameA: await read('ws-e2epa1'), afterA2: await read('ws-e2epa3') };
  });
}

/** A stale editor: its base predates a move of the workspace to the other server. */
async function staleBinding(move: () => Promise<void>) {
  const base = await page.evaluate(async () => {
    const r = await window.vermilian.readWorkspaceArticle('ws-e2epa4');
    if (!r.ok || r.entry.status !== 'ok') throw new Error('unreadable');
    return r.entry.document;
  });
  await move();
  return page.evaluate(async (b) => {
    const before = await window.vermilian.readWorkspaceArticle('ws-e2epa4');
    // Made against e2e.local, where "youtrack-pc-good" belongs; merged, the workspace is on the other server.
    const saved = await window.vermilian.updateWorkspaceArticle(b, { ...b, backend: { ...b.backend, credentialRef: 'youtrack-pc-good' } });
    const after = await window.vermilian.readWorkspaceArticle('ws-e2epa4');
    return { saved, before, after };
  }, base);
}

function expectA1(r: Awaited<ReturnType<typeof competingBindings>>) {
  // Exactly one of the competing bindings wins; the other is refused and its workspace unchanged.
  expect([r.ra.ok, r.rb.ok].filter(Boolean), JSON.stringify([r.ra, r.rb])).toHaveLength(1);
  const refused = r.ra.ok ? r.rb : r.ra;
  expect(refused).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringContaining('youtrack-contested') });
  const [winner, loser] = r.ra.ok ? [r.afterA, r.afterB] : [r.afterB, r.afterA];
  expect(winner.backend.credentialRef).toBe('youtrack-contested');
  expect(loser.backend.credentialRef).toBeNull();
  // Concurrent bindings to one tracker are both allowed.
  expect(r.s1.ok, JSON.stringify(r.s1)).toBe(true);
  expect(r.s2.ok, JSON.stringify(r.s2)).toBe(true);
  expect(r.sameA.backend.credentialRef).toBe('youtrack-same');
  expect(r.afterA2.backend.credentialRef).toBe('youtrack-same');
}

test.describe('A1: the binding is checked at the write boundary, on the merged document', () => {
  test.afterEach(async () => { await app.close(); });

  test('per-workspace: competing bindings, same-tracker bindings, and a stale edit through the merge', async () => {
    await start();
    for (const d of A1_SEEDS) expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d)).ok).toBe(true);
    // ws-e2epa1 may have won "youtrack-contested"; the same-tracker writes need it unbound on B.
    expectA1(await competingBindings());

    const r = await staleBinding(() => writeElsewhere('ws-e2epa4', (d) => ({ ...d, backend: { kind: 'youtrack', serverUrl: 'http://other.e2e.local', credentialRef: null } })));
    expect(r.saved).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringContaining('http://other.e2e.local') });
    expect(r.after).toEqual(r.before);
  });

  test('machine-local: competing bindings, same-tracker bindings, and a stale edit through the merge; revisions unchanged on refusal; no configuration article', async () => {
    userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([...SEEDS, ...A1_SEEDS].map((document) => ({ document }))),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    const revisions = () => page.evaluate(async () => {
      const l = await window.vermilian.listWorkspaceArticles();
      return l.ok ? Object.fromEntries(l.workspaces.map((e) => [e.workspaceId, e.status === 'ok' ? e.updated : null])) : null;
    });
    const before = (await revisions())!;
    const r = await competingBindings();
    expectA1(r);
    const after = (await revisions())!;
    const loserId = r.ra.ok ? 'ws-e2epa2' : 'ws-e2epa1';
    if (loserId === 'ws-e2epa2') expect(after['ws-e2epa2']).toBe(before['ws-e2epa2']);

    const s = await staleBinding(async () => {
      const moved = await page.evaluate(async () => {
        const read = await window.vermilian.readWorkspaceArticle('ws-e2epa4');
        if (!read.ok || read.entry.status !== 'ok') throw new Error('unreadable');
        const b = read.entry.document;
        return window.vermilian.updateWorkspaceArticle(b, { ...b, backend: { kind: 'youtrack', serverUrl: 'http://other.e2e.local', credentialRef: null } });
      });
      expect(moved.ok, JSON.stringify(moved)).toBe(true);
    });
    expect(s.saved).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringContaining('http://other.e2e.local') });
    expect(s.after).toEqual(s.before);
    expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
  });
});

// ─── Final A1 correction: the stale editor's intended tracker (VERM-233, PR 338) ──
const FRESH_TARGET = { ...yt('ws-e2epa5', 'Stale editor, fresh reference', 14, 'unused'), backend: { kind: 'youtrack' as const, serverUrl: 'http://e2e.local', credentialRef: null } };
// No workspace binds it; its only source is a token saved here (the e2e stand-in never covers e2e-missing*).
const FRESH_REF = 'e2e-missing-fresh';

/**
 * A stale editor opened on e2e.local picks FRESH_REF while the workspace is moved to
 * the other server; then the same stale editor renames only; then a reopened editor
 * binds FRESH_REF deliberately for the current tracker.
 */
async function staleFreshReference(move: () => Promise<void>) {
  expect(await page.evaluate(([r, v]) => window.vermilian.saveCredentialRefSecret(r, v), [FRESH_REF, REPLACEMENT] as const)).toMatchObject({ ok: true });
  const base = await page.evaluate(async () => {
    const r = await window.vermilian.readWorkspaceArticle('ws-e2epa5');
    if (!r.ok || r.entry.status !== 'ok') throw new Error('unreadable');
    return r.entry.document;
  });
  await move();
  const readsBefore = (await ticketReads()).length;
  const stale = await page.evaluate(async ([b, ref]) => {
    const list = async () => {
      const l = await window.vermilian.listWorkspaceArticles();
      return l.ok ? l.workspaces.find((e) => e.workspaceId === 'ws-e2epa5') : null;
    };
    const before = await list();
    const saved = await window.vermilian.updateWorkspaceArticle(b, { ...b, backend: { ...b.backend, credentialRef: ref } });
    return { saved, before, after: await list() };
  }, [base, FRESH_REF] as const);
  // Nothing resolved or sent for the other server: the workspace still names no reference.
  await activate('ws-e2epa5');
  const failure = await projectsFailure();
  const reads = (await ticketReads()).slice(readsBefore);
  const renamed = await page.evaluate((b) => window.vermilian.updateWorkspaceArticle(b, { ...b, name: 'Renamed while stale' }), base);
  const deliberate = await page.evaluate(async (ref) => {
    const r = await window.vermilian.readWorkspaceArticle('ws-e2epa5');
    if (!r.ok || r.entry.status !== 'ok') throw new Error('unreadable');
    const cur = r.entry.document;
    return window.vermilian.updateWorkspaceArticle(cur, { ...cur, backend: { ...cur.backend, credentialRef: ref } });
  }, FRESH_REF);
  const final = await page.evaluate(() => window.vermilian.readWorkspaceArticle('ws-e2epa5'));
  // Positive control for the read record: bound deliberately, the reference's token is what is sent.
  const boundReadsFrom = (await ticketReads()).length;
  await activate('ws-e2epa5');
  const boundList = await projectsFailure();
  const boundReads = (await ticketReads()).slice(boundReadsFrom);
  return { stale, failure, reads, renamed, deliberate, final, boundList, boundReads };
}

function expectStaleFreshReference(r: Awaited<ReturnType<typeof staleFreshReference>>) {
  expect(r.stale.saved).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringMatching(new RegExp(`${FRESH_REF}[\\s\\S]*http://other\\.e2e\\.local[\\s\\S]*Reopen`)) });
  // Stored document and revision unchanged.
  expect(r.stale.after).toEqual(r.stale.before);
  expect(r.stale.before).toMatchObject({ status: 'ok', document: { backend: { serverUrl: 'http://other.e2e.local', credentialRef: null } } });
  // No credential was resolved or transmitted: no reference to resolve, and no tracker read at all.
  expect(r.failure).toMatchObject({ cause: 'credential' });
  expect(r.reads.filter((x) => x.token === 'replacement')).toEqual([]);
  // An unrelated stale rename merges onto the move.
  expect(r.renamed).toMatchObject({ ok: true });
  // A deliberate choice for the current tracker is allowed.
  expect(r.deliberate).toMatchObject({ ok: true });
  expect(r.final).toMatchObject({ ok: true, entry: { document: { name: 'Renamed while stale', backend: { serverUrl: 'http://other.e2e.local', credentialRef: FRESH_REF } } } });
  expect(r.boundList).toBe('listed');
  expect(r.boundReads).toContainEqual({ tracker: 'youtrack', key: 'projects:list', token: 'replacement' });
}

test.describe('A1 final: a stale editor\'s reference never reaches another tracker, even one bound to nothing yet', () => {
  test.afterEach(async () => { await app.close(); });

  test('per-workspace: refused after a move made elsewhere; nothing resolved or sent; rename and deliberate binding still work', async () => {
    await start({ VERMILIAN_E2E_SECURE_STORAGE: '1' });
    expect((await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), FRESH_TARGET)).ok).toBe(true);
    expectStaleFreshReference(await staleFreshReference(() => writeElsewhere('ws-e2epa5', (d) => ({ ...d, backend: { kind: 'youtrack', serverUrl: 'http://other.e2e.local', credentialRef: null } }))));
  });

  test('machine-local: refused after a concurrent move; revision unchanged; nothing resolved or sent; no configuration article', async () => {
    userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      VERMILIAN_E2E_SECURE_STORAGE: '1',
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([...SEEDS, FRESH_TARGET].map((document) => ({ document }))),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    const r = await staleFreshReference(async () => {
      const moved = await page.evaluate(async () => {
        const read = await window.vermilian.readWorkspaceArticle('ws-e2epa5');
        if (!read.ok || read.entry.status !== 'ok') throw new Error('unreadable');
        const b = read.entry.document;
        return window.vermilian.updateWorkspaceArticle(b, { ...b, backend: { kind: 'youtrack', serverUrl: 'http://other.e2e.local', credentialRef: null } });
      });
      expect(moved.ok, JSON.stringify(moved)).toBe(true);
    });
    expectStaleFreshReference(r);
    expect(r.stale.before).toMatchObject({ updated: 2 });
    expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
  });
});

test.describe('A2: a legacy Settings credential is used only where its tracker is established', () => {
  test.afterEach(async () => { await app.close(); });

  const linkTypes = (id: string) => page.evaluate((w) => window.vermilian.workspaceLinkTypes(w), id);
  const JIRA_LEGACY = jiraDoc('ws-e2epj1', 'Jira legacy ref', 20, JIRA_SITE, 'jira-1');

  test('per-workspace jira-1: the Settings Jira profile\'s site is allowed; another site is refused before resolution', async () => {
    await start();
    expect((await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), JIRA_LEGACY)).ok).toBe(true);
    expect(await linkTypes('ws-e2epj1')).toMatchObject({ ok: true });
    // Another site cannot take jira-1, neither on save nor when written elsewhere.
    const moved = await page.evaluate(async () => {
      const read = await window.vermilian.readWorkspaceArticle('ws-e2epj1');
      if (!read.ok || read.entry.status !== 'ok') throw new Error('unreadable');
      const b = read.entry.document;
      return window.vermilian.createWorkspaceArticle({ ...b, workspaceId: 'ws-e2epj2', name: 'Other site', backend: { ...b.backend, siteUrl: 'https://other.atlassian.net' } } as typeof b);
    });
    expect(moved).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringContaining('jira-1') });
    await writeElsewhere('ws-e2epj1', (d) => ({ ...d, backend: { ...(d.backend as Extract<WorkspaceDocument['backend'], { kind: 'jira' }>), siteUrl: 'https://other.atlassian.net' } }));
    expect(await linkTypes('ws-e2epj1')).toMatchObject({ ok: false, message: expect.stringContaining('jira-1') });
  });

  test('per-workspace jira-1 with a Settings Jira profile for another site is refused; with none it is unresolved', async () => {
    for (const [env, says] of [
      [{ VERMILIAN_E2E_JIRA_ARTICLE_CONTENT: JSON.stringify({ version: 1, profile: { siteUrl: 'https://other.atlassian.net', email: 'user@example.com', cloudId: '' } }) }, 'https://other.atlassian.net'],
      [{ VERMILIAN_E2E_NO_JIRA_PROFILE: '1' }, 'cannot be established'],
    ] as const) {
      await start(env);
      const created = await page.evaluate((d) => window.vermilian.createWorkspaceArticle(d), JIRA_LEGACY);
      expect(created, says).toMatchObject({ ok: false, reason: 'invalid-edit', message: expect.stringContaining(says) });
      // Stored by another computer anyway: refused before resolution, with no tracker read.
      await writeElsewhere('ws-e2epc4', (d) => ({ ...d, backend: { ...(d.backend as Extract<WorkspaceDocument['backend'], { kind: 'jira' }>), credentialRef: 'jira-1' } }));
      expect(await linkTypes('ws-e2epc4'), says).toMatchObject({ ok: false, message: expect.stringContaining(says) });
      if (env !== undefined && 'VERMILIAN_E2E_JIRA_ARTICLE_CONTENT' in env) await app.close(); // the last one closes in afterEach
    }
  });

  test('machine-local jira-1 is unresolved without any configuration article read, and recovers through a deliberate site-specific reference', async () => {
    userDataDir = freshUserDataDir();
    app = await launchAppWithUserDataDir(userDataDir, {
      VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
      // Every stored workspace agrees on jira-1 for this site: not evidence of the credential's identity.
      VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify([
        ...SEEDS, JIRA_LEGACY, jiraDoc('ws-e2epj3', 'Jira legacy too', 21, JIRA_SITE, 'jira-1'), jiraDoc('ws-e2epj4', 'Jira unbound', 22, JIRA_SITE, null),
      ].map((document) => ({ document }))),
    });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });

    const before = (await ticketReads()).length;
    expect(await linkTypes('ws-e2epj1')).toMatchObject({ ok: false, message: expect.stringMatching(/jira-1.*cannot be established.*machine-local/s) });
    expect((await ticketReads()).slice(before)).toEqual([]);

    // The editor refuses a new jira-1 binding for the site, however many workspaces already hold it.
    await tid(page, 'workspace-switcher').click();
    await tid(page, 'manage-workspaces-btn').click();
    await page.locator('[data-testid="workspace-row"][data-ws-name="Jira unbound"] [data-testid="workspace-tracker-credential-btn"]').click();
    await expect(tid(page, 'workspace-tracker-credential-tracker')).toHaveText(`For: Jira ${JIRA_SITE}`);
    await tid(page, 'workspace-tracker-credential-input').fill('jira-1');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(tid(page, 'workspace-tracker-credential-save-error')).toContainText('cannot be established');
    await page.locator('#workspace-tracker-credential-modal').getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#workspace-tracker-credential-modal')).toHaveCount(0);
    // The deliberate site-specific reference saves for the jira-1 workspace.
    if (await page.locator('[data-testid="workspace-row"]').count() === 0) {
      await tid(page, 'workspace-switcher').click();
      await tid(page, 'manage-workspaces-btn').click();
    }
    await page.locator('[data-testid="workspace-row"][data-ws-name="Jira legacy ref"] [data-testid="workspace-tracker-credential-btn"]').click();
    await tid(page, 'workspace-tracker-credential-input').fill('jira-example-site');
    await tid(page, 'workspace-tracker-credential-save').click();
    await expect(page.locator('#workspace-tracker-credential-modal')).toHaveCount(0);

    expect(await linkTypes('ws-e2epj1')).toMatchObject({ ok: true });
    // The workspace that still names jira-1 stays unresolved.
    expect(await linkTypes('ws-e2epj3')).toMatchObject({ ok: false, message: expect.stringContaining('jira-1') });
    expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
  });

  test('machine-local youtrack-1: the Settings server is allowed, another server refused, and an unknown Settings server is unresolved', async () => {
    const ytLegacy = (id: string, name: string, order: number, serverUrl: string) => ({ ...yt(id, name, order, 'youtrack-1'), backend: { kind: 'youtrack' as const, serverUrl, credentialRef: 'youtrack-1' } });
    const docs = [ytLegacy('ws-e2epy1', 'YT legacy here', 30, 'http://e2e.local'), ytLegacy('ws-e2epy2', 'YT legacy elsewhere', 31, 'http://other.e2e.local')];
    for (const [env, here, elsewhere] of [
      [{}, { ok: true }, { ok: false, message: expect.stringContaining('http://other.e2e.local') }],
      [{ VERMILIAN_E2E_UNCONFIGURED: '1' }, { ok: false, message: expect.stringContaining('cannot be established') }, { ok: false, message: expect.stringContaining('cannot be established') }],
    ] as const) {
      app = await launchAppWithUserDataDir(freshUserDataDir(), {
        VERMILIAN_E2E_WORKSPACE_STORAGE: 'machine-local',
        VERMILIAN_E2E_MACHINE_LOCAL_WORKSPACES: JSON.stringify(docs.map((document) => ({ document }))),
        ...env,
      });
      page = await app.firstWindow();
      await page.waitForLoadState('domcontentloaded');
      expect(await linkTypes('ws-e2epy1'), JSON.stringify(env)).toMatchObject(here);
      expect(await linkTypes('ws-e2epy2'), JSON.stringify(env)).toMatchObject(elsewhere);
      expect(await page.evaluate(() => window.vermilian.debugGetConfigArticleReads!())).toEqual([]);
      if (!('VERMILIAN_E2E_UNCONFIGURED' in env)) await app.close(); // the last one closes in afterEach
    }
  });
});
