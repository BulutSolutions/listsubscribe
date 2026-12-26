import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { AppError } from '../types.ts'
import type { ClientKey } from './credentials.ts'

export interface GoogleUrls {
  auth: string
  token: string
  revoke: string
  api: string
}

export const GOOGLE: GoogleUrls = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  api: 'https://www.googleapis.com/youtube/v3',
}

export const READ_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly'
export const WRITE_SCOPE = 'https://www.googleapis.com/auth/youtube'

export interface Tokens {
  accessToken: string
  expiresAt: number
  refreshToken: string | null
  scopes: string[]
  sub: string
  email: string
}

const b64 = (bytes: Buffer) => bytes.toString('base64url')
const same = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

const page = (title: string, text: string) => `<!doctype html><html><meta charset="utf-8"><title>ListSubscribe</title>
<style>body{font:18px/1.5 system-ui;background:#f6ebc8;color:#0f3640;display:grid;place-content:center;min-height:100vh;margin:0;text-align:center}h1{margin:0}</style>
<h1 dir="auto">${title}</h1><p dir="auto">${text}</p></html>`

export type PageWords = Record<'given' | 'givenText' | 'refused' | 'refusedText' | 'bad' | 'badText', string>
const ENGLISH: PageWords = {
  given: 'Permission given', givenText: 'ListSubscribe continues by itself. You can close this tab.', refused: 'Permission was not given', refusedText: 'Go back to ListSubscribe and try again.',
  bad: 'This link is not valid', badText: 'Go back to ListSubscribe.',
}

export interface SignInOptions {
  words?: () => Promise<PageWords>
  urls: GoogleUrls
  key: ClientKey
  loginHint?: string
  openBrowser: (url: string) => Promise<void>
  signal: AbortSignal
  timeoutMs?: number
}

/**
 * Sign-in in the user's own browser. Google returns to a one-time address on this computer (RFC 8252) and the code
 * only works together with the PKCE verifier kept in memory here.
 */
export async function signIn(options: SignInOptions): Promise<Tokens> {
  const { urls, key, signal } = options
  if (signal.aborted) throw new AppError('signin-cancelled')
  const words = { ...ENGLISH, ...await options.words?.().catch(() => undefined) }
  const verifier = b64(randomBytes(48))
  const state = b64(randomBytes(24))
  const server = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`
    const answer = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new AppError('signin-timeout')), options.timeoutMs ?? 5 * 60_000)
      const cancel = () => reject(new AppError('signin-cancelled'))
      if (signal.aborted) cancel() // cancelled while the local address was opening
      signal.addEventListener('abort', cancel, { once: true })
      server.once('close', () => { clearTimeout(timer); signal.removeEventListener('abort', cancel) })
      server.on('request', (req, res) => {
        const send = (status: number, body: string) =>
          res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end(body)
        let url: URL
        try { url = new URL(req.url ?? '/', redirect) } catch { return void send(404, page(words.bad, words.badText)) }
        // Anything without our secret state (a scan, another page, an old tab) is ignored and sign-in keeps waiting.
        if (req.method !== 'GET' || url.pathname !== '/callback' || !same(url.searchParams.get('state') ?? '', state)) {
          return void send(404, page(words.bad, words.badText))
        }
        const code = url.searchParams.get('code')
        if (code) {
          send(200, page(words.given, words.givenText))
          resolve(code)
        } else {
          send(200, page(words.refused, words.refusedText))
          const error = url.searchParams.get('error')
          reject(new AppError(error === 'access_denied' ? 'signin-cancelled' : error === 'client_user_mismatch' ? 'wrong-google-account' : 'signin-failed'))
        }
      })
    })
    answer.catch(() => undefined)
    const url = new URL(urls.auth)
    url.search = new URLSearchParams({
      client_id: key.clientId,
      redirect_uri: redirect,
      response_type: 'code',
      // Everything at once, so the first copy starts without another visit to Google.
      scope: ['openid', 'email', READ_SCOPE, WRITE_SCOPE].join(' '),
      state,
      code_challenge: b64(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
      ...(options.loginHint ? { login_hint: options.loginHint } : {}),
    }).toString()
    await options.openBrowser(url.toString())
    const code = await answer
    const tokens = await requestToken(urls, {
      grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier,
      client_id: key.clientId, client_secret: key.clientSecret,
    })
    const { sub, email } = readIdentity(tokens.id_token)
    return { ...toAccess(tokens), refreshToken: tokens.refresh_token ?? null, sub, email }
  } finally {
    server.close()
    server.closeIdleConnections()
  }
}

export async function refresh(urls: GoogleUrls, key: ClientKey, refreshToken: string): Promise<Pick<Tokens, 'accessToken' | 'expiresAt' | 'scopes'>> {
  return toAccess(await requestToken(urls, {
    grant_type: 'refresh_token', refresh_token: refreshToken, client_id: key.clientId, client_secret: key.clientSecret,
  }))
}

export async function revoke(urls: GoogleUrls, refreshToken: string): Promise<void> {
  await fetch(urls.revoke, { method: 'POST', body: new URLSearchParams({ token: refreshToken }), signal: AbortSignal.timeout(8000) })
}

interface TokenResponse {
  access_token: string
  expires_in: number
  refresh_token?: string
  scope?: string
  id_token?: string
}

async function requestToken(urls: GoogleUrls, body: Record<string, string>): Promise<TokenResponse> {
  let response: Response
  let data: (Partial<TokenResponse> & { error?: string }) | null
  try {
    response = await fetch(urls.token, { method: 'POST', body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000) })
    data = (await response.json().catch(() => null)) as typeof data
  } catch {
    throw new AppError('offline')
  }
  if (response.status >= 500 || response.status === 429) throw new AppError('offline', `token ${response.status}`)
  if (!response.ok || typeof data?.access_token !== 'string') {
    // invalid_grant: revoked, expired or password changed. invalid_client: the project was deleted.
    const expired = data?.error === 'invalid_grant' || data?.error === 'invalid_client' || data?.error === 'deleted_client'
    throw new AppError(expired ? 'signin-expired' : 'signin-failed', data?.error)
  }
  return data as TokenResponse
}

const toAccess = (tokens: TokenResponse) => ({
  accessToken: tokens.access_token,
  expiresAt: Date.now() + (Number(tokens.expires_in) || 0) * 1000,
  scopes: (tokens.scope ?? '').split(' ').filter(Boolean),
})

/** The id token comes straight from Google over TLS, so its signature does not need checking (OpenID Connect 3.1.3.7). */
function readIdentity(idToken: string | undefined): { sub: string; email: string } {
  try {
    const data = JSON.parse(Buffer.from(idToken!.split('.')[1]!, 'base64url').toString('utf8')) as { sub?: unknown; email?: unknown }
    if (typeof data.sub === 'string' && data.sub) return { sub: data.sub, email: typeof data.email === 'string' ? data.email : '' }
  } catch { /* handled below */ }
  throw new AppError('signin-failed', 'no identity')
}
