// The Runway's Affected host filter control (VERM-228): a button naming the
// selection, opening a searchable list of All hosts, No affected host and the
// hosts the pinned field offers. Choosing only changes the view; the caller
// saves the selection for the workspace.

import React, { useEffect, useRef, useState } from 'react';
import { NO_AFFECTED_HOST } from '../../../shared/affectedHost';
import {
  ALL_HOSTS,
  hostFilterLabel,
  isAllHosts,
  noHostMatchesSearch,
  sameHost,
  searchHostOptions,
  toggleHost,
  type AffectedHostFilter,
  type HostOption,
} from '../../../shared/affectedHostFilter';
import styles from './RunwayHostFilter.module.css';

export interface RunwayHostFilterProps {
  filter: AffectedHostFilter | null;
  options: readonly HostOption[];
  /** Why the filter cannot be used now (no pinned field); null when it can. */
  unavailable: string | null;
  /** Some project's values are still being read. */
  loading: boolean;
  /** Projects whose values could not be read: their hosts may be missing from the list. */
  readErrors: readonly string[];
  onChange(filter: AffectedHostFilter | null): void;
}

export function RunwayHostFilter({ filter, options, unavailable, loading, readErrors, onChange }: RunwayHostFilterProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const current = filter ?? ALL_HOSTS;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const shown = searchHostOptions(options, query);
  const set = (next: AffectedHostFilter) => onChange(isAllHosts(next) ? null : next);

  return (
    <div className={styles.filter} ref={root} data-testid="runway-host-filter">
      <button
        type="button"
        className={`${styles.button} ${isAllHosts(current) ? '' : styles.active}`}
        data-testid="runway-host-filter-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={unavailable !== null}
        title={unavailable ?? 'Show only tickets with these Affected host values'}
        onClick={() => setOpen((o) => !o)}
      >
        Affected host: <span data-testid="runway-host-filter-label">{hostFilterLabel(current)}</span> ▾
      </button>
      {open && unavailable === null && (
        <div className={styles.panel} role="listbox" aria-multiselectable="true" data-testid="runway-host-filter-panel">
          <input
            className={styles.search}
            type="search"
            placeholder="Search hosts"
            aria-label="Search hosts"
            data-testid="runway-host-filter-search"
            value={query}
            autoFocus
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className={styles.option}>
            <input type="checkbox" data-testid="runway-host-filter-all" checked={isAllHosts(current)} onChange={() => set(ALL_HOSTS)} />
            All hosts
          </label>
          {noHostMatchesSearch(query) && (
            <label className={styles.option}>
              <input
                type="checkbox"
                data-testid="runway-host-filter-none"
                checked={current.noHost}
                onChange={() => set({ ...current, noHost: !current.noHost })}
              />
              {NO_AFFECTED_HOST}
            </label>
          )}
          <div className={styles.values}>
            {shown.map((o) => (
              <label key={`${o.name}|${o.ids.join(',')}`} className={styles.option}>
                <input
                  type="checkbox"
                  data-testid="runway-host-filter-option"
                  data-name={o.name}
                  checked={current.hosts.some((h) => sameHost(h, o))}
                  onChange={() => set(toggleHost(current, o))}
                />
                {o.name}
                {o.stale && <span className={styles.note}> (no longer offered)</span>}
                {!o.stale && o.archived && <span className={styles.note}> (archived)</span>}
              </label>
            ))}
            {shown.length === 0 && !loading && (
              <div className={styles.note} data-testid="runway-host-filter-no-match">
                {options.length === 0 ? 'No host values were found.' : 'No host matches the search.'}
              </div>
            )}
            {loading && <div className={styles.note} data-testid="runway-host-filter-loading">Reading host values…</div>}
            {readErrors.length > 0 && (
              <div className={styles.note} data-testid="runway-host-filter-read-error">
                Host values could not be read for {readErrors.join(', ')}; hosts only those projects offer may be missing.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
