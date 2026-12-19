// Harness (AI-151) for moving workspaces to this computer, before anything is
// applied (ADR-0015 D8 steps 1–4, VERM-251): the preflight, the verified
// migration source and the preview, against the fake YouTrack holding several
// workspaces, a shared project membership, the legacy layout and invalid
// documents. Isolated (VERM-154); fictional data only.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../src/shared/workspaceSchema';
import { WORKSPACE_ARTICLE_PREFIX } from '../src/shared/workspaceArticle';
import { defaultBoardConfig } from '../src/shared/boardConfig';

const SERVER = 'http://e2e.local';
const SITE = 'https://example.atlassian.net';

function doc(id: string, name: string, order: number, projects: string[], over: Partial<WorkspaceDocument> = {}): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION, workspaceId: id, name, order,
    backend: { kind: 'youtrack', serverUrl: SERVER, credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: projects.length ? [{ id: `f-${id}`, name: 'Projects', order: 0, parentId: null, projectIds: projects }] : [],
    boards: {}, dismissals: {}, ...over,
  };
}

// ws-a and ws-b share project 0-1 (a shared membership); ws-j uses jira-1; ws-x is invalid.
const DOCS = [
  doc('ws-a', 'Alpha', 0, ['0-1', '0-2']),
  doc('ws-b', 'Bravo', 1, ['0-1']),
  doc('ws-c', 'Charlie', 2, []),
  doc('ws-j', 'Jira work', 3, ['ENG'], { backend: { kind: 'jira', siteUrl: SITE, email: 'user@example.com', cloudId: '', credentialRef: 'jira-1' } }),
];
const ARTICLES = [
  ...DOCS.map((d) => ({ summary: `${WORKSPACE_ARTICLE_PREFIX}${d.workspaceId}`, content: JSON.stringify(d, null, 2) })),
  { summary: `${WORKSPACE_ARTICLE_PREFIX}ws-x`, content: 'not json' },
];
const PER_WORKSPACE = {
  VERMILIAN_E2E_WORKSPACE_STORAGE: 'per-workspace',
  VERMILIAN_E2E_WS_ARTICLES: JSON.stringify(ARTICLES),
  VERMILIAN_E2E_JIRA_ARTICLE_CONTENT: JSON.stringify({ version: 1, profile: { siteUrl: SITE, email: 'user@example.com', cloudId: '' } }),
};

const sha = (p: string) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const sources = (userData: string) => {
  const root = path.join(userData, 'migration-sources');
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
};

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="topbar-settings-btn"]', { timeout: 15_000 });
  return page;
}

function withActive(userData: string, id: string): string {
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'active-workspace.json'), JSON.stringify({ activeWorkspaceId: id }));
  return userData;
}

async function openPreview(page: Page) {
  await page.locator('[data-testid="topbar-settings-btn"]').click();
  const section = page.getByTestId('move-section');
  await section.getByTestId('move-preview-btn').click();
  return section;
}

const articlesNow = (page: Page) => page.evaluate(() => window.vermilian.debugGetWorkspaceArticles!());

test.describe('Move workspaces to this computer: preflight, source and preview (VERM-251)', () => {
  let app: ElectronApplication | undefined;

  test.afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  test('the preview lists every workspace with its reason, credential, projects and local data; only the source is written', async () => {
    const userData = withActive(freshUserDataDir(), 'ws-a');
    app = await launchAppWithUserDataDir(userData, PER_WORKSPACE);
    const page = await ready(app);
    // Local use of ws-b on this computer: two Runway rows, added while it was active.
    const added = await page.evaluate(async () => {
      await window.vermilian.setActiveWorkspace('ws-b');
      const r = [
        await window.vermilian.runwayItemsAddSection({ workspaceId: 'ws-b', text: 'Today' }),
        await window.vermilian.runwayItemsAddNote({ workspaceId: 'ws-b', text: 'Remember' }),
      ];
      await window.vermilian.setActiveWorkspace('ws-a');
      return r;
    });
    expect(added.map((r) => r.ok), JSON.stringify(added)).toEqual([true, true]);
    const before = await articlesNow(page);
    const local = ['workspace-storage.json', 'active-workspace.json'].filter((f) => fs.existsSync(path.join(userData, f)));
    const localBefore = Object.fromEntries(local.map((f) => [f, sha(path.join(userData, f))]));

    const section = await openPreview(page);
    const preview = section.getByTestId('move-preview');
    await expect(preview).toBeVisible({ timeout: 20_000 });

    // Every workspace, valid and invalid.
    for (const id of ['ws-a', 'ws-b', 'ws-c', 'ws-j', 'ws-x']) await expect(section.getByTestId(`move-row-${id}`)).toBeVisible();
    await expect(section.getByTestId('move-reason-ws-a')).toHaveText('active on this computer');
    await expect(section.getByTestId('move-reason-ws-b')).toHaveText('has 2 Runway rows here');
    await expect(section.getByTestId('move-reason-ws-c')).toHaveText('no local use found on this computer');
    await expect(section.getByTestId('move-row-ws-x')).toHaveAttribute('data-status', 'invalid');
    await expect(section.getByTestId('move-errors-ws-x')).not.toBeEmpty();

    // Credential status is its own column; the project count comes from the document.
    await expect(section.getByTestId('move-credential-ws-a')).toHaveText('Resolved (youtrack-1)');
    await expect(section.getByTestId('move-projects-ws-a')).toHaveText('2 projects in the stored document');
    await expect(section.getByTestId('move-projects-ws-c')).toHaveText('0 projects in the stored document');
    await expect(section.getByTestId('move-local-ws-b')).toHaveText('Runway: 0 tickets, 1 sections, 1 notes');

    // jira-1: the manual binding action is explained.
    await expect(section.getByTestId('move-action-ws-j')).toContainText('bind a site-specific credential reference');
    await expect(section.getByTestId('move-action-ws-a')).toHaveCount(0);

    // Selection: active always selected, invalid never selectable; nothing silently dropped.
    const box = (id: string) => section.getByTestId(`move-row-${id}`).locator('input[type="checkbox"]');
    await expect(box('ws-a')).toBeChecked();
    await expect(box('ws-a')).toBeDisabled();
    await expect(box('ws-x')).toBeDisabled();
    await expect(box('ws-x')).not.toBeChecked();
    await expect(section.getByTestId('move-summary')).toHaveText('2 selected, 2 not selected (preserved), 1 invalid (quarantined)');
    await box('ws-c').evaluate((el) => (el as HTMLInputElement).click()); // the wide table may sit outside the viewport
    await expect(section.getByTestId('move-summary')).toHaveText('3 selected, 1 not selected (preserved), 1 invalid (quarantined)');
    await expect(section.getByTestId('move-notes')).toContainText('stay importable later');
    // A valid selection can be moved (VERM-252), after a confirmation.
    await expect(section.getByTestId('move-apply-btn')).toBeEnabled();

    // The migration source: one verified directory, holding the articles and the local files.
    const [id] = sources(userData);
    expect(sources(userData)).toHaveLength(1);
    await expect(preview).toHaveAttribute('data-source-id', id);
    const dir = path.join(userData, 'migration-sources', id);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.storageMode).toBe('per-workspace');
    expect(manifest.activeWorkspaceId).toBe('ws-a');
    const names = manifest.files.map((f: { name: string }) => f.name).sort();
    expect(names).toEqual(['active-workspace.json', 'app-config.json', 'articles.json', 'runway-metadata.sqlite', 'vermilian-state.sqlite', 'workspace-config.json', 'workspace-storage.json']);
    const cache = manifest.files.find((f: { name: string }) => f.name === 'workspace-config.json');
    if (fs.existsSync(path.join(userData, 'workspace-config.json'))) expect(cache.present).toBe(true);
    else expect(cache).toEqual({ name: 'workspace-config.json', present: false });
    for (const f of manifest.files) if (f.present) expect(sha(path.join(dir, f.name))).toBe(f.sha256);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'articles.json'), 'utf8')) as Array<{ summary: string }>;
    expect(saved.filter((a) => a.summary.startsWith(WORKSPACE_ARTICLE_PREFIX))).toHaveLength(5);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);

    // Nothing else changed: no article written, the local state as it was.
    expect(await articlesNow(page)).toEqual(before);
    for (const [f, h] of Object.entries(localBefore)) expect(sha(path.join(userData, f))).toBe(h);
    expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('per-workspace');
  });

  test('an invalid active workspace stops the move before anything is written, and offers both recovery paths', async () => {
    const userData = withActive(freshUserDataDir(), 'ws-x');
    app = await launchAppWithUserDataDir(userData, PER_WORKSPACE);
    const page = await ready(app);
    const section = await openPreview(page);
    const stop = section.getByTestId('move-stop');
    await expect(stop).toBeVisible({ timeout: 20_000 });
    await expect(stop).toContainText('(ws-x) is invalid, so migration stops before writing anything');
    await expect(stop).toContainText('Repair the active workspace in Settings');
    await expect(stop).toContainText('make another workspace active first, deliberately');
    for (const id of ['ws-a', 'ws-b', 'ws-c', 'ws-j', 'ws-x']) {
      await expect(section.getByTestId(`move-row-${id}`).locator('input[type="checkbox"]')).toBeDisabled();
    }
    await expect(section.getByTestId('move-summary')).toHaveCount(0);
    await expect(section.getByTestId('move-apply-btn')).toBeDisabled();
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'active-workspace.json'), 'utf8'))).toEqual({ activeWorkspaceId: 'ws-x' });
    expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('per-workspace');
  });

  test('preflight refuses while a timer worklog is held or uncertain, and writes nothing', async () => {
    const userData = withActive(freshUserDataDir(), 'ws-a');
    app = await launchAppWithUserDataDir(userData, PER_WORKSPACE);
    const page = await ready(app);
    // Placed after startup, so startup recovery does not act on it; only its presence matters.
    fs.writeFileSync(path.join(userData, 'timer-recovery-e2e-held.json'), '{}');
    const section = await openPreview(page);
    await expect(section.getByTestId('move-refusals')).toContainText('held or uncertain', { timeout: 20_000 });
    await expect(section.getByTestId('move-preview')).toHaveCount(0);
    expect(sources(userData)).toEqual([]);
    fs.rmSync(path.join(userData, 'timer-recovery-e2e-held.json'));
    // Positive control: with the worklog resolved the same computer gets its preview.
    await section.getByTestId('move-preview-btn').click();
    await expect(section.getByTestId('move-preview')).toBeVisible({ timeout: 20_000 });
    expect(sources(userData)).toHaveLength(1);
  });

  test('the legacy layout: workspaces of the old shared configuration keep their IDs, and the cache is in the source', async () => {
    const W1 = 'workspace-1700000000001';
    const W2 = 'workspace-1700000000002';
    const LEGACY = {
      version: 1,
      activeWorkspaceId: W1,
      workspaces: [
        { id: W1, name: 'Workspace A', order: 0, folders: [{ id: 'folder-a', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
        { id: W2, name: 'Workspace B', order: 1, folders: [{ id: 'folder-b', name: 'Projects', order: 0, parentId: null, projectIds: ['0-1'] }] },
      ],
      boards: { '0-1': defaultBoardConfig('0-1') },
      dismissals: {},
    };
    const userData = withActive(freshUserDataDir(), W2);
    app = await launchAppWithUserDataDir(userData, {
      VERMILIAN_E2E_ARTICLE_CONTENT: JSON.stringify(LEGACY, null, 2),
      VERMILIAN_E2E_JIRA_ARTICLE_CONTENT: JSON.stringify({ version: 1, profile: { siteUrl: SITE, email: 'user@example.com', cloudId: '' } }),
    });
    const page = await ready(app);
    expect((await page.evaluate(() => window.vermilian.getStorageStatus())).mode).toBe('legacy');
    const section = await openPreview(page);
    await expect(section.getByTestId('move-preview')).toBeVisible({ timeout: 20_000 });
    await expect(section.getByTestId(`move-row-${W1}`)).toBeVisible();
    await expect(section.getByTestId(`move-reason-${W2}`)).toHaveText('active on this computer');
    await expect(section.getByTestId(`move-projects-${W2}`)).toHaveText('1 project in the stored document');
    await expect(section.getByTestId('move-table').locator('tbody tr')).toHaveCount(3); // two workspaces and the Jira profile

    const [id] = sources(userData);
    const dir = path.join(userData, 'migration-sources', id);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.storageMode).toBe('legacy');
    const cache = manifest.files.find((f: { name: string }) => f.name === 'workspace-config.json');
    const live = path.join(userData, 'workspace-config.json');
    // The legacy layout keeps a cache of the shared configuration on this computer.
    expect(fs.existsSync(live)).toBe(true);
    expect(cache.present).toBe(true);
    expect(cache.sha256).toBe(sha(path.join(dir, 'workspace-config.json')));
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'articles.json'), 'utf8')) as Array<{ role: string }>;
    expect(saved.map((a) => a.role).sort()).toEqual(['config', 'jira-profile']);
  });
});
