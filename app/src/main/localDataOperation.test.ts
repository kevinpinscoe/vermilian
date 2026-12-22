// One Backup… or Restore… at a time (VERM-272 corrections).

import { describe, expect, it } from 'vitest';
import { beginLocalDataOperation, localDataOperationInProgress } from './localDataOperation';

describe('beginLocalDataOperation', () => {
  it('refuses a second restore, or a backup, while a restore runs, with a message', () => {
    const first = beginLocalDataOperation('restore');
    expect(first.ok).toBe(true);
    expect(localDataOperationInProgress()).toBe('restore');
    expect(beginLocalDataOperation('restore')).toEqual({ ok: false, message: expect.stringMatching(/restore is in progress/) });
    expect(beginLocalDataOperation('backup')).toEqual({ ok: false, message: expect.stringMatching(/restore is in progress/) });
    if (first.ok) first.end();
    expect(localDataOperationInProgress()).toBeNull();
  });

  it('refuses a restore while a backup is being made, and frees the slot once (end is idempotent)', () => {
    const backup = beginLocalDataOperation('backup');
    expect(beginLocalDataOperation('restore')).toEqual({ ok: false, message: expect.stringMatching(/backup is being made/) });
    if (!backup.ok) throw new Error('not claimed');
    backup.end();
    const restore = beginLocalDataOperation('restore');
    expect(restore.ok).toBe(true);
    backup.end(); // a stale second end must not free the restore's slot
    expect(localDataOperationInProgress()).toBe('restore');
    if (restore.ok) restore.end();
  });
});
