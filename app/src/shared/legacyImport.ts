// Import from old shared configuration (VERM-254, ADR-0015 D9 and D12): what
// the preview shows and which workspaces may be imported. Pure: no Electron,
// no file system, no network.
//
// The import is read-only towards YouTrack and only adds workspaces this
// computer does not have. A workspace already here is listed with its
// article's last-change stamp and whether the shared copy differs, and is
// never replaced. Workspace IDs are kept, so Runway rows and preferences kept
// on this computer for a workspace belong to it again once it is imported.
//
// Project memberships are carried exactly as stored, by tracker server and
// internal project ID, for the workspace's own server; nothing is matched by
// short name (ADR-0015 D14).

import type { MigrationCredentialStatus, WorkspaceLocalData } from './machineLocalMigration';
import { credentialRefBindings, checkTrackerCredentialBinding, type LegacyTrackerIdentities } from './trackerIdentity';
import type { WorkspaceDocument } from './workspaceSchema';

/** A configuration article a workspace came from, with YouTrack's last-change stamp. */
export interface LegacyArticleStamp {
  articleId: string;
  title: string;
  /** Milliseconds since the epoch. */
  updated: number;
}

/** A credential reference the import leaves out because it belongs to something else on this computer. */
export interface ClearedReference {
  which: 'tracker' | 'ai';
  ref: string;
  message: string;
}

export type LegacyImportRowStatus = 'importable' | 'on-this-computer' | 'invalid';

export interface LegacyImportRow {
  workspaceId: string;
  name: string;
  status: LegacyImportRowStatus;
  articles: LegacyArticleStamp[];
  backend: 'youtrack' | 'jira' | null;
  connection: string | null;
  credential: MigrationCredentialStatus | null;
  projectCount: number | null;
  youtrackDismissals: number;
  /** What this computer already keeps for the workspace; reattached by the import. */
  local: WorkspaceLocalData;
  /** Why it can or cannot be imported. */
  reason: string;
  errors: string[];
  cleared: ClearedReference[];
}

export interface LegacyImportPreview {
  /** Names the articles as read for this preview: the import applies these, never a second read. */
  previewId: string;
  readAt: string;
  serverUrl: string;
  layout: 'legacy' | 'per-workspace';
  rows: LegacyImportRow[];
  notes: string[];
}

export type LegacyImportPreviewResult = { ok: true; preview: LegacyImportPreview } | { ok: false; message: string };

export interface LegacyImportRequest {
  previewId: string;
  selected: string[];
}

export type LegacyImportResult = { ok: true; imported: string[]; message: string } | { ok: false; message: string };

export const LEGACY_IMPORT_NOTES: readonly string[] = [
  'The old shared configuration is only read. Nothing in YouTrack is changed, and nothing is imported again later by itself.',
  'Another computer may have changed an article since this computer moved its workspaces: check the last-change time.',
  'A workspace already on this computer is never replaced by this import.',
];

/**
 * The document as this computer may store it. A credential reference that
 * belongs here to another tracker or service is left out rather than used
 * (D14): the workspace is imported with no reference and is unresolved until
 * one is chosen. That also keeps the import from making a reference
 * ambiguous for a workspace already here. A Settings credential whose
 * tracker is unknown stays named, as the move leaves it, and is unresolved.
 */
export function withUsableReferences(
  doc: WorkspaceDocument,
  here: readonly WorkspaceDocument[],
  legacy: LegacyTrackerIdentities,
): { document: WorkspaceDocument; cleared: ClearedReference[] } {
  const cleared: ClearedReference[] = [];
  let document = doc;
  const others = here.filter((d) => d.workspaceId !== doc.workspaceId);
  const ai = doc.ai.credentialRef;
  if (ai !== null && (ai === 'youtrack-1' || ai === 'jira-1' || credentialRefBindings(others).has(ai))) {
    cleared.push({ which: 'ai', ref: ai, message: `The AI credential reference "${ai}" is a tracker credential on this computer, so it is not imported. Choose another in the workspace editor.` });
    document = { ...document, ai: { ...document.ai, credentialRef: null } };
  }
  const check = checkTrackerCredentialBinding(document, { workspaces: others, legacy, previous: null });
  if (!check.ok && check.code !== 'unresolved' && check.code !== 'no-tracker') {
    cleared.push({ which: 'tracker', ref: check.ref, message: `${check.message} It is not imported.` });
    document = { ...document, backend: { ...document.backend, credentialRef: null } };
  }
  return { document, cleared };
}

/** Whether two answers leave out the same references. */
export function sameCleared(a: readonly ClearedReference[], b: readonly ClearedReference[]): boolean {
  const key = (l: readonly ClearedReference[]) => l.map((c) => `${c.which}:${c.ref}`).sort().join('\n');
  return key(a) === key(b);
}

/** Checks a selection against the preview: at least one workspace, each shown and importable. */
export function resolveLegacyImportSelection(rows: readonly LegacyImportRow[], chosen: readonly string[]): { ok: true; selected: string[] } | { ok: false; message: string } {
  const want = new Set(chosen);
  if (want.size === 0) return { ok: false, message: 'No workspace is selected.' };
  for (const id of want) {
    const row = rows.find((r) => r.workspaceId === id);
    if (!row) return { ok: false, message: `Workspace ${id} is not in this preview.` };
    if (row.status !== 'importable') return { ok: false, message: `Workspace "${row.name || id}" cannot be imported: ${row.reason}.` };
  }
  return { ok: true, selected: rows.filter((r) => want.has(r.workspaceId)).map((r) => r.workspaceId) };
}

/** An article's last change, in UTC so it reads the same on every computer. */
export function stampLabel(a: LegacyArticleStamp): string {
  const when = a.updated > 0 ? `${new Date(a.updated).toISOString().slice(0, 19).replace('T', ' ')} UTC` : 'at an unknown time';
  return `${a.title} (${a.articleId}), last changed ${when}`;
}
