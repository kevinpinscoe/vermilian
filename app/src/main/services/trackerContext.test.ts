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

// YouTrack has no provider cache: every read resolves its connection and the
// context observes it (VERM-248 final review). These run the same order as
// the main process does: guard, ticket (begin), resolution, observe, ensure,
// dispatch. Each resolution is settled by hand; there are no sleeps.
describe('tracker context: YouTrack credential-resolution supersession (VERM-248 final review)', () => {
  const scope = 'youtrack:ws-a';
  const A_OLD = yt('ws-a', 'https://a.example', 'old');
  const A_NEW = yt('ws-a', 'https://a.example', 'new');

  function hand<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }
  /** One YouTrack read as ipc.ts makes it; `sent` records the connection a request went out on. */
  function read(ctx: ReturnType<typeof setup>['ctx'], resolution: Promise<unknown[]>, sent: unknown[][], expected = ctx.current()) {
    return ctx.guard(expected, async (ensure) => {
      const ticket = ctx.begin(scope);
      const material = await resolution;
      ctx.observe(scope, material, ticket);
      ensure();
      sent.push(material);
      if (material.includes('unavailable')) throw { reason: 'credential', message: 'unavailable' };
      return `data under ${JSON.stringify(material)}`;
    });
  }

  it('an older resolution completing after a newer one: discarded, sends nothing, and the newer identity stands', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_OLD); // the board was read with the old token
    const sent: unknown[][] = [];
    const older = hand<unknown[]>();
    const newer = hand<unknown[]>();
    const a = read(ctx, older.promise, sent); // began before the rotation
    const b = read(ctx, newer.promise, sent);
    newer.resolve(A_NEW); // the rotated token: the context moves once
    await expect(b).rejects.toMatchObject(SUPERSEDED); // b began under the old context, as a did
    older.resolve(A_OLD); // the obsolete resolution lands last
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(sent).toEqual([]); // neither request went out under a context it did not start in
    expect(changes).toHaveLength(1); // the obsolete one moved nothing
    // The renderer reads again under the new context: accepted at once, no further reset.
    const again = hand<unknown[]>();
    const c = read(ctx, again.promise, sent);
    again.resolve(A_NEW);
    await expect(c).resolves.toContain('data under');
    expect(sent).toEqual([A_NEW]);
    expect(changes).toHaveLength(1);
  });

  it('an older failed resolution completing after a newer success neither overwrites the identity nor resets again', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_OLD);
    const sent: unknown[][] = [];
    const older = hand<unknown[]>();
    const a = read(ctx, older.promise, sent);
    const b = read(ctx, Promise.resolve(A_NEW), sent);
    await expect(b).rejects.toMatchObject(SUPERSEDED);
    older.resolve(['per-workspace', 'ws-a', 'unavailable', 'the old command failed']);
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(changes).toHaveLength(1);
    await expect(read(ctx, Promise.resolve(A_NEW), sent)).resolves.toContain('data under');
    expect(changes).toHaveLength(1);
  });

  it('a resolution completing after a Settings change: discarded, and it does not become the identity the next read is compared with', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_OLD);
    const sent: unknown[][] = [];
    const during = hand<unknown[]>();
    const a = read(ctx, during.promise, sent);
    ctx.invalidate(); // the credential was changed in Settings
    during.resolve(A_OLD); // it had read the old source
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(sent).toEqual([]);
    expect(changes).toHaveLength(1);
    await expect(read(ctx, Promise.resolve(A_NEW), sent)).resolves.toContain('data under'); // a first sighting
    expect(changes).toHaveLength(1);
    expect(sent).toEqual([A_NEW]);
  });

  it('a resolution completing after a workspace switch: discarded before anything is sent, with one context move', async () => {
    const { ctx, changes, switchWorkspace } = setup();
    ctx.observe(scope, A_OLD);
    const sent: unknown[][] = [];
    const during = hand<unknown[]>();
    const a = read(ctx, during.promise, sent);
    switchWorkspace();
    during.resolve(yt('ws-a', 'https://a.example', 'old'));
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(sent).toEqual([]); // the credential never went to a tracker after the switch
    expect(ctx.current()).toBe(changes[0]);
    expect(changes).toHaveLength(1);
  });

  it('a resolution of another tracker instance completing late is refused before it is sent', async () => {
    const { ctx } = setup();
    ctx.observe(scope, A_NEW);
    const sent: unknown[][] = [];
    const late = hand<unknown[]>();
    const a = read(ctx, late.promise, sent);
    await expect(read(ctx, Promise.resolve(A_NEW), sent)).resolves.toContain('data under');
    late.resolve(yt('ws-a', 'https://old-server.example', 'new')); // the server the workspace used to name
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(sent).toEqual([A_NEW]); // only the current server was contacted
  });

  it('an overtaken resolution that differs while nothing else moved the context still moves it, so nothing waits forever', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_NEW);
    const sent: unknown[][] = [];
    const older = hand<unknown[]>();
    const expected = ctx.current();
    const a = read(ctx, older.promise, sent, expected);
    await expect(read(ctx, Promise.resolve(A_NEW), sent)).resolves.toContain('data under'); // no move
    older.resolve(A_OLD);
    await expect(a).rejects.toMatchObject(SUPERSEDED);
    expect(ctx.current()).not.toBe(expected); // the renderer is told and reads again
    expect(changes).toHaveLength(1);
    await expect(read(ctx, Promise.resolve(A_NEW), sent)).resolves.toContain('data under'); // the newer identity stood
    expect(changes).toHaveLength(1);
  });

  it('an overtaken resolution of the same connection is simply used', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_NEW);
    const sent: unknown[][] = [];
    const older = hand<unknown[]>();
    const a = read(ctx, older.promise, sent);
    await read(ctx, Promise.resolve(A_NEW), sent);
    older.resolve(A_NEW);
    await expect(a).resolves.toContain('data under');
    expect(changes).toEqual([]);
  });

  it('tickets are per scope: another workspace\'s newer resolution overtakes nothing here', async () => {
    const { ctx, changes } = setup();
    ctx.observe(scope, A_OLD);
    const t = ctx.begin(scope);
    ctx.observe('youtrack:ws-b', yt('ws-b', 'https://b.example', 'b'), ctx.begin('youtrack:ws-b'));
    ctx.observe(scope, A_NEW, t); // a current change: recorded, the context moves
    expect(changes).toHaveLength(1);
    ctx.observe(scope, A_NEW);
    expect(changes).toHaveLength(1);
  });
});
