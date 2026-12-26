// Drives the real app window against the fake Google. Run one scenario with: node test/e2e.mjs <name>
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'
import { FakeGoogle } from './fake-google.ts'

const root = new URL('..', import.meta.url).pathname
const shots = process.env.SHOTS
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i)

async function world({ a = 24, b = 0, bFrom = 0, lang = 'tr', intro = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ls-e2e-'))
  const google = await new FakeGoogle().start()
  google.downloads = join(home, 'downloads')
  await mkdir(google.downloads)
  google.person('mia', a)
  google.person('studio', b, bFrom)
  const problems = []
  const outside = []
  let app, page
  const launch = async () => {
    app = await _electron.launch({
      args: [root, `--user-data-dir=${join(home, 'user')}`, `--lang=${lang}`, '--use-mock-keychain'], cwd: root,
      env: { ...process.env, LISTSUBSCRIBE_FAKE_GOOGLE: google.url, LISTSUBSCRIBE_DOWNLOADS: google.downloads },
    })
    page = await app.firstWindow()
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => problems.push(error.message))
    page.on('console', message => message.type() === 'error' && problems.push(message.text()))
    page.on('request', request => { if (!request.url().startsWith('file://')) outside.push(request.url()) })
    await page.waitForSelector('.setup, .pool')
    await page.waitForFunction(() => document.querySelector('.intro') || localStorage.getItem('intro') || document.querySelector('.pool'))
    if (!intro && await page.locator('.intro').count()) await page.click('[data-look]')
    return page
  }
  await launch()
  const w = {
    google, home, problems, outside, launch, get app() { return app }, get page() { return page },
    async connect(slot, who) { google.user = who; await page.click(`#${slot} [data-side=connect]`); await page.waitForSelector(`#${slot} .pool`) },
    async both() {
      await w.connect('A', 'mia'); await w.connect('B', 'studio')
      const visit = google.visit.bind(google)
      google.visit = address => { google.user = new URL(address).searchParams.get('login_hint')?.split('@')[0] ?? google.user; return visit(address) }
    },
    tile: (slot, i) => page.locator(`#${slot} .ch:not(.ghost)[data-id="UC${String(i).padStart(5, '0')}"]`),
    do: name => page.click(`#deck [data-do=${name}]`),
    done: () => page.waitForSelector('#deck [data-do=dismiss]', { timeout: 20_000 }),
    // Landed on screen, not only confirmed.
    calm: () => page.waitForFunction(() => !document.querySelector('.fly') && !document.querySelector('.ch.land'), null, { timeout: 15_000 }),
    count: slot => page.locator(`#${slot} .ch:not(.ghost)`).count(),
    async shot(name) { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }) },
    async end() {
      await app.close().catch(() => undefined)
      await google.stop()
      await rm(home, { recursive: true, force: true })
      assert.deepEqual(problems, [], 'errors in the window')
      assert.deepEqual(google.problems, [], 'errors at the fake Google')
      assert.deepEqual(outside, [], 'the window contacted something')
    },
  }
  return w
}

const scenarios = {
  async 'connect-and-drag'() {
    const w = await world()
    w.google.downloadDelay = 700
    await w.shot('1-start')
    w.google.user = 'mia'
    await w.page.click('#A [data-side=connect]')
    await w.page.waitForSelector('#A .key')
    await w.shot('2-waiting')
    await w.page.waitForSelector('#A .pool')
    w.google.downloadDelay = 0
    await w.connect('B', 'studio')
    assert.equal(await w.count('A'), 24)
    assert.equal(await w.page.locator('.note:visible').count(), 0, 'no empty warning')
    assert.match(await w.page.textContent('#B .pool'), /henüz boş/)
    for (const i of [0, 1, 2, 5]) await w.tile('A', i).click()
    assert.equal(await w.page.locator('#B .ch.ghost').count(), 4, 'preview on the other side')
    await w.shot('3-selected')
    const from = await w.tile('A', 5).boundingBox(), to = await w.page.locator('#B .pool').boundingBox()
    w.google.apiDelay = 120
    w.google.user = 'studio'
    await w.page.mouse.move(from.x + 40, from.y + 30)
    await w.page.mouse.down()
    await w.page.mouse.move(from.x + 200, from.y + 60, { steps: 4 })
    await w.page.mouse.move(to.x + 200, to.y + 150, { steps: 6 })
    assert.equal(await w.page.locator('#B.over').count(), 1)
    await w.shot('4-dragging')
    await w.page.mouse.up()
    await w.page.waitForSelector('.canal.run')
    await w.page.waitForSelector('.fly')
    await w.shot('5-flowing')
    await w.done()
    await w.calm()
    assert.deepEqual(w.google.has('studio'), [0, 1, 2, 5])
    assert.equal(await w.count('B'), 4)
    assert.equal(await w.page.locator('#A .ch.both').count(), 4)
    await w.shot('6-done')
    await w.do('undo')
    await w.page.waitForFunction(() => /geri alındı/.test(document.querySelector('#deck').textContent))
    assert.deepEqual(w.google.has('studio'), [])
    await w.end()
  },
  async 'move-drop-sync'() {
    const w = await world({ a: 12, b: 6, bFrom: 9 })
    await w.both()
    await w.page.click('#A [data-filter=only]')
    assert.equal(await w.count('A'), 9)
    await w.page.click('#A [data-filter=both]')
    assert.equal(await w.count('A'), 3)
    await w.page.click('#A [data-filter=all]')
    await w.page.fill('#A input', 'kanal 0000')
    assert.equal(await w.count('A'), 10)
    await w.page.fill('#A input', '')
    await w.tile('A', 0).click()
    await w.tile('A', 3).click({ modifiers: ['Shift'] })
    assert.equal(await w.page.locator('#A .ch[aria-pressed=true]').count(), 4)
    await w.page.click('[data-mode=move]')
    await w.do('transfer')
    await w.shot('7-ask-move')
    assert.equal(w.google.writes().length, 0, 'a move asks first')
    await w.do('back')
    await w.do('transfer')
    await w.do('move')
    await w.done()
    await w.calm()
    assert.deepEqual([w.google.has('mia'), w.google.has('studio')], [range(4, 12), [0, 1, 2, 3, ...range(9, 15)]])
    assert.deepEqual([await w.count('A'), await w.count('B')], [8, 10])
    await w.do('dismiss')
    await w.tile('B', 14).click()
    await w.do('askDrop')
    await w.do('drop')
    await w.done()
    assert.ok(!w.google.has('studio').includes(14))
    await w.do('dismiss')
    await w.do('askSync')
    await w.do('sync')
    await w.done()
    await w.calm()
    assert.deepEqual([w.google.has('mia'), w.google.has('studio')], [range(0, 14), range(0, 14)])
    assert.deepEqual([await w.count('A'), await w.count('B')], [14, 14])
    assert.equal((await readdir(join(w.home, 'user', 'data', 'backups'))).length, 2)
    await w.end()
  },
  async 'killed-and-restarted'() {
    const w = await world({ a: 14 })
    await w.both()
    w.google.apiDelay = 60
    await w.page.click('#A [data-side=all]')
    await w.page.click('[data-mode=move]')
    await w.do('transfer')
    await w.do('move')
    while (w.google.writes().length < 7) await new Promise(resolve => setTimeout(resolve, 10))
    w.app.process().kill('SIGKILL')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(new Set([...w.google.has('mia'), ...w.google.has('studio')]).size, 14)
    const before = w.google.writes().length
    await w.launch()
    await w.page.waitForSelector('#deck [data-do=resume]')
    await w.page.waitForSelector('#B .pool')
    await w.shot('8-restarted')
    assert.equal(w.google.writes().length, before, 'waits for the user')
    await w.do('resume')
    await w.done()
    await w.calm()
    assert.deepEqual([w.google.has('mia'), w.google.has('studio')], [[], range(0, 14)])
    assert.deepEqual([await w.count('A'), await w.count('B')], [0, 14])
    await w.do('undo')
    await w.page.waitForFunction(() => /geri alındı/.test(document.querySelector('#deck').textContent), null, { timeout: 20_000 })
    assert.deepEqual([w.google.has('mia'), w.google.has('studio')], [range(0, 14), []])
    await w.end()
  },
  async 'quit-in-the-middle'() {
    const w = await world({ a: 10 })
    await w.both()
    w.google.apiDelay = 80
    await w.page.click('#A [data-side=all]')
    await w.do('transfer')
    while (w.google.writes().length < 3) await new Promise(resolve => setTimeout(resolve, 10))
    await w.app.close()
    const saved = JSON.parse(await readFile(join(w.home, 'user', 'data', 'progress.json'), 'utf8'))
    assert.equal(saved.job.ops.filter(op => op.state === 'done').length, w.google.has('studio').length, 'the channel in flight was finished and saved')
    await w.launch()
    await w.do('stop')
    await w.done()
    const seen = [await w.page.locator('#B .setup').count(), await w.count('B')]
    // The list may still be loading right after the start; it must end up complete.
    await w.page.waitForSelector('#B .pool')
    await w.calm()
    if (process.env.TRACE) console.log('   loading panel, tiles at once:', seen.join(), 'later:', await w.count('B'))
    assert.equal(await w.count('B'), w.google.has('studio').length)
    await w.end()
  },
  async 'things-go-wrong'() {
    const w = await world({ a: 8 })
    w.google.grants = 'deny'
    w.google.user = 'mia'
    await w.page.click('#A [data-side=connect]')
    await w.page.waitForSelector('#A .err')
    await w.shot('9-refused')
    w.google.grants = 'all'
    await w.connect('A', 'mia')
    await w.page.click('#B [data-side=connect]')
    await w.page.waitForSelector('#B .err')
    assert.match(await w.page.textContent('#B .err'), /diğer tarafta zaten bağlı/)
    await w.page.click('#B [data-side=disconnect]')
    await w.do('disconnect')
    await w.page.waitForFunction(() => !document.querySelector('#B .err'))
    await w.connect('B', 'studio')
    const visit = w.google.visit.bind(w.google)
    w.google.visit = address => { w.google.user = new URL(address).searchParams.get('login_hint')?.split('@')[0] ?? w.google.user; return visit(address) }
    w.google.fail({ method: 'POST', channel: 'UC00001' }, { type: 'status', status: 404, reason: 'publisherNotFound' })
    await w.page.click('#A [data-side=all]')
    await w.do('transfer')
    await w.page.waitForSelector('.stuck')
    await w.calm()
    await w.shot('10-stuck')
    await w.do('retry')
    await w.page.waitForFunction(() => !document.querySelector('.stuck') && document.querySelector('#deck [data-do=dismiss]'))
    assert.equal(w.google.has('studio').length, 8)
    await w.do('dismiss')
    w.google.revokeAll('studio')
    await w.tile('B', 3).click()
    await w.do('askDrop')
    await w.do('drop')
    await w.page.waitForSelector('#deck [data-do=resume]')
    await w.page.waitForSelector('#B [data-side=connect]')
    await w.shot('11-expired')
    await w.page.click('#B [data-side=connect]')
    await w.page.waitForSelector('#B .pool')
    await w.do('resume')
    await w.done()
    assert.equal(w.google.has('studio').length, 7)
    await w.end()
  },
  async 'closed-window'() {
    const w = await world({ a: 3 })
    await w.both()
    const inside = await w.page.evaluate(async () => {
      const bridge = window.listsubscribe
      return {
        node: [typeof require, typeof process, typeof module].join(),
        keys: Object.keys(bridge).sort().join(),
        state: JSON.stringify((await bridge.call('state')).value),
        odd: [await bridge.call('__proto__'), await bridge.call('start', { kind: 'drop', from: 'A', ids: ['<b>'] }), await bridge.call('useFile', 'A', '/etc/hosts')].map(reply => reply.code).join(),
        opened: window.open('https://example.com') === null,
        fetched: await fetch('https://example.com').then(() => 'yes', () => 'no'),
      }
    })
    assert.deepEqual([inside.node, inside.keys, inside.opened, inside.fetched], ['undefined,undefined,undefined', 'call,onState,pathOf', true, 'no'])
    assert.equal(inside.odd, 'bad-request,bad-request,file-invalid')
    assert.doesNotMatch(inside.state + await w.page.content(), /GOCSPX|rt-|at-[0-9a-f]|client_secret|refreshToken/)
    await w.page.evaluate(() => { location.href = 'https://example.com' })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.match(w.page.url(), /^file:/)
    w.problems.length = 0 // the refusals above are reported by the browser as errors
    w.outside.length = 0
    await w.end()
  },
  async 'keyboard-english-calm'() {
    const w = await world({ a: 6, lang: 'en-US' })
    await w.both()
    await w.page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' })
    await w.tile('A', 0).focus()
    await w.page.keyboard.press('Space')
    await w.page.keyboard.press('Tab')
    await w.page.keyboard.press('Enter')
    assert.match(await w.page.textContent('#deck'), /2.*selected.*Copy 2/s)
    await w.page.keyboard.press('Escape')
    assert.equal(await w.page.locator('.ch[aria-pressed=true]').count(), 0)
    await w.tile('A', 4).click()
    await w.do('transfer')
    await w.done()
    assert.equal(await w.page.locator('.fly').count(), 0)
    assert.equal(await w.count('B'), 1)
    await w.shot('12-dark-english')
    const choose = label => w.app.evaluate(({ Menu }, name) => { for (const item of Menu.getApplicationMenu().items) item.submenu?.items.find(entry => entry.label === name)?.click() }, label)
    await choose('Türkçe')
    await w.page.waitForFunction(() => document.documentElement.lang === 'tr' && document.querySelectorAll('.pool').length === 2)
    assert.match(await w.page.textContent('#deck'), /kanal kopyalandı/)
    await w.app.close()
    await w.launch()
    assert.equal(await w.page.evaluate(() => document.documentElement.lang), 'tr', 'the choice is remembered')
    await w.end()
  },
  async 'two-thousand-channels'() {
    const w = await world({ a: 2000, b: 1500, bFrom: 1000 })
    await w.both()
    assert.deepEqual([await w.count('A'), await w.count('B')], [2000, 1500])
    const slow = await w.page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
      const time = async task => { const start = performance.now(); task(); await frame(); return Math.round(performance.now() - start) }
      const input = document.querySelector('#A input')
      return {
        all: await time(() => document.querySelector('#A [data-side=all]').click()),
        one: await time(() => document.querySelector('#A .ch').click()),
        search: await time(() => { input.value = '199'; input.dispatchEvent(new Event('input')) }),
        clear: await time(() => { input.value = ''; input.dispatchEvent(new Event('input')) }),
      }
    })
    console.log('   2000 + 1500 channels, ms:', JSON.stringify(slow))
    for (const [name, ms] of Object.entries(slow)) assert.ok(ms < 700, `${name} took ${ms} ms`)
    assert.match(await w.page.textContent('#deck'), /Bugünkü hak 1\d\d kanala yetiyor/s)
    await w.do('transfer')
    await w.page.waitForSelector('#deck [data-do=dismiss]', { timeout: 40_000 })
    await w.calm()
    await w.shot('13-waiting-for-tomorrow')
    const left = Number((await w.page.textContent('#B [data-left]')).match(/\d+/)[0])
    assert.equal(left, 0)
    await w.do('dismiss')
    assert.ok(await w.page.locator('[data-do=transfer]').isDisabled(), 'nothing can start without allowance')
    assert.match(await w.page.textContent('#deck'), /Bugünkü hak yetmiyor.*Yeni hak: (bugün|yarın) \d\d:\d\d/s)
    await w.shot('30-none-left')
    await w.end()
  },
}

scenarios['enable-button'] = async () => {
  const w = await world({ a: 5 })
  w.google.apiOn = w.google.enables = false
  w.google.user = 'mia'
  await w.page.click('#A [data-side=connect]')
  await w.page.waitForSelector('#A [data-side=cancelConnect]')
  await w.page.waitForFunction(() => /Son bir düğme/.test(document.querySelector('#A').textContent))
  await w.shot('21-enable')
  await w.page.click('#A [data-side=cancelConnect]')
  await w.page.waitForSelector('#A .err')
  await w.shot('22-enable-cancelled')
  await w.page.click('#A [data-side=enableApi]')
  await w.page.waitForFunction(() => /Son bir düğme/.test(document.querySelector('#A').textContent))
  w.google.apiOn = true // pressed on Google's page
  await w.page.waitForSelector('#A .pool')
  assert.equal(await w.count('A'), 5)
  await w.end()
}

scenarios['first-minute'] = async () => {
  const w = await world({ a: 6, intro: true })
  w.google.downloadDelay = 600
  await w.page.waitForSelector('.intro')
  await w.shot('24-intro-start')
  await new Promise(resolve => setTimeout(resolve, 11_800))
  await w.shot('25-intro-end')
  assert.equal(await w.page.evaluate(() => document.querySelector('.intro').scrollHeight > innerHeight), false, 'fits without scrolling')
  // One press from the introduction to the channels; the browser does the rest.
  await w.page.click('[data-start]')
  await w.page.waitForSelector('#A .steps')
  await w.shot('26-steps')
  await w.page.waitForSelector('#A .pool')
  assert.equal(w.google.opened.length, 2, 'one setup page, one permission page')
  await w.shot('27-second')
  await w.app.close()
  await w.launch()
  await w.page.waitForSelector('#A .pool')
  assert.equal(await w.page.locator('.intro').count(), 0, 'shown once')
  await w.page.click('#how')
  await w.page.keyboard.press('Escape')
  assert.equal(await w.page.locator('.intro').count(), 0)
  await w.end()
}

scenarios['what-it-costs'] = async () => {
  const w = await world({ a: 12, b: 3, bFrom: 20 })
  await w.both()
  const left = async slot => Number((await w.page.textContent(`#${slot} [data-left]`)).match(/\d+/)[0])
  const says = slot => w.page.textContent(`#${slot} [data-spend]`)
  const start = { A: await left('A'), B: await left('B') }
  for (const i of [0, 1, 2]) await w.tile('A', i).click()
  assert.equal(await says('A'), 'Bu işlem buradan harcamaz')
  assert.equal(await says('B'), `Bu işlem 3 harcar, ${start.B - 3} kalır`)
  assert.equal(await w.page.locator('.bill div').count(), 1)
  await w.shot('28-cost-copy')
  await w.page.click('[data-mode=move]')
  assert.equal(await says('A'), `Bu işlem 3 harcar, ${start.A - 3} kalır`)
  assert.equal(await w.page.locator('.bill div').count(), 2)
  await w.shot('29-cost-move')
  await w.page.click('#privacy')
  assert.match(await w.page.textContent('#deck'), /kayıtlı şifrelerine bakmaz/)
  assert.equal(await w.page.evaluate(() => { const deck = document.querySelector('#deck'), at = deck.getBoundingClientRect(); return at.top < 40 || at.bottom > innerHeight || deck.scrollHeight > deck.clientHeight + 1 }), false, 'fits')
  await w.shot('32-privacy')
  await w.do('back')
  await w.page.click('#A [data-side=left]')
  await w.shot('31-what-is-it')
  await w.do('back')
  await w.do('transfer')
  await w.do('move')
  await w.done()
  assert.deepEqual([await left('A'), await left('B')], [start.A - 3, start.B - 3], 'exactly what was promised')
  assert.match(await w.page.textContent('#deck'), /Geri almak 6 hak harcar/)
  await w.end()
}

scenarios['late-permission'] = async () => {
  const w = await world({ a: 6 })
  w.google.grants = 'read-only'
  await w.both()
  w.google.grants = 'ignore'
  await w.tile('A', 0).click()
  await w.do('transfer')
  await w.page.waitForFunction(() => /iznini bekliyorum/.test(document.querySelector('#deck').textContent))
  assert.doesNotMatch(await w.page.textContent('#deck'), /diğer hesabını bağla/)
  await w.shot('23-waiting-permission')
  await w.page.click('#B [data-side=cancelConnect]')
  await w.page.waitForSelector('#B .pool')
  w.google.grants = 'all'
  await w.do('transfer')
  await w.done()
  assert.deepEqual(w.google.has('studio'), [0])
  await w.end()
}

const wanted = process.argv[2] ? [process.argv[2]] : Object.keys(scenarios)
let failed = 0
// Three windows at a time keeps the computer usable.
const queue = [...wanted]
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let name = queue.shift(); name; name = queue.shift()) {
    const start = Date.now()
    try { await scenarios[name](); console.log(`ok   ${name} (${Date.now() - start} ms)`) }
    catch (error) { failed += 1; console.log(`FAIL ${name} (${Date.now() - start} ms)\n${error.stack.split('\n').slice(0, 14).join('\n')}`) }
  }
}))
process.exit(failed ? 1 : 0)
