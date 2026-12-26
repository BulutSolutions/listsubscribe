import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError } from '../types.ts'
import { MAX_KEY_FILE_BYTES, parseKeyFile, type ClientKey } from './credentials.ts'

const KEY_FILE = /^client_secret.*\.json$/i

export async function readKeyFile(path: string): Promise<ClientKey> {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_KEY_FILE_BYTES) throw new AppError('file-invalid', 'size')
    return parseKeyFile(await file.readFile('utf8'))
  } finally {
    await file.close()
  }
}

export interface FoundKey {
  path: string
  key: ClientKey
  /** Tells this very file apart from a later one with the same name. */
  mark?: string
}
const mark = (path: string, time: number) => `${time} ${path}`

/** Newest valid key file saved at or after `since`, other than `used` (already taken for the other account). Half-written files are skipped and picked up on the next look. */
export async function findNewKeyFile(folder: string, since: number, used?: string): Promise<FoundKey | null> {
  const names = (await readdir(folder)).filter(name => KEY_FILE.test(name))
  const fresh: { path: string; time: number }[] = []
  for (const name of names) {
    const path = join(folder, name)
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) continue
    // birthtime covers browsers that keep the server's older modified time
    const time = Math.max(info.mtimeMs, info.birthtimeMs)
    if (time >= since && mark(path, time) !== used) fresh.push({ path, time })
  }
  fresh.sort((a, b) => b.time - a.time)
  let webClient = false
  for (const { path, time } of fresh) {
    try {
      return { path, key: await readKeyFile(path), mark: mark(path, time) }
    } catch (error) {
      if (error instanceof AppError && error.code === 'file-web-client') webClient = true
    }
  }
  if (webClient) throw new AppError('file-web-client')
  return null
}

/** Looks once a second until a key file arrives or the signal aborts (then resolves null). */
export async function waitForKeyFile(folder: string, since: number, signal: AbortSignal, everyMs = 1000, used?: string): Promise<FoundKey | null> {
  while (!signal.aborted) {
    let found: FoundKey | null
    try {
      found = await findNewKeyFile(folder, since, used)
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError('download-blocked')
    }
    if (found) return signal.aborted ? null : found
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, everyMs)
      signal.addEventListener('abort', done)
    })
  }
  return null
}
