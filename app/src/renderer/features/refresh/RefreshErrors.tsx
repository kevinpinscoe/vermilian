import React from 'react';
import styles from './RefreshErrors.module.css';

/** Why a manual refresh failed; what was loaded before stays on screen. */
export function RefreshErrors({ errors, testId }: { errors: readonly string[]; testId: string }) {
  if (errors.length === 0) return null;
  return (
    <div className={styles.errors} role="alert" data-testid={testId}>
      <div>Could not refresh. Showing what was loaded before.</div>
      {errors.map((e) => <div key={e}>{e}</div>)}
    </div>
  );
}
