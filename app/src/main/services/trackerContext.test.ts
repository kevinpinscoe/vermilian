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

    it('discards a failure when the context changed while the read ran', async () => {
      const { ctx, switchWorkspace } = setup();
      await expect(ctx.guard(ctx.current(), async () => {
        switchWorkspace();
        throw { status: 403, message: 'old credential refused' };
      })).rejects.toMatchObject(SUPERSEDED);
    });

    it('keeps the original failure when the context did not change', async () => {
      const { ctx } = setup();
      const failure = { status: 404, message: 'Issue not found' };
      await expect(ctx.guard(ctx.current(), async () => { throw failure; })).rejects.toBe(failure);
    });

    it('refuses before dispatch when the context changes during connection resolution', async () => {
      const { ctx } = setup();
      ctx.observe('jira:ws-j', ['key', credentialMaterial('old')]);
      const dispatch = vi.fn(async () => 'answer');
      await expect(ctx.guard(ctx.current(), async (ensure) => {
        ctx.observe('jira:ws-j', ['key', credentialMaterial('new')]); // resolution found a new credential
        ensure();
        return dispatch();
      })).rejects.toMatchObject(SUPERSEDED);
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('dispatches when the context held through resolution', async () => {
      const { ctx } = setup();
      const dispatch = vi.fn(async () => 'answer');
      await expect(ctx.guard(ctx.current(), async (ensure) => { ensure(); return dispatch(); })).resolves.toBe('answer');
      expect(dispatch).toHaveBeenCalledOnce();
    });

    it('a credential change in Settings (invalidate) discards answers and failures in flight', async () => {
      const { ctx, changes } = setup();
      const id = ctx.current();
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const ok = ctx.guard(id, async () => { await held; return 'old data'; });
      const bad = ctx.guard(id, async () => { await held; throw { status: 401, message: 'revoked' }; });
      ctx.invalidate();
      release();
      await expect(ok).rejects.toMatchObject(SUPERSEDED);
      await expect(bad).rejects.toMatchObject(SUPERSEDED);
      expect(ctx.current()).not.toBe(id);
      expect(changes).toEqual([ctx.current()]);
      await expect(ctx.guard(id, async () => 'x')).rejects.toMatchObject(SUPERSEDED);
    });

    it('after invalidate, the replacement credential is a first sighting: the context moves once', () => {
      const { ctx, changes } = setup();
      ctx.observe('jira:ws-j', ['key', credentialMaterial('old')]);
      ctx.invalidate();
      const id = ctx.current();
      ctx.observe('jira:ws-j', ['key', credentialMaterial('new')]);
      expect(ctx.current()).toBe(id);
      expect(changes).toHaveLength(1);
      // A later change is still a change.
      ctx.observe('jira:ws-j', ['key', credentialMaterial('newer')]);
      expect(ctx.current()).not.toBe(id);
    });

    it('the id never carries a fingerprint or a credential', () => {
      const { ctx } = setup();
      ctx.observe('jira:ws-j', ['key', credentialMaterial('secret-token')]);
      ctx.observe('jira:ws-j', ['key', credentialMaterial('other-token')]);
      ctx.invalidate();
      expect(ctx.current()).toMatch(/^\d+\.\d+$/);
    });

    it('an unaffected caller (no id) still has a late response discarded', async () => {
      const { ctx, switchWorkspace } = setup();
      await expect(ctx.guard(undefined, async () => 'x')).resolves.toBe('x');
      await expect(ctx.guard(undefined, async () => { switchWorkspace(); return 'x'; })).rejects.toMatchObject(SUPERSEDED);
    });
  });
});
