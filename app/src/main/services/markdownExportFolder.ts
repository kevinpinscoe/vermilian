import path from 'node:path';

/**
 * The folder Export Markdown…'s Save dialog opens in (VERM-291): `~/tmp` when
 * it is an existing directory, otherwise Documents, as before. `~/tmp` is
 * never created. The home and Documents paths are resolved by the caller at
 * run time (`app.getPath`); `isDirectory` answers for the path it is given.
 * Any doubt — no home directory, or the test failing — falls back to Documents.
 */
export function markdownExportFolder(home: string, documents: string, isDirectory: (p: string) => boolean): string {
  if (!home) return documents;
  const tmp = path.join(home, 'tmp');
  try {
    return isDirectory(tmp) ? tmp : documents;
  } catch {
    return documents;
  }
}
