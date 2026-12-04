import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerAppImage } from '@reforged/maker-appimage';
import { PublisherGitHub } from '@electron-forge/publisher-github';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    icon: './build/icon',
    extraResource: ['./build/icon.png'],
  },
  rebuildConfig: {},
  makers: [
    // Windows: Squirrel auto-installer (.exe) for direct download,
    // plus a portable .zip consumed by the Scoop manifest.
    new MakerSquirrel({}),
    // macOS: a .zip holding Vermilian.app, served direct and via the Homebrew
    // Cask (VERM-195). It replaced the .dmg: the dmg maker (appdmg) needed two
    // native modules, fs-xattr and macos-alias, whose install-time node-gyp
    // builds downloaded and unpacked the Node headers with node-tar. The zip
    // maker calls the system `zip`, keeps symlinks and file modes, and builds
    // nothing natively. Do not bring back a maker with native dependencies
    // without a security review (RUNBOOK.md, Dependency maintenance).
    new MakerZIP({}, ['win32', 'darwin']),
    // Linux: AppImage only — one self-contained file, every distro, no repo index.
    new MakerAppImage(
      {
        options: {
          // The packaged executable is named after productName ("Vermilian"),
          // but the maker defaults `bin` to the lowercase package name. Point it
          // at the actual binary or the AppImage make step fails.
          bin: 'Vermilian',
          icon: './build/icon.png',
          categories: ['Office', 'ProjectManagement'],
        },
      },
      ['linux'],
    ),
  ],
  publishers: [
    new PublisherGitHub({
      repository: { owner: 'kevinpinscoe', name: 'vermilian' },
      // Each OS runner uploads to the same draft release; the channels job
      // flips it to published only after all platform builds succeed.
      draft: true,
      prerelease: false,
    }),
  ],
  plugins: [
    new VitePlugin({
      // `build` can specify multiple entry builds, which can be Main process, Preload scripts, Worker process, etc.
      // If you are familiar with Vite configuration, it will look really familiar.
      build: [
        {
          // `entry` is just an alias for `build.lib.entry` in the corresponding file of `config`.
          entry: 'src/main.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: true,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
