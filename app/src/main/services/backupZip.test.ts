// The Restore… ZIP reader (VERM-272 corrections): everything is decided from
// the central directory before anything is decompressed, and an entry is
// stopped at its declared size.

import { zipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ZipFormatError, inflateZipEntry, readZipDirectory, zipNameKey } from './backupZip';
import { rawZip } from './backupZipFixture';

const text = (n: number) => strToU8('x'.repeat(n));

describe('readZipDirectory', () => {
  it('reads what fflate writes, stored and deflated, without decompressing', () => {
    const z = zipSync({ 'a.json': [text(5000), { level: 6 }], 'b.json': [text(10), { level: 0 }] });
    const list = readZipDirectory(z, 8);
    expect(list.map((e) => [e.name, e.method, e.size])).toEqual([
      ['a.json', 8, 5000],
      ['b.json', 0, 10],
    ]);
    expect(new TextDecoder().decode(inflateZipEntry(z, list[0]))).toBe('x'.repeat(5000));
  });

  it('refuses more entries than allowed before reading any of them', () => {
    const z = rawZip(Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, data: text(1) })));
    expect(() => readZipDirectory(z, 8)).toThrow(/holds 10 entries; a Vermilian backup holds at most 8/);
  });

  it('refuses encryption, unknown methods, split archives and trailing data', () => {
    expect(() => readZipDirectory(rawZip([{ name: 'a', data: text(1), flags: 1 }]), 8)).toThrow(/encrypted/);
    expect(() => readZipDirectory(rawZip([{ name: 'a', data: text(1), method: 12 as 8 }]), 8)).toThrow(/unsupported compression/);
    const z = rawZip([{ name: 'a', data: text(1) }]);
    expect(() => readZipDirectory(Buffer.concat([z, Buffer.from('trailing')]), 8)).toThrow(ZipFormatError);
    const split = Buffer.from(z);
    split.writeUInt16LE(1, split.length - 22 + 4);
    expect(() => readZipDirectory(split, 8)).toThrow(/split across several files/);
  });

  it('refuses a stored entry whose sizes disagree, and an entry named differently in its header', () => {
    expect(() => readZipDirectory(rawZip([{ name: 'a', data: text(4), method: 0, declaredSize: 400 }]), 8)).toThrow(/inconsistent sizes/);
    const z = rawZip([{ name: 'abc', data: text(4) }]);
    z.write('x', 30, 'latin1'); // the local header's name
    expect(() => readZipDirectory(z, 8)).toThrow(/named differently/);
  });

  it('refuses two entries that share the same bytes', () => {
    const z = rawZip([{ name: 'a', data: text(4) }, { name: 'a', data: text(4) }]);
    // Point the second central entry at the first local header (and give it the same name there).
    const cdStart = z.readUInt32LE(z.length - 22 + 16);
    const second = cdStart + 46 + 1;
    z.writeUInt32LE(0, second + 42);
    expect(() => readZipDirectory(z, 8)).toThrow(/overlap/);
  });
});

describe('inflateZipEntry', () => {
  it('stops an entry that expands beyond its declared size', () => {
    const z = rawZip([{ name: 'bomb', data: text(1_000_000), declaredSize: 100 }]);
    const [e] = readZipDirectory(z, 8);
    expect(() => inflateZipEntry(z, e)).toThrow(/expands beyond its declared size/);
  });

  it('refuses an entry shorter than declared, and data that is not deflate', () => {
    const short = rawZip([{ name: 'short', data: text(10), declaredSize: 50 }]);
    expect(() => inflateZipEntry(short, readZipDirectory(short, 8)[0])).toThrow(/shorter than its declared size/);
    const junk = rawZip([{ name: 'junk', data: text(10), rawData: Buffer.from([0xff, 0xff, 0xff, 0xff]) }]);
    expect(() => inflateZipEntry(junk, readZipDirectory(junk, 8)[0])).toThrow(/cannot be decompressed|expands beyond/);
  });
});

describe('zipNameKey', () => {
  it('treats case, Unicode normalization and trailing dots or spaces as the same name', () => {
    expect(zipNameKey('Manifest.JSON')).toBe(zipNameKey('manifest.json'));
    expect(zipNameKey('manifest.json. ')).toBe(zipNameKey('manifest.json'));
    expect(zipNameKey('caf\u0065\u0301.json')).toBe(zipNameKey('caf\u00e9.json'));
    expect(zipNameKey('app-config.json')).not.toBe(zipNameKey('active-workspace.json'));
  });
});
