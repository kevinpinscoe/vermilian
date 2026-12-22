// One Backup… or Restore… at a time (VERM-272 corrections, Kevin 2026-12-19).
// Each action holds this for its whole run, dialogs included, so a second
// request (another Restore…, or a Backup… while a restore waits for its
// confirmation) is refused with a message instead of interleaving. Writes by
// other operations (Clear Runway, a migration, a coordinated operation) are
// serialized by the application write gate and its workspace locks, which
// Restore… checks when it prepares and again just before it applies.
// No Electron import, so it runs under vitest.

export type LocalDataOperation = 'backup' | 'restore';

let current: LocalDataOperation | null = null;

const BUSY: Record<LocalDataOperation, string> = {
  backup: 'A backup is being made. Wait for it to finish, then try again.',
  restore: 'A restore is in progress. Wait for it to finish, then try again.',
};

/** Claims the one slot; `end` releases it (safe to call more than once). */
export function beginLocalDataOperation(kind: LocalDataOperation): { ok: true; end: () => void } | { ok: false; message: string } {
  if (current) return { ok: false, message: BUSY[current] };
  current = kind;
  let ended = false;
  return {
    ok: true,
    end: () => {
      if (ended) return;
      ended = true;
      current = null;
    },
  };
}

/** Which operation holds the slot, if any. */
export function localDataOperationInProgress(): LocalDataOperation | null {
  return current;
}
