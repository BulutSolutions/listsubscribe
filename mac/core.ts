import { ask, Bytes } from './shim/globals.ts'
import { arrived } from './shim/http.ts'
import { SLOTS, type AppState, type Slot } from '../src/types.ts'
import { commandHandler } from '../src/main/commands.ts'
import { Controller } from '../src/main/controller.ts'
import { GOOGLE } from '../src/main/oauth.ts'
import { Vault } from '../src/main/vault.ts'

/** Put in by the build. */
declare const TESTING: boolean

interface Setup { dataFolder: string; downloadsFolder: string; google?: string }

/** The same rules as the other version of the app; Swift provides the window, the disk, the network and the security chip. */
function start(setup: Setup) {
  const fake = TESTING ? setup.google : undefined
  const urls = fake ? { auth: `${fake}/auth`, token: `${fake}/token`, revoke: `${fake}/revoke`, api: `${fake}/youtube/v3` } : GOOGLE
  const atGoogle = new Set<Slot>()
  let pending: AppState | null = null
  const send = (state: AppState) => {
    // Several changes in the same moment become one update.
    if (!pending) setTimeout(() => {
      const { job } = pending!
      const done = job ? job.ops.filter(op => op.state === 'done' || op.state === 'failed').length : 0
      void ask('state', { state: JSON.stringify(pending), status: job?.status ?? '', done, all: job?.ops.length ?? 0 })
      pending = null
    }, 30)
    pending = state
    // Back from the browser: come forward when the channels have arrived.
    for (const slot of SLOTS) {
      const { stage } = state.accounts[slot]
      if (stage === 'signing-in' || stage === 'enabling') atGoogle.add(slot)
      else if (stage !== 'loading' && atGoogle.delete(slot) && stage === 'ready') void ask('forward')
    }
  }
  const cipher = {
    available: () => ask<boolean>('sealer'),
    encrypt: async (text: string) => Bytes.from(await ask<string>('seal', { text }), 'base64') as unknown as Buffer,
    decrypt: (data: Buffer) => ask<string>('unseal', { data: Bytes.from(data).toString('base64') }),
  }
  const controller: Controller = new Controller({
    dataFolder: setup.dataFolder, downloadsFolder: setup.downloadsFolder, urls,
    vault: new Vault(setup.dataFolder, cipher),
    openBrowser: url => ask('browse', { url }), offerTrash: path => ask('offerTrash', { path }), words: () => ask('words'), changed: send,
    ...(fake ? { pollMs: 100, timeoutMs: 1500, sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms / 20)) } : {}),
  })
  const handle = commandHandler(controller, { showFolder: path => ask('showFolder', { path }), pickFile: () => ask<string | null>('pickFile') })
  setInterval(() => controller.tick(), fake ? 1000 : 60_000)
  void controller.load()
  return {
    arrived,
    command: (name: string, args: string, answer: (reply: string) => void) => void handle(name, JSON.parse(args) as unknown[]).then(reply => answer(JSON.stringify(reply))),
    /** Before quitting: the channel in flight finishes, the rest stays saved. */
    pause: () => controller.engine.pause(),
    active: () => controller.engine.active,
  }
}
Object.assign(globalThis, { start })
