// One test for each defect found by the independent review.
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ids, range, settled, until, world } from './harness.ts'

const refused = { type: 'status', status: 409, reason: 'SERVICE_UNAVAILABLE', message: 'The operation was aborted.' } as const

test('a 409 that is not "already subscribed" never lets a move delete the source', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, refused, 99)
  await app.start({ kind: 'move', from: 'A', ids: ids(0) })
  await settled(app)
  assert.deepEqual([google.has('mia').includes(0), app.state().job!.ops[0]!.state], [true, 'failed'])
})

test('"already subscribed" is checked before a move deletes anything', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'status', status: 400, reason: 'subscriptionDuplicate' })
  await app.start({ kind: 'move', from: 'A', ids: ids(0) })
  await settled(app)
  assert.ok(google.has('mia').includes(0))
})

for (const path of ['stop, undo', 'stop, retry, undo', 'restart, stop, undo'] as const) {
  test(`removal went through but nobody heard: ${path} brings the channel back`, async t => {
    const { google, both, crash } = await world(t)
    let app = await both()
    google.fail({ method: 'DELETE' }, { type: 'drop-after' })
    google.fail({ method: 'GET', path: 'subscriptions' }, { type: 'drop-before' }, 3)
    await app.start({ kind: 'move', from: 'A', ids: ids(0) })
    await settled(app)
    assert.equal(app.state().job!.status, 'blocked')
    if (path.startsWith('restart')) { app = await crash(); await app.load() }
    await app.engine.stop()
    if (path.includes('retry')) { await app.retry(); await settled(app) }
    await app.undo()
    await settled(app)
    assert.deepEqual([google.has('mia'), google.has('studio')], [range(0, 10), [8, 9, 10, 11]])
  })
}

test('add went through but nobody heard: stop and undo take it back', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'drop-after' })
  google.fail({ method: 'GET', path: 'subscriptions' }, { type: 'drop-before' }, 3)
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  await app.engine.stop()
  assert.equal(app.state().canUndo, true)
  await app.undo()
  await settled(app)
  assert.deepEqual(google.has('studio'), [8, 9, 10, 11])
})

test('pause stays a pause when the connection breaks at the same moment', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.apiDelay = 30
  google.fail({ method: 'POST' }, { type: 'drop-before' })
  google.fail({ method: 'GET', path: 'subscriptions' }, { type: 'drop-before' }, 3)
  await app.start({ kind: 'move', from: 'A', ids: ids(0, 1, 2) })
  await until(() => google.writes().length === 1)
  app.engine.pause()
  await settled(app)
  assert.equal(app.state().job!.status, 'paused')
  const before = google.writes().length
  app.tick()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(google.writes().length, before)
  await app.resume()
  await settled(app)
  assert.deepEqual(google.has('mia'), range(3, 10))
})

test('attempts without internet cost no allowance', async t => {
  const { google, both } = await world(t)
  const app = await both()
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  const { left } = app.state().accounts.B
  await google.stop()
  await app.start({ kind: 'copy', from: 'A', ids: ids(1) })
  await settled(app)
  for (let i = 0; i < 20; i += 1) { app.tick(); await settled(app) }
  assert.deepEqual([app.state().job!.blocked?.reason, app.state().accounts.B.left], ['offline', left])
  await (google as unknown as { start(): Promise<unknown> }).start()
})

test('Continue right after Pause works, in both directions', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.apiDelay = 25
  await app.start({ kind: 'sync' })
  await until(() => google.writes().length >= 2)
  app.engine.pause()
  await app.resume()
  assert.equal(app.state().job!.status, 'running')
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('mia'), google.has('studio')], ['done', range(0, 12), range(0, 12)])
})

test('a list still loading cannot bring back channels removed meanwhile', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'DELETE' }, { type: 'status', status: 403, reason: 'subscriptionForbidden', message: 'Too many recent' })
  await app.start({ kind: 'drop', from: 'A', ids: ids(0, 1) })
  await settled(app)
  assert.equal(app.state().job!.status, 'blocked')
  google.apiDelay = 40
  const loading = app.refresh('A')
  await until(() => app.state().accounts.A.stage === 'loading')
  app.tick()
  await app.resume()
  await Promise.all([loading, settled(app)])
  await settled(app)
  assert.deepEqual(app.state().accounts.A.channels.map(item => item.id), ids(...range(2, 10)))
})

test('a file picked too late does not replace the connected account', async t => {
  const w = await world(t)
  const app = await w.both()
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(w.root, 'late.json'), w.google.keyFile('other'))
  await app.useFile('A', join(w.root, 'late.json'))
  assert.equal(app.state().accounts.A.stage, 'ready')
  const again = w.make()
  await again.load()
  assert.equal(again.state().accounts.A.channels.length, 10)
})

test('disconnect during a load leaves nothing on disk', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  const app = w.make()
  await app.load()
  w.google.fail({ path: 'channels' }, { type: 'drop-before' })
  await w.connect(app, 'A', 'mia')
  assert.equal(app.state().accounts.A.error, 'offline')
  w.google.apiDelay = 40
  const loading = app.refresh('A')
  await until(() => app.state().accounts.A.stage === 'loading')
  await app.disconnect('A')
  await loading
  await assert.rejects(stat(join(w.root, 'data', 'account-A.bin')))
  assert.equal(app.state().accounts.A.stage, 'none')
})

test('a broken request to the sign-in address is ignored', async t => {
  const w = await world(t)
  w.google.person('mia', 3)
  const app = w.make()
  await app.load()
  w.google.grants = 'ignore'
  const waiting = w.connect(app, 'A', 'mia')
  await until(() => w.google.opened.length === 2)
  const port = Number(new URL(new URL(w.google.opened[1]!).searchParams.get('redirect_uri')!).port)
  const { request } = await import('node:http')
  const status = await new Promise(resolve => request({ host: '127.0.0.1', port, path: '//' }, res => resolve(res.statusCode)).end())
  assert.equal(status, 404)
  app.cancelConnect('A')
  await waiting
})

test('subscribed by hand before the job, answer lost: undo leaves it there', async t => {
  const { google, both, clock } = await world(t)
  const app = await both()
  const studio = google.people.get('studio')!
  studio.subs.set('UC00000', 'by-hand')
  studio.since.set('UC00000', clock.now - 3_600_000)
  google.fail({ method: 'POST' }, { type: 'drop-before' })
  await app.start({ kind: 'copy', from: 'A', ids: ids(0, 1) })
  await settled(app)
  await app.undo()
  await settled(app)
  assert.deepEqual(google.has('studio'), [0, 8, 9, 10, 11])
})

test('an account without a YouTube channel gets its own message', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'status', status: 401, reason: 'youtubeSignupRequired' })
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  assert.deepEqual(app.state().job!.blocked, { reason: 'no-channel', slot: 'B' })
})
