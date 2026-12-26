import { join } from 'node:path'
import {
  AppError, otherSlot, SLOTS, type AccountView, type AppErrorCode, type AppState, type Job, type SetupStage, type Slot, type StartRequest,
} from '../types.ts'
import { costOf, covers, fit } from '../cost.ts'
import { enableApiUrl, SETUP_URL, usageUrl } from './credentials.ts'
import { readKeyFile, waitForKeyFile, type FoundKey } from './downloads.ts'
import { Engine, type NewOp } from './engine.ts'
import { readOrNull, serial, writeAtomic } from './files.ts'
import { revoke, signIn, WRITE_SCOPE, type GoogleUrls, type PageWords } from './oauth.ts'
import { nextReset, Quota, type Ledger } from './quota.ts'
import { Session, toAppError } from './session.ts'
import type { StoredAccount, Vault } from './vault.ts'
import { ApiError } from './youtube.ts'

export interface ControllerDeps {
  dataFolder: string
  downloadsFolder: string
  urls: GoogleUrls
  vault: Vault
  openBrowser(url: string): Promise<void>
  /** Asks the user about moving the used key file to the Trash; never deletes by itself. */
  offerTrash(path: string): Promise<void>
  /** What the browser shows after Google's page, in the chosen language. */
  words?(): Promise<PageWords>
  changed(state: AppState): void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number
  pollMs?: number
}

interface Place {
  stage: SetupStage
  error: AppErrorCode | null
  stored: StoredAccount | null
  session: Session | null
  flow: AbortController | null
  loading: Promise<void> | null
  /** YouTube access of the Google project may still be off; wait for it instead of giving up. */
  fresh?: boolean
}

const ENABLE_TRIES = 120
const ENABLE_WAIT = 5000

export class Controller {
  readonly engine: Engine
  private readonly deps: ControllerDeps
  private quota: Quota
  private usedFile: string | undefined
  private readonly places: Record<Slot, Place>
  private readonly inOrder = serial()
  private readonly vaultOrder: Record<Slot, ReturnType<typeof serial>> = { A: serial(), B: serial() }
  private starting = false

  constructor(deps: ControllerDeps) {
    this.deps = deps
    this.quota = new Quota({}, deps.now)
    const empty = (): Place => ({ stage: 'opening', error: null, stored: null, session: null, flow: null, loading: null })
    this.places = { A: empty(), B: empty() }
    this.engine = new Engine({
      account: slot => this.places[slot].session,
      save: job => this.saveProgress(job),
      changed: () => this.changed(),
      now: () => this.deps.now?.() ?? Date.now(),
      sleep: deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
    })
  }

  private get progressPath() { return join(this.deps.dataFolder, 'progress.json') }

  /** Job and allowance are saved together, in order. */
  private saveProgress(job: Job | null) {
    const text = JSON.stringify({ version: 1, job, quota: this.quota.snapshot() })
    return this.inOrder(() => writeAtomic(this.progressPath, text))
  }

  async load(): Promise<void> {
    let job: Job | null = null
    try {
      const saved = await readOrNull(this.progressPath)
      if (saved) {
        const data = JSON.parse(saved.toString('utf8')) as { version?: number; job?: Job | null; quota?: Ledger }
        if (data.version === 1) {
          job = data.job && Array.isArray(data.job.ops) ? data.job : null
          this.quota = new Quota(data.quota ?? {}, this.deps.now)
        }
      }
    } catch {
      console.error('[controller] progress file could not be read')
    }
    this.engine.restore(job)
    await Promise.all(SLOTS.map(async slot => {
      const place = this.places[slot]
      try {
        place.stored = await this.deps.vault.load(slot)
      } catch {
        place.stage = 'none'
        place.error = 'storage'
        this.changed()
        return
      }
      place.stage = 'none'
      if (place.stored?.login) {
        place.session = new Session(this.deps.urls, place.stored.key, place.stored.login, this.quota, undefined, this.deps.timeoutMs)
        await this.fetchChannels(slot)
      }
    }))
    this.changed()
  }

  state(): AppState {
    const view = (slot: Slot): AccountView => {
      const { session, stored, ...place } = this.places[slot]
      // Google can end a sign-in in the middle of a job; that side then asks to connect again.
      const lost = place.stage === 'ready' && !!session?.expired
      const stage = lost ? 'none' : place.stage
      const error = lost ? 'signin-expired' : place.error
      return {
        stage, error, hasKey: !!stored, signedIn: !!session, name: session?.login.name ?? '', email: session?.login.email ?? '',
        channels: session ? session.channels.map(item => ({ ...item })) : [], left: session?.left() ?? 0,
      }
    }
    return {
      accounts: { A: view('A'), B: view('B') }, job: this.engine.job && structuredClone(this.engine.job), canUndo: this.canUndo(),
      resetsAt: nextReset(this.deps.now?.() ?? Date.now()), shared: this.shared,
    }
  }
  private changed() { this.deps.changed(this.state()) }

  // ---- connecting ----

  /** Vault writes for one side run in order, and a side that was disconnected meanwhile is never written again. */
  private saveAccount(slot: Slot, place: Place, stored: StoredAccount) {
    return this.vaultOrder[slot](async () => {
      if (this.places[slot] !== place) throw new AppError('signin-cancelled')
      await this.deps.vault.save(slot, stored)
    })
  }
  private clearAccount(slot: Slot) {
    return this.vaultOrder[slot](() => this.deps.vault.clear(slot))
  }

  /** Opens Google's setup page, waits for the downloaded file, then signs in. */
  async connect(slot: Slot): Promise<void> {
    this.notWorking(slot)
    const place = this.places[slot]
    if (place.stored) {
      // Keep the permission the account already had, or an unfinished job could not go on.
      return this.login(slot, place.stored.login?.canWrite ?? false).catch(() => undefined)
    }
    const flow = this.beginFlow(slot, 'waiting-file')
    try {
      // Whole seconds, because some disks do not keep finer times.
      const since = Math.floor((Date.now() - 1000) / 1000) * 1000
      // With one account already connected, let the user pick the other one first.
      const second = !!this.places[otherSlot(slot)].stored
      await this.deps.openBrowser(second ? `https://accounts.google.com/AccountChooser?continue=${encodeURIComponent(SETUP_URL)}` : SETUP_URL)
      const found = await waitForKeyFile(this.deps.downloadsFolder, since, flow.signal, this.deps.pollMs, this.usedFile)
      if (found) await this.useKey(slot, found, flow)
    } catch (error) {
      this.flowFailed(slot, flow, error)
    }
  }

  /** The user picked or dropped the file by hand. */
  async useFile(slot: Slot, path: string): Promise<void> {
    this.notWorking(slot)
    // The download was found while the file window was still open; never replace a stored account.
    if (this.places[slot].stored) return
    const flow = this.beginFlow(slot, 'waiting-file')
    try {
      await this.useKey(slot, { path, key: await readKeyFile(path) }, flow)
    } catch (error) {
      this.flowFailed(slot, flow, error instanceof AppError ? error : new AppError('file-invalid'))
    }
  }

  private async useKey(slot: Slot, found: FoundKey, flow: AbortController) {
    if (flow.signal.aborted) return
    const place = this.places[slot]
    if (place.stored) return
    this.usedFile = found.mark ?? this.usedFile
    const stored: StoredAccount = { key: found.key }
    await this.saveAccount(slot, place, stored)
    if (flow.signal.aborted) return void (this.places[slot] === place && !place.stored && (await this.clearAccount(slot)))
    place.stored = stored
    place.fresh = true
    // Asked only once the key is safely stored; sign-in does not wait for the answer.
    this.deps.offerTrash(found.path).catch(() => undefined)
    await this.login(slot, false)
  }

  /** needWrite: only looking is not enough, because a change is waiting for the permission. */
  private async login(slot: Slot, needWrite: boolean): Promise<void> {
    const place = this.places[slot]
    const stored = place.stored!
    const wasReady = place.stage === 'ready'
    const flow = this.beginFlow(slot, 'signing-in')
    try {
      const tokens = await signIn({
        words: this.deps.words,
        urls: this.deps.urls, key: stored.key, openBrowser: this.deps.openBrowser, signal: flow.signal,
        ...(stored.login ? { loginHint: stored.login.email } : {}),
      })
      if (flow.signal.aborted) throw new AppError('signin-cancelled')
      if (this.places[otherSlot(slot)].stored?.login?.sub === tokens.sub) throw new AppError('same-account')
      if (stored.login && stored.login.sub !== tokens.sub) throw new AppError('wrong-google-account')
      const canWrite = tokens.scopes.includes(WRITE_SCOPE)
      const canRead = canWrite || tokens.scopes.some(scope => scope.endsWith('/youtube.readonly'))
      if (!canRead || (needWrite && !canWrite)) throw new AppError('permission-missing')
      const refreshToken = tokens.refreshToken ?? stored.login?.refreshToken
      if (!refreshToken) throw new AppError('signin-failed')
      const login = { sub: tokens.sub, email: tokens.email, name: stored.login?.name ?? '', refreshToken, canWrite }
      const session = new Session(this.deps.urls, stored.key, login, this.quota, tokens, this.deps.timeoutMs)
      const before = place.session?.id === session.id ? place.session : null
      session.channels = before?.channels ?? []
      session.listed = before?.listed ?? false
      const next = { key: stored.key, login }
      await this.saveAccount(slot, place, next)
      if (flow.signal.aborted) {
        // Cancelled during the save: put back exactly what was there before.
        if (this.places[slot] === place && place.stored) await this.saveAccount(slot, place, place.stored)
        throw new AppError('signin-cancelled')
      }
      place.stored = next
      place.session = session
      place.flow = null
      if (wasReady && session.listed) {
        // Only the permission changed; the list on screen is still right.
        place.stage = 'ready'
        this.changed()
      } else {
        await this.fetchChannels(slot)
      }
    } catch (error) {
      this.flowFailed(slot, flow, error)
      if (needWrite) throw toAppError(error)
    }
  }

  private beginFlow(slot: Slot, stage: SetupStage): AbortController {
    const place = this.places[slot]
    place.flow?.abort()
    const flow = new AbortController()
    Object.assign(place, { flow, stage, error: null })
    this.changed()
    return flow
  }

  private flowFailed(slot: Slot, flow: AbortController, error: unknown) {
    const place = this.places[slot]
    if (place.flow !== flow) return // cancelled or replaced meanwhile
    place.flow = null
    place.stage = this.restingStage(place)
    place.error = toAppError(error).code
    this.changed()
  }

  private restingStage(place: Place): SetupStage {
    return place.session?.listed && !place.session.expired ? 'ready' : 'none'
  }

  cancelConnect(slot: Slot) {
    const place = this.places[slot]
    if (place.stage === 'enabling') {
      // The question that is still on its way ends with the plain message and its buttons.
      place.fresh = false
      place.stage = 'none'
      place.error = 'api-disabled'
      return this.changed()
    }
    if (!place.flow) return
    place.flow.abort()
    place.flow = null
    place.stage = this.restingStage(place)
    place.error = null
    this.changed()
  }

  async refresh(slot: Slot): Promise<void> {
    this.notWorking(slot)
    if (this.places[slot].session) await this.fetchChannels(slot)
  }

  private fetchChannels(slot: Slot): Promise<void> {
    const place = this.places[slot]
    // One load at a time; a second request joins the first.
    place.loading ??= this.loadChannels(slot, place).finally(() => { place.loading = null })
    return place.loading
  }

  private async loadChannels(slot: Slot, place: Place) {
    const session = place.session!
    place.stage = 'loading'
    place.error = null
    this.changed()
    try {
      if (!session.login.name) {
        session.login.name = (await this.firstAnswer(slot, place, session)) || session.login.email.split('@')[0] || 'YouTube'
        await this.saveAccount(slot, place, place.stored!)
      }
      const channels = await session.youtube.list()
      if (this.places[slot] !== place || place.session !== session) return
      session.channels = channels
      session.listed = true
      place.stage = 'ready'
    } catch (error) {
      if (this.places[slot] !== place || place.session !== session) return
      if (error instanceof ApiError && error.kind === 'quota') session.exhaust()
      const code = toAppError(error).code
      place.error = code
      // Never show an empty list as if it were real: without a list the side offers "try again".
      place.stage = session.listed && code !== 'signin-expired' ? 'ready' : 'none'
    }
    await this.saveProgress(this.engine.job).catch(() => undefined)
    this.changed()
  }

  /**
   * The first question to YouTube. Google's setup does not always turn YouTube access on (seen 2026-12-25), so when it is
   * off the page with the one button is opened, and the question is repeated until it is on or the user cancels.
   */
  private async firstAnswer(slot: Slot, place: Place, session: Session): Promise<string> {
    const wait = this.deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    try {
      for (let tries = 1; ; tries += 1) {
        try {
          const name = await session.youtube.myName()
          if (this.places[slot] === place && place.stage === 'enabling') place.stage = 'loading'
          return name
        } catch (error) {
          const off = error instanceof ApiError && error.kind === 'disabled'
          if (!off || !place.fresh || tries >= ENABLE_TRIES || this.places[slot] !== place) throw error
          // A new project always starts with YouTube turned off.
          if (tries === 1) await this.showEnablePage(place)
        }
        await wait(ENABLE_WAIT)
      }
    } finally {
      place.fresh = false
    }
  }

  private async showEnablePage(place: Place) {
    place.stage = 'enabling'
    this.changed()
    await this.deps.openBrowser(enableApiUrl(place.stored!.key.projectId, place.stored!.login?.email)).catch(() => undefined)
  }

  /** The button for the same page: without a list yet, the app waits for the answer by itself. */
  async openEnableApi(slot: Slot) {
    const place = this.places[slot]
    if (!place.stored) return
    // Pressed right after a cancel: let the old question end first, or nobody would be waiting.
    if (place.stage !== 'enabling' && place.loading) await place.loading
    if (this.places[slot] !== place) return
    const waiting = !!place.session && !place.session.login.name && !place.loading
    if (!waiting) return this.deps.openBrowser(enableApiUrl(place.stored.key.projectId, place.stored.login?.email))
    place.fresh = true
    await this.fetchChannels(slot)
  }

  /** Forgets the account on this computer and withdraws the permission at Google. */
  async disconnect(slot: Slot): Promise<void> {
    this.notWorking(slot)
    const place = this.places[slot]
    const job = this.engine.job
    if (job?.accounts[slot]) {
      await this.engine.stop()
      await this.engine.dismiss()
    }
    const token = place.stored?.login?.refreshToken
    place.flow?.abort()
    const next: Place = { stage: 'none', error: null, stored: null, session: null, flow: null, loading: null }
    this.places[slot] = next
    try {
      await this.clearAccount(slot)
    } catch {
      // Still on disk: keep offering to disconnect.
      next.stored = place.stored
      next.error = 'storage'
      this.changed()
      return
    }
    this.changed()
    if (token) await revoke(this.deps.urls, token).catch(() => undefined)
  }

  // ---- allowance ----

  private get shared() {
    const { A, B } = this.places
    return !!A.session && !!B.session && A.session.project === B.session.project
  }
  private left(): Record<Slot, number> {
    return { A: this.places.A.session?.left() ?? 0, B: this.places.B.session?.left() ?? 0 }
  }
  async openUsage(slot: Slot) {
    const { stored } = this.places[slot]
    if (stored) await this.deps.openBrowser(usageUrl(stored.key.projectId, stored.login?.email))
  }

  // ---- changes ----

  private notWorking(slot: Slot) {
    // Nothing is known about this side yet; connecting now could replace a saved account.
    if (this.places[slot].stage === 'opening') throw new AppError('busy')
    if (this.starting || (this.engine.active && this.engine.job?.accounts[slot])) throw new AppError('busy')
  }

  private ready(slot: Slot): Session {
    const place = this.places[slot]
    if (place.stage !== 'ready' || !place.session) throw new AppError('bad-request')
    return place.session
  }

  plan(request: StartRequest): NewOp[] {
    const pick = (from: Slot, to: Slot | null, kind: 'copy' | 'move' | 'drop', ids?: string[]): NewOp[] => {
      const source = this.ready(from).channels
      const there = new Set(to ? this.ready(to).channels.map(item => item.id) : [])
      const wanted = ids && new Set(ids)
      return source.filter(item => (!wanted || wanted.has(item.id)) && !there.has(item.id))
        .map(({ id, title, thumb }) => ({ kind, channel: { id, title, thumb }, from, to }))
    }
    if (request.kind === 'sync') return [...pick('A', 'B', 'copy'), ...pick('B', 'A', 'copy')]
    if (request.kind === 'drop') return pick(request.from, null, 'drop', request.ids)
    return pick(request.from, otherSlot(request.from), request.kind, request.ids)
  }

  async start(request: StartRequest): Promise<void> {
    if (this.starting || this.engine.active || (this.engine.job && this.engine.job.status !== 'done')) throw new AppError('busy')
    const wanted = this.plan(request)
    if (wanted.length === 0) throw new AppError('nothing-to-do')
    // Never more than today's allowance covers, so every start has a certain end.
    const ops = fit(wanted, this.left(), this.shared)
    if (ops.length === 0) throw new AppError('no-allowance')
    await this.begin(request.kind, ops)
  }

  async undo(): Promise<void> {
    if (this.starting || !this.canUndo()) throw new AppError('bad-request')
    await this.begin('undo', this.engine.undoOps())
  }

  private async begin(label: Job['label'], ops: NewOp[]) {
    this.starting = true
    try {
      const need = costOf(ops)
      for (const slot of SLOTS) {
        if (need[slot] > 0 && !this.places[slot].session!.login.canWrite) await this.login(slot, true)
      }
      for (const slot of SLOTS) if (need[slot] > 0) this.ready(slot)
      // Anything that removes subscriptions leaves a full list behind first.
      for (const slot of SLOTS) if (ops.some(op => op.from === slot && op.kind !== 'copy')) await this.backup(slot)
      if (this.engine.job) await this.engine.dismiss()
      await this.engine.start(label, ops)
    } finally {
      this.starting = false
      this.changed()
    }
  }

  get backupFolder() { return join(this.deps.dataFolder, 'backups') }

  private async backup(slot: Slot) {
    const session = this.ready(slot)
    const stamp = new Date(this.deps.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-')
    const channels = session.channels.map(({ id, title }) => ({ id, title, url: `https://www.youtube.com/channel/${id}` }))
    try {
      await writeAtomic(join(this.backupFolder, `${stamp}-${slot}.json`), JSON.stringify({ account: session.login.email, channels }, null, 2))
    } catch {
      throw new AppError('storage')
    }
  }

  private canUndo(): boolean {
    const ops = this.engine.undoOps()
    if (ops.length === 0) return false
    const need = costOf(ops)
    return covers(need, this.left(), this.shared)
      && SLOTS.every(slot => need[slot] === 0 || this.places[slot].session?.id === this.engine.job!.accounts[slot])
  }

  /** Continue after a pause, a sign-in, a lost connection or a new day. */
  async resume(): Promise<void> {
    const job = this.engine.job
    if (!job || this.starting) return
    if (this.engine.active) return this.engine.resume()
    this.starting = true
    try {
      // A list that is still loading would bring back channels the job removes meanwhile.
      await this.settled(job)
    } finally {
      this.starting = false
    }
    if (job.blocked?.reason === 'permission' && job.blocked.slot) {
      this.starting = true
      try { await this.login(job.blocked.slot, true) } finally { this.starting = false }
    }
    this.engine.resume()
  }

  private async settled(job: Job) {
    if (SLOTS.some(slot => job.accounts[slot] && this.places[slot].flow)) throw new AppError('busy')
    await Promise.all(SLOTS.map(slot => job.accounts[slot] && this.places[slot].loading))
  }

  async retry(): Promise<void> {
    const job = this.engine.job
    if (!job || this.starting || this.engine.active) return
    this.starting = true
    try { await this.settled(job) } finally { this.starting = false }
    this.engine.retry()
  }

  /** Called every minute: continues by itself when the internet is back or a new day brought new allowance. */
  tick() {
    const job = this.engine.job
    if (!job || this.starting || this.engine.active) return
    const usable = SLOTS.every(slot => {
      const place = this.places[slot]
      return !job.accounts[slot] || (place.session?.id === job.accounts[slot] && !place.flow && !place.loading)
    })
    if (usable && ((job.status === 'waiting' && this.engine.canContinue()) || (job.status === 'blocked' && job.blocked?.reason === 'offline'))) {
      this.engine.resume()
    } else {
      this.changed()
    }
  }
}

