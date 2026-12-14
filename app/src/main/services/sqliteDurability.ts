// Durable commits on macOS for every writable connection to a live Vermilian
// database: the state database and the Runway database (VERM-265).
//
// On macOS fsync() does not flush the drive's write cache, so a commit that
// SQLite reports as durable can still be lost on power failure. SQLite issues
// F_FULLFSYNC only when `fullfsync` (commits) and `checkpoint_fullfsync` (WAL
// checkpoints) are on, and both default to off. With them off,
// `synchronous = FULL` does not give the guarantee ADR-0014 and the operation
// journal rely on (intent and workspace locks durable before a consequential
// operation starts). Backup publication is not affected: it flushes through
// fs.fsyncSync, which libuv implements with F_FULLFSYNC on Apple platforms.
//
// Other platforms are left exactly as they were: fsync() there already reaches
// stable storage, and no correctness requirement has been shown to change them.
//
// The settings are per connection and not stored in the file, so they are set
// immediately after every writable open, before anything is written, and read
// back. If they cannot be established the open fails closed: the caller
// refuses the database rather than writing without durable commits.
import type { DatabaseSync } from 'node:sqlite';

/** The values each setting must read back as on macOS. */
export const DARWIN_DURABILITY_SETTINGS = {
  synchronous: 2, // FULL
  fullfsync: 1,
  checkpoint_fullfsync: 1,
} as const;

export type DurabilitySetting = keyof typeof DARWIN_DURABILITY_SETTINGS;

export class DurabilitySettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DurabilitySettingsError';
  }
}

/** Reads the connection's current values of the durability settings. */
export function readDurabilitySettings(db: DatabaseSync): Record<DurabilitySetting, number | null> {
  const read = (name: DurabilitySetting): number | null => {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    const value = row === undefined ? undefined : Object.values(row)[0];
    return typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null;
  };
  return { synchronous: read('synchronous'), fullfsync: read('fullfsync'), checkpoint_fullfsync: read('checkpoint_fullfsync') };
}

/**
 * Throws DurabilitySettingsError unless every required setting reads back as
 * required. Does nothing on platforms other than macOS.
 */
export function verifyDurabilitySettings(db: DatabaseSync, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin') return;
  let actual: Record<DurabilitySetting, number | null>;
  try {
    actual = readDurabilitySettings(db);
  } catch (err) {
    throw new DurabilitySettingsError(`The durability settings could not be read: ${(err as Error).message}`);
  }
  const wrong = (Object.keys(DARWIN_DURABILITY_SETTINGS) as DurabilitySetting[]).filter((k) => actual[k] !== DARWIN_DURABILITY_SETTINGS[k]);
  if (wrong.length > 0) {
    throw new DurabilitySettingsError(
      `Durable commits could not be established: ${wrong.map((k) => `${k} is ${actual[k]}, required ${DARWIN_DURABILITY_SETTINGS[k]}`).join('; ')}`,
    );
  }
}

/**
 * Sets and verifies the macOS durability settings on a writable connection.
 * Call it immediately after opening, before any write. Does nothing on other
 * platforms. Throws DurabilitySettingsError when they cannot be established.
 */
export function applyDurabilitySettings(db: DatabaseSync, platform: NodeJS.Platform = process.platform): void {
  if (platform !== 'darwin') return;
  try {
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA fullfsync = ON');
    db.exec('PRAGMA checkpoint_fullfsync = ON');
  } catch (err) {
    throw new DurabilitySettingsError(`The durability settings could not be set: ${(err as Error).message}`);
  }
  verifyDurabilitySettings(db, platform);
}
