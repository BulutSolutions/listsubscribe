import { randomUUID } from 'node:crypto'
import { AppError, SLOTS, type BlockReason, type Job, type JobLabel, type Op, type Slot } from '../types.ts'
import { costOf } from '../cost.ts'
import { ApiError, type Found } from './youtube.ts'

/** What the engine needs from one signed-in account. */
export interface Account {
  id: string
  left(): number
  exhaust(): void
  add(channelId: string): Promise<string>
  remove(subId: string): Promise<void>
  find(channelId: string): Promise<Found | null>
  /** Subscription id from the loaded list, if any. */
  known(channelId: string): string | null
  /** Keep the shown list in step with what YouTube confirmed. */
  added(channel: Op['channel'], subId: string): void
  removed(channelId: string): void
}

export interface EngineDeps {
  account(slot: Slot): Account | null
  /** Must be on disk when it resolves: it is called before every change is sent. */
  save(job: Job | null): Promise<void>
  changed(): void
  sleep(ms: number): Promise<void>
  now(): number
}

const RATE_WAITS = [1000, 2000, 4000, 8000, 16_000]
const MAX_TRIES = 3
/** Room for this computer's clock being a little off from YouTube's. */
const CLOCK_SLACK = 2 * 60_000
const MAX_FAILURES_IN_A_ROW = 5

export type NewOp = Pick<Op, 'kind' | 'channel' | 'from' | 'to'>

class Blocked extends Error {
  readonly reason: BlockReason
  readonly slot: Slot | null
  constructor(reason: BlockReason, slot: Slot | null) {
    super(reason)
    this.reason = reason
    this.slot = slot
  }
}
class OutOfQuota extends Error {}

const open = (op: Op) => op.state !== 'done' && op.state !== 'failed'
/** A change was asked for and is not known to have failed: it is finished before anything new begins. */
const started = (op: Op) => op.state !== 'queued' || (!!(op.addSent || op.removeSent) && !op.unchanged)
const lane = (op: Op): Slot => op.to ?? op.from ?? 'A'

export class Engine {
  job: Job | null = null
  private readonly deps: EngineDeps
  private running: Promise<void> | null = null
  private failuresInARow = 0
  /** Continue was pressed while the paused channel was still finishing. */
  private again = false

  constructor(deps: EngineDeps) {
    this.deps = deps
  }

  /** After a restart nothing continues by itself, except a job that was only waiting for tomorrow's allowance. */
  restore(job: Job | null) {
    this.job = job
    if (job && job.status !== 'done' && job.status !== 'waiting') {
      job.status = 'paused'
      delete job.blocked
    }
  }

  get active() {
    return this.running !== null
  }

  async start(label: JobLabel, ops: NewOp[]): Promise<void> {
    if (this.active || (this.job && this.job.status !== 'done')) throw new AppError('busy')
    if (ops.length === 0) throw new AppError('nothing-to-do')
    const accounts: Job['accounts'] = {}
    for (const slot of SLOTS) {
      if (!ops.some(op => op.from === slot || op.to === slot)) continue
      const account = this.deps.account(slot)
      if (!account) throw new AppError('bad-request')
      accounts[slot] = account.id
    }
    this.job = { id: randomUUID(), label, status: 'running', accounts, ops: ops.map((op, i) => ({ ...op, key: `${i}-${op.channel.id}`, state: 'queued' })) }
    this.run()
  }

  resume() {
    const job = this.job
    if (!job || job.status === 'done') return
    if (!this.active) return this.run()
    if (job.status === 'paused' && !job.stopped) {
      job.status = 'running'
      this.again = true
      this.deps.changed()
    }
  }

  pause() {
    if (this.job?.status === 'running') {
      this.job.status = 'paused'
      this.again = false
      this.deps.changed()
    }
  }

  retry() {
    const job = this.job
    if (!job || this.active || job.status !== 'done') return
    for (const op of job.ops) {
      if (op.state !== 'failed') continue
      op.state = op.resumeFrom ?? 'queued'
      delete op.error
      delete op.resumeFrom
    }
    if (job.ops.some(open)) this.run()
  }

  /** Lets the channel in flight finish, then forgets everything that has not started. */
  async stop(): Promise<void> {
    const job = this.job
    if (!job || job.status === 'done') return
    job.stopped = true
    this.again = false
    if (job.status === 'running') job.status = 'paused'
    this.deps.changed()
    await this.running
    if (this.job !== job) return
    job.ops = job.ops.filter(op => op.state !== 'queued' || op.addSent || op.removeSent)
    for (const op of job.ops) {
      if (op.state === 'added' && !op.removeSent) {
        // A half-finished move is now simply a copy.
        op.kind = 'copy'
        op.state = 'done'
      } else if (open(op)) {
        op.resumeFrom = op.kind === 'move' && op.state !== 'adding' ? 'added' : 'queued'
        op.state = 'failed'
        op.error = 'unknown'
      }
    }
    job.status = 'done'
    delete job.blocked
    await this.persist().catch(() => undefined)
    this.deps.changed()
  }

  async dismiss(): Promise<void> {
    if (!this.job || this.active || this.job.status !== 'done') return
    this.job = null
    await this.deps.save(null).catch(() => undefined)
    this.deps.changed()
  }

  undoOps(): NewOp[] {
    const job = this.job
    if (!job || job.status !== 'done' || job.label === 'undo') return []
    return job.ops.flatMap((op): NewOp[] => {
      const { channel, from, to } = op
      const finished = op.state === 'done'
      // For an unfinished op, a change that may have gone through counts as made: undoing a change
      // that did not happen is harmless (already there / already gone), forgetting one is not.
      const placed = op.kind !== 'drop' && !op.alreadyThere && (finished || op.resumeFrom === 'added' || !!op.addSent)
      const taken = (op.kind === 'move' || op.kind === 'drop') && !op.alreadyGone && (finished || !!op.removeSent)
      if (placed && taken) return [{ kind: 'move', channel, from: to, to: from }]
      if (placed) return [{ kind: 'drop', channel, from: to, to: null }]
      if (taken) return [{ kind: 'add', channel, from: null, to: from }]
      return []
    })
  }

  /** True when a waiting job has at least one channel that today's allowance covers. */
  canContinue(): boolean {
    return !!this.job && this.job.ops.some(op => open(op) && this.affordable(op))
  }

  private affordable(op: Op): boolean {
    const need = costOf([op])
    return SLOTS.every(slot => need[slot] === 0 || (this.deps.account(slot)?.left() ?? 0) >= need[slot])
  }

  private async persist() {
    try {
      await this.deps.save(this.job)
    } catch {
      throw new Blocked('storage', null)
    }
  }

  private run() {
    const job = this.job!
    job.status = 'running'
    delete job.blocked
    delete job.stopped
    this.failuresInARow = 0
    this.deps.changed()
    this.running = this.work(job).finally(() => {
      this.running = null
      this.deps.changed()
    })
  }

  private async work(job: Job) {
    try {
      await this.persist()
      for (const slot of SLOTS) this.accountFor(slot, job)
      do {
        this.again = false
        // Channels that were started are finished before new ones begin.
        for (const only of [started, undefined]) {
          const results = await Promise.allSettled(SLOTS.map(slot => this.runLane(job, slot, only)))
          const problem = results.find(result => result.status === 'rejected')
          if (problem) throw problem.reason
        }
      } while (this.again && job.status === 'running')
    } catch (error) {
      // A pause by the user stays a pause, so nothing continues by itself; the problem shows again on Continue.
      if (job.status !== 'paused') job.status = 'blocked'
      if (job.status === 'blocked') job.blocked = error instanceof Blocked ? { reason: error.reason, slot: error.slot } : { reason: 'offline', slot: null }
      if (!(error instanceof Blocked)) console.error('[engine] unexpected', error instanceof Error ? error.message : 'error')
    }
    if (job.status === 'running') job.status = job.ops.some(open) ? 'waiting' : 'done'
    else if (job.status === 'paused' && !job.ops.some(open)) job.status = 'done'
    await this.persist().catch(() => {
      if (job.status !== 'done') {
        job.status = 'blocked'
        job.blocked = { reason: 'storage', slot: null }
      }
    })
  }

  /** The account this job was made for; anything else in that place stops the job. */
  private accountFor(slot: Slot, job: Job): Account | null {
    if (!job.accounts[slot]) return null
    const account = this.deps.account(slot)
    if (!account || account.id !== job.accounts[slot]) throw new Blocked('signin', slot)
    return account
  }

  private async runLane(job: Job, slot: Slot, only?: (op: Op) => boolean) {
    for (const op of job.ops) {
      if (lane(op) !== slot || !open(op) || (only && !only(op))) continue
      if (job.status !== 'running') return
      // A write that may already have happened is always checked first, even with no allowance left.
      const unsettled = op.state === 'adding' || op.state === 'removing'
      if (!unsettled && !this.affordable(op)) continue
      try {
        await this.process(job, op)
        if ((op.state as Op['state']) === 'done') this.failuresInARow = 0
      } catch (error) {
        if (error instanceof OutOfQuota) continue
        if (error instanceof Blocked) {
          // Stops the other direction too; its current channel still finishes.
          if (job.status === 'running') job.status = 'blocked'
        }
        throw error
      }
      if ((op.state as Op['state']) === 'failed') {
        this.failuresInARow += 1
        if (this.failuresInARow >= MAX_FAILURES_IN_A_ROW) {
          if (job.status === 'running') job.status = 'blocked'
          throw new Blocked('youtube-limit', slot)
        }
      }
      this.deps.changed()
    }
  }

  private async process(job: Job, op: Op) {
    if (op.kind !== 'drop' && (op.state === 'queued' || op.state === 'adding')) {
      if (!(await this.addStep(op, op.to!, this.accountFor(op.to!, job)!))) return
      op.state = op.kind === 'move' ? 'added' : 'done'
      await this.persist()
    }
    if (op.kind === 'move' || op.kind === 'drop') {
      if (!(await this.removeStep(op, op.from!, this.accountFor(op.from!, job)!))) return
      op.state = 'done'
      await this.persist()
    }
  }

  private fail(op: Op, error: ApiError, resumeFrom: 'queued' | 'added') {
    op.state = 'failed'
    op.resumeFrom = resumeFrom
    op.error = error.kind === 'not-found' ? 'channel-gone' : error.kind === 'unknown' ? 'no-answer' : 'refused'
    return false
  }

  private async addStep(op: Op, slot: Slot, account: Account): Promise<boolean> {
    for (let tries = 0; ; tries += 1) {
      if (op.state === 'adding') {
        const found = await this.look(account, slot, op.channel.id)
        if (found) {
          if (found.since > 0 && found.since < (op.startedAt ?? 0) - CLOCK_SLACK) op.alreadyThere = true
          account.added(op.channel, found.subId)
          return true
        }
        op.state = 'queued'
        if (tries >= MAX_TRIES) {
          op.unchanged = true
          return this.fail(op, new ApiError('unknown'), 'queued')
        }
        if (account.left() < 1) { await this.persist(); throw new OutOfQuota() }
      }
      const sentBefore = !!op.addSent
      op.state = 'adding'
      op.startedAt ??= this.deps.now()
      op.addSent = true
      delete op.unchanged
      await this.persist()
      this.deps.changed()
      try {
        account.added(op.channel, await this.patient(() => account.add(op.channel.id)))
        return true
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        if (error.kind === 'duplicate') {
          // A move deletes next, so "already there" is checked, not believed.
          const found = await this.look(account, slot, op.channel.id)
          if (!found) {
            op.unchanged = true
            return this.fail(op, new ApiError('unknown'), 'queued')
          }
          if (found.since === 0 || found.since < op.startedAt - CLOCK_SLACK) op.alreadyThere = true
          account.added(op.channel, found.subId)
          return true
        }
        if (error.kind === 'unknown') continue
        op.state = 'queued'
        op.addSent = sentBefore
        await this.persist()
        this.stopIfAccountProblem(error, slot, account)
        return this.fail(op, error, 'queued')
      }
    }
  }

  private async removeStep(op: Op, slot: Slot, account: Account): Promise<boolean> {
    const before = op.kind === 'move' ? 'added' : 'queued'
    let subId = op.removeSent ? null : account.known(op.channel.id)
    for (let tries = 0; ; tries += 1) {
      if (!subId) {
        subId = (await this.look(account, slot, op.channel.id))?.subId ?? null
        if (!subId) {
          // Gone without us ever asking: undo must not add it back.
          if (!op.removeSent) op.alreadyGone = true
          account.removed(op.channel.id)
          return true
        }
        if (tries >= MAX_TRIES) {
          if (op.kind === 'drop') op.unchanged = true
          return this.fail(op, new ApiError('unknown'), before)
        }
      }
      if (account.left() < 1) {
        op.state = before
        await this.persist()
        throw new OutOfQuota()
      }
      const sentBefore = !!op.removeSent
      op.state = 'removing'
      op.removeSent = true
      delete op.unchanged
      await this.persist()
      this.deps.changed()
      try {
        const id = subId
        await this.patient(() => account.remove(id))
        account.removed(op.channel.id)
        return true
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        // Not found: our id may be old (unsubscribed and subscribed again elsewhere), so look before believing it.
        if (error.kind === 'not-found') { op.removeSent = sentBefore; subId = null; continue }
        if (error.kind === 'unknown') { subId = null; continue }
        op.state = before
        op.removeSent = sentBefore
        await this.persist()
        this.stopIfAccountProblem(error, slot, account)
        return this.fail(op, error, before)
      }
    }
  }

  /** Asks YouTube whether the account has the channel. Until it answers, the op stays marked as possibly sent. */
  private async look(account: Account, slot: Slot, channelId: string): Promise<Found | null> {
    for (let tries = 0; ; tries += 1) {
      try {
        return await this.patient(() => account.find(channelId))
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        if (error.kind === 'unknown' && tries < 2) {
          await this.deps.sleep(1000 * (tries + 1))
          continue
        }
        this.stopIfAccountProblem(error, slot, account)
        throw new Blocked('offline', slot)
      }
    }
  }

  /** Waits and repeats when YouTube says "too fast"; that answer means nothing was changed. */
  private async patient<T>(task: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries += 1) {
      try {
        return await task()
      } catch (error) {
        const wait = RATE_WAITS[tries]
        if (!(error instanceof ApiError) || error.kind !== 'rate' || wait === undefined) throw error
        await this.deps.sleep(wait)
      }
    }
  }

  private stopIfAccountProblem(error: ApiError, slot: Slot, account: Account) {
    switch (error.kind) {
      case 'quota': account.exhaust(); throw new OutOfQuota()
      case 'offline': throw new Blocked('offline', slot)
      case 'signin': throw new Blocked('signin', slot)
      case 'permission': throw new Blocked('permission', slot)
      case 'no-channel': throw new Blocked('no-channel', slot)
      case 'disabled': throw new Blocked('api-disabled', slot)
      case 'rate': case 'limit': throw new Blocked('youtube-limit', slot)
    }
  }
}
