/**
 * Saves that must not lose or misplace data (VERM-167), in the packaged app:
 * the configuration article's identity against simulated YouTrack servers, the
 * stand-up notes file, and per-workspace entries sent from a stale screen.
 */
import { test, expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { AddressInfo } from 'net';
import { freshUserDataDir, launchAppWithUserDataDir } from './helpers/launch';
import { readAppConfig } from './helpers/appConfig';

interface Article { id: string; summary: string; content: string; updated: number }
const CFG = JSON.stringify({ version: 1, workspaces: [], activeWorkspaceId: '', boards: {}, dismissals: {} });

async function youtrack(...seed: [string, string, string][]) {
  const articles = new Map<string, Article>(seed.map(([id, summary, content]) => [id, { id, summary, content, updated: 1 }]));
  const writes: string[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      let body = '';
      for await (const c of req) body += String(c);
      const u = new URL(req.url ?? '/', 'http://localhost');
      const send = (o: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/api/admin/projects') return send([{ id: '0-1', name: 'Alpha', shortName: 'ALP', archived: false }]);
      if (u.pathname === '/api/admin/projects/VERM/articles') return send(Number(u.searchParams.get('$skip') ?? 0) ? [] : [...articles.values()]);
      const id = /^\/api\/articles\/([^/]+)$/.exec(u.pathname)?.[1];
      if (id) {
        const a = articles.get(id);
        if (!a) return send({ error: 'Not Found' }, 404);
        if (req.method === 'POST') { a.content = (JSON.parse(body) as { content: string }).content; a.updated++; writes.push(id); }
        return send({ ...a, project: { shortName: 'VERM' } });
      }
      if (u.pathname === '/api/articles') {
        if (req.method === 'POST') { writes.push('created'); return send({ error: 'Forbidden' }, 403); }
        return send([...articles.values()]);
      }
      return send([]);
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    articles, writes,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r(null)); }),
  };
}

let app: ElectronApplication | undefined;
let dir: string;
const closers: (() => Promise<unknown>)[] = [];
test.beforeEach(() => { dir = freshUserDataDir(); fs.mkdirSync(dir, { recursive: true }); });
test.afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const c of closers.splice(0)) await c();
});

async function legacyApp(url: string, rememberedId?: string): Promise<Page> {
  fs.writeFileSync(path.join(dir, 'token'), 'test-token');
  fs.writeFileSync(path.join(dir, 'app-config.json'), JSON.stringify({ youtrackUrl: url, youtrackLogin: 'tester', youtrackTokenFile: path.join(dir, 'token') }));
  if (rememberedId) fs.writeFileSync(path.join(dir, 'article-config-id.txt'), rememberedId);
  app = await launchAppWithUserDataDir(dir, { VERMILIAN_E2E: '', HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') });
  return app.firstWindow();
}
const editBoard = (page: Page, id: string) => page.evaluate(async (boardId) => {
  const cfg = await window.vermilian.getBoardConfig(boardId);
  await window.vermilian.saveBoardConfig({ ...cfg, boardId }, cfg);
}, id);
const boardsOf = (a?: Article) => Object.keys((JSON.parse(a?.content ?? '{}') as { boards?: object }).boards ?? {});

test.describe('configuration article', () => {
  test('a remembered id naming another article is not written; the real one is', async () => {
    const yt = await youtrack(['3-1', 'Family recipes', '# precious'], ['3-2', '_vermilian-config', CFG]);
    closers.push(yt.close);
    const page = await legacyApp(yt.url, '3-1');
    await editBoard(page, '0-1');
    await expect.poll(() => boardsOf(yt.articles.get('3-2'))).toContain('0-1');
    expect(yt.articles.get('3-1')?.content).toBe('# precious');
    expect(new Set(yt.writes)).toEqual(new Set(['3-2']));
  });

  test('changing the server in a session: the new server\'s article with the same id is not written', async () => {
    const a = await youtrack(['3-1', '_vermilian-config', CFG]);
    const b = await youtrack(['3-1', 'Family recipes', '# precious'], ['3-2', '_vermilian-config', CFG]);
    closers.push(a.close, b.close);
    const page = await legacyApp(a.url);
    await editBoard(page, '0-A');
    await expect.poll(() => boardsOf(a.articles.get('3-1'))).toContain('0-A');
    await page.evaluate((url) => window.vermilian.saveConfig({ youtrackUrl: url }), b.url);
    await editBoard(page, '0-B');
    await expect.poll(() => boardsOf(b.articles.get('3-2'))).toContain('0-B');
    expect(boardsOf(b.articles.get('3-2'))).not.toContain('0-A');
    expect(b.articles.get('3-1')?.content).toBe('# precious');
    expect(boardsOf(a.articles.get('3-1'))).not.toContain('0-B');
  });

  test('two matching articles: the user is told and neither is written', async () => {
    const yt = await youtrack(['3-1', '_vermilian-config', CFG], ['3-2', '_vermilian-config', CFG]);
    closers.push(yt.close);
    const page = await legacyApp(yt.url);
    await editBoard(page, '0-1');
    const told = page.getByText('2 articles in project VERM').first();
    await expect(told).toBeVisible();
    // It must not keep the Settings gear out of reach: gone within its 8 s.
    await expect(told).toHaveCount(0, { timeout: 12_000 });
    await page.getByTestId('topbar-settings-btn').or(page.getByTestId('rail-settings-btn')).first().click();
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
    // Longer than the 1.5 s save delay.
    await page.waitForTimeout(3000);
    expect(yt.writes).toEqual([]);
  });
});

test.describe('stand-up notes', () => {
  const file = () => path.join(dir, 'notes', 'standup-2026-12-03.md');
  const save = (page: Page, md: string) => page.evaluate(
    ([folder, markdown]) => window.vermilian.standupSave({ markdown, folder, dateStr: '2026-12-03', timeStr: '10:00' }),
    [path.join(dir, 'notes'), md],
  );

  test('saves at the same moment are all kept', async () => {
    fs.mkdirSync(path.join(dir, 'notes'));
    app = await launchAppWithUserDataDir(dir);
    const page = await app.firstWindow();
    expect((await Promise.all(['one', 'two', 'three'].map((m) => save(page, m)))).every((r) => r.ok)).toBe(true);
    for (const m of ['one', 'two', 'three']) expect(fs.readFileSync(file(), 'utf8')).toContain(m);
    expect(fs.existsSync(path.join(dir, 'standup-pending.json'))).toBe(false);
  });

  test('a save that cannot be made is reported, and the notes stay', async () => {
    test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'needs POSIX permissions');
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(file(), 'PRECIOUS', { mode: 0o400 });
    app = await launchAppWithUserDataDir(dir);
    const r = await save(await app.firstWindow(), 'new');
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('permission denied') });
    expect(fs.readFileSync(file(), 'utf8')).toBe('PRECIOUS');
  });
});

test('one workspace\'s sort or assignee from a stale copy keeps the others', async () => {
  app = await launchAppWithUserDataDir(dir);
  const page = await app.firstWindow();
  await page.evaluate(async () => {
    const stale = await window.vermilian.getConfig();
    await window.vermilian.saveConfig({}, [{ setting: 'defaultAssignees', workspaceId: 'a', value: 'me' }]);
    // A whole list from the stale copy changes nothing.
    await window.vermilian.saveConfig({ defaultAssignees: { ...stale.defaultAssignees, z: 'stale' } });
    await window.vermilian.saveConfig({}, [{ setting: 'defaultAssignees', workspaceId: 'b', value: 'you' }]);
  });
  expect(readAppConfig(dir)?.defaultAssignees).toEqual({ a: 'me', b: 'you' });
  await page.evaluate(() => window.vermilian.saveConfig({}, [{ setting: 'defaultAssignees', reset: true }]));
  expect(readAppConfig(dir)?.defaultAssignees).toEqual({});
});
