import { Bytes } from './globals.ts'

export const randomUUID = () => host.now('uuid', '')
export const randomBytes = (count: number) => Bytes.from(host.now('random', String(count)), 'base64')
export const createHash = (_name: 'sha256') => {
  let text = ''
  const hash = { update: (more: string) => { text += more; return hash }, digest: () => Bytes.from(host.now('sha256', text), 'base64') }
  return hash
}
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array) => {
  let different = a.length ^ b.length
  for (let i = 0; i < a.length; i += 1) different |= a[i]! ^ (b[i] ?? 0)
  return different === 0
}
