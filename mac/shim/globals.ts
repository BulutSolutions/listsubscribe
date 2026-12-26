/**
 * The few web and Node features the rules in src/main use, for the plain JavaScript engine inside macOS.
 * Everything that touches the outside world goes through `host`, which is written in Swift (mac/App.swift).
 */
export interface Host {
  /** Answers later with (error code, JSON). */
  ask(what: string, args: string, answer: (code: string | null, value: string) => void): void
  now(what: string, text: string): string
  timer(ms: number, repeat: boolean, run: () => void): number
  clear(id: number): void
  log(text: string): void
}
declare global { var host: Host }

export class HostError extends Error {
  readonly code: string
  constructor(code: string) { super(code); this.code = code }
}
export const ask = <T = undefined>(what: string, args: unknown = {}): Promise<T> => new Promise((resolve, reject) => {
  host.ask(what, JSON.stringify(args), (code, value) => (code ? reject(new HostError(code)) : resolve((value ? JSON.parse(value) : undefined) as T)))
})

// ---- bytes ----

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const VALUE = new Map([...ALPHABET].map((char, i) => [char, i]))
function toBase64(bytes: Uint8Array) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b, c] = [bytes[i]!, bytes[i + 1], bytes[i + 2]]
    out += ALPHABET[a >> 2]! + ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]!
      + (b === undefined ? '=' : ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!) + (c === undefined ? '=' : ALPHABET[c & 63]!)
  }
  return out
}
function fromBase64(text: string) {
  const bytes: number[] = []
  let hold = 0, bits = 0
  for (const char of text.replace(/-/g, '+').replace(/_/g, '/')) {
    const value = VALUE.get(char)
    if (value === undefined) continue
    hold = ((hold << 6) | value) & 0xffffff
    bits += 6
    if (bits >= 8) { bits -= 8; bytes.push((hold >> bits) & 255) }
  }
  return bytes
}
const utf8 = (text: string) => {
  const bytes: number[] = []
  encodeURIComponent(text.toWellFormed()).replace(/%([0-9A-F]{2})|([^%])/g, (_all, hex: string | undefined, char: string) => { bytes.push(hex ? parseInt(hex, 16) : char.charCodeAt(0)); return '' })
  return bytes
}

export class Bytes extends Uint8Array {
  static override from(value: unknown, how?: unknown): Bytes {
    if (typeof value !== 'string') return new Bytes(value as ArrayLike<number>)
    return new Bytes(how === 'base64' || how === 'base64url' ? fromBase64(value) : utf8(value))
  }
  static byteLength(text: string) { return utf8(text).length }
  override toString(how = 'utf8'): string {
    if (how === 'hex') return [...this].map(byte => byte.toString(16).padStart(2, '0')).join('')
    if (how === 'base64') return toBase64(this)
    if (how === 'base64url') return toBase64(this).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    return host.now('utf8', toBase64(this))
  }
}

// ---- addresses ----

const decode = (text: string) => { try { return decodeURIComponent(text.replace(/\+/g, ' ')) } catch { return text } }
const encode = (text: string) => encodeURIComponent(text).replace(/%20/g, '+').replace(/[!'()~]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
class Params {
  private readonly items: [string, string][]
  constructor(from: string | Record<string, string> = '') {
    this.items = typeof from === 'string'
      ? from.replace(/^\?/, '').split('&').filter(Boolean).map(part => { const [name = '', ...rest] = part.split('='); return [decode(name), decode(rest.join('='))] })
      : Object.entries(from)
  }
  get(name: string) { return this.items.find(item => item[0] === name)?.[1] ?? null }
  toString() { return this.items.map(([name, value]) => `${encode(name)}=${encode(value)}`).join('&') }
}
class Address {
  readonly origin: string
  readonly pathname: string
  search: string
  constructor(text: string, base?: string) {
    const whole = /^[a-z]+:\/\//i.test(text) ? text : base && text.startsWith('/') ? `${/^[a-z]+:\/\/[^/?#]+/i.exec(base)?.[0] ?? ''}${text}` : ''
    const parts = /^([a-z]+:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?/i.exec(whole)
    if (!parts) throw new TypeError('Invalid URL')
    this.origin = parts[1]!
    this.pathname = parts[2] || '/'
    this.search = parts[3] ?? ''
  }
  get searchParams() { return new Params(this.search) }
  toString() { return this.origin + this.pathname + (this.search && `?${this.search.replace(/^\?/, '')}`) }
}

// ---- stopping ----

type Listener = () => void
class Signal {
  aborted = false
  private listeners: { run: Listener; once: boolean }[] = []
  static timeout(ms: number) { const signal = new Signal(); setTimeout(() => signal.fire(), ms); return signal }
  addEventListener(_name: string, run: Listener, options?: { once?: boolean }) { this.listeners.push({ run, once: !!options?.once }) }
  removeEventListener(_name: string, run: Listener) { this.listeners = this.listeners.filter(item => item.run !== run) }
  fire() {
    if (this.aborted) return
    this.aborted = true
    for (const item of [...this.listeners]) item.run()
    this.listeners = []
  }
}
class Controller {
  readonly signal = new Signal()
  abort() { this.signal.fire() }
}

// ---- requests ----

let requests = 0
interface Options { method?: string; headers?: Record<string, string>; body?: string | Params; signal?: Signal; redirect?: string }
/** Fails like Node's fetch: the reason is in `cause.code`, so the rules can tell "never sent" from "maybe sent". */
async function send(url: string, options: Options = {}) {
  const id = (requests += 1)
  const { signal } = options
  const headers = { ...(options.body instanceof Params ? { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' } : {}), ...options.headers }
  const stop = () => host.now('stop', String(id))
  if (signal?.aborted) throw new Error('aborted')
  signal?.addEventListener('abort', stop)
  try {
    const { status, text } = await ask<{ status: number; text: string }>('fetch', { id, url, method: options.method ?? 'GET', headers, body: options.body?.toString() ?? null })
    if (status >= 300 && status < 400) throw new HostError('REDIRECT')
    return { status, ok: status >= 200 && status < 300, text: async () => text, json: async () => JSON.parse(text) as unknown }
  } catch (error) {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: (error as HostError).code } })
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

Object.assign(globalThis, {
  Buffer: Bytes, URL: Address, URLSearchParams: Params, AbortController: Controller, AbortSignal: Signal, fetch: send,
  setTimeout: (run: () => void, ms = 0) => host.timer(ms, false, run), setInterval: (run: () => void, ms = 0) => host.timer(ms, true, run),
  clearTimeout: (id?: number) => { if (id) host.clear(id) }, clearInterval: (id?: number) => { if (id) host.clear(id) },
  structuredClone: (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)) as unknown),
  console: Object.fromEntries(['log', 'error', 'warn'].map(name => [name, (...items: unknown[]) => host.log(items.map(String).join(' '))])),
})
