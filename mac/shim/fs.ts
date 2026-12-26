import { ask, Bytes } from './globals.ts'

type Data = string | Uint8Array
interface Info { file: boolean; size: number; mtimeMs: number; birthtimeMs: number }
const info = (item: Info) => ({ ...item, isFile: () => item.file })

export const mkdir = (path: string, _options?: unknown) => ask('mkdir', { path })
export const readdir = (path: string) => ask<string[]>('readdir', { path })
export const stat = async (path: string) => info(await ask<Info>('stat', { path }))
export const rename = (from: string, to: string) => ask('rename', { from, to })
export const rm = (path: string, _options?: unknown) => ask('rm', { path })
export const readFile = async (path: string) => Bytes.from(await ask<string>('read', { path }), 'base64')

/** 'wx' makes a new file, readable by this user only; it is on disk once `sync` resolves. */
export async function open(path: string, _flags: string, _mode?: number) {
  let waiting: Data | null = null
  return {
    stat: () => stat(path),
    readFile: async (_how: string) => (await readFile(path)).toString(),
    writeFile: async (data: Data) => { waiting = data },
    sync: async () => { if (waiting !== null) await ask('write', { path, data: (typeof waiting === 'string' ? Bytes.from(waiting) : new Bytes(waiting)).toString('base64') }) },
    close: async () => undefined,
  }
}
