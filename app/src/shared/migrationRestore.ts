// Restore to before migration (ADR-0015 D10 item 2, VERM-253): what the
// window shows and confirms. Pure: no Electron, no file system. The checks and
// the replacement are main/services/migrationRestore.ts.

import type { MigrationSourceFileName } from './machineLocalMigration';

/** Every file the restore puts back, in the order it replaces them. The storage file, which decides the mode, is last. */
export const RESTORE_ORDER = [
  'workspace-config.json',
  'active-workspace.json',
  'app-config.json',
  'runway-metadata.sqlite',
  'vermilian-state.sqlite',
  'workspace-storage.json',
] as const satisfies readonly MigrationSourceFileName[];
export type RestoredFileName = (typeof RESTORE_ORDER)[number];

/** Exactly what was previewed: the restore runs only for this. */
export interface MigrationRestoreRequest {
  sourceId: string;
  /** SHA-256 of the source's manifest seal, as the move recorded it. */
  sealSha256: string;
  /** The move being undone. */
  operationId: string;
}

export interface MigrationRestorePreview extends MigrationRestoreRequest {
  /** When the migration source was taken. */
  takenAt: string;
  /** The storage mode this computer goes back to. */
  storageMode: 'legacy' | 'per-workspace';
  files: { name: RestoredFileName; present: boolean }[];
  notes: string[];
}

export type MigrationRestorePreviewResult = { ok: true; preview: MigrationRestorePreview } | { ok: false; refusals: string[] };

/** What the start after a request did. Kept on disk until dismissed. */
export interface MigrationRestoreOutcome {
  /** `refused`: nothing was replaced. `put-back`: stopped part-way, and the replaced data was put back. */
  outcome: 'restored' | 'refused' | 'put-back';
  message: string;
  /** Where the data that was replaced is kept; null when nothing was copied. */
  displacedDir: string | null;
  finishedAt: string;
}

export type MigrationRestoreState =
  | { state: 'none' }
  /** Confirmed; it runs when Vermilian next starts. */
  | { state: 'pending'; requestedAt: string; sourceId: string }
  | ({ state: 'result' } & MigrationRestoreOutcome);

export const RESTORE_NOTES = [
  'Everything changed on this computer since the move (workspaces, Runways, settings) goes back to how it was then. The current data is not deleted: it is kept in a separate folder, named when the restore is done.',
  'Worklogs, comments and field changes already sent to YouTrack or Jira stay there. A restore never reverses them.',
  'Settings that say where a credential comes from (a command, a file, an OpenBao path) go back to what they were before the move. The stored credentials themselves are not changed.',
  'After the restore this computer reads its workspaces from YouTrack again.',
  'This does not make the data readable by a Vermilian older than this one.',
];

/** What happens to each file, for the preview. */
export function restoreFileLabel(f: { name: RestoredFileName; present: boolean }): string {
  return f.present ? `${f.name}: put back as it was` : `${f.name}: removed (it did not exist before the move)`;
}

const OUTCOME_TITLES: Record<MigrationRestoreOutcome['outcome'], string> = {
  restored: 'This computer was restored to before the move',
  refused: 'The restore did not run. Nothing was changed.',
  'put-back': 'The restore did not finish. The data it had replaced was put back.',
};
export const restoreOutcomeTitle = (o: MigrationRestoreOutcome['outcome']): string => OUTCOME_TITLES[o];
