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
 * Fake YouTrack and fictional references only; nothing leaves the machine.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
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

async function start(env: Record<string, string> = {}) {
  userDataDir = freshUserDataDir();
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
