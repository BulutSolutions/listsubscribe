import assert from 'node:assert/strict'
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseKeyFile, enableApiUrl } from '../src/main/credentials.ts'
import { findNewKeyFile } from '../src/main/downloads.ts'
import { pacificDay, Quota } from '../src/main/quota.ts'
import { asRequest, commandHandler } from '../src/main/commands.ts'
import { until, world } from './harness.ts'

const good = { client_id: '123-abc.apps.googleusercontent.com', client_secret: 'GOCSPX-12345678', project_id: 'personal-mode-app' }
const code = (fn: () => unknown) => { try { fn() } catch (error) { return (error as { code: string }).code } return 'ok' }

test('key file: accepts Google\'s desktop file, refuses everything else without repeating its contents', () => {
  assert.equal(parseKeyFile(`\uFEFF${JSON.stringify({ installed: good })}`).projectId, 'personal-mode-app')
  assert.equal(code(() => parseKeyFile(JSON.stringify({ web: good }))), 'file-web-client')
  for (const text of ['', '{', 'null', '[]', '{}', 'x'.repeat(30_000), JSON.stringify({ installed: { ...good, client_id: 'evil.com' } }),
    JSON.stringify({ installed: { ...good, client_id: '1-a.apps.googleusercontent.com.evil.com' } }),
    JSON.stringify({ installed: { ...good, client_secret: 5 } }), JSON.stringify({ installed: { ...good, project_id: 'x&y=z' } })]) {
    assert.equal(code(() => parseKeyFile(text)), 'file-invalid', text.slice(0, 40))
  }
  try { parseKeyFile(JSON.stringify({ installed: { ...good, project_id: 1 } })) } catch (error) { assert.ok(!String(error).includes('GOCSPX')) }
  assert.match(enableApiUrl('my-app'), /^https:\/\/console\.cloud\.google\.com\/.*project=my-app$/)
})

test('downloads: takes the newest new file, ignores old, foreign, half-written and folder entries', async t => {
  const { google } = await world(t)
  const file = (name: string) => join(google.downloads, name)
  const since = Date.now() + 5000
  const at = async (name: string, text: string, plus: number) => { await writeFile(file(name), text); const time = (since + plus) / 1000; await utimes(file(name), time, time) }
  await writeFile(file('client_secret_old.json'), google.keyFile('old'))
  assert.equal(await findNewKeyFile(google.downloads, since), null)
  await at('notes.json', google.keyFile('notes'), 50)
  await at('client_secret_half.json', '{"installed":', 90)
  await mkdir(file('client_secret_dir.json'))
  assert.equal(await findNewKeyFile(google.downloads, since), null)
  await at('client_secret_1.json', google.keyFile('first'), 10)
  await at('client_secret_1 (1).json', google.keyFile('second'), 20)
  assert.match((await findNewKeyFile(google.downloads, since))!.key.clientId, /second/)
})

test('connect: file arrives, sign-in, whole list over several pages, encrypted and private storage', async t => {
  const w = await world(t)
  w.google.person('mia', 137)
  const app = w.make()
  await app.load()
  w.google.downloadDelay = 60
  await w.connect(app, 'A', 'mia')
  const { A } = app.state().accounts
  assert.deepEqual([A.stage, A.name, A.email, A.channels.length, A.error], ['ready', 'mia', 'mia@example.com', 137, null])
  assert.equal(A.left, 199)
  assert.equal(w.trash.length, 1)
  assert.deepEqual(w.google.problems, [])
  assert.match(w.google.opened[0]!, /overview\/personal\?clientType=desktop&projectName=ListSubscribe$/)
  assert.deepEqual(new URL(w.google.opened[1]!).searchParams.get('scope')!.split(' '), ['openid', 'email', 'https://www.googleapis.com/auth/youtube.readonly', 'https://www.googleapis.com/auth/youtube'], 'everything is asked once')
  const saved = join(w.root, 'data', 'account-A.bin')
  assert.ok(!(await readFile(saved, 'latin1')).includes('GOCSPX'))
  assert.equal((await stat(saved)).mode & 0o777, 0o600)
  assert.doesNotMatch(JSON.stringify(w.states), /GOCSPX|rt-|at-|client_secret/)
  const again = w.make()
  await again.load()
  assert.equal(again.state().accounts.A.channels.length, 137)
})

test('second account: Google asks which account first; the same account twice is refused', async t => {
  const w = await world(t)
  const app = await w.both()
  assert.match(w.google.opened[2]!, /AccountChooser\?continue=https%3A%2F%2Fconsole/)
  await app.disconnect('B')
  await w.connect(app, 'B', 'mia')
  assert.equal(app.state().accounts.B.error, 'same-account')
  assert.equal(app.state().accounts.B.signedIn, false)
})

test('sign-in: refused, half-permitted, other person, cancelled; then works', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  w.google.person('other', 3)
  const app = w.make()
  await app.load()
  w.google.grants = 'deny'
  await w.connect(app, 'A', 'mia')
  assert.equal(app.state().accounts.A.error, 'signin-cancelled')
  assert.equal(app.state().accounts.A.hasKey, true)
  w.google.grants = 'nothing'
  await app.connect('A')
  assert.equal(app.state().accounts.A.error, 'permission-missing')
  w.google.grants = 'ignore'
  const opened = w.google.opened.length
  const waiting = app.connect('A')
  await until(() => w.google.opened.length > opened)
  // A stray visitor without the secret state must not end the sign-in.
  const redirect = new URL(w.google.opened.at(-1)!).searchParams.get('redirect_uri')!
  assert.equal((await fetch(`${redirect}?code=stolen&state=wrong`)).status, 404)
  assert.equal(app.state().accounts.A.stage, 'signing-in')
  app.cancelConnect('A')
  await waiting
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error], ['none', null])
  await assert.rejects(fetch(redirect), 'the local address is closed again')
  w.google.grants = 'all'
  await app.connect('A')
  assert.equal(app.state().accounts.A.stage, 'ready')
  w.google.revokeAll('mia')
  await app.refresh('A')
  assert.equal(app.state().accounts.A.error, 'signin-expired')
  await w.connect(app, 'A', 'other')
  assert.equal(app.state().accounts.A.error, 'wrong-google-account')
  await w.connect(app, 'A', 'mia')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.channels.length], ['ready', 3])
})

test('second account right after the first: the first key file is not taken again', async t => {
  const w = await world(t)
  const app = w.make()
  await app.load()
  w.google.downloadDelay = 60
  await w.connect(app, 'A', 'mia')
  await w.connect(app, 'B', 'studio')
  const ids = w.google.opened.filter(address => !address.includes('google.com/')).map(address => new URL(address).searchParams.get('client_id')!.split('.')[0])
  assert.deepEqual(ids, ['1234567890-mia', '1234567890-studio'])
  assert.equal(app.state().shared, false)
})

test('waiting for the file can be cancelled and started again; wrong file kinds explain themselves', async t => {
  const w = await world(t)
  w.google.person('mia', 2)
  const downloads = w.google.downloads
  const app = w.make()
  await app.load()
  w.google.downloads = ''
  const first = app.connect('A')
  await until(() => app.state().accounts.A.stage === 'waiting-file')
  app.cancelConnect('A')
  await first
  assert.equal(app.state().accounts.A.stage, 'none')
  await writeFile(join(w.root, 'web.json'), JSON.stringify({ web: good }))
  await app.useFile('A', join(w.root, 'web.json'))
  assert.equal(app.state().accounts.A.error, 'file-web-client')
  await app.useFile('A', join(w.root, 'missing.json'))
  assert.equal(app.state().accounts.A.error, 'file-invalid')
  // Picking by hand replaces the wait that is still running.
  const second = app.connect('A')
  await until(() => app.state().accounts.A.stage === 'waiting-file')
  await writeFile(join(w.root, 'mine.json'), w.google.keyFile())
  await app.useFile('A', join(w.root, 'mine.json'))
  await second
  assert.equal(app.state().accounts.A.stage, 'ready')
  w.google.downloads = downloads
})

test('no keychain: nothing is stored in the clear', async t => {
  const w = await world(t)
  w.google.person('mia', 2)
  w.crypt.on = false
  const app = w.make()
  await app.load()
  await w.connect(app, 'A', 'mia')
  assert.equal(app.state().accounts.A.error, 'storage')
  await assert.rejects(stat(join(w.root, 'data', 'account-A.bin')))
})

test('list problems: API off, offline and quota never look like an empty account', async t => {
  const w = await world(t)
  w.google.person('mia', 5)
  const app = w.make()
  await app.load()
  w.google.fail({ path: 'channels' }, { type: 'status', status: 403, reason: 'accessNotConfigured' }, 120)
  await w.connect(app, 'A', 'mia')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, app.state().accounts.A.signedIn], ['none', 'api-disabled', true])
  await app.openEnableApi('A')
  assert.match(w.google.opened.at(-1)!, /enableapi\?apiid=youtube\.googleapis\.com&project=personal-mode-app-mia&authuser=mia%40example\.com$/)
  await app.refresh('A')
  assert.equal(app.state().accounts.A.channels.length, 5)
  w.google.fail({ path: 'subscriptions' }, { type: 'drop-before' })
  await app.refresh('A')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, app.state().accounts.A.channels.length], ['ready', 'offline', 5])
  w.google.fail({ path: 'subscriptions' }, { type: 'status', status: 403, reason: 'quotaExceeded' })
  await app.refresh('A')
  assert.deepEqual([app.state().accounts.A.error, app.state().accounts.A.left], ['youtube-limit', 0])
})

test('disconnect: withdraws at Google and removes the saved key', async t => {
  const w = await world(t)
  const app = await w.both()
  await app.disconnect('A')
  assert.equal(w.google.revoked.length, 1)
  await assert.rejects(stat(join(w.root, 'data', 'account-A.bin')))
  assert.deepEqual([app.state().accounts.A.hasKey, app.state().accounts.B.stage], [false, 'ready'])
})

test('damaged files: unreadable progress and account files do not stop the app', async t => {
  const w = await world(t)
  await mkdir(join(w.root, 'data'))
  await writeFile(join(w.root, 'data', 'progress.json'), '{"version":1,"job":{')
  await writeFile(join(w.root, 'data', 'account-A.bin'), 'garbage')
  const app = w.make()
  await app.load()
  assert.deepEqual([app.state().job, app.state().accounts.A.error, app.state().accounts.B.error], [null, 'storage', null])
})

test('allowance follows midnight in California, in winter and summer', () => {
  assert.equal(pacificDay(Date.UTC(2026, 11, 26, 7, 59)), '2026-12-25')
  assert.equal(pacificDay(Date.UTC(2026, 11, 26, 8, 0)), '2026-12-26')
  assert.equal(pacificDay(Date.UTC(2026, 6, 2, 6, 59)), '2026-07-01')
  assert.equal(pacificDay(Date.UTC(2026, 6, 2, 7, 0)), '2026-07-02')
  let now = Date.UTC(2026, 11, 26, 7)
  const quota = new Quota({}, () => now)
  quota.spend('x', 9_951)
  assert.deepEqual([quota.left('x'), quota.left('y')], [0, 200])
  now += 3_600_000
  assert.equal(quota.left('x'), 200)
})

test('the window can only ask for known things in the right shape', async t => {
  const w = await world(t)
  const app = await w.both()
  const run = commandHandler(app, { pickFile: async () => null, showFolder: async () => undefined })
  for (const [name, ...args] of [['constructor'], ['toString'], [5], ['connect', 'C'], ['connect'], ['start', null], ['start', { kind: 'drop', from: 'A', ids: [] }],
    ['start', { kind: 'copy', from: 'A', ids: ['../x'] }], ['start', { kind: 'add', from: 'A', ids: ['UC1'] }]] as [unknown, ...unknown[]][]) {
    assert.deepEqual(await run(name, args), { ok: false, code: 'bad-request' }, String(name))
  }
  assert.deepEqual(await run('useFile', ['A', '/etc/passwd']), { ok: false, code: 'file-invalid' })
  assert.deepEqual(asRequest({ kind: 'copy', from: 'A', ids: ['a', 'a'] }), { kind: 'copy', from: 'A', ids: ['a'] })
  assert.equal(((await run('state', [])) as { value: { accounts: object } }).value.accounts !== undefined, true)
})

test('YouTube access left off by the setup: the page opens by itself and the list follows', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  w.google.apiOn = false
  const app = w.make()
  await app.load()
  await w.connect(app, 'A', 'mia')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, app.state().accounts.A.channels.length], ['ready', null, 3])
  const pages = w.google.opened.filter(url => url.includes('enableapi'))
  assert.equal(pages.length, 1)
  assert.equal(new URL(pages[0]!).searchParams.get('authuser'), 'mia@example.com')
  assert.ok(w.states.some(state => state.accounts.A.stage === 'enabling'))
})

test('never pressed: it stops in the end, and the button starts waiting again', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  w.google.apiOn = w.google.enables = false
  const app = w.make()
  await app.load()
  await w.connect(app, 'A', 'mia')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, w.waits.length], ['none', 'api-disabled', 119])
  w.google.enables = true
  await app.openEnableApi('A')
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.channels.length], ['ready', 3])
})

test('cancel and disconnect while waiting for the button', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  w.google.apiOn = w.google.enables = false
  w.google.apiDelay = 15
  const app = w.make()
  await app.load()
  const connecting = w.connect(app, 'A', 'mia')
  await until(() => app.state().accounts.A.stage === 'enabling')
  app.cancelConnect('A')
  await connecting
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, app.state().accounts.A.hasKey], ['none', 'api-disabled', true])
  const again = app.openEnableApi('A')
  await until(() => app.state().accounts.A.stage === 'enabling')
  await app.disconnect('A')
  await again
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.error, app.state().accounts.A.hasKey], ['none', null, false])
})

test('while macOS asks about the keychain, a saved account is not shown as missing and cannot be replaced', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  const first = w.make()
  await first.load()
  await w.connect(first, 'A', 'mia')
  const { decrypt } = w.crypt
  let allow = () => {}
  const asked = new Promise<void>(resolve => { allow = resolve })
  w.crypt.decrypt = async data => { await asked; return decrypt(data) }
  const app = w.make()
  const loading = app.load()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(app.state().accounts.A.stage, 'opening')
  await assert.rejects(app.connect('A'), { code: 'busy' })
  allow()
  await loading
  assert.deepEqual([app.state().accounts.A.stage, app.state().accounts.A.channels.length, app.state().accounts.B.stage], ['ready', 3, 'none'])
})
