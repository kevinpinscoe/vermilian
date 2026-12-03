import fs from 'fs';
import path from 'path';

/**
 * The profile's app-config.json, or null before the app has first written it
 * (KDA-49). The app saves after the screen changes, so a test that polls for a
 * saved value can look before there is a file, and a throw would end the poll.
 * Later saves replace the file by rename, so it is never missing or partial
 * again. Any other read or parse error still throws.
 */
export function readAppConfig(userData: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(userData, 'app-config.json'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}
