import http from 'node:http';
import type { AddressInfo } from 'node:net';

// A fake YouTrack over HTTP that several app instances share. The in-memory
// fake (VERMILIAN_E2E=1) lives inside one process, so it cannot show what two
// computers do to each other. Articles only; fictional values only. Like
// YouTrack, an article update is unconditional.

export const GENERATION = 'gen-shared-0001';
export const WS1 = 'workspace-1700000000001';
export const WS2 = 'workspace-1700000000002';

interface Article { id: string; idReadable: string; summary: string; content: string; updated: number }
interface Request { method: string; path: string; body: string }

export interface SharedYouTrack {
  url: string;
  /** Runs before each request is answered; awaiting holds the request. */
  hooks: Array<(r: Request) => void | Promise<void>>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doc(workspaceId: string): any;
  articleId(workspaceId: string): string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  marker(): any;
  /** The article's version, to show it was not rewritten. */
  updated(workspaceId: string): number;
  writes: string[];
  close(): Promise<void>;
}

const fence = (o: unknown) => '```json\n' + JSON.stringify(o, null, 2) + '\n```';

export async function startSharedYouTrack(): Promise<SharedYouTrack> {
  const articles = new Map<string, Article>();
  const hooks: SharedYouTrack['hooks'] = [];
  const writes: string[] = [];
  let clock = 1000;
  let n = 0;
  const add = (summary: string, content: string) => {
    n += 1;
    const a = { id: `a${n}`, idReadable: `VERM-A-${n}`, summary, content, updated: ++clock };
    articles.set(a.id, a);
    return a;
  };
  const server = http.createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://localhost');
      let body = '';
      for await (const chunk of req) body += String(chunk);
      const method = req.method ?? 'GET';
      for (const h of [...hooks]) await h({ method, path: u.pathname, body });
      const send = (o: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const id = /^\/api\/articles\/([^/]+)$/.exec(u.pathname)?.[1];
      if (u.pathname === '/api/users/me') return send({ login: 'tester', name: 'Tester' });
      if (u.pathname === '/api/admin/projects') {
        return send([['0-1', 'Alpha', 'ALP'], ['0-2', 'Beta', 'BET'], ['0-3', 'Gamma', 'GAM']].map(([pid, name, shortName]) => ({ id: pid, name, shortName, archived: false })));
      }
      if (/^\/api\/admin\/projects\/[^/]+\/articles$/.test(u.pathname)) return send(Number(u.searchParams.get('$skip') ?? 0) ? [] : [...articles.values()]);
      if (id) {
        const a = articles.get(id);
        if (!a) return send({ error: 'Not Found' }, 404);
        if (method === 'POST') { a.content = (JSON.parse(body) as { content: string }).content; a.updated = ++clock; writes.push(a.summary); }
        if (method === 'DELETE') articles.delete(id);
        return send({ ...a, project: { shortName: 'VERM' } });
      }
      if (u.pathname === '/api/articles') return send([...articles.values()]);
      return send([]);
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const doc = (workspaceId: string, name: string, order: number, projectIds: string[]) => ({
    schema: 1, workspaceId, name, order,
    backend: { kind: 'youtrack', serverUrl: url, credentialRef: 'youtrack-1' },
    ai: { credentialRef: null }, masterPlan: { articleId: null },
    folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds }], boards: {}, dismissals: {},
  });
  const stamp = (a: Article) => ({ articleId: a.id, updated: a.updated });
  const cfg = add('_vermilian-config', JSON.stringify({ version: 1, activeWorkspaceId: '', workspaces: [], boards: {}, dismissals: {} }));
  const a1 = add(`_vermilian-ws-${WS1}`, fence(doc(WS1, 'One', 0, ['0-1'])));
  const a2 = add(`_vermilian-ws-${WS2}`, fence(doc(WS2, 'Two', 1, ['0-2'])));
  add('_vermilian-storage-activation', fence({
    schema: 1, kind: 'vermilian-storage-activation', state: 'active', generation: GENERATION, sequence: 1,
    activatedAt: '2026-01-01T00:00:00Z', retiredAt: null, sources: { config: stamp(cfg), jiraProfile: null },
    workspaces: { [WS1]: stamp(a1), [WS2]: stamp(a2) },
  }));
  const find = (w: string) => [...articles.values()].find((a) => a.summary === `_vermilian-ws-${w}`)!;
  return {
    url, hooks, writes,
    doc: (w) => JSON.parse(find(w).content.replace(/```json|```/g, '')),
    articleId: (w) => find(w).id,
    marker: () => JSON.parse([...articles.values()].find((a) => a.summary === '_vermilian-storage-activation')!.content.replace(/```json|```/g, '')),
    updated: (w) => find(w).updated,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
