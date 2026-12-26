// Draws the app icon from site/icon.svg in every size macOS wants.
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const svg = await readFile('site/icon.svg', 'utf8')
await rm('out/icon.iconset', { recursive: true, force: true })
await mkdir('out/icon.iconset', { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' }), page = await browser.newPage()
for (const size of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
  const px = size * scale
  await page.setViewportSize({ width: px, height: px })
  await page.setContent(`<style>body{margin:0}svg{display:block;width:${px}px;height:${px}px}</style>${svg}`)
  await page.screenshot({ path: `out/icon.iconset/icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`, omitBackground: true })
}
await browser.close()
execFileSync('iconutil', ['-c', 'icns', 'out/icon.iconset', '-o', 'build/icon.icns'])
