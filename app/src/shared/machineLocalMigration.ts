// Moving workspaces to this computer (ADR-0015 D8, VERM-251): the preflight
// result, the migration source manifest, the preview and the selection rules.
// Pure: no Electron, no file system. The main process captures the source and
// supplies the facts; this module decides what the preview says and which
// selections are allowed. Applying a selection is VERM-252.

import { workspaceProjectIds, type WorkspaceDocument, type WorkspaceValidationError } from './workspaceSchema';
import { MIGRATED_JIRA_CREDENTIAL_REF } from './workspaceMigration';

export const MIGRATION_SOURCE_KIND = 'vermilian-migration-source';
export const MIGRATION_SOURCE_SCHEMA = 1;
/** userData subdirectory holding every migration source (0700). */
export const MIGRATION_SOURCE_DIRNAME = 'migration-sources';
export const MIGRATION_MANIFEST_FILE = 'manifest.json';
/** SHA-256 of manifest.json, so the manifest itself is verified too. */
export const MIGRATION_MANIFEST_SEAL_FILE = 'manifest.sha256';
export const MIGRATION_ARTICLES_FILE = 'articles.json';

/**
 * The local files a migration source holds (D8 step 2), plus the legacy
 * workspace-config.json cache (Kevin, VERM-250 final acceptance). Credential
 * stores are never among them: secrets stay where they are.
 */
export const MIGRATION_SOURCE_LOCAL_FILES = [
  'app-config.json',
  'workspace-storage.json',
  'active-workspace.json',
  'workspace-config.json',
] as const;
export const MIGRATION_SOURCE_DATABASES = ['runway-metadata.sqlite', 'vermilian-state.sqlite'] as const;
export type MigrationSourceFileName =
  | (typeof MIGRATION_SOURCE_LOCAL_FILES)[number]
  | (typeof MIGRATION_SOURCE_DATABASES)[number]
  | typeof MIGRATION_ARTICLES_FILE;

export type SourceArticleRole = 'workspace' | 'config' | 'jira-profile' | 'master-plan' | 'marker';

/** One configuration article exactly as YouTrack returned it. */
export interface SourceArticle {
  role: SourceArticleRole;
  articleId: string;
  idReadable: string | null;
  summary: string;
  updated: number;
  content: string;
}

/** A file in the source, or the record that it did not exist on this computer. */
export type SourceFileEntry =
  | { name: MigrationSourceFileName; present: true; sha256: string; size: number; mode: number; mtime: string }
  | { name: MigrationSourceFileName; present: false };

export interface MigrationSourceManifest {
  kind: typeof MIGRATION_SOURCE_KIND;
  schema: typeof MIGRATION_SOURCE_SCHEMA;
  sourceId: string; // the directory name: migration-source-<installation>-<UTC>
  installationId: string;
  createdAt: string;
  storageMode: 'legacy' | 'per-workspace';
  /** The configuration YouTrack the articles were read from. */
  serverUrl: string;
  activeWorkspaceId: string | null;
  /** Every file the source holds or records as absent, articles.json included. */
  files: SourceFileEntry[];
}

export function migrationSourceId(installationId: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `migration-source-${installationId}-${stamp}`;
}

export function parseMigrationManifest(raw: string): MigrationSourceManifest | null {
  try {
    const m = JSON.parse(raw) as MigrationSourceManifest;
    if (m?.kind !== MIGRATION_SOURCE_KIND || m.schema !== MIGRATION_SOURCE_SCHEMA) return null;
    if (typeof m.sourceId !== 'string' || typeof m.installationId !== 'string' || !Array.isArray(m.files)) return null;
    if (m.storageMode !== 'legacy' && m.storageMode !== 'per-workspace') return null;
    const ok = m.files.every(
      (f) =>
        typeof f?.name === 'string' &&
        (f.present === false ||
          (f.present === true && /^[0-9a-f]{64}$/.test(f.sha256) && Number.isInteger(f.size) && Number.isInteger(f.mode) && typeof f.mtime === 'string')),
    );
    return ok ? m : null;
  } catch {
    return null;
  }
}

// ─── Preflight ───────────────────────────────────────────────────────────────

export type PreflightRefusalCode =
  | 'already-machine-local'
  | 'local-state-unreadable'
  | 'timer-worklogs'
  | 'journal-unhealthy'
  | 'unfinished-operations'
  | 'youtrack-unreadable'
  | 'backup-failed';

export interface PreflightRefusal {
  code: PreflightRefusalCode;
  message: string;
}

// ─── Discovery and the preview ───────────────────────────────────────────────

/** One workspace found in the migration source. */
export interface DiscoveredWorkspace {
  workspaceId: string;
  name: string;
  /** The article (or `_vermilian-config`) it came from. */
  source: string;
  document: WorkspaceDocument | null;
  errors: WorkspaceValidationError[];
  /** Why it cannot be read, when document is null. */
  message: string | null;
}

/**
 * Credential status (D5), always shown apart from the project count, so an
 * unresolved credential never looks like an empty workspace.
 */
export type MigrationCredentialStatus =
  | { state: 'resolved'; credentialRef: string }
  | { state: 'unresolved'; credentialRef: string | null; message: string }
  | { state: 'permission-denied'; credentialRef: string; message: string }
  | { state: 'unavailable'; credentialRef: string; message: string }
  | { state: 'not-checked'; credentialRef: string | null; message: string };

/** What this computer holds for a workspace, from the source's database copies and settings. */
export interface WorkspaceLocalData {
  runwayTickets: number;
  runwaySections: number;
  runwayNotes: number;
  deskEntries: number;
  jiraDismissals: number;
  /** Keys in app-config.json's per-workspace preferences naming this workspace. */
  preferences: string[];
}

export const NO_LOCAL_DATA: WorkspaceLocalData = {
  runwayTickets: 0, runwaySections: 0, runwayNotes: 0, deskEntries: 0, jiraDismissals: 0, preferences: [],
};

export type PreviewRowStatus = 'valid' | 'invalid';

export interface MigrationPreviewRow {
  workspaceId: string;
  name: string;
  status: PreviewRowStatus;
  active: boolean;
  backend: 'youtrack' | 'jira' | null;
  /** Server URL or Jira site. */
  connection: string | null;
  credential: MigrationCredentialStatus;
  /** From the stored document: 0 means the document has none. */
  projectCount: number | null;
  youtrackDismissals: number;
  local: WorkspaceLocalData;
  preselected: boolean;
  /** Why it is or is not pre-selected. */
  reason: string;
  /** Validation result. */
  errors: string[];
  /** Manual action needed before migration is confirmed (the jira-1 rule, VERM-233 A2). */
  action: string | null;
}

export interface MigrationPreview {
  sourceId: string;
  createdAt: string;
  storageMode: 'legacy' | 'per-workspace';
  activeWorkspaceId: string | null;
  rows: MigrationPreviewRow[];
  /**
   * Set when migration cannot go ahead from this source: the active workspace
   * is invalid or missing (revision 3). Nothing is written.
   */
  stop: { message: string; recovery: string[] } | null;
  notes: string[];
}

export const UNSELECTED_NOTE =
  'Workspaces you leave unselected stay importable later through Import from old shared configuration…; their Runway rows and preferences on this computer are kept and reattached on that import.';
export const INVALID_NOTE =
  'Invalid workspaces cannot be selected. They are kept exactly as found in the migration source and quarantined for later repair or import; their local data is kept.';

export const JIRA_1_ACTION =
  `This workspace uses the Settings Jira credential (${MIGRATED_JIRA_CREDENTIAL_REF}). After the move this computer no longer records which Jira site that credential belongs to, ` +
  'so the workspace will report its credential as unresolved until you bind a site-specific credential reference to it in the workspace editor. ' +
  'Vermilian never substitutes another credential and never copies a credential between computers.';

export const STOP_RECOVERY = [
  'Repair the active workspace in Settings, then run the move again.',
  'Or make another workspace active first, deliberately, through the workspace switcher, then run the move again.',
];

const hasLocalUse = (l: WorkspaceLocalData) =>
  l.runwayTickets + l.runwaySections + l.runwayNotes + l.deskEntries + l.jiraDismissals > 0 || l.preferences.length > 0;

function useReason(l: WorkspaceLocalData): string | null {
  const runway = l.runwayTickets + l.runwaySections + l.runwayNotes;
  if (runway > 0) return `has ${runway} Runway row${runway === 1 ? '' : 's'} here`;
  if (l.deskEntries > 0) return `has ${l.deskEntries} Desk entr${l.deskEntries === 1 ? 'y' : 'ies'} here`;
  if (l.jiraDismissals > 0) return 'has dismissals here';
  if (l.preferences.length > 0) return 'has preferences here';
  return null;
}

export interface PreviewInput {
  sourceId: string;
  createdAt: string;
  storageMode: 'legacy' | 'per-workspace';
  activeWorkspaceId: string | null;
  workspaces: DiscoveredWorkspace[];
  local: Record<string, WorkspaceLocalData>;
  credentials: Record<string, MigrationCredentialStatus>;
  notes?: string[];
}

/** The preview (D8 step 3) and the stop rule for an invalid or missing active workspace. */
export function buildMigrationPreview(input: PreviewInput): MigrationPreview {
  const rows: MigrationPreviewRow[] = input.workspaces.map((w) => {
    const local = input.local[w.workspaceId] ?? NO_LOCAL_DATA;
    const active = w.workspaceId === input.activeWorkspaceId;
    const doc = w.document;
    const valid = doc !== null;
    const backend = doc?.backend.kind ?? null;
    const connection = doc ? (doc.backend.kind === 'jira' ? doc.backend.siteUrl : doc.backend.serverUrl) : null;
    const ref = doc?.backend.credentialRef ?? null;
    const credential: MigrationCredentialStatus =
      input.credentials[w.workspaceId] ??
      { state: 'not-checked', credentialRef: ref, message: valid ? 'The credential was not checked.' : 'The document cannot be read, so its credential was not checked.' };
    const used = useReason(local);
    let reason: string;
    if (!valid) reason = active ? 'active on this computer, but invalid' : 'invalid: it cannot be selected and will be quarantined';
    else if (active) reason = 'active on this computer';
    else reason = used ?? 'no local use found on this computer';
    return {
      workspaceId: w.workspaceId,
      name: w.name,
      status: valid ? 'valid' : 'invalid',
      active,
      backend,
      connection,
      credential,
      projectCount: doc ? workspaceProjectIds(doc).length : null,
      youtrackDismissals: doc && doc.backend.kind === 'youtrack' ? Object.keys(doc.dismissals).length : 0,
      local,
      preselected: valid && (active || hasLocalUse(local)),
      reason,
      errors: valid ? [] : w.errors.length ? w.errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)) : [w.message ?? 'The document cannot be read.'],
      action: valid && ref === MIGRATED_JIRA_CREDENTIAL_REF ? JIRA_1_ACTION : null,
    };
  });

  let stop: MigrationPreview['stop'] = null;
  const activeRows = rows.filter((r) => r.active);
  if (input.activeWorkspaceId === null) {
    stop = { message: 'No workspace is active on this computer, so there is no active workspace to keep. Nothing was changed.', recovery: [STOP_RECOVERY[1]] };
  } else if (activeRows.length === 0) {
    stop = {
      message: `The active workspace (${input.activeWorkspaceId}) was not found in the configuration, so migration stops before writing anything.`,
      recovery: STOP_RECOVERY,
    };
  } else if (activeRows[0].status === 'invalid') {
    stop = {
      message: `The active workspace "${activeRows[0].name || input.activeWorkspaceId}" (${input.activeWorkspaceId}) is invalid, so migration stops before writing anything: ${activeRows[0].errors.join('; ')}`,
      recovery: STOP_RECOVERY,
    };
  }

  const notes = [...(input.notes ?? []), UNSELECTED_NOTE, INVALID_NOTE];
  if (rows.some((r) => r.action)) {
    notes.push(`Workspaces using ${MIGRATED_JIRA_CREDENTIAL_REF} need a credential binding after the move; each is marked below. Bind them before you confirm, or after the move from the workspace editor.`);
  }
  return {
    sourceId: input.sourceId,
    createdAt: input.createdAt,
    storageMode: input.storageMode,
    activeWorkspaceId: input.activeWorkspaceId,
    rows,
    stop,
    notes,
  };
}

// ─── Selection rules (D8 step 4) ─────────────────────────────────────────────

export interface MigrationSelection {
  selected: string[];
  /** Valid but not selected: kept in the source, importable later. */
  preserved: string[];
  /** Invalid: quarantined with their errors. */
  quarantined: string[];
}

export type SelectionResult = { ok: true; selection: MigrationSelection } | { ok: false; message: string };

/**
 * Checks a selection against the preview. The active workspace is always
 * selected and cannot be unselected; invalid workspaces cannot be selected;
 * an unknown ID is refused; nothing is silently dropped.
 */
export function resolveMigrationSelection(preview: MigrationPreview, chosen: readonly string[]): SelectionResult {
  if (preview.stop) return { ok: false, message: preview.stop.message };
  const byId = new Map(preview.rows.map((r) => [r.workspaceId, r]));
  const want = new Set(chosen);
  for (const id of want) {
    const row = byId.get(id);
    if (!row) return { ok: false, message: `Workspace ${id} is not in this migration source.` };
    if (row.status === 'invalid') return { ok: false, message: `Workspace "${row.name || id}" is invalid and cannot be selected; it will be quarantined.` };
  }
  const active = preview.rows.find((r) => r.active);
  if (active && !want.has(active.workspaceId)) {
    return { ok: false, message: `The active workspace "${active.name}" is always moved and cannot be unselected.` };
  }
  const selection: MigrationSelection = { selected: [], preserved: [], quarantined: [] };
  for (const r of preview.rows) {
    if (r.status === 'invalid') selection.quarantined.push(r.workspaceId);
    else if (want.has(r.workspaceId)) selection.selected.push(r.workspaceId);
    else selection.preserved.push(r.workspaceId);
  }
  return { ok: true, selection };
}

/** The preview's default selection: every pre-selected row. */
export function defaultSelection(preview: MigrationPreview): string[] {
  return preview.rows.filter((r) => r.preselected).map((r) => r.workspaceId);
}

export function selectionSummary(s: MigrationSelection): string {
  return `${s.selected.length} selected, ${s.preserved.length} not selected (preserved), ${s.quarantined.length} invalid (quarantined)`;
}

// ─── Labels for the preview ──────────────────────────────────────────────────

/** The credential column: never a secret, a source or a location — the reference name at most. */
export function credentialLabel(c: MigrationCredentialStatus): string {
  const ref = c.credentialRef ? ` (${c.credentialRef})` : '';
  switch (c.state) {
    case 'resolved':
      return `Resolved${ref}`;
    case 'unresolved':
      return `Unresolved${ref}`;
    case 'permission-denied':
      return `Permission denied${ref}`;
    case 'unavailable':
      return `Credential store unavailable${ref}`;
    case 'not-checked':
      return `Not checked${ref}`;
  }
}

export function projectCountLabel(n: number | null): string {
  if (n === null) return 'unknown (invalid document)';
  return `${n} project${n === 1 ? '' : 's'} in the stored document`;
}

/** The local data column. */
export function localDataLabel(l: WorkspaceLocalData, youtrackDismissals: number): string {
  const parts: string[] = [];
  const runway = l.runwayTickets + l.runwaySections + l.runwayNotes;
  if (runway) parts.push(`Runway: ${l.runwayTickets} tickets, ${l.runwaySections} sections, ${l.runwayNotes} notes`);
  if (l.deskEntries) parts.push(`Desk: ${l.deskEntries} entries`);
  const dismissals = l.jiraDismissals + youtrackDismissals;
  if (dismissals) parts.push(`${dismissals} dismissal${dismissals === 1 ? '' : 's'}`);
  if (l.preferences.length) parts.push(`preferences: ${l.preferences.join(', ')}`);
  return parts.length ? parts.join('; ') : 'none on this computer';
}

// ─── Apply and recovery (VERM-252, ADR-0015 D8 step 5, D13) ──────────────────

/** Kevin's selection, applied from the migration source the preview was built from. */
export interface MigrationApplyRequest {
  sourceId: string;
  selected: string[];
}

export interface MigrationCounts {
  selected: number;
  preserved: number;
  quarantined: number;
}

export type MigrationApplyResult =
  | { ok: true; operationId: string; counts: MigrationCounts; message: string }
  | {
      ok: false;
      message: string;
      refusals?: PreflightRefusal[];
      /** Set when the operation started and now waits for Kevin's recovery decision. */
      operationId?: string;
    };

export interface MigrationRecoveryStep {
  stepNo: number;
  description: string;
  /** From the step's own evidence; null when it cannot be read. */
  applied: boolean | null;
  evidence: string;
}

export interface MigrationRecoveryOption {
  offered: boolean;
  reasons: string[];
}

export type MigrationRecoveryAction = 'complete' | 'discard' | 'leave';

/**
 * What startup found about an interrupted move.
 * - `finished`: interrupted after the commit point; the rows were verified
 *   against the migration source and the bookkeeping finished (never replayed).
 * - `needs-decision`: Kevin decides. Before the commit point this computer is
 *   still in its old mode; after it, only Leave unresolved is offered when the
 *   verification fails, and configuration writes stay refused.
 */
export type MigrationRecoveryStatus =
  | { state: 'none' }
  | { state: 'unavailable'; message: string }
  | { state: 'finished'; operationId: string; message: string }
  | {
      state: 'needs-decision';
      operationId: string;
      committed: boolean;
      workspaces: string[];
      steps: MigrationRecoveryStep[];
      problems: string[];
      unfinishedAction: { kind: 'complete' | 'discard'; appliedSteps: number[] } | null;
      options: Record<MigrationRecoveryAction, MigrationRecoveryOption>;
    };

export type MigrationRecoveryResult = { ok: true; status: MigrationRecoveryStatus; message: string } | { ok: false; message: string; status: MigrationRecoveryStatus };

/** What the recovery dialog says before the commit point. */
export const RECOVERY_BEFORE_COMMIT =
  'Moving workspaces to this computer was interrupted before it finished. This computer still uses its old workspace storage, and the moved workspaces are hidden and locked until you decide.';
/** What the recovery dialog says after the commit point. */
export const RECOVERY_AFTER_COMMIT =
  'Moving workspaces to this computer was interrupted after this computer switched to its own storage, and the moved workspaces could not be verified. Configuration changes are refused until this is resolved.';
