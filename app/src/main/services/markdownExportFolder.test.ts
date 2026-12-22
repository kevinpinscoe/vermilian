import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { markdownExportFolder } from './markdownExportFolder';

const home = path.join(path.sep, 'home', 'someone');
const documents = path.join(home, 'Documents');
const tmp = path.join(home, 'tmp');

describe('markdownExportFolder (VERM-291)', () => {
  it('is ~/tmp when it is an existing directory', () => {
    expect(markdownExportFolder(home, documents, (p) => p === tmp)).toBe(tmp);
  });

  it('is Documents when ~/tmp does not exist', () => {
    expect(markdownExportFolder(home, documents, () => false)).toBe(documents);
  });

  it('is Documents when ~/tmp is not a directory', () => {
    // A file named tmp: the directory test says no.
    const asked: string[] = [];
    expect(markdownExportFolder(home, documents, (p) => { asked.push(p); return false; })).toBe(documents);
    expect(asked).toEqual([tmp]);
  });

  it('is Documents when the directory test throws', () => {
    expect(markdownExportFolder(home, documents, () => { throw new Error('EACCES'); })).toBe(documents);
  });

  it('is Documents when the home directory is unknown, and never tests a relative tmp', () => {
    const asked: string[] = [];
    expect(markdownExportFolder('', documents, (p) => { asked.push(p); return true; })).toBe(documents);
    expect(asked).toEqual([]);
  });
});
