import { AppError, type Channel, type Op } from '../types.ts'
import type { Account } from './engine.ts'
import { refresh, WRITE_SCOPE, type GoogleUrls, type Tokens } from './oauth.ts'
import type { Quota } from './quota.ts'
import type { StoredAccount } from './vault.ts'
import { ApiError, YouTube, type TokenSource } from './youtube.ts'

type Login = NonNullable<StoredAccount['login']>

/** One signed-in Google account: its tokens (memory only, apart from the vault), channels and allowance. */
export class Session implements Account, TokenSource {
  readonly id: string
  /** The Google project that pays for this account's changes. */
  readonly project: string
  readonly login: Login
  readonly youtube: YouTube
  channels: Channel[] = []
  /** The whole list was loaded at least once. */
  listed = false
  /** Google no longer accepts this sign-in. */
  expired = false
  private readonly urls: GoogleUrls
  private readonly key: StoredAccount['key']
  private readonly quota: Quota
  private access: { token: string; expiresAt: number } | null = null
  private refreshing: Promise<string> | null = null

  constructor(urls: GoogleUrls, key: StoredAccount['key'], login: Login, quota: Quota, first?: Tokens, timeoutMs?: number) {
    this.urls = urls
    this.key = key
    this.login = login
    this.id = login.sub
    this.quota = quota
    this.project = key.projectId || login.sub
    if (this.project !== this.id) quota.adopt(this.id, this.project)
    if (first) this.access = { token: first.accessToken, expiresAt: first.expiresAt }
    this.youtube = new YouTube(urls.api, this, timeoutMs)
  }

  async token(force: boolean): Promise<string> {
    if (!force && this.access && this.access.expiresAt - 60_000 > Date.now()) return this.access.token
    this.refreshing ??= this.renew().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  private async renew(): Promise<string> {
    try {
      const fresh = await refresh(this.urls, this.key, this.login.refreshToken)
      if (fresh.scopes.length > 0) this.login.canWrite = fresh.scopes.includes(WRITE_SCOPE)
      this.access = { token: fresh.accessToken, expiresAt: fresh.expiresAt }
      return fresh.accessToken
    } catch (error) {
      // No YouTube request was sent yet, so neither answer leaves a change in doubt.
      if (error instanceof AppError && error.code === 'offline') throw new ApiError('offline')
      this.expired = true
      throw new ApiError('signin')
    }
  }

  spend(units: number) { this.quota.spend(this.project, units) }
  left() { return this.quota.left(this.project) }
  exhaust() { this.quota.exhaust(this.project) }

  add(channelId: string) { return this.youtube.add(channelId) }
  remove(subId: string) { return this.youtube.remove(subId) }
  find(channelId: string) { return this.youtube.find(channelId) }
  known(channelId: string) { return this.channels.find(item => item.id === channelId)?.subId || null }

  added(channel: Op['channel'], subId: string) {
    const current = this.channels.find(item => item.id === channel.id)
    if (current) current.subId = subId || current.subId
    else this.channels.push({ ...channel, subId })
  }
  removed(channelId: string) {
    this.channels = this.channels.filter(item => item.id !== channelId)
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error
  if (error instanceof ApiError) {
    switch (error.kind) {
      case 'offline': case 'unknown': return new AppError('offline')
      case 'signin': return new AppError('signin-expired')
      case 'permission': return new AppError('permission-missing')
      case 'no-channel': return new AppError('no-channel')
      case 'disabled': return new AppError('api-disabled')
      case 'quota': case 'rate': case 'limit': return new AppError('youtube-limit')
      default: return new AppError('youtube-error')
    }
  }
  return new AppError('youtube-error')
}
