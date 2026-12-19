// Find on Runways (VERM-281): the result list, shared by the Find on Runways
// dialog and the detail panels' On Runways section. Each place shows the
// workspace, the tracker, the Runway # and the headings above it; choosing
// one jumps to the row. Workspaces that could not be checked are listed too.

import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Text } from '@vibe/core';
import { runwayLocationText, type RunwayLocateFound } from '../../../shared/runwayLocate';
import type { RunwayTicketsResult } from '../../../shared/runwayTicket';
import { useConfig } from '../settings/api';
import { RUNWAY_TICKETS_QUERY_KEY } from '../runway/api';
import { filterNote } from './filterNote';
import { useRunwayJump } from './jump';
import styles from './RunwayLocate.module.css';

const trackerName = (t: 'youtrack' | 'jira') => (t === 'jira' ? 'Jira' : 'YouTrack');

export function RunwayLocations({ result, onJump, testIdPrefix = 'runway-locate' }: { result: RunwayLocateFound; onJump?: () => void; testIdPrefix?: string }) {
  const queryClient = useQueryClient();
  const config = useConfig();
  const jump = useRunwayJump((s) => s.jump);
  const filters = config.data?.runwayHostFilters ?? {};

  return (
    <div className={styles.results} data-testid={`${testIdPrefix}-results`}>
      {result.locations.length === 0 ? (
        <Text type="text2" element="p" data-testid={`${testIdPrefix}-none`}>
          {`${result.label} is not on any Runway on this computer.`}
        </Text>
      ) : (
        <ul className={styles.list}>
          {result.locations.map((l) => {
            const cached = queryClient
              .getQueriesData<RunwayTicketsResult>({ queryKey: RUNWAY_TICKETS_QUERY_KEY(l.workspaceId) })
              .map(([, data]) => data);
            const hidden = l.openable ? filterNote(l.tracker, filters[l.workspaceId], l.itemId, cached) : null;
            const name = l.workspaceName ?? `Workspace ${l.workspaceId}`;
            return (
              <li
                key={`${l.workspaceId}:${l.itemId}`}
                className={styles.item}
                data-testid={`${testIdPrefix}-result`}
                data-workspace-id={l.workspaceId}
                data-item-id={l.itemId}
                data-openable={l.openable ? 'true' : 'false'}
              >
                {l.openable ? (
                  <button
                    type="button"
                    className={styles.jump}
                    data-testid={`${testIdPrefix}-jump`}
                    title={`Open the Runway of ${name} at this row`}
                    onClick={() => {
                      jump({ workspaceId: l.workspaceId, itemId: l.itemId, label: l.storedId });
                      onJump?.();
                    }}
                  >
                    {name}
                  </button>
                ) : (
                  <span className={styles.name}>{name}</span>
                )}
                <span className={styles.tracker} data-testid={`${testIdPrefix}-tracker`}>{trackerName(l.tracker)}</span>
                <span className={styles.where} data-testid={`${testIdPrefix}-where`}>{runwayLocationText(l)}</span>
                {l.reason && <span className={styles.note} data-testid={`${testIdPrefix}-reason`}>{l.reason}</span>}
                {hidden && <span className={styles.note} data-testid={`${testIdPrefix}-filtered`}>{hidden}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {result.gaps.length > 0 && (
        <div className={styles.gaps} data-testid={`${testIdPrefix}-gaps`}>
          <Text type="text2" element="p">Not every Runway could be checked:</Text>
          <ul className={styles.list}>
            {result.gaps.map((g, i) => (
              <li key={i} className={styles.gap} data-testid={`${testIdPrefix}-gap`} data-workspace-id={g.workspaceId}>
                {g.workspaceId ? <strong>{g.workspaceName ?? `Workspace ${g.workspaceId}`}: </strong> : null}
                {g.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
