import { describe, expect, it } from 'vitest';
import {
  affectedHostCandidates,
  affectedHostCell,
  affectedHostText,
  resolveAffectedHostPin,
  type AffectedHostPin,
  type IssueFieldRef,
} from './affectedHost';

// Synthetic prototype IDs and host names only.
const AH = '91-7';
const EH = '91-6';
const ref = (name: string, prototypeId: string | null, value: string | null, type = 'SingleEnumIssueCustomField'): IssueFieldRef => ({
  name, type, prototypeId, value: value === null ? null : { id: `92-${value}`, name: value },
});
const PIN: AffectedHostPin = { prototypeId: AH, name: 'Affected host' };

describe('Affected host cell (VERM-227)', () => {
  it('shows the value of the pinned field', () => {
    const cell = affectedHostCell([ref('Edit host', EH, 'host-b'), ref('Affected host', AH, 'host-a')], PIN);
    expect(cell).toEqual({ state: 'value', name: 'host-a', valueId: '92-host-a' });
    expect(affectedHostText(cell)).toBe('host-a');
  });

  it('shows No affected host when the field is there and empty', () => {
    const cell = affectedHostCell([ref('Affected host', AH, null)], PIN);
    expect(cell).toEqual({ state: 'empty' });
    expect(affectedHostText(cell)).toBe('No affected host');
  });

  it('is Unavailable, never empty, when the ticket has no such field or its fields were not read', () => {
    const noField = affectedHostCell([ref('Edit host', EH, 'host-b')], PIN);
    expect(noField.state).toBe('unavailable');
    expect(affectedHostText(noField)).toBe('Unavailable');
    expect(affectedHostCell(undefined, PIN).state).toBe('unavailable');
    expect(affectedHostCell([ref('Affected host', AH, 'host-a')], null).state).toBe('unavailable');
  });

  it('never shows Edit host in its place', () => {
    // Only Edit host on the ticket: no candidate, nothing pinned, Unavailable.
    const refs = [ref('Edit host', EH, 'host-b')];
    expect(affectedHostCandidates([refs])).toEqual([]);
    const { pin } = resolveAffectedHostPin(null, [refs]);
    expect(pin).toBeNull();
    expect(affectedHostCell(refs, pin)).toMatchObject({ state: 'unavailable' });
    // A pin on Affected host never reads Edit host's value.
    expect(affectedHostCell([ref('Edit host', EH, 'host-b'), ref('Affected host', AH, null)], PIN)).toEqual({ state: 'empty' });
  });

  it('keeps reading the pinned field after it is renamed', () => {
    const renamed = [ref('Impacted host', AH, 'host-c')];
    expect(affectedHostCell(renamed, PIN)).toMatchObject({ state: 'value', name: 'host-c' });
    // The stored pin wins: the renamed field is not looked up by name again.
    expect(resolveAffectedHostPin(PIN, [renamed])).toEqual({ pin: PIN, isNew: false, ambiguous: false });
  });

  it('ignores a later field given the old name once pinned', () => {
    const refs = [ref('Impacted host', AH, 'host-c'), ref('Affected host', '91-900', 'host-z')];
    expect(affectedHostCell(refs, resolveAffectedHostPin(PIN, [refs]).pin)).toMatchObject({ name: 'host-c' });
  });

  it('pins the one candidate the issues name, by name and issue type', () => {
    const issues = [[ref('Affected host', AH, 'host-a')], [ref('Affected host', AH, null)], undefined];
    expect(resolveAffectedHostPin(null, issues)).toEqual({ pin: PIN, isNew: true, ambiguous: false });
    // Same name, another type, or no prototype ID: not a candidate.
    expect(affectedHostCandidates([[ref('Affected host', '91-8', 'x', 'MultiEnumIssueCustomField'), ref('Affected host', null, 'y')]])).toEqual([]);
  });

  it('pins nothing and shows Unavailable when two fields answer to the name', () => {
    const issues = [[ref('Affected host', AH, 'host-a')], [ref('Affected host', '91-900', 'host-z')]];
    const r = resolveAffectedHostPin(null, issues);
    expect(r).toEqual({ pin: null, isNew: false, ambiguous: true });
    const cell = affectedHostCell(issues[0], r.pin, r.ambiguous);
    expect(cell.state).toBe('unavailable');
    expect((cell as { reason: string }).reason).toMatch(/two different fields/);
  });

  it('labels Jira as Not applicable', () => {
    expect(affectedHostText({ state: 'not-applicable' })).toBe('Not applicable');
  });
});
