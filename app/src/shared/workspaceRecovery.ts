// Confirming workspaces recovered from another computer's state database
// (VERM-259, Kevin's D3 of 2026-12-21): the views and arguments that cross
// IPC. Pure TypeScript: no Electron, no React. Never carries a credential
// value, command or path: references by name only.

/** One recovered workspace awaiting confirmation, as Settings shows it. */
export interface RecoveredWorkspaceView {
  workspaceId: string;
  /** The stored name; null when the stored document is invalid. */
  name: string | null;
  /** The installation that wrote the database it came from ('unknown' when unreadable). */
  sourceInstallationId: string;
  via: 'startup' | 'restore' | 'salvage';
  detectedAt: string;
  /** The tracker as the recovered workspace names it; null when its document is invalid. */
  tracker: {
    kind: 'youtrack' | 'jira';
    /** The YouTrack server or the Jira site. */
    server: string;
    /** Jira only: the account email. */
    account: string | null;
    credentialRef: string | null;
  } | null;
  /** Whether the credential reference resolves, and may be used for this tracker, on this computer. */
  credential: { valid: true } | { valid: false; problem: string };
  /** Unfinished or quarantined operations recorded for this workspace. */
  operations: { id: string; kind: string; status: string }[];
  /** Other recovery conflicts (an invalid document, a hidden state, a held lock). */
  conflicts: string[];
  /** Identifies exactly what is shown; a confirmation must carry it. */
  fingerprint: string;
}

export interface ConfirmRecoveredWorkspaceArgs {
  workspaceId: string;
  /** The fingerprint of the view that was shown. */
  fingerprint: string;
  /** Required when the view reported an invalid credential, operations or conflicts. */
  acknowledgeProblems?: boolean;
}

export type ConfirmRecoveredWorkspaceResult =
  | { ok: true }
  | { ok: false; code: 'not-pending' | 'stale' | 'not-acknowledged' | 'unavailable'; error: string };

export type RecoveredWorkspacesResult = { ok: true; workspaces: RecoveredWorkspaceView[] } | { ok: false; error: string };

/** True when the view reports something the confirmation must acknowledge. */
export function recoveredWorkspaceHasProblems(v: RecoveredWorkspaceView): boolean {
  return !v.credential.valid || v.operations.length > 0 || v.conflicts.length > 0 || v.tracker === null;
}

/** The refusal shown wherever a tracker would be used for an unconfirmed recovered workspace. */
export function unconfirmedRecoveredWorkspaceMessage(name: string | null): string {
  return (
    `${name ? `"${name}"` : 'This workspace'} was recovered from another computer's state database and is not confirmed yet, ` +
    'so nothing is sent to its tracker and no credential is used for it. Confirm it in Settings ▸ Recovered workspaces.'
  );
}
