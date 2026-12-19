// Find on Runways (VERM-281): the Runway view's half of a jump. Once the
// rows are on screen, the requested row is scrolled into view and
// highlighted for a few seconds (the row's `focused` prop, so a re-render or
// a remount keeps it). A row the Affected host filter hides is not shown by
// changing the filter: the view says it is hidden instead.

import React, { useEffect, useState } from 'react';
import { useRunwayJump } from './jump';
import styles from './RunwayLocate.module.css';

export function useRunwayFocus(workspaceId: string, ready: boolean, storedIds: readonly string[], shownIds: readonly string[]) {
  const focus = useRunwayJump((s) => s.focus);
  const { done, scrolled } = useRunwayJump.getState();
  const [notice, setNotice] = useState<string | null>(null);
  const mine = focus && focus.workspaceId === workspaceId ? focus : null;
  const shown = Boolean(mine && shownIds.includes(mine.itemId));

  useEffect(() => {
    if (!mine || !ready) return;
    if (!shown) {
      setNotice(
        storedIds.includes(mine.itemId)
          ? `${mine.label} is on this Runway but hidden by the Affected host filter. The filter was not changed.`
          : `${mine.label} is no longer on this Runway.`,
      );
      done(mine.nonce);
      return;
    }
    setNotice(null);
    if (mine.scrolled) return;
    // The row renders with the rows; look again on the next frame if it is not there yet.
    let frame = 0;
    const tryScroll = (left: number) => {
      const row = document.querySelector<HTMLElement>(`[data-testid="runway-row"][data-item-id="${CSS.escape(mine.itemId)}"]`);
      if (row) {
        row.scrollIntoView({ block: 'center' });
        scrolled(mine.nonce);
      } else if (left > 0) frame = requestAnimationFrame(() => tryScroll(left - 1));
    };
    tryScroll(120);
    return () => cancelAnimationFrame(frame);
  }, [mine, ready, shown, storedIds, done, scrolled]);

  const banner = notice ? (
    <div className={styles.focusNotice} data-testid="runway-focus-notice" role="status">
      {notice}
      <button type="button" className={styles.jump} onClick={() => setNotice(null)}>
        Dismiss
      </button>
    </div>
  ) : null;
  return { banner, focusedItemId: shown && mine ? mine.itemId : null };
}
