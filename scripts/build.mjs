import { cp, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

await rm('dist', { recursive: true, force: true })
await mkdir('dist/renderer', { recursive: true })
const shared = { bundle: true, logLevel: 'warning', target: 'es2023', legalComments: 'none' }
await Promise.all([
  build({ ...shared, entryPoints: ['src/main/main.ts'], outfile: 'dist/main.cjs', platform: 'node', format: 'cjs', external: ['electron'] }),
  build({ ...shared, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] }),
  build({ ...shared, entryPoints: ['src/renderer/app.ts', 'src/renderer/style.css'], outdir: 'dist/renderer', platform: 'browser', format: 'iife', loader: { '.woff2': 'file' }, assetNames: 'fonts/[name]' }),
  cp('src/renderer/index.html', 'dist/renderer/index.html'),
  cp('src/text', 'dist/text', { recursive: true }),
])
