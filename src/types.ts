export type Slot = 'A' | 'B'
export const SLOTS: readonly Slot[] = ['A', 'B']
export const otherSlot = (slot: Slot): Slot => (slot === 'A' ? 'B' : 'A')

export interface Channel {
  id: string
  title: string
  thumb: string
  /** YouTube's id for this account's subscription; needed to unsubscribe. */
  subId: string
}

/** copy: from -> to. move: copy, then remove from `from`. drop: remove from `from`. add: subscribe `to` (undo of a drop). */
export type OpKind = 'copy' | 'move' | 'drop' | 'add'

/**
 * queued -> adding -> added -> removing -> done
 * `adding` and `removing` are saved before the request leaves, so after a crash we know a write may have happened.
 */
export type OpState = 'queued' | 'adding' | 'added' | 'removing' | 'done' | 'failed'

export interface Op {
  key: string
  kind: OpKind
  channel: { id: string; title: string; thumb: string }
  from: Slot | null
  to: Slot | null
  state: OpState
  /** The target already had this channel, so undo must leave it there. */
  alreadyThere?: boolean
  /** The source no longer had this channel, so undo must not subscribe to it. */
  alreadyGone?: boolean
  /** When adding was first tried, to tell our own subscription from one that existed before. */
  startedAt?: number
  /** An add or a removal was sent and may have gone through, whatever the state says. Never forgotten. */
  addSent?: boolean
  removeSent?: boolean
  /** Sent, but YouTube then showed that nothing had changed. */
  unchanged?: boolean
  /** Where a failed op continues on retry. */
  resumeFrom?: 'queued' | 'added'
  error?: string
}

export type JobLabel = 'copy' | 'move' | 'drop' | 'sync' | 'undo'
/** waiting: out of today's allowance. blocked: needs the user (sign-in, permission, network). */
export type JobStatus = 'running' | 'paused' | 'waiting' | 'blocked' | 'done'
export type BlockReason = 'signin' | 'permission' | 'offline' | 'api-disabled' | 'youtube-limit' | 'storage' | 'no-channel'

export interface Job {
  id: string
  label: JobLabel
  status: JobStatus
  ops: Op[]
  /** Google account ids the job was made for; it never runs against any other account. */
  accounts: Partial<Record<Slot, string>>
  blocked?: { reason: BlockReason; slot: Slot | null }
  stopped?: boolean
}

/** opening: the saved accounts are still locked, for example while macOS asks about the Keychain. */
/** enabling: Google's page for turning on YouTube access is open; the app keeps asking until it is on. */
export type SetupStage = 'opening' | 'none' | 'waiting-file' | 'signing-in' | 'loading' | 'enabling' | 'ready'

export interface AccountView {
  stage: SetupStage
  name: string
  email: string
  channels: Channel[]
  /** Subscribe/unsubscribe changes left today for this account's own quota. */
  left: number
  /** Setup file is saved, so only sign-in is needed. */
  hasKey: boolean
  signedIn: boolean
  error: AppErrorCode | null
}

export interface AppState {
  accounts: Record<Slot, AccountView>
  job: Job | null
  canUndo: boolean
  /** When Google gives new allowance: the next midnight in California. */
  resetsAt: number
  /** Both accounts use one Google project and so one allowance. */
  shared: boolean
}

export type StartRequest =
  | { kind: 'copy' | 'move'; from: Slot; ids: string[] }
  | { kind: 'drop'; from: Slot; ids: string[] }
  | { kind: 'sync' }

/** Error codes the interface turns into plain sentences. */
export type AppErrorCode =
  | 'file-invalid' | 'file-web-client' | 'download-blocked' | 'signin-cancelled' | 'signin-timeout' | 'signin-failed'
  | 'wrong-google-account' | 'same-account' | 'permission-missing' | 'signin-expired' | 'api-disabled' | 'offline'
  | 'youtube-limit' | 'youtube-error' | 'storage' | 'busy' | 'nothing-to-do' | 'bad-request' | 'no-channel'
  | 'no-allowance'

export class AppError extends Error {
  readonly code: AppErrorCode
  constructor(code: AppErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'AppError'
    this.code = code
  }
}
