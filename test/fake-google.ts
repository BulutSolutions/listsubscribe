import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Person {
  sub: string
  email: string
  name: string
  /** channel id -> subscription id */
  subs: Map<string, string>
  /** channel id -> when it was subscribed here */
  since: Map<string, number>
}
/**
 * before: refuse without doing it. after: do it, then lose the answer.
 */
export type Fault =
  | { type: 'drop-before' } | { type: 'drop-after' } | { type: 'hang-after' } | { type: 'status'; status: number; reason?: string; message?: string }
interface Rule { match: (call: ApiCall) => boolean; fault: Fault; times: number }
export interface ApiCall { method: string; who: string; channel: string; path: string }

const READ = 'https://www.googleapis.com/auth/youtube.readonly'
const WRITE = 'https://www.googleapis.com/auth/youtube'

/** Google and YouTube on this computer, with the same rules for sign-in and the same ways of failing. */
export class FakeGoogle {
  readonly people = new Map<string, Person>()
  readonly calls: ApiCall[] = []
  readonly opened: string[] = []
  readonly problems: string[] = []
  /** The last page of the app itself that the browser showed. */
  browserShows = ''
  /** Who the person at the browser is, and what they do there. */
  user = 'mia'
  grants: 'all' | 'read-only' | 'nothing' | 'deny' | 'ignore' = 'all'
  downloads = ''
  downloadDelay = 0
  apiDelay = 0
  /** YouTube access of the project; the page behind the enable link turns it on when `enables` is set. */
  apiOn = true
  enables = true
  now: () => number = Date.now
  private readonly rules: Rule[] = []
  private readonly codes = new Map<string, { who: string; challenge: string; redirect: string; scope: string }>()
  private readonly access = new Map<string, { who: string; scope: string }>()
  private readonly refreshTokens = new Map<string, { who: string; scope: string }>()
  readonly revoked: string[] = []
  private server!: Server
  url = ''

  person(id: string, count: number, from = 0): Person {
    const person: Person = { sub: `sub-${id}`, email: `${id}@example.com`, name: id, subs: new Map(), since: new Map() }
    for (let i = from; i < from + count; i += 1) person.subs.set(channelId(i), `s-${id}-${i}`)
    this.people.set(id, person)
    return person
  }
  /** Channel numbers this person follows, for easy checking. */
  has(id: string) { return [...this.people.get(id)!.subs.keys()].map(key => Number(key.slice(2))).sort((a, b) => a - b) }
  writes() { return this.calls.filter(call => call.method !== 'GET') }
  fail(match: Partial<ApiCall>, fault: Fault, times = 1) {
    this.rules.push({ fault, times, match: call => Object.entries(match).every(([key, value]) => call[key as keyof ApiCall] === value) })
  }
  expireAccess() { this.access.clear() }
  revokeAll(who: string) {
    for (const map of [this.access, this.refreshTokens]) for (const [token, data] of map) if (data.who === who) map.delete(token)
  }

  async start() {
    this.server = createServer((req, res) => void this.route(req, res).catch(error => { this.problems.push(String(error)); res.destroy() }))
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }
  async stop() {
    this.server.closeAllConnections()
    await new Promise(resolve => this.server.close(resolve))
  }
  get urls() { return { auth: `${this.url}/auth`, token: `${this.url}/token`, revoke: `${this.url}/revoke`, api: `${this.url}/youtube/v3` } }

  keyFile(id = this.user) {
    return JSON.stringify({ installed: { client_id: `1234567890-${id}.apps.googleusercontent.com`, client_secret: `GOCSPX-secret-${id}`, project_id: `personal-mode-app-${id}`, redirect_uris: ['http://localhost'] } })
  }

  /** Plays the person: on the setup page they download the key, on the sign-in page they answer. */
  async visit(address: string) {
    this.opened.push(address)
    const url = new URL(address)
    if (url.pathname.includes('enableapi')) {
      if (this.enables) this.apiOn = true
      return
    }
    if (url.hostname.endsWith('google.com')) {
      if (this.downloads) setTimeout(() => void writeFile(join(this.downloads, `client_secret_${randomUUID()}.json`), this.keyFile()), this.downloadDelay)
      return
    }
    if (this.grants === 'ignore') return
    const q = url.searchParams
    for (const need of ['client_id', 'redirect_uri', 'state', 'code_challenge']) if (!q.get(need)) this.problems.push(`auth without ${need}`)
    if (q.get('code_challenge_method') !== 'S256') this.problems.push('PKCE is not S256')
    const back = new URL(q.get('redirect_uri')!)
    if (back.hostname !== '127.0.0.1') this.problems.push('redirect is not loopback')
    back.searchParams.set('state', q.get('state')!)
    if (this.grants === 'deny') back.searchParams.set('error', 'access_denied')
    else {
      const asked = q.get('scope')!.split(' ')
      const scope = asked.filter(item => this.grants === 'all' || !item.includes('youtube') || (this.grants === 'read-only' && item === READ)).join(' ')
      const code = randomUUID()
      this.codes.set(code, { who: this.user, challenge: q.get('code_challenge')!, redirect: q.get('redirect_uri')!, scope })
      back.searchParams.set('code', code)
    }
    this.browserShows = await fetch(back).then(reply => reply.text()).catch(() => '')
  }

  private async route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, this.url)
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = Buffer.concat(chunks).toString()
    const json = (status: number, data?: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)) }
    if (url.pathname === '/browser') { void this.visit(url.searchParams.get('url')!); return json(200, {}) }
    if (url.pathname === '/revoke') { this.revoked.push(new URLSearchParams(body).get('token')!); return json(200, {}) }
    if (url.pathname === '/token') return this.token(new URLSearchParams(body), json)
    if (url.pathname.startsWith('/youtube/v3/')) return this.youtube(req, url, body, res, json)
    json(404)
  }

  private token(form: URLSearchParams, json: (status: number, data?: unknown) => void) {
    const issue = (who: string, scope: string, extra: object) => {
      const token = `at-${randomUUID()}`
      this.access.set(token, { who, scope })
      json(200, { access_token: token, expires_in: 3600, scope, token_type: 'Bearer', ...extra })
    }
    if (form.get('grant_type') === 'refresh_token') {
      const saved = this.refreshTokens.get(form.get('refresh_token')!)
      return saved ? issue(saved.who, saved.scope, {}) : json(400, { error: 'invalid_grant' })
    }
    const code = this.codes.get(form.get('code')!)
    this.codes.delete(form.get('code')!)
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
    if (!code || code.challenge !== challenge || code.redirect !== form.get('redirect_uri') || !form.get('client_secret')) return json(400, { error: 'invalid_grant' })
    const refresh = `rt-${randomUUID()}`
    this.refreshTokens.set(refresh, { who: code.who, scope: code.scope })
    const person = this.people.get(code.who)!
    const claims = Buffer.from(JSON.stringify({ sub: person.sub, email: person.email })).toString('base64url')
    issue(code.who, code.scope, { refresh_token: refresh, id_token: `e30.${claims}.x` })
  }

  private async youtube(req: IncomingMessage, url: URL, body: string, res: ServerResponse, json: (status: number, data?: unknown) => void) {
    const refuse = (status: number, reason: string, message = reason) => json(status, { error: { code: status, message, errors: [{ reason, message }] } })
    const access = this.access.get((req.headers.authorization ?? '').replace('Bearer ', ''))
    if (!access) return refuse(401, 'authError')
    const person = this.people.get(access.who)!
    const path = url.pathname.split('/').pop()!
    const subId = url.searchParams.get('id')
    const channel = req.method === 'POST' ? (JSON.parse(body) as { snippet: { resourceId: { channelId: string } } }).snippet.resourceId.channelId
      : req.method === 'DELETE' ? ([...person.subs].find(([, id]) => id === subId)?.[0] ?? '') : (url.searchParams.get('forChannelId') ?? '')
    const call: ApiCall = { method: req.method!, who: access.who, channel, path }
    this.calls.push(call)
    if (this.apiDelay) await new Promise(resolve => setTimeout(resolve, this.apiDelay))
    if (!this.apiOn) return refuse(403, 'accessNotConfigured')
    const rule = this.rules.find(item => item.times > 0 && item.match(call))
    if (rule) {
      rule.times -= 1
      if (rule.fault.type === 'drop-before') return void res.destroy()
      if (rule.fault.type === 'status') return refuse(rule.fault.status, rule.fault.reason ?? 'backendError', rule.fault.message)
    }
    const scopes = access.scope.split(' ')
    if (!scopes.includes(WRITE) && (req.method !== 'GET' || !scopes.includes(READ))) return refuse(403, 'insufficientPermissions')
    let answer: () => void
    if (path === 'channels') answer = () => json(200, { items: [{ snippet: { title: person.name } }] })
    else if (req.method === 'POST') {
      if (person.subs.has(channel)) return refuse(400, 'subscriptionDuplicate')
      const id = `n-${randomUUID()}`
      person.subs.set(channel, id)
      person.since.set(channel, this.now())
      answer = () => json(200, { id })
    } else if (req.method === 'DELETE') {
      if (!channel) return refuse(404, 'subscriptionNotFound')
      person.subs.delete(channel)
      answer = () => { res.writeHead(204); res.end() }
    } else {
      const all = [...person.subs].filter(([id]) => !channel || id === channel)
      const at = Number(url.searchParams.get('pageToken') ?? 0)
      const items = all.slice(at, at + 50).map(([id, sub]) => ({ id: sub, snippet: { title: `Kanal ${id.slice(2)}`, publishedAt: new Date(person.since.get(id) ?? Date.UTC(2020, 0)).toISOString(), resourceId: { channelId: id }, thumbnails: {} } }))
      answer = () => json(200, { items, ...(at + 50 < all.length ? { nextPageToken: String(at + 50) } : {}) })
    }
    if (rule?.fault.type === 'drop-after') return void res.destroy()
    if (rule?.fault.type === 'hang-after') return
    answer()
  }
}

export const channelId = (i: number) => `UC${String(i).padStart(5, '0')}`
