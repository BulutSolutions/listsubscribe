import type { OpKind, OpState, Slot } from './types.ts'

/** What Google gives a project per day: 10,000 units, 50 for every channel added or removed. */
export const DAILY_CHANGES = 200

type Priced = { kind: OpKind; from: Slot | null; to: Slot | null; state?: OpState }

/** Changes each account pays: adding is paid by the account that gets the channel, removing by the one that loses it. */
export function costOf(ops: Priced[]): Record<Slot, number> {
  const need = { A: 0, B: 0 }
  for (const op of ops) {
    const addDone = op.state === 'added' || op.state === 'removing'
    if (op.kind !== 'drop' && op.to && !addDone) need[op.to] += 1
    if ((op.kind === 'move' || op.kind === 'drop') && op.from) need[op.from] += 1
  }
  return need
}

/** The part that today's allowance covers completely, in order. The window shows exactly this and the app runs exactly this. */
export function fit<T extends Priced>(ops: T[], left: Record<Slot, number>, shared: boolean): T[] {
  const room = { ...left }
  return ops.filter(op => {
    const need = costOf([op])
    if (!covers(need, room, shared)) return false
    const both = need.A + need.B
    room.A -= shared ? both : need.A
    room.B -= shared ? both : need.B
    return true
  })
}

/** shared: both accounts use the same Google project, so there is only one allowance. */
export function covers(need: Record<Slot, number>, left: Record<Slot, number>, shared: boolean): boolean {
  if (shared) return need.A + need.B <= left.A
  return (need.A === 0 || need.A <= left.A) && (need.B === 0 || need.B <= left.B)
}
