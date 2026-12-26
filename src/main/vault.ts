import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { AppError, type Slot } from '../types.ts'
import type { ClientKey } from './credentials.ts'
import { readOrNull, writeAtomic } from './files.ts'

export interface StoredAccount {
  key: ClientKey
  /** Absent until the user has signed in. */
  login?: { sub: string; email: string; name: string; refreshToken: string; canWrite: boolean }
}

export interface Cipher {
  available(): Promise<boolean>
  encrypt(text: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<string>
}

/** One encrypted file. Refuses to store anything when the system keychain is not available. */
export class SecretFile<T> {
  private readonly path: string
  private readonly cipher: Cipher
  constructor(path: string, cipher: Cipher) {
    this.path = path
    this.cipher = cipher
  }
  async load(): Promise<T | null> {
    const data = await readOrNull(this.path)
    if (!data) return null
    try {
      return JSON.parse(await this.cipher.decrypt(data)) as T
    } catch {
      // Keychain access refused, or the file came from another computer. Keep the file; the user can connect again.
      throw new AppError('storage', 'cannot unlock')
    }
  }
  async save(value: T): Promise<void> {
    if (!(await this.cipher.available())) throw new AppError('storage', 'no keychain')
    try {
      await writeAtomic(this.path, await this.cipher.encrypt(JSON.stringify(value)))
    } catch {
      throw new AppError('storage', 'cannot save')
    }
  }
  async clear(): Promise<void> {
    await rm(this.path, { force: true })
  }
}

/** The two accounts, one encrypted file each. */
export class Vault {
  private readonly files: Record<Slot, SecretFile<StoredAccount>>
  constructor(folder: string, cipher: Cipher) {
    const file = (slot: Slot) => new SecretFile<StoredAccount>(join(folder, `account-${slot}.bin`), cipher)
    this.files = { A: file('A'), B: file('B') }
  }
  load(slot: Slot) { return this.files[slot].load() }
  save(slot: Slot, account: StoredAccount) { return this.files[slot].save(account) }
  clear(slot: Slot) { return this.files[slot].clear() }
}
