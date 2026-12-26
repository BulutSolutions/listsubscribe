import { WRITE_COST } from './youtube.ts'

export const DAILY_UNITS = 10_000
const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
/** Google resets quota at midnight Pacific Time, daylight saving included. */
export const pacificDay = (now: number) => pacific.format(now)

/** The moment the next Pacific day starts. */
export function nextReset(now: number): number {
  const today = pacificDay(now)
  let early = now, late = now + 26 * 3_600_000
  while (late - early > 1) {
    const middle = Math.floor((early + late) / 2)
    if (pacificDay(middle) === today) early = middle
    else late = middle
  }
  return late
}

export type Ledger = Record<string, { day: string; units: number }>

/** Our own count of what each account used today. Google has the last word: a quota error sets the account to empty. */
export class Quota {
  private readonly ledger: Ledger
  private readonly now: () => number
  constructor(ledger: Ledger = {}, now: () => number = Date.now) {
    this.ledger = ledger
    this.now = now
  }
  private entry(account: string) {
    const day = pacificDay(this.now())
    const current = this.ledger[account]
    return current?.day === day ? current : (this.ledger[account] = { day, units: 0 })
  }
  /** Allowance belongs to the Google project; earlier versions counted per account. */
  adopt(account: string, project: string) {
    const old = this.ledger[account]
    if (old && !this.ledger[project]) this.ledger[project] = old
    delete this.ledger[account]
  }
  spend(account: string, units: number) {
    const entry = this.entry(account)
    entry.units = Math.max(0, Math.min(DAILY_UNITS, entry.units + units))
  }
  exhaust(account: string) {
    this.entry(account).units = DAILY_UNITS
  }
  /** Changes (subscribe or unsubscribe) left today. */
  left(account: string): number {
    return Math.floor((DAILY_UNITS - this.entry(account).units) / WRITE_COST)
  }
  snapshot(): Ledger {
    return structuredClone(this.ledger)
  }
}
