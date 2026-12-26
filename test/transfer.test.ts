import assert from 'node:assert/strict'
import { chmod, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { costOf, fit } from '../src/cost.ts'
import { nextReset, Quota } from '../src/main/quota.ts'
import { ids, range, settled, until, world } from './harness.ts'

test('copy: only missing channels, no second visit to Google, list and allowance follow', async t => {
  const { google, both } = await world(t)
  const app = await both()
  const signIns = google.opened.length
  await app.start({ kind: 'copy', from: 'A', ids: ids(0, 1, 8, 999) })
  await settled(app)
  assert.equal(google.opened.length, signIns)
  assert.deepEqual(google.has('studio'), [0, 1, 8, 9, 10, 11])
  assert.equal(google.has('mia').length, 10)
  assert.equal(google.writes().length, 2)
  const state = app.state()
  assert.deepEqual([state.job!.status, state.accounts.B.channels.length, state.canUndo], ['done', 6, true])
  assert.equal(state.accounts.B.left, 197)
  await app.start({ kind: 'copy', from: 'A', ids: ids(2) })
  await settled(app)
  assert.equal(google.opened.length, signIns)
})

test('move: adds first, removes after; a full backup exists; undo brings everything back', async t => {
  const { google, both, root } = await world(t)
  const app = await both()
  await app.start({ kind: 'move', from: 'A', ids: ids(0, 1, 2) })
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(3, 10), [0, 1, 2, 8, 9, 10, 11]])
  assert.deepEqual(google.writes().map(call => call.method), ['POST', 'DELETE', 'POST', 'DELETE', 'POST', 'DELETE'])
  const [file] = await readdir(join(root, 'data', 'backups'))
  assert.equal((JSON.parse(await readFile(join(root, 'data', 'backups', file!), 'utf8')) as { channels: unknown[] }).channels.length, 10)
  await app.undo()
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(0, 10), [8, 9, 10, 11]])
  assert.equal(app.state().canUndo, false)
})

test('drop and undo', async t => {
  const { google, both } = await world(t)
  const app = await both()
  await app.start({ kind: 'drop', from: 'B', ids: ids(10, 11) })
  await settled(app)
  assert.deepEqual(google.has('studio'), [8, 9])
  await app.undo()
  await settled(app)
  assert.deepEqual(google.has('studio'), [8, 9, 10, 11])
})

test('sync: both ways, nothing removed', async t => {
  const { google, both } = await world(t)
  const app = await both()
  await app.start({ kind: 'sync' })
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(0, 12), range(0, 12)])
  assert.equal(google.writes().filter(call => call.method === 'DELETE').length, 0)
  await app.undo()
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(0, 10), [8, 9, 10, 11]])
})

for (const fault of ['drop-before', 'drop-after', 'hang-after'] as const) {
  test(`answer lost (${fault}): checks with YouTube, ends exactly right`, async t => {
    const { google, both } = await world(t)
    const app = await both()
    google.fail({ method: 'POST', channel: 'UC00001' }, { type: fault })
    google.fail({ method: 'DELETE', channel: 'UC00002' }, { type: fault })
    await app.start({ kind: 'move', from: 'A', ids: ids(0, 1, 2) })
    await settled(app)
    assert.equal(app.state().job!.status, 'done')
    assert.deepEqual([google.has('mia'), google.has('studio')], [range(3, 10), [0, 1, 2, 8, 9, 10, 11]])
    // A change that went through is not sent again.
    assert.equal(google.writes().length, fault === 'drop-before' ? 8 : 6)
    await app.undo()
    await settled(app)
    assert.deepEqual([google.has('mia'), google.has('studio')], [range(0, 10), [8, 9, 10, 11]])
  })
}

test('killed in the middle of a change: next start checks, then finishes once', async t => {
  const { google, both, crash } = await world(t)
  const app = await both()
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  google.fail({ method: 'POST', channel: 'UC00001' }, { type: 'hang-after' })
  await app.start({ kind: 'move', from: 'A', ids: ids(1, 2) })
  await until(() => google.has('studio').includes(1))
  const later = await crash()
  app.engine.pause()
  await settled(app)
  // Put the world back to the moment of the crash: channel 1 was added, its removal never happened.
  const mia = google.people.get('mia')!, studio = google.people.get('studio')!
  mia.subs.set('UC00001', 's-mia-1'); mia.subs.set('UC00002', 's-mia-2'); studio.subs.delete('UC00002')
  google.calls.length = 0
  await later.load()
  assert.equal(later.state().job!.status, 'paused', 'nothing continues without the user')
  assert.equal(google.writes().length, 0)
  await later.resume()
  await settled(later)
  assert.deepEqual([google.has('mia'), google.has('studio')], [[0, ...range(3, 10)], [0, 1, 2, 8, 9, 10, 11]])
  assert.equal(google.writes().filter(call => call.method === 'POST' && call.channel === 'UC00001').length, 0)
})

test('never more than today covers: a certain end, the rest is for after midnight', async t => {
  const { google, both, clock } = await world(t)
  const app = await both(210, 0)
  const all = ids(...range(0, 210))
  const { left } = app.state().accounts.B
  await app.start({ kind: 'copy', from: 'A', ids: all })
  assert.equal(app.state().job!.ops.length, left)
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio').length, app.state().accounts.B.left], ['done', left, 0])
  assert.equal(app.state().canUndo, false)
  await assert.rejects(app.start({ kind: 'copy', from: 'A', ids: all }), { code: 'no-allowance' })
  clock.now = app.state().resetsAt - 1
  await assert.rejects(app.start({ kind: 'copy', from: 'A', ids: all }), { code: 'no-allowance' })
  clock.now += 1
  await app.start({ kind: 'copy', from: 'A', ids: all })
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio').length], ['done', 210])
})

test('the app and the window use the same sum', () => {
  const op = (kind: 'copy' | 'move' | 'drop', from: 'A' | 'B', i: number) => ({ kind, from, to: kind === 'drop' ? null : from === 'A' ? 'B' as const : 'A' as const, i })
  assert.deepEqual([costOf([op('copy', 'A', 0)]), costOf([op('move', 'A', 0)]), costOf([op('drop', 'A', 0)])], [{ A: 0, B: 1 }, { A: 1, B: 1 }, { A: 1, B: 0 }])
  const sync = [op('copy', 'A', 0), op('copy', 'A', 1), op('copy', 'A', 2), op('copy', 'B', 3), op('copy', 'B', 4)]
  assert.deepEqual(fit(sync, { A: 9, B: 2 }, false).map(item => item.i), [0, 1, 3, 4])
  assert.deepEqual(fit(sync, { A: 4, B: 4 }, true).map(item => item.i), [0, 1, 2, 3], 'one project, one allowance')
  assert.deepEqual(fit([op('move', 'A', 0), op('move', 'A', 1)], { A: 1, B: 9 }, false).length, 1)
})

test('allowance starts again at midnight in California, summer time included', () => {
  for (const [now, next] of [['2026-12-26T00:40:00Z', '2026-12-26T08:00:00Z'], ['2026-07-01T07:00:00Z', '2026-07-02T07:00:00Z'], ['2026-03-08T09:00:00Z', '2026-03-09T07:00:00Z'], ['2026-11-01T07:30:00Z', '2026-11-02T08:00:00Z']]) {
    assert.equal(new Date(nextReset(Date.parse(now!))).toISOString().replace('.000', ''), next)
  }
})

test('used today is kept when the count moves from the account to its Google project', () => {
  const quota = new Quota({ 'sub-1': { day: '2026-12-25', units: 500 } }, () => Date.UTC(2026, 11, 25, 18))
  quota.adopt('sub-1', 'project-1')
  quota.adopt('sub-1', 'project-1')
  assert.deepEqual([quota.left('project-1'), Object.keys(quota.snapshot())], [190, ['project-1']])
})

test('Google says the allowance is gone earlier than we thought; the other direction goes on', async t => {
  const { google, both, clock } = await world(t)
  const app = await both()
  google.fail({ method: 'POST', who: 'studio' }, { type: 'status', status: 403, reason: 'quotaExceeded' }, 99)
  await app.start({ kind: 'sync' })
  await settled(app)
  const state = app.state()
  assert.deepEqual([state.job!.status, state.accounts.B.left], ['waiting', 0])
  assert.equal(google.has('mia').length, 12)
  assert.equal(google.writes().filter(call => call.who === 'studio').length, 1)
  // It continues by itself when the new day starts.
  google['rules'].length = 0
  clock.now = state.resetsAt
  app.tick()
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio')], ['done', range(0, 12)])
})

test('a move never starts when the source has no allowance to finish it', async t => {
  const { google, both } = await world(t)
  const app = await both()
  app.engine['deps'].account('A')!.exhaust()
  await assert.rejects(app.start({ kind: 'move', from: 'A', ids: ids(0) }), { code: 'no-allowance' })
  assert.deepEqual([app.state().job, google.writes().length], [null, 0])
})

test('too fast: waits longer each time, then goes on', async t => {
  const { google, both, waits } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'status', status: 403, reason: 'rateLimitExceeded' }, 3)
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  assert.deepEqual(waits, [1000, 2000, 4000])
  assert.ok(google.has('studio').includes(0))
})

test('one refused channel does not stop the others and can be tried again', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST', channel: 'UC00001' }, { type: 'status', status: 404, reason: 'publisherNotFound' })
  await app.start({ kind: 'move', from: 'A', ids: ids(0, 1, 2) })
  await settled(app)
  const failed = app.state().job!.ops.filter(op => op.state === 'failed')
  assert.deepEqual(failed.map(op => [op.channel.id, op.error]), [['UC00001', 'channel-gone']])
  assert.ok(google.has('mia').includes(1), 'not removed when it could not be added')
  app.engine.retry()
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(3, 10), [0, 1, 2, 8, 9, 10, 11]])
})

test('move whose removal is refused: retry only removes; undo only takes back the copy', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'DELETE' }, { type: 'status', status: 400, reason: 'invalidValue' })
  await app.start({ kind: 'move', from: 'A', ids: ids(0) })
  await settled(app)
  assert.deepEqual([google.has('mia').includes(0), google.has('studio').includes(0)], [true, true])
  google.calls.length = 0
  app.engine.retry()
  await settled(app)
  assert.deepEqual(google.writes().map(call => call.method), ['DELETE'])
  google.fail({ method: 'DELETE' }, { type: 'status', status: 400, reason: 'invalidValue' })
  await app.start({ kind: 'move', from: 'A', ids: ids(1) })
  await settled(app)
  await app.undo()
  await settled(app)
  assert.deepEqual([google.has('mia').includes(1), google.has('studio').includes(1)], [true, false])
})

test('many refusals in a row or YouTube\'s own limit stop the job instead of burning allowance', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'status', status: 400, reason: 'odd' }, 99)
  await app.start({ kind: 'copy', from: 'A', ids: ids(...range(0, 8)) })
  await settled(app)
  assert.deepEqual([app.state().job!.status, app.state().job!.blocked?.reason, google.writes().length], ['blocked', 'youtube-limit', 5])
  await app.engine.stop()
  await app.engine.dismiss()
  google.calls.length = 0
  const next = await world(t)
  const other = await next.both()
  next.google.fail({ method: 'POST' }, { type: 'status', status: 403, reason: 'subscriptionForbidden', message: 'Too many recent subscriptions.' }, 99)
  await other.start({ kind: 'copy', from: 'A', ids: ids(0, 1, 2) })
  await settled(other)
  assert.deepEqual([other.state().job!.blocked?.reason, next.google.writes().length], ['youtube-limit', 1])
})

test('changes made elsewhere meanwhile: already there, already gone, and a renewed subscription', async t => {
  const { google, both } = await world(t)
  const app = await both()
  const mia = google.people.get('mia')!, studio = google.people.get('studio')!
  studio.subs.set('UC00000', 'by-hand')
  mia.subs.delete('UC00001')
  mia.subs.set('UC00002', 'renewed-id')
  await app.start({ kind: 'move', from: 'A', ids: ids(0, 1, 2) })
  await settled(app)
  assert.deepEqual([google.has('mia'), google.has('studio')], [range(3, 10), [0, 1, 2, 8, 9, 10, 11]])
  await app.undo()
  await settled(app)
  // 0 was already at the target and stays; 1 was already gone from the source and stays gone.
  assert.deepEqual([google.has('mia'), google.has('studio')], [[0, 2, ...range(3, 10)], [0, 8, 9, 10, 11]])
})

test('token expires in the middle: renewed silently; permission withdrawn: stops and continues after sign-in', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.apiDelay = 8
  await app.start({ kind: 'copy', from: 'A', ids: ids(0, 1, 2, 3) })
  await until(() => google.writes().length === 2)
  google.expireAccess()
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio').length], ['done', 8])
  await app.start({ kind: 'copy', from: 'A', ids: ids(4, 5, 6) })
  await until(() => google.has('studio').includes(4))
  google.revokeAll('studio')
  await settled(app)
  assert.deepEqual([app.state().job!.blocked, google.has('studio').includes(6)], [{ reason: 'signin', slot: 'B' }, false])
  await app.connect('B')
  await app.resume()
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio').includes(6)], ['done', true])
})

test('internet gone: stops, continues by itself when back', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST', channel: 'UC00001' }, { type: 'drop-after' })
  google.fail({ method: 'GET', path: 'subscriptions' }, { type: 'drop-before' }, 3)
  await app.start({ kind: 'copy', from: 'A', ids: ids(0, 1, 2) })
  await settled(app)
  assert.deepEqual(app.state().job!.blocked, { reason: 'offline', slot: 'B' })
  app.tick()
  await settled(app)
  assert.deepEqual([app.state().job!.status, google.has('studio')], ['done', [0, 1, 2, 8, 9, 10, 11]])
  assert.equal(google.writes().length, 3)
})

test('permission refused: nothing starts, nothing changes', async t => {
  const { google, both } = await world(t)
  google.grants = 'read-only' // the box for changes was left empty: looking still works
  const app = await both()
  assert.equal(app.state().accounts.B.stage, 'ready')
  await assert.rejects(app.start({ kind: 'copy', from: 'A', ids: ids(0) }), { code: 'permission-missing' })
  google.grants = 'ignore'
  const asked = assert.rejects(app.start({ kind: 'copy', from: 'A', ids: ids(0) }), { code: 'signin-cancelled' })
  await until(() => app.state().accounts.B.stage === 'signing-in')
  await assert.rejects(app.start({ kind: 'sync' }), { code: 'busy' })
  app.cancelConnect('B')
  await asked
  assert.deepEqual([google.writes().length, app.state().job, app.state().accounts.B.stage], [0, null, 'ready'])
})

test('the box for changes was left empty at first: the first copy asks, then starts by itself', async t => {
  const { google, both } = await world(t)
  google.grants = 'read-only'
  const app = await both()
  const signIns = google.opened.length
  google.grants = 'all'
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  await app.start({ kind: 'copy', from: 'A', ids: ids(1) })
  await settled(app)
  assert.deepEqual([google.opened.length, google.has('studio')], [signIns + 1, [0, 1, 8, 9, 10, 11]])
})

test('pause, resume, stop', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.apiDelay = 8
  await app.start({ kind: 'copy', from: 'A', ids: ids(...range(0, 8)) })
  await until(() => google.writes().length === 2)
  app.engine.pause()
  await settled(app)
  const at = google.writes().length
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(google.writes().length, at)
  assert.equal(app.state().job!.status, 'paused')
  await assert.rejects(app.disconnect('C' as 'A'))
  await app.resume()
  await until(() => google.writes().length === at + 2)
  await assert.rejects(app.disconnect('B'), { code: 'busy' })
  await app.engine.stop()
  const { job } = app.state()
  assert.equal(job!.status, 'done')
  assert.equal(job!.ops.length, google.has('studio').length - 4)
  await app.undo()
  await settled(app)
  assert.deepEqual(google.has('studio'), [8, 9, 10, 11])
})

test('disk not writable: no change is sent that could not be remembered', async t => {
  const { google, both, root } = await world(t)
  const app = await both()
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  const before = google.writes().length
  await chmod(join(root, 'data'), 0o500)
  await app.start({ kind: 'copy', from: 'A', ids: ids(1) })
  await settled(app)
  await chmod(join(root, 'data'), 0o700)
  assert.deepEqual([google.writes().length, app.state().job!.blocked?.reason], [before, 'storage'])
  await app.resume()
  await settled(app)
  assert.ok(google.has('studio').includes(1))
})

test('a job never runs against another account put in the same place', async t => {
  const { google, both } = await world(t)
  const app = await both()
  google.fail({ method: 'POST' }, { type: 'status', status: 403, reason: 'quotaExceeded' })
  await app.start({ kind: 'copy', from: 'A', ids: ids(0) })
  await settled(app)
  assert.equal(app.state().job!.status, 'waiting')
  await app.disconnect('B')
  assert.equal(app.state().job, null)
  assert.deepEqual(google.has('studio'), [8, 9, 10, 11])
})

test('random faults: whatever goes wrong, a moved channel is never lost and undo is never wrong', async t => {
  let seed = 7
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647 }
  for (let round = 0; round < 12; round += 1) {
    const { google, both } = await world(t)
    const app = await both(14, 3)
    const start = [google.has('mia'), google.has('studio')]
    for (let i = 0; i < 9; i += 1) {
      const type = (['drop-before', 'drop-after', 'status'] as const)[Math.floor(random() * 3)]!
      const fault = type === 'status' ? { type, status: random() < 0.5 ? 503 : 400, reason: 'odd' } : { type }
      google.fail({ method: random() < 0.5 ? 'POST' : 'DELETE', channel: `UC${String(Math.floor(random() * 12)).padStart(5, '0')}` }, fault, 1 + Math.floor(random() * 2))
    }
    await app.start({ kind: 'move', from: 'A', ids: ids(...range(0, 12)) })
    await settled(app)
    const everywhere = () => new Set([...google.has('mia'), ...google.has('studio')])
    assert.equal(everywhere().size, new Set(start.flat()).size, `round ${round}: a channel is in neither account`)
    const shown = app.state().accounts
    assert.deepEqual(shown.A.channels.map(item => item.id).sort(), [...google.people.get('mia')!.subs.keys()].sort(), `round ${round}: shown list A`)
    assert.deepEqual(shown.B.channels.map(item => item.id).sort(), [...google.people.get('studio')!.subs.keys()].sort(), `round ${round}: shown list B`)
    google['rules'].length = 0
    if (app.state().job!.status !== 'done') { await app.resume(); await settled(app) }
    app.engine.retry()
    await settled(app)
    assert.deepEqual([google.has('mia'), google.has('studio')], [[12, 13], [...range(0, 12), 12, 13, 14]], `round ${round}: finished`)
    await app.undo()
    await settled(app)
    assert.deepEqual([google.has('mia'), google.has('studio')], start, `round ${round}: undone`)
  }
})
