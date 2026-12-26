import type { Channel } from '../types.ts'

/**
 * unknown = the request may have been carried out (timeout, dropped connection, 5xx).
 * Every other kind means YouTube definitely did not make the change.
 */
export type ApiErrorKind =
  | 'unknown' | 'offline' | 'signin' | 'quota' | 'rate' | 'disabled' | 'permission' | 'limit' | 'not-found' | 'duplicate' | 'no-channel' | 'rejected'

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  constructor(kind: ApiErrorKind, detail = '') {
    super(detail || kind)
    this.name = 'ApiError'
    this.kind = kind
  }
}

export const READ_COST = 1
export const WRITE_COST = 50

const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT'])

function networkError(error: unknown): ApiError {
  const cause = (error as { cause?: { code?: string; errors?: { code?: string }[] } }).cause
  const codes = [cause?.code, ...(cause?.errors ?? []).map(item => item.code)].filter(Boolean) as string[]
  return codes.length > 0 && codes.every(code => NEVER_SENT.has(code)) ? new ApiError('offline') : new ApiError('unknown')
}

interface ErrorBody {
  error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] }
}

export function classify(status: number, body: ErrorBody | null): ApiError {
  const reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].map(item => item.reason ?? '')
  const message = body?.error?.message ?? ''
  const has = (...names: string[]) => reasons.some(reason => names.includes(reason))
  if (has('youtubeSignupRequired')) return new ApiError('no-channel')
  if (status === 401) return new ApiError('signin')
  if (has('quotaExceeded', 'dailyLimitExceeded')) return new ApiError('quota')
  if (status === 429 || has('rateLimitExceeded', 'userRateLimitExceeded', 'RATE_LIMIT_EXCEEDED')) return new ApiError('rate')
  if (has('accessNotConfigured', 'SERVICE_DISABLED')) return new ApiError('disabled')
  if (has('insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') || /insufficient authentication scopes/i.test(message)) return new ApiError('permission')
  // Other 409s ("the operation was aborted") say nothing about whether the channel is there.
  if (has('subscriptionDuplicate')) return new ApiError('duplicate')
  if (has('subscriptionForbidden') && /too many|maximum|limit/i.test(message)) return new ApiError('limit', message)
  if (status === 404 || status === 410) return new ApiError('not-found', message)
  if (status >= 500 || status === 408 || status === 409) return new ApiError('unknown', message)
  return new ApiError('rejected', message)
}

export interface TokenSource {
  /** force: the last token was refused, get a new one. */
  token(force: boolean): Promise<string>
  spend(units: number): void
}

interface SubscriptionItem {
  id?: string
  snippet?: { title?: string; publishedAt?: string; resourceId?: { channelId?: string }; thumbnails?: { default?: { url?: string }; medium?: { url?: string } } }
}

export interface Found {
  subId: string
  /** When the subscription was made; 0 when YouTube does not say. */
  since: number
}

export class YouTube {
  private readonly base: string
  private readonly source: TokenSource
  private readonly timeoutMs: number
  constructor(base: string, source: TokenSource, timeoutMs = 15_000) {
    this.base = base
    this.source = source
    this.timeoutMs = timeoutMs
  }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string>, body?: unknown): Promise<T | null> {
    const url = `${this.base}/${path}?${new URLSearchParams(params)}`
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.source.token(attempt > 0)
      const cost = method === 'GET' ? READ_COST : WRITE_COST
      this.source.spend(cost)
      let response: Response
      let data: unknown = null
      try {
        response = await fetch(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          signal: AbortSignal.timeout(this.timeoutMs),
          redirect: 'error',
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
        if (response.status !== 204) data = await response.json().catch(() => null)
      } catch (error) {
        const failure = networkError(error)
        if (failure.kind === 'offline') this.source.spend(-cost) // never left this computer
        throw failure
      }
      if (response.ok) return data as T | null
      const error = classify(response.status, data as ErrorBody | null)
      // 401 is refused before any work, so sending the same request again with a new token is safe.
      if (error.kind === 'signin' && attempt === 0) continue
      throw error
    }
  }

  async list(): Promise<Channel[]> {
    const found = new Map<string, Channel>()
    const seen = new Set<string>()
    let pageToken = ''
    do {
      const data = await this.call<{ items?: SubscriptionItem[]; nextPageToken?: string }>('GET', 'subscriptions', {
        part: 'snippet', mine: 'true', maxResults: '50', order: 'alphabetical', ...(pageToken ? { pageToken } : {}),
      })
      if (!data) throw new ApiError('unknown', 'empty answer')
      for (const item of data.items ?? []) {
        const id = item.snippet?.resourceId?.channelId
        if (!id || !item.id) continue
        found.set(id, {
          id, subId: item.id, title: item.snippet?.title || id,
          thumb: item.snippet?.thumbnails?.medium?.url ?? item.snippet?.thumbnails?.default?.url ?? '',
        })
      }
      pageToken = data.nextPageToken ?? ''
      if (pageToken && seen.has(pageToken)) throw new ApiError('unknown', 'repeating page')
      seen.add(pageToken)
    } while (pageToken)
    return [...found.values()]
  }

  /** This account's subscription to one channel, or null when it is not subscribed. */
  async find(channelId: string): Promise<Found | null> {
    const data = await this.call<{ items?: SubscriptionItem[] }>('GET', 'subscriptions', { part: 'snippet', mine: 'true', forChannelId: channelId })
    if (!data) throw new ApiError('unknown', 'empty answer')
    const item = data.items?.find(entry => entry.snippet?.resourceId?.channelId === channelId)
    return item?.id ? { subId: item.id, since: Date.parse(item.snippet?.publishedAt ?? '') || 0 } : null
  }

  async add(channelId: string): Promise<string> {
    const data = await this.call<{ id?: string }>('POST', 'subscriptions', { part: 'snippet' }, {
      snippet: { resourceId: { kind: 'youtube#channel', channelId } },
    })
    return data?.id ?? ''
  }

  async remove(subId: string): Promise<void> {
    await this.call('DELETE', 'subscriptions', { id: subId })
  }

  async myName(): Promise<string> {
    const data = await this.call<{ items?: { snippet?: { title?: string } }[] }>('GET', 'channels', { part: 'snippet', mine: 'true' })
    return data?.items?.[0]?.snippet?.title ?? ''
  }
}
