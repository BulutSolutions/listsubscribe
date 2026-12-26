import type { CommandName, Commands, Reply } from '../api.ts'
import { AppError, type Slot, type StartRequest } from '../types.ts'
import type { Controller } from './controller.ts'
import { toAppError } from './session.ts'

const CHANNEL_ID = /^[\w-]{1,64}$/
const bad = () => new AppError('bad-request')

export function asSlot(value: unknown): Slot {
  if (value !== 'A' && value !== 'B') throw bad()
  return value
}

export function asRequest(value: unknown): StartRequest {
  const { kind, from, ids } = (value ?? {}) as Record<string, unknown>
  if (kind === 'sync') return { kind }
  if (kind !== 'copy' && kind !== 'move' && kind !== 'drop') throw bad()
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 10_000 || !ids.every(id => typeof id === 'string' && CHANNEL_ID.test(id))) throw bad()
  return { kind, from: asSlot(from), ids: [...new Set(ids as string[])] }
}

export interface Shell {
  pickFile(): Promise<string | null>
  showFolder(path: string): Promise<void>
}

/** Checks every request from the window before it reaches the controller. */
export function commandHandler(controller: Controller, shell: Shell) {
  const handlers: { [N in CommandName]: (...args: unknown[]) => unknown } = {
    state: () => controller.state(),
    connect: slot => controller.connect(asSlot(slot)),
    pickFile: async slot => {
      const place = asSlot(slot)
      const path = await shell.pickFile()
      if (path) await controller.useFile(place, path)
    },
    useFile: (slot, path) => {
      if (typeof path !== 'string' || !path.toLowerCase().endsWith('.json')) throw new AppError('file-invalid')
      return controller.useFile(asSlot(slot), path)
    },
    cancelConnect: slot => controller.cancelConnect(asSlot(slot)),
    refresh: slot => controller.refresh(asSlot(slot)),
    enableApi: slot => controller.openEnableApi(asSlot(slot)),
    openUsage: slot => controller.openUsage(asSlot(slot)),
    disconnect: slot => controller.disconnect(asSlot(slot)),
    start: request => controller.start(asRequest(request)),
    pause: () => controller.engine.pause(),
    resume: () => controller.resume(),
    stop: () => controller.engine.stop(),
    retry: () => controller.retry(),
    undo: () => controller.undo(),
    dismiss: () => controller.engine.dismiss(),
    showBackups: () => shell.showFolder(controller.backupFolder),
  }
  return async (name: unknown, args: unknown[]): Promise<Reply<unknown>> => {
    try {
      if (typeof name !== 'string' || !Object.hasOwn(handlers, name)) throw bad()
      const value = await handlers[name as CommandName](...args)
      return { ok: true, value: name === 'state' ? value : undefined } as Reply<ReturnType<Commands[CommandName]>>
    } catch (error) {
      return { ok: false, code: toAppError(error).code }
    }
  }
}
