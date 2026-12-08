// The Runway's Affected host column (VERM-227): which value each YouTrack
// ticket holds, read from the one field that is Affected host on its server.
//
// The field is first found the way Vermilian finds every field — by the
// registry's name and issue type (shared/fields.ts: `Affected host`,
// SingleEnumIssueCustomField). The identity YouTrack reports for it, the
// project custom field's prototype ID, is then pinned per server (main
// process, services/fieldIdentity.ts), and from then on the field is found by
// that ID alone. So a rename of the field keeps working, and another field —
// Edit host, or a second field later given the same name — is never shown in
// its place. No server's ID is written into code or defaults.
//
// Pinning needs exactly one candidate. If the tickets read carry two
// different fields that both answer to the name and type, nothing is pinned
// and every cell is Unavailable, rather than a guess.
//
// A cell is the value's name; No affected host when the field is there and
// empty; Unavailable, with why, when the field or the ticket could not be
// read — never shown as No affected host; Not applicable for Jira.
//
// Pure TypeScript: no Electron, no React.

import { getFieldDef } from './fields';

/** One single-value enum custom field on an issue, with the identity the tracker reports. */
export interface IssueFieldRef {
  name: string;
  /** The issue-level `$type`, e.g. SingleEnumIssueCustomField. */
  type: string;
  /** The project custom field's prototype ID (`projectCustomField.field.id`); null when not reported. */
  prototypeId: string | null;
  /** The value, with its bundle element ID where reported; null when empty. */
  value: { id: string | null; name: string } | null;
}

export type AffectedHostCell =
  | { state: 'value'; name: string; valueId: string | null }
  | { state: 'empty' }
  | { state: 'unavailable'; reason: string }
  | { state: 'not-applicable' };

export const AFFECTED_HOST_FIELD = getFieldDef('affectedHost');

export const NO_AFFECTED_HOST = 'No affected host';

/** The field's prototype ID as pinned for one server. */
export interface AffectedHostPin {
  prototypeId: string;
  /** The field's name when pinned, for the record only. */
  name: string;
}

/** Prototype IDs of the fields that answer to the registry's name and type, across these issues' refs. */
export function affectedHostCandidates(refs: readonly (readonly IssueFieldRef[] | undefined)[]): string[] {
  const ids = new Set<string>();
  for (const list of refs) {
    for (const r of list ?? []) {
      if (r.name === AFFECTED_HOST_FIELD.ytName && r.type === AFFECTED_HOST_FIELD.$type && r.prototypeId) ids.add(r.prototypeId);
    }
  }
  return [...ids].sort();
}

/**
 * The pin to use: the stored one, or a new one when the issues name exactly
 * one candidate. `ambiguous` when they name more than one and nothing is pinned.
 */
export function resolveAffectedHostPin(
  stored: AffectedHostPin | null,
  refs: readonly (readonly IssueFieldRef[] | undefined)[],
): { pin: AffectedHostPin | null; isNew: boolean; ambiguous: boolean } {
  if (stored) return { pin: stored, isNew: false, ambiguous: false };
  const ids = affectedHostCandidates(refs);
  if (ids.length === 1) return { pin: { prototypeId: ids[0], name: AFFECTED_HOST_FIELD.ytName }, isNew: true, ambiguous: false };
  return { pin: null, isNew: false, ambiguous: ids.length > 1 };
}

/**
 * The server's Affected host field as a Runway read found it (VERM-228): the
 * pin, or why there is none. The filter offers values only from a pinned field.
 */
export type AffectedHostField =
  | { state: 'pinned'; pin: AffectedHostPin }
  | { state: 'unavailable'; reason: string };

/** The field for these reads, from the same pin and ambiguity the cells use. */
export function affectedHostField(pin: AffectedHostPin | null, ambiguous: boolean): AffectedHostField {
  if (pin) return { state: 'pinned', pin };
  return { state: 'unavailable', reason: ambiguous ? AMBIGUOUS : NO_FIELD };
}

const AMBIGUOUS =
  'Unavailable: two different fields are called Affected host on this server, so Vermilian cannot tell which one is meant.';
const NO_FIELD = 'Unavailable: no Affected host field was found on this server’s tickets.';
const NOT_PINNED_FIELD = 'Unavailable: this ticket’s project does not have the pinned Affected host field.';
const NOT_READ = 'Unavailable: the ticket’s fields could not be read.';

/** One ticket's cell, from its field refs and the server's pin. */
export function affectedHostCell(refs: readonly IssueFieldRef[] | undefined, pin: AffectedHostPin | null, ambiguous = false): AffectedHostCell {
  if (refs === undefined) return { state: 'unavailable', reason: NOT_READ };
  if (ambiguous) return { state: 'unavailable', reason: AMBIGUOUS };
  if (!pin) return { state: 'unavailable', reason: NO_FIELD };
  const ref = refs.find((r) => r.prototypeId === pin.prototypeId);
  // Never another field in its place: not Edit host, not a same-name field.
  if (!ref) return { state: 'unavailable', reason: NOT_PINNED_FIELD };
  return ref.value ? { state: 'value', name: ref.value.name, valueId: ref.value.id } : { state: 'empty' };
}

/** What the cell shows. */
export function affectedHostText(cell: AffectedHostCell): string {
  switch (cell.state) {
    case 'value':
      return cell.name;
    case 'empty':
      return NO_AFFECTED_HOST;
    case 'unavailable':
      return 'Unavailable';
    case 'not-applicable':
      return 'Not applicable';
  }
}
