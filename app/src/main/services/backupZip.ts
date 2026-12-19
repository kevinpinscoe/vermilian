// Reading a Backup… ZIP for Restore… (VERM-272): the archive's central
// directory is read and checked before a single byte is decompressed, and
// each entry is then decompressed on its own, stopped as soon as it produces
// more than its declared size.
//
// Deliberately narrow: only what Backup… writes is accepted (a single-disk
// archive, stored or deflated entries, no encryption, no ZIP64, no trailing
// data, entries that neither overlap nor lie outside the file area). It is a
// reader for Vermilian's own backups, not a general ZIP library; fflate still
// writes them (services/backupArchive.ts). Node's zlib does the inflating, with
// `maxOutputLength` as the hard stop. No Electron import, so it runs under vitest.

import type * as Zlib from 'node:zlib';

// Loaded on first use, not at start-up: this module is in the main bundle,
// and nothing else there needs zlib before a restore.
let zlib: typeof Zlib | null = null;
const inflateRawSync: typeof Zlib.inflateRawSync = (...args: Parameters<typeof Zlib.inflateRawSync>) =>
  (zlib ??= process.getBuiltinModule('node:zlib') as typeof Zlib).inflateRawSync(...args);

export interface ZipEntry {
  /** The name as the central directory records it. */
  name: string;
  /** 0 stored, 8 deflated. */
  method: 0 | 8;
  /** External file attributes (the top four bits are the Unix file type when made on Unix). */
  attrs: number;
  compressedSize: number;
  /** The declared uncompressed size. */
  size: number;
  /** Where the entry's local header starts, and where its compressed data starts and ends. */
  localOffset: number;
  dataStart: number;
  dataEnd: number;
}

/** The archive is not one Restore… can read; the message names why, never content. */
export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const MAX_COMMENT = 0xffff;

/**
 * The key two entry names collide under: Unicode-normalized, case-folded,
 * without trailing dots or spaces (which Windows drops), so `Manifest.json`,
 * `manifest.json.` and a decomposed spelling count as one name.
 */
export function zipNameKey(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/[. ]+$/, '');
}

/**
 * Reads the central directory of `bytes` without decompressing anything.
 * Refuses more than `maxEntries` entries before reading any of them.
 */
export function readZipDirectory(bytes: Uint8Array, maxEntries: number): ZipEntry[] {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = b.length;
  if (len < EOCD_SIZE) throw new ZipFormatError('it is not a ZIP archive');

  let eocd = -1;
  for (let i = len - EOCD_SIZE; i >= Math.max(0, len - EOCD_SIZE - MAX_COMMENT); i--) {
    if (b.readUInt32LE(i) === EOCD_SIGNATURE && i + EOCD_SIZE + b.readUInt16LE(i + 20) === len) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipFormatError('it is not a ZIP archive');

  const disk = b.readUInt16LE(eocd + 4);
  const cdDisk = b.readUInt16LE(eocd + 6);
  const onDisk = b.readUInt16LE(eocd + 8);
  const total = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipFormatError('it uses ZIP64, which a Vermilian backup never needs');
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total) throw new ZipFormatError('it is split across several files');
  if (total > maxEntries) throw new ZipFormatError(`it holds ${total} entries; a Vermilian backup holds at most ${maxEntries}`);
  if (cdOffset + cdSize !== eocd) throw new ZipFormatError('its directory is not where the archive says it is');

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + CENTRAL_SIZE > eocd || b.readUInt32LE(p) !== CENTRAL_SIGNATURE) throw new ZipFormatError('its directory is damaged');
    const flags = b.readUInt16LE(p + 8);
    const method: number = b.readUInt16LE(p + 10);
    const compressedSize = b.readUInt32LE(p + 20);
    const size = b.readUInt32LE(p + 24);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const startDisk = b.readUInt16LE(p + 34);
    const attrs = b.readUInt32LE(p + 38);
    const localOffset = b.readUInt32LE(p + 42);
    const next = p + CENTRAL_SIZE + nameLen + extraLen + commentLen;
    if (next > eocd) throw new ZipFormatError('its directory is damaged');
    const nameBytes = b.subarray(p + CENTRAL_SIZE, p + CENTRAL_SIZE + nameLen);
    let name: string;
    try {
      name = flags & 0x800 ? new TextDecoder('utf-8', { fatal: true }).decode(nameBytes) : nameBytes.toString('latin1');
    } catch {
      throw new ZipFormatError('an entry name is not valid UTF-8');
    }
    const label = JSON.stringify(name);
    if (flags & 0x41) throw new ZipFormatError(`the entry ${label} is encrypted`);
    if (method !== 0 && method !== 8) throw new ZipFormatError(`the entry ${label} uses an unsupported compression method`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new ZipFormatError('it uses ZIP64, which a Vermilian backup never needs');
    if (startDisk !== 0) throw new ZipFormatError('it is split across several files');
    if (method === 0 && compressedSize !== size) throw new ZipFormatError(`the entry ${label} has inconsistent sizes`);

    // The local header must agree with the directory, and the data must lie
    // in the file area, before the directory.
    if (localOffset + LOCAL_SIZE > cdOffset || b.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw new ZipFormatError(`the entry ${label} is damaged`);
    const localNameLen = b.readUInt16LE(localOffset + 26);
    const localExtraLen = b.readUInt16LE(localOffset + 28);
    if (!b.subarray(localOffset + LOCAL_SIZE, localOffset + LOCAL_SIZE + localNameLen).equals(nameBytes)) {
      throw new ZipFormatError(`the entry ${label} is named differently in its own header`);
    }
    const dataStart = localOffset + LOCAL_SIZE + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new ZipFormatError(`the entry ${label} runs past the end of the file area`);
    entries.push({ name, method: method as 0 | 8, attrs, compressedSize, size, localOffset, dataStart, dataEnd });
    p = next;
  }
  if (p !== eocd) throw new ZipFormatError('its directory is damaged');

  // No two entries may share bytes (a classic way to make a small file expand hugely).
  const byStart = [...entries].sort((x, y) => x.localOffset - y.localOffset);
  for (let i = 1; i < byStart.length; i++) {
    if (byStart[i].localOffset < byStart[i - 1].dataEnd) throw new ZipFormatError('two of its entries overlap');
  }
  return entries;
}

/**
 * Decompresses one entry, never producing more than its declared size: the
 * inflate is stopped the moment it would, and an entry that ends short of it
 * is refused too.
 */
export function inflateZipEntry(bytes: Uint8Array, entry: ZipEntry): Buffer {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const raw = b.subarray(entry.dataStart, entry.dataEnd);
  let out: Buffer;
  if (entry.method === 0) {
    out = Buffer.from(raw);
  } else {
    try {
      // maxOutputLength must be at least 1; an empty entry is checked below.
      out = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
        throw new ZipFormatError(`the entry ${JSON.stringify(entry.name)} expands beyond its declared size`);
      }
      throw new ZipFormatError(`the entry ${JSON.stringify(entry.name)} cannot be decompressed`);
    }
  }
  if (out.length > entry.size) throw new ZipFormatError(`the entry ${JSON.stringify(entry.name)} expands beyond its declared size`);
  if (out.length !== entry.size) throw new ZipFormatError(`the entry ${JSON.stringify(entry.name)} is shorter than its declared size`);
  return out;
}
