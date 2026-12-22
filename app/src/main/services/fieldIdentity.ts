// The pinned identity of the Runway's Affected host field, per YouTrack
// server (VERM-227, shared/affectedHost.ts).
//
// A prototype ID belongs to one server, so the pin is keyed by the server
// alone — scheme, host, port and path, never any user name, password, query
// or fragment the configured URL may carry — and every connection to that
// server, whichever credential it uses, finds the same field. The file holds
// only those keys, prototype IDs and field names: no credential or token.
//
// Written once, the first time a Runway read sees exactly one candidate, and
// never replaced by a later read: a renamed field keeps its ID, and a new
// field given the old name is not the pinned one.
//
// It lives in the app's user-data directory, local to each installation, and
// is written atomically: a temporary file in the same directory, flushed to
// disk, then renamed over the old one.
//
// It fails closed. A missing file holds no pins, so the next read pins by
// name and type (the first-run rule). A file that exists but cannot be read
// or parsed, or whose entry for this server is malformed, throws
// FieldIdentityUnreadable: nothing is pinned or rewritten, and the column
// shows Unavailable, because pinning again by name could pick a different
// field than the one pinned before. Removing the file is the recovery
// (RUNBOOK, "Runway Affected host field identity").
//
// No Electron import: the caller passes the directory.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { AffectedHostPin } from '../../shared/affectedHost';
import { isFileHeld } from './atomicFile';

export const FIELD_IDENTITY_FILENAME = 'field-identity.json';

export class FieldIdentityUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FieldIdentityUnreadable';
  }
}

export interface FieldIdentityStore {
  /** The server's pin; null when none. Throws FieldIdentityUnreadable when the file cannot be trusted. */
  read(serverKey: string): AffectedHostPin | null;
  /** Pins once; never replaces a pin. Throws when the file cannot be trusted or written. */
  write(serverKey: string, pin: AffectedHostPin): void;
}

/**
 * The key for a YouTrack server: scheme, host, port and path, lower-cased,
 * without trailing slashes. Credentials, query and fragment are dropped, so
 * nothing secret a URL may carry reaches the file.
 */
export function youtrackServerKey(url: string): string {
  const raw = url.trim();
  try {
    const u = new URL(raw);
    return `youtrack:${`${u.protocol}//${u.host}${u.pathname}`.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    // Not a URL: keep only what precedes any userinfo, query or fragment.
    const bare = raw.replace(/^[a-z]+:\/\/[^@/]*@/i, (m) => m.slice(0, m.indexOf('//') + 2)).replace(/[?#].*$/, '');
    return `youtrack:${bare.replace(/\/+$/, '').toLowerCase()}`;
  }
}

function isPin(v: unknown): v is AffectedHostPin {
  return (
    typeof v === 'object' && v !== null &&
    typeof (v as AffectedHostPin).prototypeId === 'string' && (v as AffectedHostPin).prototypeId.length > 0 &&
    typeof (v as AffectedHostPin).name === 'string'
  );
}

const UNTRUSTED = (why: string) =>
  new FieldIdentityUnreadable(`The saved Affected host field identity could not be read (${why}), so none is pinned.`);

export function createFieldIdentityStore(stateDir: string): FieldIdentityStore {
  const file = join(stateDir, FIELD_IDENTITY_FILENAME);
  /** Every server's raw entry, kept as found; null when there is no file. */
  const load = (): Record<string, unknown> | null => {
    if (!existsSync(file)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw UNTRUSTED((err as NodeJS.ErrnoException)?.code ?? 'not valid JSON');
    }
    const pins = (raw as { affectedHost?: unknown } | null)?.affectedHost;
    if (typeof pins !== 'object' || pins === null || Array.isArray(pins)) throw UNTRUSTED('unexpected contents');
    return pins as Record<string, unknown>;
  };
  const entry = (pins: Record<string, unknown> | null, serverKey: string): AffectedHostPin | null => {
    if (!pins || !(serverKey in pins)) return null;
    const v = pins[serverKey];
    if (!isPin(v)) throw UNTRUSTED('this server’s entry is malformed');
    return { prototypeId: v.prototypeId, name: v.name };
  };
  return {
    read: (serverKey) => entry(load(), serverKey),
    write(serverKey, pin) {
      // A restore owns the file (VERM-272); a later read pins again.
      if (isFileHeld(file)) throw new Error('The field identity was not saved: a restore is replacing it.');
      const pins = load() ?? {};
      if (entry(pins, serverKey)) return; // never replaced
      const data = { version: 1, affectedHost: { ...pins, [serverKey]: { prototypeId: pin.prototypeId, name: pin.name } } };
      mkdirSync(stateDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      const fd = openSync(tmp, 'w', 0o600);
      try {
        writeSync(fd, `${JSON.stringify(data, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    },
  };
}
