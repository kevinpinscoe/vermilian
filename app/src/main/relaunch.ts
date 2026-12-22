import type { RelaunchOptions } from 'electron';

/**
 * What app.relaunch() needs to start this same installation again, with the
 * same command line (VERM-272).
 *
 * An AppImage is started by its own file ($APPIMAGE, set by its runtime): the
 * executable running now is inside a temporary mount that goes away with this
 * process. Two things then need care, both found with a real AppImage:
 *
 * - Electron starts the new process with no_new_privs set, so the setuid
 *   fusermount cannot mount the AppImage and nothing opens. The runtime's own
 *   --appimage-extract-and-run needs no mount. It must come first, and the
 *   runtime removes it before the app sees it.
 * - Given an execPath without args, Electron passes on none of the command
 *   line, although its documentation says it does. A lost `--user-data-dir`
 *   would open the default data directory, so the arguments are always given.
 *
 * Anywhere else (macOS, Windows, a packaged directory) there is nothing to
 * override: undefined, Electron's own default.
 */
export function relaunchOptions(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv,
): RelaunchOptions | undefined {
  if (!env.APPIMAGE) return undefined;
  return { execPath: env.APPIMAGE, args: ['--appimage-extract-and-run', ...argv.slice(1)] };
}
