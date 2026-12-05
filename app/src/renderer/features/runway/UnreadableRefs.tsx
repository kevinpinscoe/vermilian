// All tasks' list of saved Runway tickets it cannot show (VERM-204): each
// named, with why, and opening the detail panel, where Retry, Open in tracker,
// Keep and Remove local reference are. The references and their Runway order
// are never changed here.

import { Text } from '@vibe/core';
import { unreadableRefLabel, type UnreadableRef } from './allTasks';
import styles from './UnreadableRefs.module.css';

// A reference to a ticket on another tracker is never opened: the panel would
// read it through this workspace's tracker connection, which is not its own.
// It is named, with why, and left in its Runway place (VERM-204).
export function UnreadableRefs({ refs, onOpen, testId }: { refs: readonly UnreadableRef[]; onOpen: (ref: UnreadableRef) => void; testId: string }) {
  if (refs.length === 0) return null;
  return (
    <div className={styles.box} data-testid={testId}>
      <Text type="text2" weight="medium">
        {refs.length === 1 ? '1 Runway ticket could not be read:' : `${refs.length} Runway tickets could not be read:`}
      </Text>
      <ul className={styles.list}>
        {refs.map((ref) => (
          <li key={ref.itemId}>
            {ref.state === 'wrong-tracker' ? (
              <span className={styles.inert} data-testid={`${testId}-item`} data-item-id={ref.itemId} data-state={ref.state} data-openable="false">
                {unreadableRefLabel(ref)} It is kept on the Runway and is not opened here.
              </span>
            ) : (
              <button type="button" className={styles.ref} data-testid={`${testId}-item`} data-item-id={ref.itemId} data-state={ref.state} data-openable="true" onClick={() => onOpen(ref)}>
                {unreadableRefLabel(ref)}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A project whose list could not be read: shown as a failure, never as an empty project. */
// A project that could not be read, even when an earlier list of it is
// cached: that list is either shown as out of date, with when it was read, or
// not shown at all (VERM-204).
export function ProjectReadFailures({ failures, onRetry, testId }: { failures: readonly { project: string; message: string; lastReadAt: number | null }[]; onRetry: () => void; testId: string }) {
  if (failures.length === 0) return null;
  return (
    <div className={`${styles.box} ${styles.failure}`} role="alert" data-testid={testId}>
      <Text type="text2" weight="medium">
        {failures.length === 1 ? '1 project could not be read:' : `${failures.length} projects could not be read:`}
      </Text>
      <ul className={styles.list}>
        {failures.map((f) => (
          <li key={f.project} data-testid={`${testId}-item`} data-project={f.project} data-retained={f.lastReadAt !== null ? 'true' : 'false'}>
            <Text type="text2">
              {f.project} — {f.message}{' '}
              {f.lastReadAt !== null
                ? `Its tasks below are as last read at ${new Date(f.lastReadAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} and may be out of date.`
                : 'Its tasks are not shown.'}
            </Text>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className={styles.ref} data-testid={`${testId}-retry`} onClick={onRetry}>Retry</button>
      </div>
    </div>
  );
}
