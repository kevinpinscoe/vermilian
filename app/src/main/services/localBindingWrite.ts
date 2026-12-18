/**
 * A machine-local workspace write whose tracker credential binding check is
 * built inside its own application write gate turn (VERM-233 review, final A1
 * correction).
 *
 * The check needs the Settings identities (which tracker youtrack-1 belongs
 * to). Every Settings save runs through the same application write gate
 * (config.ts: writeConfig and recoverSettings), so reading them inside this
 * turn — rather than before queuing for it — means no Settings change can land
 * between the read and the transaction that uses it. Read earlier, a Settings
 * change queued ahead of this write would be applied first and the check would
 * judge the write by Settings no longer in force.
 */

import type { ApplicationWriteGate, WriteScope } from './applicationWriteGate';
import type { WorkspaceWriteCheck } from './workspaceStore';
import { trackerBindingWriteRefusal, type LegacyTrackerIdentities } from '../../shared/trackerIdentity';

export function withFreshBindingCheck<T>(
  gate: ApplicationWriteGate,
  scope: WriteScope,
  identities: () => Promise<LegacyTrackerIdentities>,
  write: (check: WorkspaceWriteCheck) => T | Promise<T>,
): Promise<T> {
  return gate.run(async () => {
    const legacy = await identities();
    return write((edit, all) => trackerBindingWriteRefusal(edit, all, legacy));
  }, scope);
}
