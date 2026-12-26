import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses'
import { packager } from '@electron/packager'

const [folder] = await packager({
  dir: '.', out: 'out', overwrite: true, platform: 'darwin', arch: process.arch, asar: true, icon: 'build/icon.icns',
  name: 'ListSubscribe', appBundleId: 'com.bulutsolutions.listsubscribe', appCategoryType: 'public.app-category.utilities',
  appCopyright: 'Bulut Solutions LLC',
  // Only the built files go in; there are no runtime dependencies.
  ignore: path => path !== '' && path !== '/package.json' && !path.startsWith('/dist'),
  prune: false,
  extendInfo: {
    NSDownloadsFolderUsageDescription: 'ListSubscribe looks for the Google key file you just downloaded.',
    CFBundleDevelopmentRegion: 'en', CFBundleLocalizations: ['en', 'tr'],
  },
})
const app = join(folder, 'ListSubscribe.app')
await flipFuses(app, {
  version: FuseVersion.V1, resetAdHocDarwinSignature: false,
  [FuseV1Options.RunAsNode]: false, [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false, [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.EnableCookieEncryption]: true,
})
// Good for this computer only. Selling it needs an Apple Developer ID signature and notarization.
execFileSync('codesign', ['--force', '--deep', '--sign', '-', app])
execFileSync('codesign', ['--verify', '--deep', '--strict', app])
console.log(app)
