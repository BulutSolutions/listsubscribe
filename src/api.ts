import type { AppErrorCode, AppState, Slot, StartRequest } from './types.ts'

/** Everything the window can ask the app to do. No tokens, keys or file contents ever cross this line. */
export interface Commands {
  state(): AppState
  connect(slot: Slot): void
  pickFile(slot: Slot): void
  useFile(slot: Slot, path: string): void
  cancelConnect(slot: Slot): void
  refresh(slot: Slot): void
  enableApi(slot: Slot): void
  disconnect(slot: Slot): void
  /** Opens Google's own count of what the project has used. */
  openUsage(slot: Slot): void
  start(request: StartRequest): void
  pause(): void
  resume(): void
  stop(): void
  retry(): void
  undo(): void
  dismiss(): void
  showBackups(): void
}
export type CommandName = keyof Commands
export type Reply<T> = { ok: true; value: T } | { ok: false; code: AppErrorCode }

export interface Bridge {
  call<N extends CommandName>(name: N, ...args: Parameters<Commands[N]>): Promise<Reply<ReturnType<Commands[N]>>>
  onState(listener: (state: AppState) => void): void
  pathOf(file: File): string
}
