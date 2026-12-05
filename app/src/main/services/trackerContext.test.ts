import { describe, expect, it, vi } from 'vitest';
import { createTrackerContext, credentialMaterial, SUPERSEDED } from './trackerContext';

function setup() {
  let generation = 0;
  const changes: string[] = [];
  const ctx = createTrackerContext({ generation: () => generation, onChange: (id) => changes.push(id) });
  return { ctx, changes, switchWorkspace: () => { generation += 1; } };
}

const yt = (ws: string, url: string, token: string) => ['per-workspace', ws, url, credentialMaterial(token)];

describe('tracker context (VERM-204)', () => {
  it('is stable while nothing changes', () => {
    const { ctx, changes } = setup();
    const id = ctx.current();
    ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't1'));
    ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't1'));
    expect(ctx.current()).toBe(id);
    expect(changes).toEqual([]);
  });

  for (const [what, next] of [
    ['workspace', yt('ws-b', 'https://a.example', 't1')],
    ['tracker instance', yt('ws-a', 'https://b.example', 't1')],
    ['credential', yt('ws-a', 'https://a.example', 't2')],
    ['storage mode (authorization context)', ['legacy', 'ws-a', 'https://a.example', credentialMaterial('t1')]],
  ] as const) {
    it(`moves on when the ${what} changes`, () => {
      const { ctx, changes } = setup();
      ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't1'));
      const id = ctx.current();
      ctx.observe('youtrack:active', next);
      expect(ctx.current()).not.toBe(id);
      expect(changes).toEqual([ctx.current()]);
    });
  }

  it('moves on when the active workspace is written, even with the same connection', () => {
    const { ctx, changes, switchWorkspace } = setup();
    const id = ctx.current();
    switchWorkspace();
    expect(ctx.current()).not.toBe(id);
    expect(changes).toHaveLength(1);
  });

  it('scopes are independent: a first sighting of another scope changes nothing', () => {
    const { ctx } = setup();
    ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't1'));
    const id = ctx.current();
    ctx.observe('jira:ws-j', ['site', 'user@example.com', 'jira-1']);
    expect(ctx.current()).toBe(id);
  });

  it('never keeps the token itself', () => {
    expect(credentialMaterial('secret-token')).not.toContain('secret-token');
  });

  describe('guard', () => {
    it('returns the read when the context held', async () => {
      const { ctx } = setup();
      await expect(ctx.guard(ctx.current(), async () => 42)).resolves.toBe(42);
    });

    it('refuses an out-of-date id without reading', async () => {
      const { ctx, switchWorkspace } = setup();
      const old = ctx.current();
      switchWorkspace();
      const read = vi.fn(async () => 1);
      await expect(ctx.guard(old, read)).rejects.toMatchObject(SUPERSEDED);
      expect(read).not.toHaveBeenCalled();
    });

    it('discards a late response when the workspace switched during the read', async () => {
      const { ctx, switchWorkspace } = setup();
      await expect(ctx.guard(ctx.current(), async () => { switchWorkspace(); return 'ws-a data'; })).rejects.toMatchObject(SUPERSEDED);
    });

    it('discards the read that itself sees a changed credential', async () => {
      const { ctx } = setup();
      ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't1'));
      await expect(ctx.guard(ctx.current(), async () => {
        ctx.observe('youtrack:active', yt('ws-a', 'https://a.example', 't2'));
        return 'data';
      })).rejects.toMatchObject(SUPERSEDED);
    });

    it('an unaffected caller (no id) still has a late response discarded', async () => {
      const { ctx, switchWorkspace } = setup();
      await expect(ctx.guard(undefined, async () => 'x')).resolves.toBe('x');
      await expect(ctx.guard(undefined, async () => { switchWorkspace(); return 'x'; })).rejects.toMatchObject(SUPERSEDED);
    });
  });
});
