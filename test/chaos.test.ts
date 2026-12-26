import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { StartRequest } from '../src/types.ts'
import { ids, range, settled, world } from './harness.ts'

// Random faults together with a user who pauses, continues, stops and restarts the app at random moments.
// Whatever happens, undo must bring both accounts back to exactly where they were.
const [first, last] = (process.env.CHAOS ?? '1-24').split('-').map(Number) as [number, number]
for (let seed = first; seed <= last; seed += 1) {
  test(`chaos ${seed}`, { concurrency: true }, async t => {
    let n = seed * 7919
    const random = () => { n = (n * 48271) % 2147483647; return n / 2147483647 }
    const pick = <T>(...items: T[]) => items[Math.floor(random() * items.length)]!
    const { google, both, crash } = await world(t)
    let app = await both(12, 5)
    const before = [google.has('mia'), google.has('studio')]
    const all = new Set(before.flat()).size
    google.apiDelay = 2
    for (let i = 0; i < 14; i += 1) {
      google.fail({ method: pick('POST', 'DELETE', 'GET') }, pick(
        { type: 'drop-before' }, { type: 'drop-after' }, { type: 'status', status: 503 }, { type: 'status', status: 409, reason: 'aborted' },
        { type: 'status', status: 400, reason: 'odd' }, { type: 'status', status: 429 }, { type: 'status', status: 401 }), pick(1, 2, 3))
    }
    const kind = pick('copy', 'move', 'move', 'drop', 'sync')
    await app.start((kind === 'sync' ? { kind } : { kind, from: pick('A', 'B'), ids: ids(...range(0, 15)) }) as StartRequest)
    for (let i = 0; i < 6; i += 1) {
      await new Promise(resolve => setTimeout(resolve, random() * 25))
      const action = pick('pause', 'resume', 'resume', 'tick', 'restart')
      if (action === 'pause') app.engine.pause()
      if (action === 'resume') await app.resume()
      if (action === 'tick') app.tick()
      if (action === 'restart') { app.engine.pause(); await settled(app); app = await crash(); await app.load() }
      if (kind !== 'drop') assert.equal(new Set([...google.has('mia'), ...google.has('studio')]).size, all, 'a channel is in neither account')
    }
    await app.engine.stop()
    google['rules'].length = 0
    for (const slot of ['A', 'B'] as const) if (app.state().accounts[slot].stage !== 'ready') await app.refresh(slot)
    if (app.state().canUndo) {
      await app.undo()
      await settled(app)
      assert.equal(app.state().job!.status, 'done')
    }
    assert.deepEqual([google.has('mia'), google.has('studio')], before)
  })
}
