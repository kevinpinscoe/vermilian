import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFieldIdentityStore, FIELD_IDENTITY_FILENAME, youtrackServerKey } from './fieldIdentity';
import { withAffectedHost } from './runwayTicketFetch';
import type { RunwayTicketRead } from '../../shared/runwayTicket';
import type { BoardIssue } from '../../shared/workspace';
import type { IssueFieldRef } from '../../shared/affectedHost';

// Synthetic server URLs and prototype IDs only.
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'verm227-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SERVER = youtrackServerKey('https://yt.example.test/');

describe('field identity store (VERM-227)', () => {
  it('keys a server by its normalised URL', () => {
    expect(youtrackServerKey(' https://YT.example.test// ')).toBe(youtrackServerKey('https://yt.example.test'));
    expect(youtrackServerKey('https://a.example.test')).not.toBe(youtrackServerKey('https://b.example.test'));
  });

  it('pins once and never replaces the pin', () => {
    const store = createFieldIdentityStore(dir);
    expect(store.read(SERVER)).toBeNull();
    store.write(SERVER, { prototypeId: '91-7', name: 'Affected host' });
    store.write(SERVER, { prototypeId: '91-900', name: 'Affected host' });
    expect(createFieldIdentityStore(dir).read(SERVER)).toEqual({ prototypeId: '91-7', name: 'Affected host' });
    expect(statSync(join(dir, FIELD_IDENTITY_FILENAME)).mode & 0o777).toBe(0o600);
  });

  it('treats a malformed file as holding no pins', () => {
    writeFileSync(join(dir, FIELD_IDENTITY_FILENAME), '{not json');
    expect(createFieldIdentityStore(dir).read(SERVER)).toBeNull();
    writeFileSync(join(dir, FIELD_IDENTITY_FILENAME), JSON.stringify({ version: 1, affectedHost: { [SERVER]: { prototypeId: '' } } }));
    expect(createFieldIdentityStore(dir).read(SERVER)).toBeNull();
  });
});

const issue = (key: string, refs: IssueFieldRef[] | undefined): BoardIssue =>
  ({ id: key, idReadable: key, summary: key, resolved: null, fields: {}, parentEpic: null, isEpic: false, fieldRefs: refs }) as unknown as BoardIssue;
const ah = (prototypeId: string, value: string | null, name = 'Affected host'): IssueFieldRef =>
  ({ name, type: 'SingleEnumIssueCustomField', prototypeId, value: value ? { id: null, name: value } : null });

describe('Runway reads with the Affected host cell (VERM-227)', () => {
  it('pins on the first read and reads the pinned field after a rename and a same-name decoy', () => {
    const store = createFieldIdentityStore(dir);
    const first: RunwayTicketRead[] = [
      { itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-7', 'host-a')]) },
      { itemId: 'yt:T-2', state: 'resolved', issue: issue('T-2', [ah('91-7', null)]) },
      { itemId: 'yt:T-3', state: 'missing' },
    ];
    const out = withAffectedHost(first, SERVER, store);
    expect(out.map((r) => (r.state === 'resolved' ? r.affectedHost : r.state))).toEqual([
      { state: 'value', name: 'host-a', valueId: null }, { state: 'empty' }, 'missing',
    ]);
    expect(store.read(SERVER)).toEqual({ prototypeId: '91-7', name: 'Affected host' });

    const later: RunwayTicketRead[] = [
      { itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-7', 'host-b', 'Impacted host'), ah('91-900', 'host-z')]) },
    ];
    const [r] = withAffectedHost(later, SERVER, store);
    expect(r.state === 'resolved' && r.affectedHost).toEqual({ state: 'value', name: 'host-b', valueId: null });
  });

  it('pins nothing when two fields answer to the name, and shows Unavailable', () => {
    const store = createFieldIdentityStore(dir);
    const reads: RunwayTicketRead[] = [
      { itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-7', 'host-a'), ah('91-900', 'host-z')]) },
    ];
    const [r] = withAffectedHost(reads, SERVER, store);
    expect(r.state === 'resolved' && r.affectedHost?.state).toBe('unavailable');
    expect(store.read(SERVER)).toBeNull();
  });

  it('still shows the cells when the pin cannot be written', () => {
    const store = { read: () => null, write: () => { throw new Error('read-only'); } };
    const [r] = withAffectedHost([{ itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-7', 'host-a')]) }], SERVER, store);
    expect(r.state === 'resolved' && r.affectedHost?.state).toBe('value');
  });
});
