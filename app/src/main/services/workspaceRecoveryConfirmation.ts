// Confirming workspaces recovered from another computer's state database
// (VERM-259, Kevin's D3 of 2026-12-21). services/workspaceRecovery.ts holds
// the record; this builds what Settings shows for each workspace awaiting
// confirmation, takes the confirmation, and supplies the two restore checks
// VERM-175 left to this ticket: workspace identity and destination
// credentials.
//
// The confirmation establishes, per workspace: its identity; its tracker and
// server or site; whether its credential reference is valid on this computer;
// and any unresolved operation or recovery conflict. It carries the
// fingerprint of exactly what was shown, so a change in between (another
// edit, a credential fixed or broken, an operation settled) asks again. A
// problem shown must be acknowledged. Confirming changes nothing but the
// record: no credential is transferred, substituted or rebound.

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ConfirmRecoveredWorkspaceArgs,
  ConfirmRecoveredWorkspaceResult,
  RecoveredWorkspaceView,
} from '../../shared/workspaceRecovery';
import { recoveredWorkspaceHasProblems } from '../../shared/workspaceRecovery';
import { parseWorkspaceDocument, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { UNFINISHED_STATUSES, WORKSPACE_TABLES, workspaceLockState } from './stateDb';
import type { RestoreParticipant } from './stateRecovery';
import { getWorkspaceIn } from './workspaceStore';
import { markRecoveredWorkspaceConfirmedIn, pendingRecoveredWorkspacesIn } from './workspaceRecovery';

/**
 * Whether a workspace's credential reference may be used on this computer:
 * null when it resolves and may be used for the workspace's tracker, or why
 * not. Supplied by the main process (credential resolution and the binding
 * check); never returns or logs a value.
 */
export type CredentialCheck = (doc: WorkspaceDocument) => Promise<string | null>;

const SHOWN_STATUSES = [...UNFINISHED_STATUSES, 'quarantined'];

function trackerOf(doc: WorkspaceDocument): RecoveredWorkspaceView['tracker'] {
  const b = doc.backend;
  return b.kind === 'youtrack'
    ? { kind: 'youtrack', server: b.serverUrl, account: null, credentialRef: b.credentialRef }
    : { kind: 'jira', server: b.siteUrl, account: b.email, credentialRef: b.credentialRef };
}

function fingerprintOf(v: Omit<RecoveredWorkspaceView, 'fingerprint'>): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

/** Everything shown for a recovered workspace but the credential check, read synchronously from the database. */
interface RecoveredWorkspaceFacts {
  view: Omit<RecoveredWorkspaceView, 'credential' | 'fingerprint'>;
  doc: WorkspaceDocument | null;
}

/**
 * What the database records for each recovered workspace awaiting
 * confirmation. A record whose workspace no longer exists (deleted since) is
 * not shown. Synchronous, so it can run inside the store's queue.
 */
export function recoveredWorkspaceFacts(db: DatabaseSync): RecoveredWorkspaceFacts[] {
  const out: RecoveredWorkspaceFacts[] = [];
  for (const pending of pendingRecoveredWorkspacesIn(db)) {
    const read = getWorkspaceIn(db, pending.workspaceId);
    if (!read) continue;
    const conflicts: string[] = [];
    let doc: WorkspaceDocument | null = null;
    if (read.ok) {
      doc = read.workspace.document;
      if (read.workspace.state !== 'ready') conflicts.push(`The workspace is ${read.workspace.state}, so it is not usable yet.`);
    } else {
      conflicts.push('The stored workspace no longer validates, so it cannot be used until it is repaired or imported again.');
      if (read.invalid.state !== 'ready') conflicts.push(`The workspace is ${read.invalid.state}, so it is not usable yet.`);
    }
    const lock = workspaceLockState(db, pending.workspaceId);
    if (lock.state === 'locked') conflicts.push(`An operation (${lock.operationId}) holds this workspace's lock.`);
    else if (lock.state === 'unknown') conflicts.push(lock.reason);
    const operations = (
      db
        .prepare(`SELECT operation_id, kind, status FROM operation WHERE workspace_id = ? AND status IN (${SHOWN_STATUSES.map((s) => `'${s}'`).join(', ')}) ORDER BY created_at, operation_id`)
        .all(pending.workspaceId) as { operation_id: string; kind: string; status: string }[]
    ).map((o) => ({ id: o.operation_id, kind: o.kind, status: o.status }));
    out.push({
      doc,
      view: {
        workspaceId: pending.workspaceId,
        name: doc?.name ?? null,
        sourceInstallationId: pending.sourceInstallationId,
        via: pending.via,
        detectedAt: pending.detectedAt,
        tracker: doc ? trackerOf(doc) : null,
        operations,
        conflicts,
      },
    });
  }
  return out;
}

/** Whether the workspace's credential reference may be used here, as shown. */
async function credentialOf(doc: WorkspaceDocument | null, checkCredential: CredentialCheck): Promise<RecoveredWorkspaceView['credential']> {
  if (!doc) return { valid: false, problem: 'The stored workspace is invalid, so its credential reference cannot be checked.' };
  if (doc.backend.credentialRef === null) return { valid: false, problem: 'The workspace names no credential reference.' };
  let problem: string | null;
  try {
    problem = await checkCredential(doc);
  } catch (err) {
    problem = `The credential reference could not be checked: ${(err as Error).message}`;
  }
  return problem === null ? { valid: true } : { valid: false, problem };
}

function viewOf(f: RecoveredWorkspaceFacts, credential: RecoveredWorkspaceView['credential']): RecoveredWorkspaceView {
  const view = { ...f.view, credential };
  return { ...view, fingerprint: fingerprintOf(view) };
}

/** The recovered workspaces awaiting confirmation, as Settings shows them, each credential checked on this computer. */
export async function recoveredWorkspaceViews(facts: RecoveredWorkspaceFacts[], checkCredential: CredentialCheck): Promise<RecoveredWorkspaceView[]> {
  const views: RecoveredWorkspaceView[] = [];
  for (const f of facts) views.push(viewOf(f, await credentialOf(f.doc, checkCredential)));
  return views;
}

/**
 * Confirms one recovered workspace, exactly as it was shown. The credential is
 * checked first, outside the store's queue (it may run a credential command
 * and read the workspace listing); then, inside one write, the facts are read
 * again and, with that credential result, must still give the fingerprint
 * that was shown.
 */
export async function confirmRecoveredWorkspace(
  args: ConfirmRecoveredWorkspaceArgs,
  deps: {
    /** Runs `work` with the state database in the store's queue (a read). */
    read: <T>(work: (db: DatabaseSync) => T) => Promise<T>;
    /** Runs `work` with the state database in the store's queue, in one transaction. */
    write: <T>(work: (db: DatabaseSync) => T) => Promise<T>;
    checkCredential: CredentialCheck;
    now: () => Date;
  },
): Promise<ConfirmRecoveredWorkspaceResult> {
  const notPending: ConfirmRecoveredWorkspaceResult = { ok: false, code: 'not-pending', error: 'That workspace is not awaiting confirmation.' };
  const before = (await deps.read(recoveredWorkspaceFacts)).find((f) => f.view.workspaceId === args.workspaceId);
  if (!before) return notPending;
  const credential = await credentialOf(before.doc, deps.checkCredential);
  return deps.write((db): ConfirmRecoveredWorkspaceResult => {
    const now = recoveredWorkspaceFacts(db).find((f) => f.view.workspaceId === args.workspaceId);
    if (!now) return notPending;
    const view = viewOf(now, credential);
    if (view.fingerprint !== args.fingerprint) {
      return {
        ok: false,
        code: 'stale',
        error: 'What this workspace holds changed after it was shown (its tracker, credential, operations or state); check it again.',
      };
    }
    if (recoveredWorkspaceHasProblems(view) && args.acknowledgeProblems !== true) {
      return { ok: false, code: 'not-acknowledged', error: 'The problems shown for this workspace were not acknowledged.' };
    }
    markRecoveredWorkspaceConfirmedIn(db, args.workspaceId, deps.now().toISOString());
    return { ok: true };
  });
}

// ─── Restore participants (VERM-175 notes, ADR-0014 §2) ─────────────────────

function backupWorkspaces(backup: DatabaseSync): { id: string; doc: WorkspaceDocument | null; name: string }[] {
  const rows = backup.prepare('SELECT id, document FROM workspace ORDER BY id').all() as { id: string; document: string }[];
  return rows.map((row) => {
    let doc: WorkspaceDocument | null = null;
    try {
      const parsed = parseWorkspaceDocument(JSON.parse(row.document));
      if (parsed.ok && parsed.document.workspaceId === row.id) doc = parsed.document;
    } catch {
      doc = null;
    }
    return { id: row.id, doc, name: doc?.name ?? `${row.id} (invalid document)` };
  });
}

/**
 * Workspace identity: a backup written by another installation lists every
 * workspace it restores, and the restore must confirm exactly those
 * (StateRecovery.apply). Each stays unavailable for tracker use afterwards
 * until it is confirmed in Settings. A same-computer backup lists nothing:
 * its workspaces are this computer's own.
 */
export function workspaceIdentityParticipant(): RestoreParticipant {
  return {
    name: 'workspace-identity',
    covers: [...WORKSPACE_TABLES],
    inspect(backup, ctx) {
      if (!ctx.foreign) return {};
      const workspaces = backupWorkspaces(backup);
      if (workspaces.length === 0) return {};
      return {
        workspaces: workspaces.map((w) => ({ id: w.id, name: w.name })),
        notes: [
          `This backup was written by another computer. Its ${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'} stay unavailable for tracker use after the restore until each is confirmed in Settings ▸ Recovered workspaces. Credentials are never copied or rebound: each workspace's credential reference must already be set up on this computer.`,
        ],
      };
    },
  };
}

/**
 * Destination credentials: each credential reference a backup from another
 * installation names is resolved on this computer; one that does not resolve,
 * or may not be used for its tracker here, is reported and must be
 * acknowledged. Nothing is resolved for a same-computer backup.
 */
export function destinationCredentialParticipant(checkCredential: CredentialCheck): RestoreParticipant {
  return {
    name: 'destination-credentials',
    async inspect(backup, ctx) {
      if (!ctx.foreign) return {};
      const credentialProblems: { reference: string; problem: string }[] = [];
      for (const w of backupWorkspaces(backup)) {
        if (!w.doc) {
          credentialProblems.push({ reference: `(workspace ${w.id})`, problem: 'The stored workspace is invalid, so its credential reference cannot be checked.' });
          continue;
        }
        const ref = w.doc.backend.credentialRef;
        if (ref === null) {
          credentialProblems.push({ reference: `(workspace ${w.id})`, problem: `"${w.doc.name}" names no credential reference.` });
          continue;
        }
        let problem: string | null;
        try {
          problem = await checkCredential(w.doc);
        } catch (err) {
          problem = `It could not be checked: ${(err as Error).message}`;
        }
        if (problem !== null) credentialProblems.push({ reference: ref, problem: `"${w.doc.name}": ${problem}` });
      }
      return credentialProblems.length > 0 ? { credentialProblems } : {};
    },
  };
}
