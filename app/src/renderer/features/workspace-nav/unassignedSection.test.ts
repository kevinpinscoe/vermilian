import { describe, expect, it } from 'vitest';
import { readUnassignedExpanded, unassignedExpandedKey, writeUnassignedExpanded } from './unassignedSection';

function memoryStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

describe('Unassigned section state (VERM-266)', () => {
  it('is collapsed by default', () => {
    expect(readUnassignedExpanded(memoryStore(), 'ws-0a1b2c3d4e5f')).toBe(false);
    expect(readUnassignedExpanded(undefined, 'ws-0a1b2c3d4e5f')).toBe(false);
  });

  it('remembers the choice per workspace', () => {
    const s = memoryStore();
    writeUnassignedExpanded(s, 'ws-a', true);
    expect(readUnassignedExpanded(s, 'ws-a')).toBe(true);
    expect(readUnassignedExpanded(s, 'workspace-default')).toBe(false);
    writeUnassignedExpanded(s, 'ws-a', false);
    expect(readUnassignedExpanded(s, 'ws-a')).toBe(false);
    expect([...s.m.keys()]).toEqual([unassignedExpandedKey('ws-a')]);
  });

  it('falls back to collapsed when storage throws', () => {
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(() => writeUnassignedExpanded(broken, 'ws-a', true)).not.toThrow();
    expect(readUnassignedExpanded(broken, 'ws-a')).toBe(false);
  });
});
