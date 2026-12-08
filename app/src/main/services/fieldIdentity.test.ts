import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFieldIdentityStore, FIELD_IDENTITY_FILENAME, FieldIdentityUnreadable, youtrackServerKey } from './fieldIdentity';
import { readAffectedHost, withAffectedHost } from './runwayTicketFetch';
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

  it('isolates pins by server and keeps other servers\' entries when pinning', () => {
    const other = youtrackServerKey('https://other.example.test');
    const store = createFieldIdentityStore(dir);
    store.write(SERVER, { prototypeId: '91-7', name: 'Affected host' });
    store.write(other, { prototypeId: '77-3', name: 'Affected host' });
    expect(store.read(SERVER)?.prototypeId).toBe('91-7');
    expect(store.read(other)?.prototypeId).toBe('77-3');
    expect(store.read(youtrackServerKey('https://third.example.test'))).toBeNull();
  });

  it('never writes a credential, query or fragment from the server URL', () => {
    const key = youtrackServerKey('https://someone:s3cr3t-value@yt.example.test:8443/youtrack/?token=perm-abc#x');
    expect(key).toBe('youtrack:https://yt.example.test:8443/youtrack');
    const store = createFieldIdentityStore(dir);
    store.write(key, { prototypeId: '91-7', name: 'Affected host' });
    const text = readFileSync(join(dir, FIELD_IDENTITY_FILENAME), 'utf8');
    expect(text).not.toMatch(/s3cr3t|someone|perm-abc|token/);
    expect(Object.keys(JSON.parse(text))).toEqual(['version', 'affectedHost']);
    expect(youtrackServerKey('yt.example.test/?token=perm-abc')).toBe('youtrack:yt.example.test');
  });

  it('writes atomically, leaving no temporary file', () => {
    const store = createFieldIdentityStore(dir);
    store.write(SERVER, { prototypeId: '91-7', name: 'Affected host' });
    expect(readdirSync(dir)).toEqual([FIELD_IDENTITY_FILENAME]);
  });

  it('fails closed on a malformed file: reads throw and nothing is rewritten', () => {
    const f = join(dir, FIELD_IDENTITY_FILENAME);
    for (const bad of ['{not json', '[]', JSON.stringify({ version: 1, affectedHost: { [SERVER]: { prototypeId: '' } } })]) {
      writeFileSync(f, bad);
      const store = createFieldIdentityStore(dir);
      expect(() => store.read(SERVER)).toThrow(FieldIdentityUnreadable);
      expect(() => store.write(SERVER, { prototypeId: '91-900', name: 'Affected host' })).toThrow(FieldIdentityUnreadable);
      expect(readFileSync(f, 'utf8')).toBe(bad);
    }
  });

  it('a malformed entry for another server does not block this one, and is kept', () => {
    const f = join(dir, FIELD_IDENTITY_FILENAME);
    writeFileSync(f, JSON.stringify({ version: 1, affectedHost: { 'youtrack:https://other.example.test': 'junk' } }));
    const store = createFieldIdentityStore(dir);
    expect(store.read(SERVER)).toBeNull();
    store.write(SERVER, { prototypeId: '91-7', name: 'Affected host' });
    expect(JSON.parse(readFileSync(f, 'utf8')).affectedHost['youtrack:https://other.example.test']).toBe('junk');
  });

  it.skipIf(process.getuid?.() === 0)('fails closed on an unreadable file', () => {
    const f = join(dir, FIELD_IDENTITY_FILENAME);
    writeFileSync(f, JSON.stringify({ version: 1, affectedHost: {} }));
    chmodSync(f, 0o000);
    try {
      expect(() => createFieldIdentityStore(dir).read(SERVER)).toThrow(FieldIdentityUnreadable);
    } finally {
      chmodSync(f, 0o600);
    }
  });

  it('a missing file holds no pins', () => {
    expect(existsSync(join(dir, FIELD_IDENTITY_FILENAME))).toBe(false);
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

  it('fails closed when the saved identity cannot be read: Unavailable, nothing pinned, never another field', () => {
    writeFileSync(join(dir, FIELD_IDENTITY_FILENAME), '{not json');
    const store = createFieldIdentityStore(dir);
    const reads: RunwayTicketRead[] = [
      { itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-6', 'host-b', 'Edit host'), ah('91-900', 'host-z')]) },
      { itemId: 'yt:T-2', state: 'missing' },
    ];
    const out = withAffectedHost(reads, SERVER, store);
    expect(out[0].state === 'resolved' && out[0].affectedHost).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/could not be read/) });
    expect(out[1]).toEqual({ itemId: 'yt:T-2', state: 'missing' });
    expect(readFileSync(join(dir, FIELD_IDENTITY_FILENAME), 'utf8')).toBe('{not json');
  });

  it('shows Unavailable, not Edit host, when the pinned field is not on the ticket', () => {
    const store = createFieldIdentityStore(dir);
    store.write(SERVER, { prototypeId: '91-7', name: 'Affected host' });
    const [r] = withAffectedHost([{ itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-6', 'host-b', 'Edit host'), ah('91-900', 'host-z')]) }], SERVER, store);
    expect(r.state === 'resolved' && r.affectedHost).toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/pinned Affected host field/) });
  });

  it('still shows the cells when the pin cannot be written', () => {
    const store = { read: () => null, write: () => { throw new Error('read-only'); } };
    const [r] = withAffectedHost([{ itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', [ah('91-7', 'host-a')]) }], SERVER, store);
    expect(r.state === 'resolved' && r.affectedHost?.state).toBe('value');
  });
});

describe('the Affected host field sent with the reads, for the filter (VERM-228)', () => {
  const read = (refs: IssueFieldRef[]): RunwayTicketRead => ({ itemId: 'yt:T-1', state: 'resolved', issue: issue('T-1', refs) });

  it('is the pin, the same one the cells use, after a rename too', () => {
    const store = createFieldIdentityStore(dir);
    expect(readAffectedHost([read([ah('91-7', 'host-a')])], SERVER, store).field).toEqual({ state: 'pinned', pin: { prototypeId: '91-7', name: 'Affected host' } });
    expect(readAffectedHost([read([ah('91-7', 'host-a', 'Impacted host'), ah('91-900', 'z')])], SERVER, store).field)
      .toEqual({ state: 'pinned', pin: { prototypeId: '91-7', name: 'Affected host' } });
  });

  it('is unavailable, with why, when nothing is pinned: ambiguous, no field, or an unreadable file', () => {
    expect(readAffectedHost([read([ah('91-7', 'a'), ah('91-900', 'z')])], SERVER, createFieldIdentityStore(dir)).field)
      .toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/two different fields/) });
    expect(readAffectedHost([read([ah('91-6', 'a', 'Edit host')])], SERVER, createFieldIdentityStore(dir)).field)
      .toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/no Affected host field/) });
    writeFileSync(join(dir, FIELD_IDENTITY_FILENAME), '{not json');
    expect(readAffectedHost([read([ah('91-7', 'a')])], SERVER, createFieldIdentityStore(dir)).field)
      .toMatchObject({ state: 'unavailable', reason: expect.stringMatching(/could not be read/) });
  });
});
