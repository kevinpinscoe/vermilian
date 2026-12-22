// VERM-259 (Kevin's D3, 2026-12-21): workspaces recovered from another
// computer's state database await confirmation before any tracker use. Both
// entry points (a database found at start-up by its installation ID, and a
// restore through the recovery interface), salvage, the two restore checks
// (workspace identity, destination credentials), the confirmation and its
// stale/acknowledgement rules, and that same-computer recovery is unaffected.
// Synthetic data in isolated temporary profiles only.

import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { statePaths } from './stateDb';
import { inImmediateTransaction } from './sqliteStore';
import { StateStore } from './stateStore';
import { seedOperation, tamperOperation, tempDataDir } from './stateTestFixtures';
import { insertWorkspaceDocumentIn } from './workspaceStore';
import { isRecoveredWorkspaceUnconfirmedIn, pendingRecoveredWorkspacesIn } from './workspaceRecovery';
import {
  confirmRecoveredWorkspace,
  destinationCredentialParticipant,
  recoveredWorkspaceFacts,
  recoveredWorkspaceViews,
  workspaceIdentityParticipant,
  type CredentialCheck,
} from './workspaceRecoveryConfirmation';

const OTHER = '11111111-2222-4333-8444-555555555555';
const A = 'ws-0a0a0a0a0a0a';
const B = 'ws-0b0b0b0b0b0b';
const J = 'ws-0c0c0c0c0c0c';

// Fictional values only.
function doc(id: string, name: string, order: number, backend?: WorkspaceDocument['backend']): WorkspaceDocument {
  return {
    schema: WORKSPACE_SCHEMA_VERSION,
    workspaceId: id,
    name,
    order,
    backend: backend ?? { kind: 'youtrack', serverUrl: 'https://tracker.example', credentialRef: 'youtrack-1' },
    ai: { credentialRef: null },
    folders: [{ id: `folder-${order}`, name: 'Projects', order: 0, parentId: null, projectIds: [] }],
    boards: {},
    dismissals: {},
  };
}

const dirs: string[] = [];
const stores: StateStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function newDir(): string {
  const d = tempDataDir();
  dirs.push(d);
  return d;
}

// Every credential resolves here except `missing-1`.
const resolves: CredentialCheck = async (d) => (d.backend.credentialRef === 'missing-1' ? 'The reference "missing-1" is not set up on this computer.' : null);

function store(dataDir: string, check: CredentialCheck = resolves): StateStore {
  const s = new StateStore({
    dataDir,
    now: () => new Date('2026-12-22T10:00:00Z'),
    participants: [workspaceIdentityParticipant(), destinationCredentialParticipant(check)],
    requiredParticipants: ['workspace-identity', 'destination-credentials'],
  });
  stores.push(s);
  s.open();
  return s;
}

const journal = (s: StateStore) => s.requireJournal('test');
const idOf = (s: StateStore) => (s.status() as { installationId: string }).installationId;

function seedWorkspaces(s: StateStore, docs: WorkspaceDocument[]): void {
  const db = journal(s);
  inImmediateTransaction(db, () => {
    for (const d of docs) insertWorkspaceDocumentIn(db, d, '2026-12-22T09:00:00.000Z');
  });
}

/** Makes the database in `dir` look as if another computer wrote it. */
function makeForeign(dir: string): void {
  const db = new DatabaseSync(statePaths(dir).db);
  try {
    db.prepare('UPDATE installation SET installation_id = ?').run(OTHER);
  } finally {
    db.close();
  }
}

function confirmDeps(s: StateStore, check: CredentialCheck = resolves) {
  return {
    read: <T>(work: (db: DatabaseSync) => T) => s.run(() => work(journal(s))),
    write: <T>(work: (db: DatabaseSync) => T) =>
      s.run(() => {
        const db = journal(s);
        return inImmediateTransaction(db, () => work(db));
      }),
    checkCredential: check,
    now: () => new Date('2026-12-22T11:00:00Z'),
  };
}

const pendingIds = (s: StateStore) => pendingRecoveredWorkspacesIn(journal(s)).map((p) => p.workspaceId);

describe('a database from another computer found at start-up', () => {
  it('records every workspace it holds as awaiting confirmation, with the source, and keeps it across restarts', () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0), doc(B, 'Beta', 1)]);
    seedOperation(journal(s), { id: 'theirs', installationId: OTHER, status: 'applying', workspaceId: A, lock: true });
    s.close();
    makeForeign(dir);

    const again = store(dir);
    const status = again.status() as { foreignInstallation?: { source: string; quarantined: string[]; recoveredWorkspaces?: string[] } };
    expect(status.foreignInstallation).toEqual({ source: OTHER, quarantined: ['theirs'], recoveredWorkspaces: [A, B] });
    expect(pendingRecoveredWorkspacesIn(journal(again))).toEqual([
      { workspaceId: A, sourceInstallationId: OTHER, via: 'startup', detectedAt: '2026-12-22T10:00:00.000Z' },
      { workspaceId: B, sourceInstallationId: OTHER, via: 'startup', detectedAt: '2026-12-22T10:00:00.000Z' },
    ]);
    again.close();

    // The adoption rewrote the installation ID; the record is what remembers.
    const third = store(dir);
    expect((third.status() as { foreignInstallation?: unknown }).foreignInstallation).toBeUndefined();
    expect(pendingIds(third)).toEqual([A, B]);
  });

  it('this computer\'s own database records nothing: existing local workspaces are unaffected', () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0)]);
    s.close();
    const again = store(dir);
    expect(pendingIds(again)).toEqual([]);
    expect(isRecoveredWorkspaceUnconfirmedIn(journal(again), A)).toBe(false);
  });

  it('another computer\'s database with no workspaces records nothing', () => {
    const dir = newDir();
    store(dir).close();
    makeForeign(dir);
    const again = store(dir);
    expect((again.status() as { foreignInstallation?: unknown }).foreignInstallation).toEqual({ source: OTHER, quarantined: [] });
    expect(pendingIds(again)).toEqual([]);
  });
});

describe('a restore of another computer\'s backup', () => {
  async function foreignBackup(docs: WorkspaceDocument[]) {
    const src = newDir();
    const s = store(src);
    seedWorkspaces(s, docs);
    const backup = await s.backupNow('daily');
    s.close();
    // The backup is from another computer: its installation row says so.
    const db = new DatabaseSync(backup.path);
    db.prepare('UPDATE installation SET installation_id = ?').run(OTHER);
    db.prepare('UPDATE backup_meta SET installation_id = ?').run(OTHER);
    db.close();
    return backup.path;
  }

  it('lists its workspaces for exact confirmation and checks each credential reference on this computer', async () => {
    const path = await foreignBackup([doc(A, 'Alpha', 0), doc(B, 'Beta', 1, { kind: 'youtrack', serverUrl: 'https://other.example', credentialRef: 'missing-1' })]);
    const dest = store(newDir());
    seedWorkspaces(dest, [doc('ws-0d0d0d0d0d0d', 'Mine', 0)]);

    const p = await dest.recovery.preview(path);
    expect(p.foreign).toBe(true);
    expect(p.blockers).toEqual([]);
    expect(p.workspaces).toEqual([
      { id: A, name: 'Alpha' },
      { id: B, name: 'Beta' },
    ]);
    expect(p.credentialProblems).toEqual([{ reference: 'missing-1', problem: '"Beta": The reference "missing-1" is not set up on this computer.' }]);
    expect(p.notes.join(' ')).toMatch(/confirmed in Settings ▸ Recovered workspaces/);

    // The restore confirms exactly the listed workspaces and acknowledges the credential problem.
    await expect(dest.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [A], acknowledgeCredentialProblems: true })).rejects.toMatchObject({ code: 'not-confirmed' });
    await expect(dest.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [A, B] })).rejects.toMatchObject({ code: 'not-confirmed' });
    const r = await dest.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [B, A], acknowledgeCredentialProblems: true });
    expect(r.recoveredWorkspaces).toEqual([A, B]);

    // Afterwards each awaits confirmation, restored from the other installation.
    expect(pendingRecoveredWorkspacesIn(journal(dest))).toEqual([
      { workspaceId: A, sourceInstallationId: OTHER, via: 'restore', detectedAt: '2026-12-22T10:00:00.000Z' },
      { workspaceId: B, sourceInstallationId: OTHER, via: 'restore', detectedAt: '2026-12-22T10:00:00.000Z' },
    ]);
  });

  it('a check the restore needs that is missing refuses it', async () => {
    const path = await foreignBackup([doc(A, 'Alpha', 0)]);
    const dir = newDir();
    const s = new StateStore({ dataDir: dir, participants: [workspaceIdentityParticipant()], requiredParticipants: ['workspace-identity', 'destination-credentials'] });
    stores.push(s);
    s.open();
    const p = await s.recovery.preview(path);
    expect(p.blockers.join()).toMatch(/destination-credentials check is not available/);
  });
});

describe('a same-computer restore is unaffected', () => {
  it('lists no workspaces, resolves no credential and records nothing', async () => {
    const check = vi.fn(resolves);
    const s = store(newDir(), check);
    seedWorkspaces(s, [doc(A, 'Alpha', 0, { kind: 'youtrack', serverUrl: 'https://tracker.example', credentialRef: 'missing-1' })]);
    const backup = await s.backupNow('daily');
    const p = await s.recovery.preview(backup.path);
    expect(p.foreign).toBe(false);
    expect(p.workspaces).toEqual([]);
    expect(p.credentialProblems).toEqual([]);
    const r = await s.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [] });
    expect(r.recoveredWorkspaces).toEqual([]);
    expect(pendingIds(s)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it('a backup taken while a recovered workspace awaited confirmation still awaits it after its restore', async () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0)]);
    s.close();
    makeForeign(dir);
    const again = store(dir);
    const backup = await again.backupNow('daily');
    await confirmRecoveredWorkspace(
      { workspaceId: A, fingerprint: (await recoveredWorkspaceViews(recoveredWorkspaceFacts(journal(again)), resolves))[0].fingerprint },
      confirmDeps(again),
    );
    expect(pendingIds(again)).toEqual([]);
    const p = await again.recovery.preview(backup.path);
    expect(p.foreign).toBe(false);
    await again.recovery.apply(p.token, { sha256: p.backup.sha256, workspaceIds: [] });
    expect(pendingIds(again)).toEqual([A]);
  });
});

describe('salvage carries the confirmations still owed', () => {
  // A journal row that fails its checksum: the database is damaged and preserved.
  function damaged(dir: string, s: StateStore): StateStore {
    seedOperation(journal(s), { id: 'tampered', installationId: idOf(s), status: 'completed' });
    s.close();
    tamperOperation(statePaths(dir).db, 'tampered');
    const again = store(dir);
    expect(again.status().state).toBe('damaged');
    return again;
  }

  it('this computer\'s damaged database: only the workspaces that awaited confirmation still do', async () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0)]);
    s.close();
    makeForeign(dir);
    const adopted = store(dir);
    // B is created here after the adoption: it is this computer's own.
    seedWorkspaces(adopted, [doc(B, 'Beta', 1)]);
    const d = damaged(dir, adopted);
    const r = await d.recovery.salvage({ confirmed: true });
    expect(r.recoveredWorkspaces).toEqual([A]);
    expect(pendingRecoveredWorkspacesIn(journal(d))).toEqual([{ workspaceId: A, sourceInstallationId: OTHER, via: 'startup', detectedAt: '2026-12-22T10:00:00.000Z' }]);
  });

  it('nothing awaited confirmation: nothing does after salvage', async () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0)]);
    const d = damaged(dir, s);
    const r = await d.recovery.salvage({ confirmed: true });
    expect(r.recoveredWorkspaces).toEqual([]);
    expect(pendingIds(d)).toEqual([]);
  });

  it('another computer\'s damaged database (never adopted): every salvaged workspace awaits confirmation', async () => {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, [doc(A, 'Alpha', 0), doc(B, 'Beta', 1)]);
    seedOperation(journal(s), { id: 'tampered', installationId: idOf(s), status: 'completed' });
    s.close();
    tamperOperation(statePaths(dir).db, 'tampered');
    makeForeign(dir);
    const d = store(dir);
    expect(d.status().state).toBe('damaged');
    const r = await d.recovery.salvage({ confirmed: true });
    expect(r.recoveredWorkspaces).toEqual([A, B]);
    expect(pendingRecoveredWorkspacesIn(journal(d)).map((p) => [p.workspaceId, p.sourceInstallationId, p.via])).toEqual([
      [A, OTHER, 'salvage'],
      [B, OTHER, 'salvage'],
    ]);
  });
});

describe('confirming a recovered workspace', () => {
  async function recovered(docs: WorkspaceDocument[], ops: (s: StateStore) => void = () => undefined) {
    const dir = newDir();
    const s = store(dir);
    seedWorkspaces(s, docs);
    ops(s);
    s.close();
    makeForeign(dir);
    return store(dir);
  }
  const views = async (s: StateStore, check: CredentialCheck = resolves) => recoveredWorkspaceViews(recoveredWorkspaceFacts(journal(s)), check);

  it('shows identity, tracker and server or site, credential validity here, operations and conflicts', async () => {
    const s = await recovered(
      [
        doc(A, 'Alpha', 0),
        doc(B, 'Beta', 1, { kind: 'youtrack', serverUrl: 'https://other.example', credentialRef: 'missing-1' }),
        doc(J, 'Jay', 2, { kind: 'jira', siteUrl: 'https://site.example', email: 'someone@example.com', cloudId: '', credentialRef: 'jira-1' }),
      ],
      (st) => seedOperation(journal(st), { id: 'theirs', installationId: OTHER, status: 'applying', workspaceId: B, lock: true }),
    );
    const v = await views(s);
    expect(v.map((w) => w.workspaceId)).toEqual([A, B, J]);
    expect(v[0]).toMatchObject({
      name: 'Alpha',
      sourceInstallationId: OTHER,
      via: 'startup',
      tracker: { kind: 'youtrack', server: 'https://tracker.example', account: null, credentialRef: 'youtrack-1' },
      credential: { valid: true },
      operations: [],
      conflicts: [],
    });
    expect(v[1]).toMatchObject({
      credential: { valid: false, problem: 'The reference "missing-1" is not set up on this computer.' },
      operations: [{ id: 'theirs', kind: 'membership-add', status: 'quarantined' }],
    });
    expect(v[1].conflicts.join()).toMatch(/holds this workspace's lock/);
    expect(v[2].tracker).toEqual({ kind: 'jira', server: 'https://site.example', account: 'someone@example.com', credentialRef: 'jira-1' });
  });

  it('a clean workspace is confirmed as shown, and only that one', async () => {
    const s = await recovered([doc(A, 'Alpha', 0), doc(B, 'Beta', 1)]);
    const [a] = await views(s);
    expect(await confirmRecoveredWorkspace({ workspaceId: A, fingerprint: a.fingerprint }, confirmDeps(s))).toEqual({ ok: true });
    expect(isRecoveredWorkspaceUnconfirmedIn(journal(s), A)).toBe(false);
    expect(isRecoveredWorkspaceUnconfirmedIn(journal(s), B)).toBe(true);
    expect(await confirmRecoveredWorkspace({ workspaceId: A, fingerprint: a.fingerprint }, confirmDeps(s))).toMatchObject({ ok: false, code: 'not-pending' });
  });

  it('problems shown must be acknowledged; the credential reference is never changed', async () => {
    const s = await recovered([doc(B, 'Beta', 1, { kind: 'youtrack', serverUrl: 'https://other.example', credentialRef: 'missing-1' })]);
    const [b] = await views(s);
    expect(await confirmRecoveredWorkspace({ workspaceId: B, fingerprint: b.fingerprint }, confirmDeps(s))).toMatchObject({ ok: false, code: 'not-acknowledged' });
    expect(isRecoveredWorkspaceUnconfirmedIn(journal(s), B)).toBe(true);
    expect(await confirmRecoveredWorkspace({ workspaceId: B, fingerprint: b.fingerprint, acknowledgeProblems: true }, confirmDeps(s))).toEqual({ ok: true });
    const stored = journal(s).prepare('SELECT document FROM workspace WHERE id = ?').get(B) as { document: string };
    expect(JSON.parse(stored.document).backend).toEqual({ kind: 'youtrack', serverUrl: 'https://other.example', credentialRef: 'missing-1' });
  });

  it('a change after it was shown (credential, tracker, operations) asks again', async () => {
    const s = await recovered([doc(A, 'Alpha', 0)]);
    const [a] = await views(s);
    // The credential stopped resolving.
    const broken: CredentialCheck = async () => 'It no longer resolves.';
    expect(await confirmRecoveredWorkspace({ workspaceId: A, fingerprint: a.fingerprint, acknowledgeProblems: true }, confirmDeps(s, broken))).toMatchObject({ ok: false, code: 'stale' });
    // An operation was recorded for it.
    seedOperation(journal(s), { id: 'later', installationId: idOf(s), status: 'pending', workspaceId: A, lock: true });
    expect(await confirmRecoveredWorkspace({ workspaceId: A, fingerprint: a.fingerprint, acknowledgeProblems: true }, confirmDeps(s))).toMatchObject({ ok: false, code: 'stale' });
    expect(isRecoveredWorkspaceUnconfirmedIn(journal(s), A)).toBe(true);
  });

  it('a recovered workspace deleted since is not shown', async () => {
    const s = await recovered([doc(A, 'Alpha', 0)]);
    journal(s).prepare('DELETE FROM workspace WHERE id = ?').run(A);
    expect(await views(s)).toEqual([]);
  });
});
