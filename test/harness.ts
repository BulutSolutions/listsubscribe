import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { Controller } from '../src/main/controller.ts'
import { Vault, type Cipher } from '../src/main/vault.ts'
import type { AppState, Slot } from '../src/types.ts'
import { FakeGoogle } from './fake-google.ts'

export const cipher = (): Cipher & { on: boolean } => ({
  on: true,
  available() { return Promise.resolve(this.on) },
  encrypt: text => Promise.resolve(Buffer.from([...Buffer.from(text)].map(byte => byte ^ 0x5a))),
  decrypt: data => Promise.resolve(Buffer.from([...data].map(byte => byte ^ 0x5a)).toString()),
})

export async function until(check: () => unknown, what = 'condition', ms = 6000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 4))
  }
}

export async function world(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'ls-test-'))
  const google = await new FakeGoogle().start()
  google.downloads = join(root, 'downloads')
  await import('node:fs/promises').then(fs => fs.mkdir(google.downloads))
  const clock = { now: Date.UTC(2026, 11, 25, 18) }
  google.now = () => clock.now
  const crypt = cipher()
  const states: AppState[] = []
  const trash: string[] = []
  const waits: number[] = []
  let current = ''
  const make = (dataFolder = join(root, 'data')) => {
    const app: Controller = new Controller({
    dataFolder: (current = dataFolder), downloadsFolder: google.downloads, urls: google.urls, vault: new Vault(dataFolder, crypt),
    openBrowser: async url => void google.visit(url), offerTrash: async path => void trash.push(path),
    changed: state => void states.push(state), now: () => clock.now, sleep: async ms => void waits.push(ms), timeoutMs: 250, pollMs: 10,
    })
    return app
  }
  t.after(async () => { await google.stop(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }) })
  const connect = async (app: Controller, slot: Slot, who: string) => { google.user = who; await app.connect(slot) }
  /** mia follows 0..9, studio follows 8..11 */
  const both = async (a = 10, b = 4) => {
    google.person('mia', a)
    google.person('studio', b, Math.max(a - 2, 0))
    const app = make()
    await app.load()
    await connect(app, 'A', 'mia')
    await connect(app, 'B', 'studio')
    // The browser answers as whichever account the app asked for.
    const visit = google.visit.bind(google)
    google.visit = address => { google.user = new URL(address).searchParams.get('login_hint')?.split('@')[0] ?? google.user; return visit(address) }
    return app
  }
  /** What another start of the app would find if this one were killed right now. */
  const crash = async () => { const copy = join(root, `crash-${Math.random()}`); await cp(current, copy, { recursive: true }); return make(copy) }
  return { root, google, clock, crypt, states, trash, waits, make, connect, both, crash }
}

export const settled = (app: Controller) => until(() => !app.engine.active && app.engine.job?.status !== 'running', 'job to settle')
export const ids = (...numbers: number[]) => numbers.map(i => `UC${String(i).padStart(5, '0')}`)
export const range = (a: number, b: number) => Array.from({ length: b - a }, (_, i) => a + i)
