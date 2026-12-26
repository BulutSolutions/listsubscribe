import { ask } from './globals.ts'

interface Request { method: string; url: string; headers: Record<string, string> }
type Run = (...args: never[]) => void
const servers = new Map<number, (request: Request, id: number) => void>()
/** Called from Swift for every request to a one-time address. */
export const arrived = (server: number, id: number, request: string) => servers.get(server)?.(JSON.parse(request) as Request, id)

/** Only what sign-in needs: one address on this computer that Google's page returns to. */
export function createServer() {
  const listeners: Record<string, Run[]> = {}
  const emit = (name: string, ...args: unknown[]) => { for (const run of listeners[name] ?? []) (run as (...all: unknown[]) => void)(...args) }
  let id = 0, port = 0
  const server = {
    on(name: string, run: Run) { (listeners[name] ??= []).push(run); return server },
    once(name: string, run: Run) { return server.on(name, run) },
    listen(_port: number, _host: string, ready: () => void) {
      ask<{ id: number; port: number }>('listen').then(made => {
        ({ id, port } = made)
        servers.set(id, (request, answer) => {
          let status = 200, headers: Record<string, string> = {}
          const response = {
            writeHead(code: number, more: Record<string, string>) { status = code; headers = more; return response },
            end(body: string) { void ask('respond', { id: answer, status, headers, body }).catch(() => undefined) },
          }
          emit('request', request, response)
        })
        ready()
      }, error => emit('error', error))
    },
    address: () => ({ port }),
    close() { servers.delete(id); if (id) void ask('unlisten', { id }).catch(() => undefined); emit('close') },
    closeIdleConnections() { /* Swift closes each connection after its answer */ },
  }
  return server
}
