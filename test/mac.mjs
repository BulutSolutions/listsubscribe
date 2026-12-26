// Drives the real Mac app (test copy) against the fake Google. Build first: node scripts/mac-app.mjs --testing. One scenario: node test/mac.mjs <name>
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { FakeGoogle } from './fake-google.ts'

const program = new URL('../out/test/ListSubscribe.app/Contents/MacOS/ListSubscribe', import.meta.url).pathname
const shots = process.env.SHOTS
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

async function world({ a = 24, b = 0, bFrom = 0, lang = 'en' } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ls-mac-'))
  const google = await new FakeGoogle().start()
  google.downloads = join(home, 'downloads')
  await mkdir(google.downloads)
  google.person('mia', a)
  google.person('studio', b, bFrom)
  let child, waiting = new Map(), last = 0, log = ''
  const ask = request => new Promise((resolve, reject) => {
    const id = (last += 1)
    waiting.set(id, { resolve, reject })
    child.stdin.write(`${JSON.stringify({ id, ...request })}\n`)
  })
  const js = async body => ask({ js: body })
  const until = async (test, what = test, ms = 9000) => {
    const end = Date.now() + ms
    // A question asked while the page is being replaced never gets an answer, so it is asked again.
    while (!(await Promise.race([js(`return !!(${test})`), pause(1500)]))) {
      if (Date.now() > end) { const deck = await js(`return document.body.innerText`); throw new Error(`waited for ${what}\n${deck}\n${log}`) }
      await pause(30)
    }
  }
  const w = {
    google, home, js, until, get log() { return log }, get child() { return child },
    async launch(look = true) {
      child = spawn(program, [], { env: { ...process.env, LISTSUBSCRIBE_HOME: join(home, 'data'), LISTSUBSCRIBE_FAKE_GOOGLE: google.url, LISTSUBSCRIBE_DOWNLOADS: google.downloads, LISTSUBSCRIBE_LANGUAGE: lang } })
      child.stderr.on('data', data => { log += data })
      createInterface({ input: child.stdout }).on('line', line => {
        const { id, value, error } = JSON.parse(line), item = waiting.get(id)
        waiting.delete(id)
        error ? item?.reject(new Error(error)) : item?.resolve(value)
      })
      child.exited = new Promise(resolve => child.on('exit', code => { for (const item of waiting.values()) item.reject(new Error('app ended')); waiting = new Map(); resolve(code) }))
      await until(`document.querySelector('.setup:not(:has(.wait)), .pool')`, 'the window')
      await pause(50)
      if (look) await js(`document.querySelector('[data-look]')?.click()`)
    },
    quit: async () => { await ask({ quit: true }).catch(() => undefined); return child.exited },
    click: selector => js(`const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('no ' + ${JSON.stringify(selector)}); if (e.disabled) throw new Error('disabled'); e.click()`),
    menu: name => ask({ menu: name }),
    do: name => w.click(`#deck [data-do=${name}]`),
    tile: (slot, i) => `#${slot} .ch:not(.ghost)[data-id="UC${String(i).padStart(5, '0')}"]`,
    count: slot => js(`return document.querySelectorAll('#${slot} .ch:not(.ghost)').length`),
    text: selector => js(`return document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`),
    async connect(slot, who) { google.user = who; await w.click(`#${slot} [data-side=connect]`); await until(`document.querySelector('#${slot} .pool')`, `${who} connected`) },
    async both() { await w.connect('A', 'mia'); await w.connect('B', 'studio') },
    done: () => until(`document.querySelector('#deck [data-do=dismiss]') && !document.querySelector('.fly, .ch.land')`, 'the job to finish', 25_000),
    async shot(name) { if (shots) await pause(500); if (shots) await ask({ shot: join(shots, `${name}.png`) }) },
    async end() {
      await w.quit()
      await google.stop()
      await rm(home, { recursive: true, force: true })
      assert.deepEqual(google.problems, [], 'errors at the fake Google')
      assert.ok(!/TypeError|ReferenceError|SyntaxError|unexpected/.test(log), log)
    },
  }
  await w.launch()
  return w
}

const scenarios = {
  async 'speaks-the-language'() {
    const languages = JSON.parse(await readFile('src/text/languages.json', 'utf8')), words = async code => JSON.parse(await readFile(`src/text/${code}.json`, 'utf8'))
    const w = await world({ lang: 'ar', a: 5 }), arabic = await words('ar')
    assert.equal(await w.text('#A .setup h2'), arabic.first)
    assert.ok((await w.menu('')).includes(arabic.mac.quit), 'the menu too')
    await w.both()
    assert.ok(w.google.browserShows.includes(arabic.page.given), 'and the page in the browser')
    const [left, right] = await w.js(`return ['#A', '#B'].map(id => document.querySelector(id).getBoundingClientRect().left)`)
    assert.ok(left < right, 'the left account stays on the left')
    await w.shot('ar')
    for (const [code, name] of languages) {
      if (code === 'ar') continue
      const own = await words(code)
      await w.menu(name)
      await w.until(`document.documentElement.lang === '${code}' && document.querySelectorAll('.pool').length === 2`, name)
      assert.equal(await w.js(`return document.querySelector('#deck p').textContent`), own.hint, code)
      assert.ok((await w.menu('')).includes(own.mac.edit), code)
    }
    await w.end()
  },
  async 'connect-copy-undo'() {
    const w = await world()
    w.google.downloadDelay = 500
    await w.shot('1-start')
    w.google.user = 'mia'
    await w.click('#A [data-side=connect]')
    await w.until(`document.querySelector('#A .key')`)
    await w.shot('2-steps')
    await w.until(`document.querySelector('#A .pool')`)
    await w.connect('B', 'studio')
    assert.equal(await w.count('A'), 24)
    for (const i of [0, 1, 2, 5]) await w.click(w.tile('A', i))
    assert.equal(await w.js(`return document.querySelectorAll('#B .ch.ghost').length`), 4)
    await w.shot('3-selected')
    w.google.apiDelay = 150
    await w.do('transfer')
    await w.until(`document.querySelector('.fly')`)
    await w.shot('4-flowing')
    await w.done()
    assert.deepEqual(w.google.has('studio'), [0, 1, 2, 5])
    await w.shot('5-done')
    await w.do('undo')
    await w.until(`/undone/.test(document.querySelector('#deck').textContent)`)
    assert.deepEqual(w.google.has('studio'), [])
    await w.end()
  },
  async 'drag-move-drop-sync'() {
    const w = await world({ a: 12, b: 6, bFrom: 9 })
    await w.both()
    // Dragged by hand, to the other side.
    await w.js(`const from = document.querySelector('${w.tile('A', 0).replaceAll("'", "\\'")}'), a = from.getBoundingClientRect(), b = document.querySelector('#B .pool').getBoundingClientRect()
      const send = (type, x, y, on) => on.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }))
      send('pointerdown', a.x + 20, a.y + 20, from); send('pointermove', a.x + 90, a.y + 40, document); send('pointermove', b.x + 100, b.y + 100, document); send('pointerup', b.x + 100, b.y + 100, document)`)
    await w.done()
    assert.ok(w.google.has('studio').includes(0))
    await w.click(w.tile('A', 1)); await w.click(w.tile('A', 2))
    await w.until(`document.querySelector('[data-mode=move]')`)
    await w.click('[data-mode=move]')
    await w.do('transfer')
    await w.do('move')
    await w.done()
    assert.ok([1, 2].every(i => w.google.has('studio').includes(i) && !w.google.has('mia').includes(i)))
    const folder = join(w.home, 'data', 'mac', 'backups')
    assert.ok((await readdir(folder)).length >= 1, 'a backup before anything is removed')
    await w.end()
  },
  async 'quit-and-kill'() {
    const w = await world({ a: 30 })
    await w.both()
    w.google.apiDelay = 80
    await w.click('#A [data-side=all], #A .all')
    await w.do('transfer')
    while (w.google.has('studio').length < 3) await pause(20)
    assert.equal(await w.quit(), 0)
    const first = w.google.has('studio').length
    assert.ok(first >= 2 && first < 30, `${first} after quitting`)
    await w.launch()
    await w.until(`document.querySelector('#deck [data-do=resume]')`)
    assert.equal(w.google.has('studio').length, first, 'nothing continues by itself')
    await w.do('resume')
    while (w.google.has('studio').length < first + 3) await pause(20)
    w.child.kill('SIGKILL')
    await w.child.exited
    await w.launch()
    await w.until(`document.querySelector('#deck [data-do=resume]')`)
    await w.do('resume')
    await w.done()
    assert.deepEqual(w.google.has('studio'), range(0, 30))
    await w.end()
  },
  async 'secrets-stay-inside'() {
    const w = await world({ a: 5 })
    await w.both()
    const seen = await w.js(`return JSON.stringify(await window.listsubscribe.call('state')) + document.documentElement.outerHTML + JSON.stringify({ ...localStorage })`)
    const folder = join(w.home, 'data', 'mac')
    let disk = ''
    for (const name of await readdir(folder)) {
      const path = join(folder, name), info = await stat(path)
      if (info.isDirectory()) continue
      assert.equal(info.mode & 0o077, 0, `${name} is private`)
      disk += await readFile(path, 'latin1')
    }
    for (const word of ['rt-', 'GOCSPX', 'client_secret', 'refreshToken']) {
      assert.ok(!seen.includes(word), `${word} in the window`)
      assert.ok(!disk.includes(word), `${word} on disk`)
    }
    assert.equal(await w.js(`return await fetch('https://example.com').then(() => 'open', () => 'closed')`), 'closed')
    assert.equal(await w.js(`return window.open('https://example.com') === null ? 'closed' : 'open'`), 'closed')
    assert.equal(await w.js(`return (await window.listsubscribe.call('constructor')).ok`), false)
    // A second copy must not run on the same data.
    const second = spawn(program, [], { env: { ...process.env, LISTSUBSCRIBE_HOME: join(w.home, 'data') }, stdio: 'ignore' })
    const code = await Promise.race([new Promise(resolve => second.on('exit', resolve)), pause(8000).then(() => 'still running')])
    second.kill()
    assert.equal(code, 0)
    // Damaged file: that side starts again, the other one is untouched.
    await w.quit()
    await writeFile(join(folder, 'account-A.bin'), 'LS1broken')
    await w.launch()
    await w.until(`document.querySelector('#B .pool') && document.querySelector('#A [data-side=connect]')`)
    await w.end()
  },
  async 'offline-and-back'() {
    const w = await world({ a: 6 })
    await w.both()
    const { url } = w.google
    await w.click(w.tile('A', 0)); await w.click(w.tile('A', 1))
    w.google.apiDelay = 5000 // longer than the app waits: maybe done, maybe not
    await w.do('transfer')
    await pause(2200)
    w.google.apiDelay = 0
    await w.until(`document.querySelector('#deck [data-do=dismiss], #deck [data-do=resume]')`, 'an answer', 25_000)
    if (await w.js(`return !!document.querySelector('#deck [data-do=resume]')`)) await w.do('resume')
    await w.done()
    assert.deepEqual(w.google.has('studio'), [0, 1])
    assert.ok(url.startsWith('http://127.0.0.1'))
    await w.end()
  },
  async 'two-thousand-channels'() {
    const w = await world({ a: 2000, b: 1500, bFrom: 1000 })
    await w.both()
    const took = await w.js(`const t = performance.now(); document.querySelector('#A .all').click(); document.body.offsetHeight; const a = performance.now() - t; const u = performance.now(); document.querySelector('#A .all').click(); document.body.offsetHeight; return Math.round(Math.max(a, performance.now() - u))`)
    console.log(`   slowest click with 3500 channels: ${took} ms`)
    assert.ok(took < 400)
    await w.end()
  },
}

const names = process.argv.slice(2)
let failed = 0
await Promise.all(Object.entries(scenarios).filter(([name]) => !names.length || names.includes(name)).map(async ([name, run]) => {
  const began = Date.now()
  try { await run(); console.log(`ok   ${name} (${Date.now() - began} ms)`) }
  catch (error) { failed += 1; console.log(`FAIL ${name}\n${error.stack.slice(0, 1500)}`) }
}))
process.exit(failed ? 1 : 0)
