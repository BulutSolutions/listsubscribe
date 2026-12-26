// Builds the Mac app with Apple's own compiler. `--testing` makes the copy the window tests drive; it talks to the fake Google only.
import { execFile, execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { build } from 'esbuild'

const languages = JSON.parse(await readFile('src/text/languages.json', 'utf8'))
const testing = process.argv.includes('--testing')
const run = promisify(execFile)
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const app = testing ? 'out/test/ListSubscribe.app' : 'out/mac/ListSubscribe.app'
const inside = `${app}/Contents`, resources = `${inside}/Resources`
await rm(app, { recursive: true, force: true })
await mkdir(`${inside}/MacOS`, { recursive: true })
await mkdir(`${resources}/window`, { recursive: true })

const shared = { bundle: true, logLevel: 'warning', target: 'safari17', legalComments: 'none' }
const shim = name => new URL(`../mac/shim/${name}.ts`, import.meta.url).pathname
// Apple silicon and Intel; a test copy only needs this Mac.
const chips = testing ? [process.arch === 'arm64' ? 'arm64' : 'x86_64'] : ['arm64', 'x86_64']
await mkdir('out/parts', { recursive: true })
const part = chip => `out/parts/${testing ? 'test' : 'app'}-${chip}`
await Promise.all([
  build({
    ...shared, entryPoints: ['mac/core.ts'], outfile: `${resources}/core.js`, platform: 'neutral', format: 'iife',
    define: { TESTING: String(testing) },
    alias: { 'node:fs/promises': shim('fs'), 'node:crypto': shim('crypto'), 'node:path': shim('path'), 'node:http': shim('http') },
  }),
  build({ ...shared, entryPoints: ['src/renderer/app.ts', 'src/renderer/style.css'], outdir: `${resources}/window`, platform: 'browser', format: 'iife', loader: { '.woff2': 'file' }, assetNames: 'fonts/[name]' }),
  cp('src/renderer/index.html', `${resources}/window/index.html`),
  cp('src/text', `${resources}/text`, { recursive: true }),
  cp('LICENSE', `${resources}/LICENSE.txt`),
  cp('FONTS.txt', `${resources}/FONTS.txt`),
  cp('build/icon.icns', `${resources}/icon.icns`),
  ...chips.map(chip => run('swiftc', ['-O', '-swift-version', '5', '-parse-as-library', '-target', `${chip}-apple-macos14.0`, ...(testing ? ['-D', 'TESTING'] : []), 'mac/App.swift', '-o', part(chip)], { maxBuffer: 1e7 })),
])
execFileSync('lipo', ['-create', ...chips.map(part), '-output', `${inside}/MacOS/ListSubscribe`])
execFileSync('strip', ['-x', `${inside}/MacOS/ListSubscribe`], { stdio: 'ignore' })
const entries = {
  CFBundleIdentifier: `com.bulutsolutions.listsubscribe${testing ? '.test' : ''}`, CFBundleName: 'ListSubscribe', CFBundleDisplayName: 'ListSubscribe', CFBundleExecutable: 'ListSubscribe',
  CFBundleIconFile: 'icon', CFBundlePackageType: 'APPL', CFBundleShortVersionString: version, CFBundleVersion: version, CFBundleDevelopmentRegion: 'en',
  LSMinimumSystemVersion: '14.0', LSApplicationCategoryType: 'public.app-category.utilities', NSHumanReadableCopyright: 'Bulut Solutions LLC', NSPrincipalClass: 'NSApplication',
  NSDownloadsFolderUsageDescription: 'ListSubscribe looks for the Google key file you just downloaded.',
}
await writeFile(`${inside}/Info.plist`, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${Object.entries(entries).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join('\n')}
<key>NSHighResolutionCapable</key><true/>
<key>CFBundleLocalizations</key><array>${languages.map(([code]) => `<string>${code}</string>`).join('')}</array>
${testing ? '<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>' : ''}
</dict></plist>
`)
// Not signed with an Apple account, so macOS asks the user to confirm the first start.
execFileSync('codesign', ['--force', '--options', 'runtime', '--sign', '-', app], { stdio: 'ignore' })
execFileSync('codesign', ['--verify', '--strict', app])
console.log(app)
