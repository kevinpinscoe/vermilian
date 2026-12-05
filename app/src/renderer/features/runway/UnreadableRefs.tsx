// All tasks' list of saved Runway tickets it cannot show (VERM-204): each
// named, with why, and opening the detail panel, where Retry, Open in tracker,
// Keep and Remove local reference are. The references and their Runway order
// are never changed here.

import { Text } from '@vibe/core';
import { unreadableRefLabel, type UnreadableRef } from './allTasks';
import styles from './UnreadableRefs.module.css';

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
            <button type="button" className={styles.ref} data-testid={`${testId}-item`} data-item-id={ref.itemId} data-state={ref.state} onClick={() => onOpen(ref)}>
              {unreadableRefLabel(ref)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** A project whose list could not be read: shown as a failure, never as an empty project. */
export function ProjectReadFailures({ failures, onRetry, testId }: { failures: readonly { project: string; message: string }[]; onRetry: () => void; testId: string }) {
  if (failures.length === 0) return null;
  return (
    <div className={`${styles.box} ${styles.failure}`} role="alert" data-testid={testId}>
      <Text type="text2" weight="medium">
        {failures.length === 1 ? '1 project could not be read. Its tasks are not shown:' : `${failures.length} projects could not be read. Their tasks are not shown:`}
      </Text>
      <ul className={styles.list}>
        {failures.map((f) => (
          <li key={f.project} data-testid={`${testId}-item`} data-project={f.project}>
            <Text type="text2">{f.project} — {f.message}</Text>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className={styles.ref} data-testid={`${testId}-retry`} onClick={onRetry}>Retry</button>
      </div>
    </div>
  );
}
