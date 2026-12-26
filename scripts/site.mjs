// Writes the finished listsubscribe.com to out/site (or the folder given): plain files, the app itself, and the real window with made-up channels to try.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { build } from 'esbuild'

const out = process.argv[2] ?? 'out/site', address = 'https://listsubscribe.com'
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
execFileSync('node', ['scripts/mac-app.mjs'])
await rm(out, { recursive: true, force: true })
for (const folder of ['download', 'demo', 'fonts']) await mkdir(`${out}/${folder}`, { recursive: true })
execFileSync('node', ['scripts/disk.mjs'])
await copyFile('out/ListSubscribe.dmg', `${out}/download/ListSubscribe.dmg`)
const file = await readFile(`${out}/download/ListSubscribe.dmg`)
const facts = { version, size: `${(file.length / 1e6).toFixed(1)} MB`, sha256: createHash('sha256').update(file).digest('hex') }

await build({ entryPoints: ['src/renderer/app.ts', 'src/renderer/style.css'], bundle: true, minify: true, outdir: `${out}/demo`, target: ['es2022', 'safari16', 'chrome111', 'firefox113'], format: 'iife', loader: { '.woff2': 'file' }, assetNames: 'fonts/[name]', logLevel: 'warning' })
const page = await readFile('src/renderer/index.html', 'utf8')
await writeFile(`${out}/demo/index.html`, page.replace('<title>', '<meta name="robots" content="noindex"><meta name="viewport" content="width=device-width"><title>').replace('<script src="app.js">', '<script src="/demo/demo.js"></script><script src="/demo/app.js">').replace('href="style.css"', 'href="/demo/style.css"'))
await copyFile('site/demo.js', `${out}/demo/demo.js`)
for (const name of ['gabarito-latin-700', 'gabarito-latin-800', 'figtree-latin-400', 'figtree-latin-600']) await cp(`node_modules/@fontsource/${name.split('-')[0]}/files/${name}-normal.woff2`, `${out}/fonts/${name}-normal.woff2`)
for (const name of ['site.css', 'site.js', 'icon.svg', 'crossing.mp4', 'crossing.jpg', 'share.png']) await copyFile(`site/${name}`, `${out}/${name}`).catch(() => console.log(`Missing: site/${name}`))

const fill = text => text.replace(/\{\{(\w+)\}\}/g, (all, name) => facts[name] ?? all)
const frame = await readFile('site/frame.html', 'utf8')
const pages = [
  ['index', '', 'ListSubscribe for Mac: move YouTube subscriptions between accounts', 'A free, open source Mac app that copies, moves and removes YouTube subscriptions between two accounts. It runs on your own Mac.'],
  ['privacy-policy', 'privacy-policy', 'Privacy policy | ListSubscribe', 'What the ListSubscribe Mac app stores, where it connects, and what never leaves your Mac.'],
  ['terms-of-service', 'terms-of-service', 'Terms of service | ListSubscribe', 'The terms for using the ListSubscribe Mac app.'],
  ['support', 'support', 'Support | ListSubscribe', 'Help with opening, connecting and using ListSubscribe for Mac.'],
]
for (const [name, path, title, about] of pages) {
  const body = fill(await readFile(`site/${name}.html`, 'utf8'))
  await writeFile(`${out}/${name}.html`, frame.replaceAll('{{title}}', title).replaceAll('{{about}}', about).replaceAll('{{address}}', `${address}/${path}`).replace('{{body}}', () => body))
}
const day = new Date().toISOString().slice(0, 10)
await writeFile(`${out}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map(([, path]) => `  <url><loc>${address}/${path}</loc><lastmod>${day}</lastmod></url>`).join('\n')}\n</urlset>\n`)
await writeFile(`${out}/robots.txt`, `User-agent: *\nAllow: /\n\nSitemap: ${address}/sitemap.xml\n`)
await mkdir(`${out}/.well-known`, { recursive: true })
await cp('site/.well-known', `${out}/.well-known`, { recursive: true })
console.log(facts)
