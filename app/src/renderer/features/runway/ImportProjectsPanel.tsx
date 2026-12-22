// Add referenced projects to workspace, one group's controls in the Markdown
// import preview (VERM-148). The rules are importProjects.ts; this renders
// them. Nothing here writes.

import React from 'react';
import { Text } from '@vibe/core';
import type { GroupProjectsView } from './importProjects';
import styles from './RunwayMarkdownImport.module.css';

export interface ImportProjectsPanelProps {
  view: GroupProjectsView;
  /** True while Apply runs. */
  frozen: boolean;
  onToggle(on: boolean): void;
  onSelect(membershipId: string, selected: boolean): void;
}

export function ImportProjectsPanel({ view, frozen, onToggle, onSelect }: ImportProjectsPanelProps) {
  const { availability, on, projects, unverified } = view;
  const offered = availability.available;
  return (
    <div className={styles.projects} data-testid="import-projects" data-available={offered} data-on={on}>
      <label>
        <input type="checkbox" checked={on} disabled={!offered || frozen} onChange={(e) => onToggle(e.target.checked)} data-testid="import-projects-toggle" />
        Add referenced projects to workspace
      </label>
      {!availability.available && (
        <Text type="text2" className={styles.status} data-testid="import-projects-unavailable">
          {availability.reason}
        </Text>
      )}
      {view.membershipPending && (
        <Text type="text2" className={styles.status} data-testid="import-projects-reading">
          Reading this workspace’s projects…
        </Text>
      )}
      {projects.length > 0 && (
        <ul className={styles.projectList}>
          {projects.map((p) => (
            <li key={p.membershipId} data-testid="import-project" data-project={p.key} data-selected={p.selected} data-in-workspace={p.inWorkspace}>
              <label>
                <input
                  type="checkbox"
                  checked={p.selected}
                  disabled={!p.selectable || frozen}
                  onChange={(e) => onSelect(p.membershipId, e.target.checked)}
                  data-testid="import-project-select"
                />
                {p.name} ({p.key}) — {p.tickets} ticket{p.tickets === 1 ? '' : 's'}
                {p.inWorkspace && <span data-testid="import-project-held"> · already in this workspace</span>}
              </label>
            </li>
          ))}
        </ul>
      )}
      {projects.length === 0 && unverified.length === 0 && (
        <Text type="text2" className={styles.status} data-testid="import-projects-none">
          No project to add: this group has no verified ticket.
        </Text>
      )}
      {unverified.length > 0 && (
        <ul className={styles.projectList} data-testid="import-projects-unverified">
          {unverified.map((u) => (
            <li key={`${u.line}:${u.text}`} className={styles.tagWarn} data-testid="import-project-unverified" data-reason={u.reason}>
              Line {u.line}, {u.text}: its project cannot be verified, so it cannot be added. {u.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
