import { describe, expect, it } from 'vitest';
import { filterNote } from './filterNote';
import { useRunwayJump } from './jump';
import { isFindOnRunwaysShortcut } from './shortcut';

const ev = (over: Partial<Parameters<typeof isFindOnRunwaysShortcut>[0]>) => ({ key: 'F', ctrlKey: false, metaKey: false, shiftKey: true, altKey: false, ...over });

describe('Find on Runways shortcut (VERM-281)', () => {
  it('Ctrl+Shift+F, or Cmd+Shift+F on macOS', () => {
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true }), false)).toBe(true);
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true, key: 'f' }), false)).toBe(true);
    expect(isFindOnRunwaysShortcut(ev({ metaKey: true }), true)).toBe(true);
    expect(isFindOnRunwaysShortcut(ev({ metaKey: true }), false)).toBe(false);
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true }), true)).toBe(false);
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true, shiftKey: false }), false)).toBe(false);
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isFindOnRunwaysShortcut(ev({ ctrlKey: true, key: 'g' }), false)).toBe(false);
  });
});

describe('filterNote', () => {
  const filter = { hosts: [{ name: 'host-a', ids: ['v1'] }], noHost: false };
  const read = (affectedHost: unknown) => ({ ok: true, tickets: [{ itemId: 'yt:A-1', state: 'resolved', issue: {}, affectedHost }] }) as never;
  it('nothing when no filter is set, on Jira, or when the row is shown', () => {
    expect(filterNote('youtrack', null, 'yt:A-1', [])).toBeNull();
    expect(filterNote('youtrack', { hosts: [], noHost: true }, 'yt:A-1', [])).not.toBeNull();
    expect(filterNote('jira', filter, 'jira:A-1', [])).toBeNull();
    expect(filterNote('youtrack', filter, 'yt:A-1', [read({ state: 'value', name: 'host-a', valueId: 'v1' })])).toBeNull();
  });
  it('hidden, unknown, or not read here', () => {
    expect(filterNote('youtrack', filter, 'yt:A-1', [read({ state: 'value', name: 'host-b', valueId: 'v2' })])).toBe('Hidden there by the Affected host filter.');
    expect(filterNote('youtrack', filter, 'yt:A-1', [read(undefined)])).toMatch(/unavailable or not read yet/);
    expect(filterNote('youtrack', filter, 'yt:A-1', [undefined])).toMatch(/hidden there unless its host is selected/);
  });
});

describe('jump requests', () => {
  it('pending until the Runway opens, then focus until the view has shown it; Cancel drops it', () => {
    const s = () => useRunwayJump.getState();
    s().jump({ workspaceId: 'w', itemId: 'yt:A-1', label: 'A-1' });
    const nonce = s().pending!.nonce;
    expect(s().focus).toBeNull();
    s().opened();
    expect([s().pending, s().focus?.nonce]).toEqual([null, nonce]);
    s().done(nonce + 1);
    expect(s().focus).not.toBeNull();
    s().scrolled(nonce);
    expect(s().focus?.scrolled).toBe(true);
    s().done(nonce);
    expect(s().focus).toBeNull();
    s().jump({ workspaceId: 'w', itemId: 'yt:A-1', label: 'A-1' });
    s().cancel();
    expect([s().pending, s().focus]).toEqual([null, null]);
  });
});
