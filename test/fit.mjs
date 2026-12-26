// Opens every screen in every language, in the smallest and the usual window, and reports text that does not fit.
// npm run test:fit [-- de fr]   SHOTS=dir keeps pictures of a few screens.
import { mkdir, readFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'

const languages = JSON.parse(await readFile('src/text/languages.json', 'utf8')).map(([code]) => code).filter(code => process.argv.length < 3 || process.argv.includes(code))
const names = ['Copper Pan Kitchen', 'Night Sky Notes', 'Slow Rail Journeys', 'Pocket Synth Lab', 'Little Garden Plot', 'Paper and Pixel', 'Desk Drum Club', 'Harbour Cats']
const channel = i => ({ id: `UC${i}`, title: names[i % 8], thumb: '', subId: `s${i}` })
const many = (from, to) => Array.from({ length: to - from }, (_, i) => channel(from + i))
const ready = (name, channels, more = {}) => ({ stage: 'ready', error: null, hasKey: true, signedIn: true, name, email: `${name.toLowerCase()}@example.com`, channels, left: 188, ...more })
const empty = (stage, more = {}) => ({ stage, error: null, hasKey: false, signedIn: false, name: '', email: '', channels: [], left: 200, ...more })
const state = (A, B, job = null, more = {}) => ({ accounts: { A, B }, job, canUndo: true, resetsAt: Date.now() + 2e7, shared: false, ...more })
const A = ready('Home', many(0, 24)), B = ready('Studio', many(20, 26))
const job = (label, status, done, failed, more = {}) => ({
  id: 'j', label, status, accounts: { A: '1', B: '2' }, ...more,
  ops: Array.from({ length: 135 }, (_, i) => ({ key: `k${i}`, kind: label === 'sync' || label === 'undo' ? 'copy' : label, channel: channel(100 + i), from: 'A', to: label === 'drop' ? null : 'B', state: i < done ? 'done' : i < done + failed ? 'failed' : 'queued', error: ['channel-gone', 'no-answer', 'refused'][i % 3] })),
})
const errors = ['file-invalid', 'file-web-client', 'download-blocked', 'signin-timeout', 'signin-failed', 'wrong-google-account', 'same-account', 'permission-missing', 'signin-expired', 'api-disabled', 'offline', 'youtube-limit', 'youtube-error', 'storage', 'no-channel']
const click = selector => async page => { if (!await page.evaluate(target => { const found = document.querySelector(target); found?.click(); return !!found }, selector)) throw new Error(`${selector} is not there: ${await page.textContent('#deck')}`) }
const pick = (...ids) => async page => { for (const id of ids) await page.evaluate(target => document.querySelector(target).click(), `#A .ch[data-id=UC${id}]`) }
const then = (...steps) => async page => { for (const step of steps) await step(page) }
const screens = {
  'connect': [state(empty('none'), empty('none'))], 'second': [state(A, empty('none'))], 'opening': [state(empty('opening'), empty('loading'))],
  'file': [state(empty('waiting-file'), empty('signing-in', { hasKey: true }))], 'enabling': [state(empty('enabling', { hasKey: true, signedIn: true, email: 'home@example.com' }), empty('signing-in', { hasKey: true, signedIn: true }))],
  ...Object.fromEntries(errors.map(error => [`error ${error}`, [state(empty('none', { error, hasKey: true, signedIn: !error.startsWith('file') }), ready('Studio', many(20, 26), { error }))]])),
  'still': [state(A, B)], 'empty': [state(A, ready('Studio', []))], 'one': [state(ready('Home', many(0, 1), { left: 1 }), B)],
  'copy': [state(A, B), pick(1, 2, 3)], 'move': [state(A, B), then(pick(1, 2, 3), click('[data-mode=move]'))], 'copy one': [state(A, B), pick(1)],
  'limited': [state(A, { ...B, left: 2 }), pick(1, 2, 3, 4)], 'none left': [state(A, { ...B, left: 0 }), pick(1, 2)], 'other needed': [state(A, empty('none')), pick(1)], 'there already': [state(A, B), pick(21)],
  'ask drop': [state(A, B), then(pick(1, 2, 3), click('[data-do=askDrop]'))], 'ask move': [state(A, B), then(pick(1, 2, 3), click('[data-mode=move]'), click('[data-do=transfer]'))], 'ask sync': [state(A, B), click('[data-do=askSync]')],
  'ask move limited': [state({ ...A, left: 2 }, B), then(pick(1, 2, 3, 4), click('[data-mode=move]'), click('[data-do=transfer]'))],
  'ask left': [state(A, B, null, { shared: true }), click('#A [data-side=left]')], 'ask privacy': [state(A, B), click('#privacy')], 'ask disconnect': [state(A, B), click('#A [data-side=disconnect]')],
  ...Object.fromEntries(['copy', 'move', 'drop', 'sync', 'undo'].flatMap(label => [[`run ${label}`, [state(A, B, job(label, 'running', 40, 0))]], [`done ${label}`, [state(A, B, job(label, 'done', 135, 0))]]])),
  'paused': [state(A, B, job('copy', 'paused', 40, 0))], 'waiting': [state(A, B, job('copy', 'waiting', 40, 0))], 'stuck': [state(A, B, job('copy', 'done', 130, 5))], 'no undo': [state(A, B, job('copy', 'done', 135, 0), { canUndo: false })],
  ...Object.fromEntries(['signin', 'permission', 'offline', 'api-disabled', 'youtube-limit', 'storage', 'no-channel'].map(reason => [`blocked ${reason}`, [state(A, B, job('copy', 'blocked', 40, 0, { blocked: { reason, slot: 'A' } }))]])),
}
const PICTURES = ['file', 'move', 'ask privacy', 'still']

/** In the page: everything that is cut off, sticks out or covers its neighbour. */
function look() {
  const found = [], box = element => element.getBoundingClientRect(), seen = element => box(element).width > 0 && !element.closest('[hidden],.sr,.pool .ch,#water,#goo')
  const say = (element, what) => found.push(`${what}: "${element.textContent.trim().replace(/\s+/g, ' ').slice(0, 60)}"`)
  for (const column of document.querySelectorAll('.side,.canal,.intro>div')) {
    const edge = box(column)
    for (const element of column.querySelectorAll('h1,h2,h3,p,small,button,span,li,dt,dd,b,label')) {
      if (!seen(element) || element.closest('svg')) continue
      const at = box(element)
      if (at.left < edge.left - 1 || at.right > edge.right + 1) say(element, 'outside its column')
      else if (element.scrollWidth > element.clientWidth + 1 && element.clientWidth > 0 && !element.closest('.bill')) say(element, 'too wide')
      if (element.matches('button') && element.scrollHeight > element.clientHeight + 1) say(element, 'too tall for its button')
    }
    for (const row of column.querySelectorAll('.seg,.duo,.steps,.links,.tools,.who')) {
      const items = [...row.children].filter(seen)
      items.forEach((item, i) => { const next = items[i + 1]; if (next && box(item).right > box(next).left + 1 && box(item).left < box(next).right - 1 && box(item).bottom > box(next).top + 1 && box(item).top < box(next).bottom - 1) say(item, 'covers its neighbour') })
    }
  }
  const canal = document.querySelector('.canal'), deck = document.querySelector('#deck')
  const foot = document.querySelector('.foot')
  if (box(deck).top < box(canal.querySelector('h1')).bottom - 1 || box(deck).bottom > (box(foot).height ? box(foot).top : innerHeight) + 1) found.push('the middle runs into its title or its links')
  // In the smallest window long texts may scroll; in the usual one everything is in view.
  if (innerHeight > 800 && deck.scrollHeight > deck.clientHeight + 1) found.push(`middle is ${deck.scrollHeight - deck.clientHeight}px too tall`)
  for (const side of document.querySelectorAll('.side:has(.setup)')) if (innerHeight > 800 && side.scrollHeight > side.clientHeight + 1) found.push(`setup is ${side.scrollHeight - side.clientHeight}px too tall`)
  for (const pool of document.querySelectorAll('.pool')) if (box(pool).height < 120) found.push(`only ${Math.round(box(pool).height)}px for the channels`)
  // Words against the nearest solid colour behind them.
  const parts = colour => (colour.match(/[\d.]+/g) ?? []).map(Number)
  const light = colour => { const [r, g, b] = parts(colour).map(part => { const share = part / 255; return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  for (const element of document.querySelectorAll('.intro *,.side *,.canal *')) {
    if (!seen(element) || element.closest('svg,:disabled,[inert]') || ![...element.childNodes].some(node => node.nodeType === 3 && node.data.trim())) continue
    let back = element
    while (back && (parts(getComputedStyle(back).backgroundColor)[3] ?? 1) < 0.5) back = back.parentElement
    const [one, two] = [light(getComputedStyle(element).color), light(getComputedStyle(back ?? document.body).backgroundColor)]
    if ((Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05) < 4.5) say(element, 'hard to read')
  }
  const intro = document.querySelector('.intro')
  if (intro && intro.scrollHeight > innerHeight + 1) found.push(`introduction scrolls by ${intro.scrollHeight - innerHeight}px`)
  return found
}

if (process.env.SHOTS) await mkdir(process.env.SHOTS, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
let bad = 0
const type = { html: 'text/html', js: 'text/javascript', css: 'text/css', woff2: 'font/woff2' }
async function visit(language, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' }), problems = new Map()
  page.on('pageerror', error => problems.set(`error: ${error.message}`, ['page']))
  await page.addInitScript(first => {
    document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('mac'))
    if (!location.search.includes('intro')) try { localStorage.setItem('intro', 'seen') } catch { /* none */ }
    window.listsubscribe = { call: async name => ({ ok: true, value: name === 'state' ? first : undefined }), onState: run => { window.push = run }, pathOf: () => '' }
  }, screens.connect[0])
  await page.route('http://x/**', async route => { const { pathname } = new URL(route.request().url()); await route.fulfill({ body: await readFile(`dist/renderer${pathname}`), contentType: type[pathname.split('.').pop()] }) })
  const check = async name => { for (const problem of await page.evaluate(look)) problems.set(problem, [...problems.get(problem) ?? [], name]) }
  const shot = name => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${language}-${width}-${name.replaceAll(' ', '-')}.png` })
  await page.goto(`http://x/index.html?lang=${language}&intro`)
  await page.waitForSelector('.intro')
  await page.evaluate(() => document.fonts.ready)
  await check('introduction')
  await shot('introduction')
  await page.goto(`http://x/index.html?lang=${language}`)
  await page.waitForSelector('.setup')
  for (const [name, [screen, act]] of Object.entries(screens)) {
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Escape') // question, selection, search
    await page.evaluate(next => { window.push(next.none); window.push(next.screen) }, { none: screens.connect[0], screen })
    if (act) await act(page).catch(error => { throw new Error(`${name}: ${error.message}`) })
    await check(name)
    if (PICTURES.includes(name)) await shot(name)
  }
  await page.close()
  if (problems.size) { bad += problems.size; console.log(`${language} ${width}x${height}\n${[...problems].map(([problem, at]) => `   ${problem}  [${at.slice(0, 3).join(', ')}${at.length > 3 ? ` +${at.length - 3}` : ''}]`).join('\n')}`) }
}
const queue = languages.flatMap(language => [[language, 980, 620], [language, 1320, 860]])
await Promise.all(Array.from({ length: 5 }, async () => { for (let next; (next = queue.shift());) await visit(...next) }))
await browser.close()
console.log(bad ? `${bad} places do not fit` : `${languages.length} languages, ${Object.keys(screens).length + 1} screens, 2 window sizes: everything fits`)
process.exitCode = bad ? 1 : 0
