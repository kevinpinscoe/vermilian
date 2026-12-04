// Which article _vermilian-config is (VERM-167): bound to the server, id,
// project, title and format, and checked before every write. A simulated
// YouTrack only; no article but the configuration one may ever change.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultBoardConfig } from '../../shared/boardConfig';

const st = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => st.dir } }));

interface Art { id: string; summary: string; content: string; updated: number; project: string }
type Server = { arts: Record<string, Art>; down: boolean; denied: boolean; created: number };
const servers: Record<string, Server> = {};
const at = (url: string) => servers[url.replace(/\/+$/, '').toLowerCase()];
let beforeUpdate: (() => void | Promise<void>) | null = null;
let beforeList: (() => void | Promise<void>) | null = null;
vi.mock('../api/client', () => ({
  youtrack: {
    async listMigrationSourceArticles(u: string) {
      await beforeList?.();
      const s = at(u);
      if (s.down || s.denied) return { ok: false, reason: 'fetch-error' };
      return { ok: true, articles: Object.values(s.arts).filter((a) => a.project === 'VERM').map((a) => ({ ...a })) };
    },
    async lookupVermilianArticle(u: string, _t: string, id: string) {
      const s = at(u);
      if (s.down || s.denied) return { state: 'failed', message: s.down ? 'fetch failed' : 'status 403' };
      const a = s.arts[id];
      return a ? { state: 'found', article: { ...a, projectShortName: a.project } } : { state: 'absent' };
    },
    async getVermilianArticle(u: string, _t: string, id: string) { const s = at(u); return s.down || s.denied ? null : s.arts[id] ? { ...s.arts[id] } : null; },
    async findVermilianArticle(u: string) { const s = at(u); return s.down ? null : Object.values(s.arts).find((a) => a.summary === '_vermilian-config') ?? null; },
    async createVermilianArticle(u: string, _t: string, content: string) {
      const s = at(u);
      if (s.down || s.denied) return null;
      s.created++;
      const a = { id: `new-${s.created}`, summary: '_vermilian-config', content, updated: 1, project: 'VERM' };
      s.arts[a.id] = a;
      return { ...a };
    },
    async updateVermilianArticle(u: string, _t: string, id: string, content: string) {
      await beforeUpdate?.();
      const s = at(u);
      if (s.down || s.denied || !s.arts[id]) return null;
      s.arts[id] = { ...s.arts[id], content, updated: s.arts[id].updated + 1 };
      return { updated: s.arts[id].updated };
    },
  },
}));

const ac = await import('./articleConfig');
const A = 'https://a.example';
const B = 'https://b.example';
const CFG = '{"version":1,"workspaces":[],"activeWorkspaceId":"","boards":{},"dismissals":{}}';
const config = (id: string, content = CFG): Art => ({ id, summary: '_vermilian-config', content, updated: 1, project: 'VERM' });
const notes = (id: string): Art => ({ id, summary: 'Family recipes', content: '# precious', updated: 1, project: 'VERM' });
const server = (url: string, ...arts: Art[]) => { servers[url] = { arts: Object.fromEntries(arts.map((a) => [a.id, a])), down: false, denied: false, created: 0 }; };
const edit = (id = '0-1') => ac.updateBoardConfig(defaultBoardConfig(id));
const boards = (url: string, id: string) => Object.keys((JSON.parse(servers[url].arts[id].content) as { boards: object }).boards);
const legacyFile = () => path.join(st.dir, 'article-config-id.txt');
const identityFile = () => path.join(st.dir, 'article-config-identity.json');
const statuses: { kind: string; message?: string }[] = [];
const problem = () => statuses.filter((s) => s.kind === 'article-unverified' || s.kind === 'version-too-high').map((s) => s.message ?? s.kind).join('\n');
const restart = () => ac.resetForTests();

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  st.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verm167-art-'));
  ac.resetForTests();
  ac.setWriteGuard(async () => ({ allowed: true, message: '' }));
  statuses.length = 0;
  ac.setStatusNotifier((s) => { statuses.push(s as never); });
  beforeUpdate = null;
  beforeList = null;
  server(A, config('1-1'), notes('1-2'));
  server(B, notes('1-1'), config('1-9'));
});

describe('an unrelated article is never overwritten', () => {
  it('a remembered id from before this version that names another article', async () => {
    fs.writeFileSync(legacyFile(), '1-2');
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(servers[A].arts['1-2'].content).toBe('# precious');
    expect(boards(A, '1-1')).toEqual(['0-1']);
    expect(fs.existsSync(legacyFile())).toBe(false);
  });

  it('a damaged remembered id', async () => {
    fs.writeFileSync(legacyFile(), '1-');
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it('the server changed between sessions and the old id exists there', async () => {
    await ac.load(A, 't');
    restart();
    await ac.load(B, 't');
    edit();
    await ac.flush(B, 't');
    expect(servers[B].arts['1-1'].content).toBe('# precious');
    expect(boards(B, '1-9')).toEqual(['0-1']);
  });

  it('the server changed during the session', async () => {
    await ac.load(A, 't');
    edit('0-A');
    ac.bindServer(B);
    await ac.load(B, 't');
    edit('0-B');
    await ac.flush(B, 't');
    expect(servers[B].arts['1-1'].content).toBe('# precious');
    // Nothing of server A is written to server B.
    expect(boards(B, '1-9')).toEqual(['0-B']);
    expect(problem()).toContain('previous YouTrack server');
  });

  it('a save still waiting for the old server is not sent to the new one, nor a save for the new one with the old layout', async () => {
    await ac.load(A, 't');
    edit('0-A');
    await ac.flush(B, 't');
    expect(servers[B].arts['1-1'].content).toBe('# precious');
    expect(boards(B, '1-9')).toEqual([]);
    expect(ac.hasUnsavedChanges()).toBe(true);
  });

  it('the server changes while a save is being checked', async () => {
    await ac.load(A, 't');
    edit('0-A');
    const lookup = (await import('../api/client')).youtrack;
    const real = lookup.lookupVermilianArticle;
    vi.spyOn(lookup, 'lookupVermilianArticle').mockImplementationOnce(async (...a) => { const r = await real(...a); ac.bindServer(B); return r; });
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual([]);
    expect(servers[B].arts['1-1'].content).toBe('# precious');
  });

  it('the server changes while the first load is running', async () => {
    let go!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((r) => { reached = r; });
    beforeList = () => { beforeList = null; reached(); return new Promise<void>((r) => { go = r; }); };
    const first = ac.load(A, 't');
    await at;
    ac.bindServer(B);
    const second = ac.load(B, 't');
    go();
    await Promise.all([first, second]);
    edit('0-B');
    await ac.flush(B, 't');
    expect(boards(B, '1-9')).toEqual(['0-B']);
    expect(boards(A, '1-1')).toEqual([]);
  });

  it.each([
    ['renamed', (a: Art) => { a.summary = 'My notes'; }],
    ['moved to another project', (a: Art) => { a.project = 'OTHER'; }],
    ['made into something else', (a: Art) => { a.content = '# my notes'; }],
    ['given a list', (a: Art) => { a.content = '[]'; }],
    ['given JSON of another kind', (a: Art) => { a.content = '{"recipes":[]}'; }],
    ['given malformed sections', (a: Art) => { a.content = '{"version":1,"workspaces":"x"}'; }],
    ['written by a newer Vermilian', (a: Art) => { a.content = '{"version":99,"workspaces":[]}'; }],
  ])('after loading, the article was %s', async (_n, change) => {
    await ac.load(A, 't');
    change(servers[A].arts['1-1']);
    servers[A].arts['1-1'].updated = 5;
    const before = { ...servers[A].arts['1-1'] };
    edit();
    await ac.flush(A, 't');
    expect(servers[A].arts['1-1']).toEqual(before);
    expect(servers[A].created).toBe(0);
    expect(ac.hasUnsavedChanges()).toBe(true);
    expect(problem()).not.toBe('');
  });

  it('a replaced article is found again by its title', async () => {
    await ac.load(A, 't');
    delete servers[A].arts['1-1'];
    servers[A].arts['1-7'] = config('1-7', CFG.replace('"boards":{}', '"boards":{"0-R":{"boardId":"0-R"}}'));
    edit();
    await ac.flush(A, 't');
    expect(boards(A, '1-7').sort()).toEqual(['0-1', '0-R']);
  });
});

describe('refusing instead of guessing', () => {
  it('two matching articles: reported, neither written, nothing created', async () => {
    servers[A].arts['1-8'] = config('1-8');
    await ac.load(A, 't');
    expect(problem()).toContain('2 articles');
    expect(ac.getCachedConfig()).toBeNull();
    edit();
    await ac.flush(A, 't');
    expect([servers[A].arts['1-1'].content, servers[A].arts['1-8'].content]).toEqual([CFG, CFG]);
    expect(servers[A].created).toBe(0);
  });

  it('two matching articles, and an old remembered id: still reported, the id is not believed', async () => {
    servers[A].arts['1-8'] = config('1-8');
    fs.writeFileSync(legacyFile(), '1-8');
    await ac.load(A, 't');
    expect(problem()).toContain('2 articles');
  });

  it('malformed content on load is reported and kept', async () => {
    servers[A].arts['1-1'].content = '{"version":1,';
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(servers[A].arts['1-1'].content).toBe('{"version":1,');
    expect(problem()).toContain('not a Vermilian configuration');
  });

  it.each(['down', 'denied'] as const)('server %s at start: nothing is created or written, and it works once back', async (k) => {
    servers[A][k] = true;
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(servers[A].created).toBe(0);
    servers[A][k] = false;
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it.each(['down', 'denied'] as const)('server %s at the check before a write: not written, edit kept', async (k) => {
    await ac.load(A, 't');
    edit();
    servers[A][k] = true;
    await ac.flush(A, 't');
    expect(ac.hasUnsavedChanges()).toBe(true);
    servers[A][k] = false;
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it('a known article that can no longer be seen is not replaced by a new one until Force resync', async () => {
    await ac.load(A, 't');
    restart();
    delete servers[A].arts['1-1'];
    await ac.load(A, 't');
    expect(servers[A].created).toBe(0);
    expect(problem()).toContain('Force resync');
    await ac.forceReload(A, 't');
    expect(servers[A].created).toBe(1);
  });

  it('an old remembered id naming the configuration article in another project: not replaced', async () => {
    servers[A].arts['1-1'].project = 'OTHER';
    fs.writeFileSync(legacyFile(), '1-1');
    await ac.load(A, 't');
    expect(servers[A].created).toBe(0);
    expect(problem()).toContain('project');
  });

  it('with per-workspace storage, a missing legacy article is not reported', async () => {
    await ac.load(A, 't');
    restart();
    delete servers[A].arts['1-1'];
    ac.setWriteGuard(async () => ({ allowed: false, message: 'per-workspace' }));
    await ac.load(A, 't');
    expect(problem()).toBe('');
  });

  it('a first launch still creates it, and the storage guard still prevents that', async () => {
    server(A, notes('1-2'));
    ac.setWriteGuard(async () => ({ allowed: false, message: 'per-workspace' }));
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(servers[A].created).toBe(0);
    ac.setWriteGuard(async () => ({ allowed: true, message: '' }));
    await ac.flush(A, 't');
    expect(servers[A].created).toBe(1);
    expect(servers[A].arts['1-2'].content).toBe('# precious');
  });
});

describe('the remembered identity', () => {
  it('is bound to the server and kept private; spelling of the URL does not matter', async () => {
    await ac.load(`${A}/`, 't');
    expect(JSON.parse(fs.readFileSync(identityFile(), 'utf8'))).toEqual({ schema: 1, serverUrl: A, articleId: '1-1', project: 'VERM', title: '_vermilian-config' });
    if (process.platform !== 'win32') expect(fs.statSync(identityFile()).mode & 0o777).toBe(0o600);
    ac.bindServer('HTTPS://A.example');
    edit();
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it.each(['', '{', 'null', '{"schema":1}', '{"schema":1,"serverUrl":5,"articleId":"1-2"}'])('a damaged identity file (%j) is ignored', async (text) => {
    fs.writeFileSync(identityFile(), text);
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it('a hand-edited identity naming another article is not believed', async () => {
    fs.writeFileSync(identityFile(), JSON.stringify({ schema: 1, serverUrl: A, articleId: '1-2', project: 'VERM', title: '_vermilian-config' }));
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(servers[A].arts['1-2'].content).toBe('# precious');
    expect(boards(A, '1-1')).toEqual(['0-1']);
  });

  it('that cannot be written does not stop loading or saving', async () => {
    fs.writeFileSync(legacyFile(), '1-1');
    vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('x'), { code: 'EACCES' }));
    await ac.load(A, 't');
    edit();
    await ac.flush(A, 't');
    expect(boards(A, '1-1')).toEqual(['0-1']);
    expect(fs.existsSync(legacyFile())).toBe(true);
    expect(fs.readdirSync(st.dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
