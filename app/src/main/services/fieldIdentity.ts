// The pinned identity of the Runway's Affected host field, per YouTrack
// server (VERM-227, shared/affectedHost.ts).
//
// A prototype ID belongs to one server, so the pin is keyed by the server's
// normalised URL: every connection to that server, whichever credential it
// uses, finds the same field. Written once, the first time a Runway read sees
// exactly one candidate, and never replaced by a later read: a renamed field
// keeps its ID, and a new field given the old name is not the pinned one.
//
// Stored as JSON in the app's state directory, written atomically (a
// temporary file, then a rename). An unreadable or malformed file is treated
// as holding no pins, so the next read pins again rather than failing.
//
// No Electron import: the caller passes the directory.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AffectedHostPin } from '../../shared/affectedHost';

export const FIELD_IDENTITY_FILENAME = 'field-identity.json';

export interface FieldIdentityStore {
  read(serverKey: string): AffectedHostPin | null;
  write(serverKey: string, pin: AffectedHostPin): void;
}

interface FileShape {
  version: 1;
  affectedHost: Record<string, AffectedHostPin>;
}

/** The key for a YouTrack server: its URL, trimmed, lower-cased, without trailing slashes. */
export function youtrackServerKey(url: string): string {
  return `youtrack:${url.trim().replace(/\/+$/, '').toLowerCase()}`;
}

function isPin(v: unknown): v is AffectedHostPin {
  return (
    typeof v === 'object' && v !== null &&
    typeof (v as AffectedHostPin).prototypeId === 'string' && (v as AffectedHostPin).prototypeId.length > 0 &&
    typeof (v as AffectedHostPin).name === 'string'
  );
}

export function createFieldIdentityStore(stateDir: string): FieldIdentityStore {
  const file = join(stateDir, FIELD_IDENTITY_FILENAME);
  const load = (): FileShape => {
    try {
      if (!existsSync(file)) return { version: 1, affectedHost: {} };
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape>;
      const pins: Record<string, AffectedHostPin> = {};
      if (raw && typeof raw.affectedHost === 'object' && raw.affectedHost !== null) {
        for (const [k, v] of Object.entries(raw.affectedHost)) if (isPin(v)) pins[k] = { prototypeId: v.prototypeId, name: v.name };
      }
      return { version: 1, affectedHost: pins };
    } catch {
      return { version: 1, affectedHost: {} };
    }
  };
  return {
    read: (serverKey) => load().affectedHost[serverKey] ?? null,
    write(serverKey, pin) {
      const data = load();
      if (data.affectedHost[serverKey]) return; // never replaced
      data.affectedHost[serverKey] = { prototypeId: pin.prototypeId, name: pin.name };
      mkdirSync(stateDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    },
  };
}
