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
 * Fake YouTrack and fictional references only; nothing leaves the machine.
 */

import { test, expect, type Page } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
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
  {
    ...yt('ws-e2epc4', 'Jira PC', 3, 'jira-pc'),
    folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['DEMO'] }],
    backend: { kind: 'jira', siteUrl: 'https://example.atlassian.net', email: 'user@example.com', cloudId: '', credentialRef: 'jira-pc' },
  },
];

let app: ElectronApplication;
let page: Page;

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
  test.beforeEach(async () => {
    app = await launchAppWithUserDataDir(freshUserDataDir(), { VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace' });
    page = await app.firstWindow();
    await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
    for (const d of SEEDS) {
      const r = await page.evaluate((doc) => window.vermilian.createWorkspaceArticle(doc), d);
      expect(r.ok, JSON.stringify(r)).toBe(true);
    }
    await page.evaluate((f) => window.vermilian.setCredentialRefSources('youtrack-pc-broken', { command: '', file: f }), BROKEN_FILE);
  });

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
