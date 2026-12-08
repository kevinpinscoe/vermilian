import { describe, expect, it } from 'vitest';
import { createUnsavedStateQuery } from './unsavedStateQuery';
import { EMPTY_UNSAVED_STATE, type UnsavedState } from '../../shared/quitGuard';

const DIRTY: UnsavedState = { drafts: ['Settings'], saving: 0 };

describe('createUnsavedStateQuery (VERM-230)', () => {
  it('resolves a question with the renderer\'s answer to it', async () => {
    const q = createUnsavedStateQuery();
    const sent: number[] = [];
    const answer = q.ask((id) => sent.push(id));
    expect(sent).toHaveLength(1);
    expect(q.answer(sent[0], DIRTY)).toBe(true);
    await expect(answer).resolves.toEqual(DIRTY);
    expect(q.open).toBe(0);
  });

  it('matches answers to questions by id, whatever order they arrive in', async () => {
    const q = createUnsavedStateQuery();
    const ids: number[] = [];
    const first = q.ask((id) => ids.push(id));
    const second = q.ask((id) => ids.push(id));
    expect(ids[0]).not.toBe(ids[1]);
    q.answer(ids[1], DIRTY);
    q.answer(ids[0], EMPTY_UNSAVED_STATE);
    await expect(first).resolves.toEqual(EMPTY_UNSAVED_STATE);
    await expect(second).resolves.toEqual(DIRTY);
  });

  it('ignores answers to no open question, so an ordinary report settles nothing', () => {
    const q = createUnsavedStateQuery();
    void q.ask(() => undefined);
    expect(q.answer(undefined, DIRTY)).toBe(false);
    expect(q.answer('1', DIRTY)).toBe(false);
    expect(q.answer(99, DIRTY)).toBe(false);
    expect(q.open).toBe(1);
  });

  it('answers a question only once', async () => {
    const q = createUnsavedStateQuery();
    let id = 0;
    const answer = q.ask((i) => { id = i; });
    expect(q.answer(id, DIRTY)).toBe(true);
    expect(q.answer(id, EMPTY_UNSAVED_STATE)).toBe(false);
    await expect(answer).resolves.toEqual(DIRTY);
  });

  it('settles every open question when the renderer cannot answer', async () => {
    const q = createUnsavedStateQuery();
    const a = q.ask(() => undefined);
    const b = q.ask(() => undefined);
    q.settleAll(DIRTY);
    await expect(Promise.all([a, b])).resolves.toEqual([DIRTY, DIRTY]);
    expect(q.open).toBe(0);
  });
});
