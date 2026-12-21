import { describe, expect, it } from 'vitest';
import { relaunchOptions } from './relaunch';

const ARGV = ['/tmp/.mount_VermilXyz/usr/lib/vermilian/Vermilian', '--user-data-dir=/data/profile', '--flag'];
const APPIMAGE = '/home/u/Applications/Vermilian.AppImage';

describe('relaunchOptions (VERM-272)', () => {
  it('starts the original AppImage, not its mounted executable, without a mount and with the same arguments', () => {
    expect(relaunchOptions({ APPIMAGE }, ARGV)).toEqual({
      execPath: APPIMAGE,
      args: ['--appimage-extract-and-run', '--user-data-dir=/data/profile', '--flag'],
    });
  });

  it('always gives args: Electron passes on nothing when it has only an execPath', () => {
    expect(relaunchOptions({ APPIMAGE }, ARGV.slice(0, 1))).toEqual({ execPath: APPIMAGE, args: ['--appimage-extract-and-run'] });
  });

  it.each([
    ['macOS', '/Applications/Vermilian.app/Contents/MacOS/Vermilian'],
    ['Windows', 'C:\\Users\\u\\AppData\\Local\\Vermilian\\Vermilian.exe'],
    ['a packaged directory', '/opt/Vermilian-linux-x64/Vermilian'],
  ])('leaves Electron its default on %s', (_name, exe) => {
    expect(relaunchOptions({}, [exe, '--flag'])).toBeUndefined();
    expect(relaunchOptions({ APPIMAGE: '' }, [exe, '--flag'])).toBeUndefined();
  });
});
