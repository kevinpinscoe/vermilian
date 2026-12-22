// Import from old shared configuration (VERM-254, ADR-0015 D9 and D12).
//
// 1. Stage: the configuration articles are read once and kept in memory with
//    the workspaces they hold. Nothing is stored and nothing is written.
// 2. Preview: every workspace found, with its article's last-change stamp and
//    what this computer already keeps for it.
// 3. Apply: the selected workspaces are added from the staged articles, never
//    from a second read, in ONE state-database transaction: all or none.
//
// This is one store and one transaction, so no coordinated operation is
// needed (ADR-0015 D13, "atomic"): an interruption leaves either every
// selected workspace or none. The Runway database and the settings file are
// not written. Their rows are keyed by workspace ID, which the import keeps,
// so what was preserved for an unselected workspace belongs to it again.
//
// No Electron import, so it runs under vitest.

import type { DatabaseSync } from 'node:sqlite';
import {
  NO_LOCAL_DATA,
  type DiscoveredWorkspace,
  type MigrationCredentialStatus,
  type SourceArticle,
  type WorkspaceLocalData,
} from '../../shared/machineLocalMigration';
import {
  LEGACY_IMPORT_NOTES,
  sameCleared,
  withUsableReferences,
  type ClearedReference,
  type LegacyArticleStamp,
  type LegacyImportPreview,
  type LegacyImportRow,
} from '../../shared/legacyImport';
import { markerFromArticles } from '../../shared/storageActivation';
import type { LegacyTrackerIdentities } from '../../shared/trackerIdentity';
import { stableStringify } from '../../shared/workspaceMerge';
import { jiraWorkspaceIdFor } from '../../shared/workspaceMigration';
import { parseWorkspaceDocument, serialiseUpdatedWorkspaceDocument, workspaceProjectIds, type WorkspaceDocument } from '../../shared/workspaceSchema';
import { discoverSourceWorkspaces, readSourceArticles, type SourceArticleClient } from './migrationSource';
import { inImmediateTransaction } from './sqliteStore';
import type { StateStore } from './stateStore';
import { assertWorkspaceUnlockedIn, getWorkspaceIn, insertWorkspaceDocumentIn, listWorkspacesIn, type WorkspaceRead } from './workspaceStore';

export interface StagedLegacyImport {
  previewId: string;
  readAt: string;
  serverUrl: string;
  layout: 'legacy' | 'per-workspace';
  articles: SourceArticle[];
  workspaces: DiscoveredWorkspace[];
  notes: string[];
}

/** Which layout the shared configuration is in now, from its marker alone; an unreadable marker is never guessed. */
function layoutOf(articles: readonly SourceArticle[]): { ok: true; layout: 'legacy' | 'per-workspace' } | { ok: false; message: string } {
  const marker = markerFromArticles(articles.map((a) => ({ id: a.articleId, summary: a.summary, content: a.content, updated: a.updated })));
  if (marker.status === 'none') return { ok: true, layout: 'legacy' };
  if (marker.status === 'ok') return { ok: true, layout: marker.marker.state === 'active' ? 'per-workspace' : 'legacy' };
  const why = marker.status === 'ambiguous' ? `there are ${marker.articleIds.length} storage markers` : marker.message;
  return { ok: false, message: `Which articles hold the shared configuration cannot be established (${why}). Nothing was imported.` };
}

/** Reads the shared configuration once. Only lists articles; writes nothing anywhere. */
export async function stageLegacyImport(client: SourceArticleClient, serverUrl: string, previewId: string, now: Date): Promise<{ ok: true; staged: StagedLegacyImport } | { ok: false; message: string }> {
  const read = await readSourceArticles(client, 'per-workspace');
  if (!read.ok) return { ok: false, message: `${read.message} Nothing was imported.` };
  const layout = layoutOf(read.articles);
  if (!layout.ok) return layout;
  const found = await discoverSourceWorkspaces(layout.layout, read.articles, serverUrl);
  if (!found.ok) return { ok: false, message: `${found.message} Nothing was imported.` };
  // The move's notes speak of its migration source, which this import does not make.
  const notes = found.notes.map((n) => n.replace(/ (It is|they are) kept in the migration source\./, ' $1 not imported.'));
  return { ok: true, staged: { previewId, readAt: now.toISOString(), serverUrl, layout: layout.layout, articles: read.articles, workspaces: found.workspaces, notes } };
}

function stampsFor(staged: StagedLegacyImport, w: DiscoveredWorkspace): LegacyArticleStamp[] {
  const found =
    staged.layout === 'per-workspace'
      ? staged.articles.filter((a) => a.role === 'workspace' && w.source.split(', ').includes(a.articleId))
      : // The old layout keeps the Jira workspace in the Jira profile article, the rest in _vermilian-config.
        staged.articles.filter((a) => (a.role === 'jira-profile' && jiraWorkspaceIdFor(a.articleId) === w.workspaceId));
  const from = found.length > 0 ? found : staged.articles.filter((a) => a.role === 'config' && a.articleId === w.source);
  return from.map((a) => ({ articleId: a.idReadable ?? a.articleId, title: a.summary, updated: a.updated }));
}

/** The article's own text (per-workspace, unknown fields and all), or the document built from the old layout. */
function rawOf(staged: StagedLegacyImport, w: DiscoveredWorkspace): unknown {
  if (staged.layout === 'per-workspace') {
    const a = staged.articles.find((x) => x.role === 'workspace' && x.articleId === w.source);
    if (a) return a.content;
  }
  return w.document;
}

const validDocuments = (reads: readonly WorkspaceRead[]) => reads.flatMap((r) => (r.ok ? [r.workspace.document] : []));

export interface LegacyPreviewFacts {
  /** Every workspace row on this computer, whatever its state. */
  here: readonly WorkspaceRead[];
  local: Record<string, WorkspaceLocalData>;
  legacy: LegacyTrackerIdentities;
  credential: (doc: WorkspaceDocument, here: WorkspaceDocument[]) => Promise<MigrationCredentialStatus>;
}

export async function previewLegacyImport(staged: StagedLegacyImport, facts: LegacyPreviewFacts): Promise<LegacyImportPreview> {
  const docsHere = validDocuments(facts.here);
  const rows: LegacyImportRow[] = [];
  for (const w of staged.workspaces) {
    const existing = facts.here.find((r) => (r.ok ? r.workspace.id : r.invalid.id) === w.workspaceId);
    const base = {
      workspaceId: w.workspaceId,
      name: w.name,
      articles: stampsFor(staged, w),
      local: facts.local[w.workspaceId] ?? NO_LOCAL_DATA,
      backend: w.document?.backend.kind ?? null,
      connection: w.document ? (w.document.backend.kind === 'jira' ? w.document.backend.siteUrl : w.document.backend.serverUrl) : null,
      projectCount: w.document ? workspaceProjectIds(w.document).length : null,
      youtrackDismissals: w.document?.backend.kind === 'youtrack' ? Object.keys(w.document.dismissals).length : 0,
      errors: [] as string[],
      cleared: [] as ClearedReference[],
      credential: null,
    };
    if (existing) {
      let reason = 'already on this computer, where it cannot be compared with the shared copy';
      if (existing.ok && existing.workspace.state !== 'ready') reason = `already on this computer, but ${existing.workspace.state}`;
      else if (existing.ok && w.document) {
        reason = stableStringify(existing.workspace.document) === stableStringify(w.document)
          ? 'already on this computer, with the same configuration'
          : 'already on this computer; the shared copy differs and does not replace it';
      }
      rows.push({ ...base, status: 'on-this-computer', reason });
      continue;
    }
    if (!w.document) {
      const errors = w.errors.length ? w.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)) : [w.message ?? 'The document cannot be read.'];
      rows.push({ ...base, status: 'invalid', reason: 'invalid, so it cannot be imported', errors });
      continue;
    }
    const usable = withUsableReferences(w.document, docsHere, facts.legacy);
    rows.push({ ...base, status: 'importable', reason: 'not on this computer', cleared: usable.cleared, credential: await facts.credential(usable.document, docsHere) });
  }
  return {
    previewId: staged.previewId,
    readAt: staged.readAt,
    serverUrl: staged.serverUrl,
    layout: staged.layout,
    rows,
    notes: [...staged.notes, ...LEGACY_IMPORT_NOTES],
  };
}

/** Refuses the whole import; the transaction it is thrown in writes nothing. */
class LegacyImportRefused extends Error {}

function importIn(db: DatabaseSync, staged: StagedLegacyImport, preview: LegacyImportPreview, selected: readonly string[], legacy: LegacyTrackerIdentities, at: string): void {
  for (const id of selected) assertWorkspaceUnlockedIn(db, id);
  for (const id of selected) {
    const w = staged.workspaces.find((x) => x.workspaceId === id);
    const parsed = w ? parseWorkspaceDocument(rawOf(staged, w)) : null;
    if (!parsed?.ok || parsed.document.workspaceId !== id) throw new LegacyImportRefused(`Workspace ${id} is not valid in the shared configuration.`);
    if (getWorkspaceIn(db, id)) throw new LegacyImportRefused(`Workspace ${id} is already on this computer. Preview again.`);
    // Against the workspaces as this transaction sees them, those just added included.
    const usable = withUsableReferences(parsed.document, validDocuments(listWorkspacesIn(db)), legacy);
    if (!sameCleared(usable.cleared, preview.rows.find((r) => r.workspaceId === id)?.cleared ?? [])) {
      throw new LegacyImportRefused(
        `Which credential references "${parsed.document.name}" may use is not what the preview showed: a workspace on this computer, or another one selected with it, uses the same reference for something else. Import these workspaces one at a time, previewing again before each.`,
      );
    }
    insertWorkspaceDocumentIn(db, serialiseUpdatedWorkspaceDocument(parsed.source, usable.document), at);
    const back = getWorkspaceIn(db, id);
    if (!back?.ok || stableStringify(back.workspace.document) !== stableStringify(usable.document)) {
      throw new LegacyImportRefused(`Workspace ${id} did not read back as it was written.`);
    }
  }
}

/**
 * Adds the selected workspaces, `ready`, in one transaction. The caller has
 * checked the selection and holds the application write gate for them.
 */
export async function applyLegacyImport(
  store: StateStore,
  staged: StagedLegacyImport,
  preview: LegacyImportPreview,
  selected: readonly string[],
  legacy: LegacyTrackerIdentities,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await store.run(() => {
      const db = store.requireJournal('Importing workspaces');
      inImmediateTransaction(db, () => importIn(db, staged, preview, selected, legacy, store.clock().toISOString()));
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: `${(e as Error).message}${/Nothing was/.test((e as Error).message) ? '' : ' Nothing was imported.'}` };
  }
}
