// Tracker identity and the isolation rules for memberships, credential
// references and exports (VERM-248, ADR-0015 D14 and D5).
//
// A tracker instance is its kind and its server (YouTrack) or site (Jira),
// normalised to scheme, lower-case host, port and path without a trailing
// slash. Two workspaces are on the same tracker only when both agree.
//
// The rules here decide, for an import or a legacy import (I5, I6a, I7):
//   - which local project an imported membership is, matched by tracker kind,
//     server and internal ID. A short name alone never associates anything:
//     on a different server, or with no internal ID match, it is only a
//     suggestion that needs explicit confirmation;
//   - whether an imported credential reference may be used here: only when it
//     is not already bound on this computer to a different tracker;
//   - whether anything about to be exported carries a secret, credential-source
//     configuration (a command, a file path, an OpenBao scope) or another
//     machine-specific secret location.
//
// Pure: no Electron, no React, no I/O.

import type { WorkspaceBackend, WorkspaceDocument } from './workspaceSchema';
import { findSecretShapedValues } from './workspaceSchema';

export type TrackerKind = WorkspaceBackend['kind'];

export interface TrackerIdentity {
  kind: TrackerKind;
  /** Normalised server or site URL (see normaliseTrackerServer). */
  server: string;
}

/** The normalised form of a server or site URL, or null when it is not an http(s) URL. */
export function normaliseTrackerServer(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host.toLowerCase()}${path}`;
}

/** The tracker a workspace's backend points at, or null when its URL is unusable. */
export function trackerIdentityOf(backend: WorkspaceBackend): TrackerIdentity | null {
  const server = normaliseTrackerServer(backend.kind === 'youtrack' ? backend.serverUrl : backend.siteUrl);
  return server === null ? null : { kind: backend.kind, server };
}

export function sameTracker(a: TrackerIdentity | null, b: TrackerIdentity | null): boolean {
  return a !== null && b !== null && a.kind === b.kind && a.server === b.server;
}

// ─── Memberships ─────────────────────────────────────────────────────────────

/** A project membership as recorded where it came from. */
export interface ImportedMembership {
  tracker: TrackerIdentity;
  /** The tracker's internal project ID (YouTrack "0-1", Jira's numeric ID); null when not recorded. */
  internalId: string | null;
  shortName: string;
}

/** A project on this computer's connection. */
export interface LocalProject {
  internalId: string;
  shortName: string;
}

export type MembershipMatch =
  /** Same tracker and internal ID: may be applied. */
  | { kind: 'exact'; project: LocalProject }
  /** Matched by short name only: shown, never applied without explicit confirmation. */
  | { kind: 'suggestion'; project: LocalProject; reason: 'different-server' | 'no-internal-id-match'; needsConfirmation: true }
  /** Nothing here corresponds. */
  | { kind: 'none'; reason: 'different-kind' | 'not-found' };

/**
 * Which local project an imported membership is, if any. `here` is the
 * tracker this computer's workspace connects to; `projects` are that
 * connection's projects.
 */
export function matchMembership(imported: ImportedMembership, here: TrackerIdentity, projects: readonly LocalProject[]): MembershipMatch {
  if (imported.tracker.kind !== here.kind) return { kind: 'none', reason: 'different-kind' };
  const byName = projects.find((p) => p.shortName.toUpperCase() === imported.shortName.toUpperCase());
  if (!sameTracker(imported.tracker, here)) {
    return byName
      ? { kind: 'suggestion', project: byName, reason: 'different-server', needsConfirmation: true }
      : { kind: 'none', reason: 'not-found' };
  }
  const byId = imported.internalId === null ? undefined : projects.find((p) => p.internalId === imported.internalId);
  if (byId) return { kind: 'exact', project: byId };
  return byName
    ? { kind: 'suggestion', project: byName, reason: 'no-internal-id-match', needsConfirmation: true }
    : { kind: 'none', reason: 'not-found' };
}

// ─── Credential references ───────────────────────────────────────────────────

/**
 * The trackers each credential reference is bound to on this computer: the
 * tracker of every workspace whose backend uses it. An AI reference is not a
 * tracker binding and is not counted.
 */
export function credentialRefBindings(docs: readonly WorkspaceDocument[]): Map<string, TrackerIdentity[]> {
  const out = new Map<string, TrackerIdentity[]>();
  for (const d of docs) {
    const ref = d.backend.credentialRef;
    const id = trackerIdentityOf(d.backend);
    if (!ref || !id) continue;
    const list = out.get(ref) ?? [];
    if (!list.some((t) => sameTracker(t, id))) list.push(id);
    out.set(ref, list);
  }
  return out;
}

/**
 * Whether an imported credential reference may be used for a tracker. This is
 * credential IDENTITY only (which tracker the reference is bound to): it says
 * nothing about availability (whether a source resolves on this computer) or
 * authentication (whether the tracker accepts it), which are checked when the
 * connection is opened. A locally configured source for the reference never
 * counts as a binding.
 */
export type CredentialRefCheck =
  /** Bound here exclusively to the same tracker, or explicitly bound to it by the user. */
  | { ok: true; ref: string; binding: 'existing' | 'explicit' }
  /** Bound here to a different tracker only: refused, and not used. */
  | { ok: false; code: 'mismatch'; ref: string; expected: TrackerIdentity; boundTo: TrackerIdentity[]; message: string }
  /** Bound here to the same tracker AND to another: which one it means is unknown, so it is not used. */
  | { ok: false; code: 'ambiguous'; ref: string; expected: TrackerIdentity; boundTo: TrackerIdentity[]; message: string }
  /** Not bound to any tracker here: unresolved until the user binds it to the intended tracker. */
  | { ok: false; code: 'unbound'; ref: string; expected: TrackerIdentity; boundTo: []; message: string };

/**
 * Whether an imported credential reference may be used for `tracker`, the
 * tracker it was recorded with (VERM-248, fail closed). Only a reference bound
 * on this computer exclusively to that tracker resolves on its own, so a
 * credential is reused across workspaces of the same verified tracker. A
 * reference also bound to another tracker is ambiguous; one bound only to
 * others is a mismatch; one bound to nothing is unbound until `explicit`, the
 * user's own binding of it to this tracker, is given. An explicit binding
 * never overrides a mismatch or an ambiguity. Nothing here falls back to
 * another reference, workspace or the Settings connection.
 */
export function checkImportedCredentialRef(
  ref: string,
  tracker: TrackerIdentity,
  bindings: ReadonlyMap<string, readonly TrackerIdentity[]>,
  explicit?: TrackerIdentity,
): CredentialRefCheck {
  const bound = [...(bindings.get(ref) ?? [])];
  const same = bound.filter((t) => sameTracker(t, tracker));
  const others = bound.filter((t) => !sameTracker(t, tracker));
  if (bound.length === 0) {
    if (explicit && sameTracker(explicit, tracker)) return { ok: true, ref, binding: 'explicit' };
    return {
      ok: false, code: 'unbound', ref, expected: tracker, boundTo: [],
      message: `The credential reference "${ref}" is not bound to any tracker on this computer. ` +
        `Bind it to ${tracker.server} before it is used for the imported workspace.`,
    };
  }
  if (others.length === 0) return { ok: true, ref, binding: 'existing' };
  const servers = others.map((t) => t.server).join(', ');
  if (same.length > 0) {
    return {
      ok: false, code: 'ambiguous', ref, expected: tracker, boundTo: bound,
      message: `The credential reference "${ref}" is used on this computer for ${tracker.server} and also for ${servers}. ` +
        `It is not used for the imported workspace; choose a reference bound only to ${tracker.server}.`,
    };
  }
  return {
    ok: false, code: 'mismatch', ref, expected: tracker, boundTo: bound,
    message: `The credential reference "${ref}" is used on this computer for ${servers}, ` +
      `not ${tracker.server}. It is not used for the imported workspace; choose or create a reference for ${tracker.server}.`,
  };
}

// ─── A workspace's own tracker credential (VERM-233) ─────────────────────────

/** What a workspace's tracker credential binding is checked against. */
export interface TrackerBindingContext {
  /** The workspaces on this computer. The one being checked is skipped wherever it appears. */
  workspaces: readonly WorkspaceDocument[];
  /**
   * The tracker each legacy Settings tracker credential belongs to on this
   * computer: youtrack-1, the Settings YouTrack server; jira-1, the Settings
   * Jira site (the Jira overlay article's profile, read only where articles
   * are the storage). Null when it cannot be established, which never
   * authorizes anything: the reference is unresolved here.
   */
  legacy: LegacyTrackerIdentities;
  /**
   * The workspace's backend before an edit. Its tracker is still a binding of
   * its reference: moving a workspace to another server while keeping the
   * reference would send that server the previous server's credential.
   */
  previous?: WorkspaceBackend | null;
}

export interface LegacyTrackerIdentities {
  youtrack: string | null;
  jira: string | null;
  /** Why the Jira site is unknown, for the message (e.g. under machine-local storage). */
  jiraUnknownBecause?: string;
  /**
   * Legacy storage keeps jira-1 as it was before this check (Kevin, VERM-233
   * review, A2): it is bound only by the workspaces that hold it.
   */
  jiraUnchecked?: boolean;
}

export type TrackerBindingCheck =
  /** No reference (nothing is sent), a reference bound only to this tracker, or a deliberate new binding. */
  | { ok: true; ref: string | null; tracker: TrackerIdentity | null; binding: 'none' | 'existing' | 'explicit' }
  | {
      ok: false;
      /**
       * no-tracker: the workspace's server or site is not a usable URL.
       * other-service: the reference is an Anthropic credential, or the legacy credential of the other tracker kind.
       * mismatch / ambiguous: as checkImportedCredentialRef.
       * unresolved: a legacy Settings credential whose tracker cannot be established here.
       */
      code: 'no-tracker' | 'other-service' | 'mismatch' | 'ambiguous' | 'unresolved';
      ref: string;
      tracker: TrackerIdentity | null;
      message: string;
    };

const LEGACY_TRACKER_REF: Readonly<Record<string, TrackerKind>> = { 'youtrack-1': 'youtrack', 'jira-1': 'jira' };
const LEGACY_ANTHROPIC_REF = 'anthropic-1';

/** A tracker as a person reads it: its kind and normalised server. */
export function describeTracker(t: TrackerIdentity): string {
  return `${t.kind === 'jira' ? 'Jira' : 'YouTrack'} ${t.server}`;
}

/**
 * Whether a workspace's tracker credential reference may be used for its own
 * tracker (VERM-233 review, reusing the VERM-248 rules): checked in the main
 * process when the reference or tracker is saved, and again before any
 * connection resolves the credential. A reference bound on this computer only
 * to the same tracker is shared deliberately; one bound to nothing is the
 * user's explicit new binding. A reference that is an Anthropic credential,
 * the other kind's legacy Settings credential, bound to another tracker, or to
 * this one and another, is refused, and nothing is resolved or sent. There is
 * no fallback to another reference or to the Settings connection.
 */
export function checkTrackerCredentialBinding(doc: Pick<WorkspaceDocument, 'workspaceId' | 'backend'> & { ai?: WorkspaceDocument['ai'] }, ctx: TrackerBindingContext): TrackerBindingCheck {
  const ref = doc.backend.credentialRef;
  const tracker = trackerIdentityOf(doc.backend);
  if (ref === null) return { ok: true, ref: null, tracker, binding: 'none' };
  if (tracker === null) {
    return { ok: false, code: 'no-tracker', ref, tracker, message: `This workspace's ${doc.backend.kind === 'jira' ? 'Jira site' : 'YouTrack server'} is not a usable URL, so the credential reference "${ref}" is not used.` };
  }
  const refuse = (code: 'other-service' | 'mismatch' | 'ambiguous' | 'unresolved', message: string): TrackerBindingCheck => ({ ok: false, code, ref, tracker, message });
  const others = ctx.workspaces.filter((w) => w.workspaceId !== doc.workspaceId);
  const aiRefs = new Set([doc.ai?.credentialRef ?? null, ...others.map((w) => w.ai.credentialRef)]);
  if (ref === LEGACY_ANTHROPIC_REF || aiRefs.has(ref)) {
    return refuse('other-service', `The credential reference "${ref}" is an Anthropic credential on this computer, not a ${describeTracker(tracker)} credential. It is not used; choose or create a reference for ${describeTracker(tracker)}.`);
  }
  const legacyKind = Object.prototype.hasOwnProperty.call(LEGACY_TRACKER_REF, ref) ? LEGACY_TRACKER_REF[ref] : null;
  if (legacyKind !== null && legacyKind !== tracker.kind) {
    return refuse('other-service', `The credential reference "${ref}" is the ${legacyKind === 'jira' ? 'Jira' : 'YouTrack'} credential from Settings, not a ${describeTracker(tracker)} credential. It is not used; choose or create a reference for ${describeTracker(tracker)}.`);
  }
  const bindings = credentialRefBindings(others);
  if (legacyKind !== null && !(legacyKind === 'jira' && ctx.legacy.jiraUnchecked)) {
    // The Settings credential belongs to the Settings tracker, and only that
    // tracker authorizes it. Unknown is not authorization: unresolved.
    const raw = legacyKind === 'youtrack' ? ctx.legacy.youtrack : ctx.legacy.jira;
    const settings = raw ? normaliseTrackerServer(raw) : null;
    if (settings === null) {
      const what = legacyKind === 'jira' ? 'Jira site' : 'YouTrack server';
      const why = legacyKind === 'jira' && ctx.legacy.jiraUnknownBecause ? ` ${ctx.legacy.jiraUnknownBecause}` : '';
      return refuse('unresolved', `The credential reference "${ref}" is the ${legacyKind === 'jira' ? 'Jira' : 'YouTrack'} credential from Settings, and the Settings ${what} it belongs to cannot be established on this computer.${why} It is not used; bind a reference for ${describeTracker(tracker)} in Manage workspaces (Tracker credential…).`);
    }
    // The Settings tracker is this reference's binding, and no other tracker's.
    bindings.set(ref, [{ kind: legacyKind, server: settings }]);
  }
  // A legacy reference's binding is the Settings tracker alone (above).
  const before = (legacyKind === null || (legacyKind === 'jira' && ctx.legacy.jiraUnchecked)) && ctx.previous && ctx.previous.credentialRef === ref ? trackerIdentityOf(ctx.previous) : null;
  if (before !== null) {
    const list = bindings.get(ref) ?? [];
    if (!list.some((t) => sameTracker(t, before))) bindings.set(ref, [...list, before]);
  }
  // Saving the reference for this workspace is the user's explicit binding of it to this tracker.
  const c = checkImportedCredentialRef(ref, tracker, bindings, tracker);
  if (c.ok) return { ok: true, ref, tracker, binding: c.binding };
  if (c.code === 'unbound') return { ok: true, ref, tracker, binding: 'explicit' }; // unreachable: explicit binds an unbound reference
  const elsewhere = c.boundTo.filter((t) => !sameTracker(t, tracker)).map(describeTracker).join(', ');
  return c.code === 'ambiguous'
    ? refuse('ambiguous', `The credential reference "${ref}" is used on this computer for ${describeTracker(tracker)} and also for ${elsewhere}, so which tracker it belongs to is unknown. It is not used; choose a reference bound only to ${describeTracker(tracker)}.`)
    : refuse('mismatch', `The credential reference "${ref}" is bound on this computer to ${elsewhere}, not ${describeTracker(tracker)}. It is not used; choose or create a reference for ${describeTracker(tracker)}.`);
}

/**
 * The write boundary's check (VERM-233 review, A1): run inside the serialized
 * write, against the workspace as stored and the merged document about to be
 * written, with every workspace as stored at that moment. Null allows the
 * write. Only a write that changes the reference or the tracker is checked.
 */
export function trackerBindingWriteRefusal(
  edit: { stored: Pick<WorkspaceDocument, 'backend'> | null; merged: WorkspaceDocument; edited: Pick<WorkspaceDocument, 'backend'> & Partial<WorkspaceDocument> },
  workspaces: readonly WorkspaceDocument[],
  legacy: LegacyTrackerIdentities,
): string | null {
  if (!trackerBindingChanged(edit.stored, edit.merged)) return null;
  // The binding written is the one the editor chose (VERM-233 review, final A1
  // correction): a reference chosen for one tracker never reaches another
  // through a merge with a concurrent edit, even one bound to nothing yet.
  // Clearing a reference binds nothing, so it is never held up.
  const ref = edit.merged.backend.credentialRef;
  if (ref !== null && trackerBindingChanged(edit.edited, edit.merged)) {
    const now = trackerIdentityOf(edit.merged.backend);
    return (
      `Workspace ${edit.merged.workspaceId} was changed elsewhere while it was being edited, so the credential reference "${ref}" ` +
      `would be saved for ${now ? describeTracker(now) : 'another tracker'} rather than for the tracker it was chosen for. ` +
      'Reopen the workspace editor and choose the reference for its current tracker. Nothing was saved.'
    );
  }
  const r = checkTrackerCredentialBinding(edit.merged, { workspaces, legacy, previous: edit.stored?.backend ?? null });
  return r.ok ? null : r.message;
}

/** Whether an edit changes what a workspace's tracker credential binding depends on: the reference or the tracker. */
export function trackerBindingChanged(base: Pick<WorkspaceDocument, 'backend'> | null, edited: Pick<WorkspaceDocument, 'backend'>): boolean {
  if (base === null) return true;
  return base.backend.credentialRef !== edited.backend.credentialRef || !sameTracker(trackerIdentityOf(base.backend), trackerIdentityOf(edited.backend));
}

// ─── Exports ─────────────────────────────────────────────────────────────────

/** Settings that say how this computer obtains a credential: never exported (ADR-0015 D5). */
const CREDENTIAL_SOURCE_KEYS = new Set([
  'youtrackTokenCommand', 'youtrackTokenFile',
  'jiraTokenCommand', 'jiraTokenFile',
  'claudeKeyCommand', 'claudeKeyFile',
  'credentialSources', 'openbaoScopes',
]);

export interface ExportViolation {
  path: string;
  code: 'secret' | 'credential-source';
  message: string;
}

/**
 * What in `value` may not leave this computer: a secret-shaped value, or
 * credential-source configuration (a command, a file path, an OpenBao scope),
 * which is executable or names a machine-specific secret location. Empty
 * means it may be exported. Credential reference names are allowed.
 */
export function exportViolations(value: unknown): ExportViolation[] {
  const out: ExportViolation[] = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (typeof v !== 'object' || v === null) return;
    for (const [k, child] of Object.entries(v)) {
      const at = path ? `${path}.${k}` : k;
      if (CREDENTIAL_SOURCE_KEYS.has(k)) {
        out.push({ path: at, code: 'credential-source', message: `${at} is credential-source configuration for this computer and is never exported.` });
      } else {
        walk(child, at);
      }
    }
  };
  walk(value, '');
  // Each place is reported once: a secret inside credential-source configuration is already reported.
  const sources = out.map((o) => o.path);
  for (const e of findSecretShapedValues(value)) {
    if (sources.some((p) => e.path === p || e.path.startsWith(`${p}.`) || e.path.startsWith(`${p}[`))) continue;
    out.push({ path: e.path, code: 'secret', message: e.message });
  }
  return out;
}
