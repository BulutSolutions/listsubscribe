import ar from '../text/ar.json' with { type: 'json' }
import de from '../text/de.json' with { type: 'json' }
import en from '../text/en.json' with { type: 'json' }
import es from '../text/es.json' with { type: 'json' }
import fr from '../text/fr.json' with { type: 'json' }
import hi from '../text/hi.json' with { type: 'json' }
import id from '../text/id.json' with { type: 'json' }
import it from '../text/it.json' with { type: 'json' }
import ja from '../text/ja.json' with { type: 'json' }
import ko from '../text/ko.json' with { type: 'json' }
import nl from '../text/nl.json' with { type: 'json' }
import pl from '../text/pl.json' with { type: 'json' }
import pt from '../text/pt.json' with { type: 'json' }
import ru from '../text/ru.json' with { type: 'json' }
import th from '../text/th.json' with { type: 'json' }
import tr from '../text/tr.json' with { type: 'json' }
import uk from '../text/uk.json' with { type: 'json' }
import vi from '../text/vi.json' with { type: 'json' }
import zhHans from '../text/zh-Hans.json' with { type: 'json' }
import zhHant from '../text/zh-Hant.json' with { type: 'json' }
import type { AppErrorCode, BlockReason, JobLabel } from '../types.ts'

/** A sentence, or one per plural form of `n` (Intl.PluralRules names them). */
type Plural = string | { [form in Intl.LDMLPluralRule]?: string }
type Words = typeof en
/** Every language has every key of en.json (test/text.test.ts checks); only the plural forms differ. */
const TABLES = { ar, de, en, es, fr, hi, id, it, ja, ko, nl, pl, pt, ru, th, tr, uk, vi, 'zh-Hans': zhHans, 'zh-Hant': zhHant } as unknown as Record<string, Words>

const asked = new URLSearchParams(location.search).get('lang') ?? ''
/** For the page and for numbers, dates and capital letters. */
export const language = Object.hasOwn(TABLES, asked) ? asked : 'en'
export const rightToLeft = language === 'ar'

const words = TABLES[language]!
const rules = new Intl.PluralRules(language)

/** Puts names and numbers into a sentence. Names keep their own reading direction. */
function put(sentence: Plural, values: Record<string, string | number> = {}): string {
  const line = typeof sentence === 'string' ? sentence : sentence[rules.select(Number(values.n))] ?? sentence.other ?? ''
  return line.replace(/\{(\w+)\}/g, (_, key: string) => (typeof values[key] === 'string' && rightToLeft ? `\u2068${values[key]}\u2069` : String(values[key])))
}

export const text = {
  ...words,
  introSteps: words.introSteps as [string, string][],
  privacyFacts: words.privacyFacts as [string, string][],
  count: (n: number) => put(words.count, { n }), left: (n: number) => put(words.left, { n }),
  spends: (n: number, rest: number) => put(words.spends, { n, rest }), undoCost: (n: number) => put(words.undoCost, { n }),
  when: (tomorrow: boolean, time: string) => put(tomorrow ? words.tomorrowAt : words.todayAt, { time }), renews: (when: string) => put(words.renews, { when }),
  syncDiff: (n: number) => put(words.syncDiff, { n }), syncAsk: (n: number) => put(words.syncAsk, { n }),
  picked: (n: number) => put(words.picked, { n }), copyGo: (n: number) => put(words.copyGo, { n }), moveGo: (n: number) => put(words.moveGo, { n }),
  limited: (n: number, rest: number, when: string) => put(words.limited, { n, rest, when }), leaves: (who: string) => put(words.leaves, { who }),
  dropAsk: (n: number, who: string) => put(words.dropAsk, { n, who }), moveAsk: (n: number, from: string, to: string) => put(words.moveAsk, { n, from, to }),
  disconnectAsk: (who: string) => put(words.disconnectAsk, { who }),
  finished: (label: JobLabel, n: number) => put(words.finished[label], { n }), okLast: (name: string) => put(words.okLast, { name }),
  waitText: (n: number, when: string) => put(words.waitText, { n, when }), stuck: (n: number) => put(words.stuck, { n }),
  reason: words.reason as Record<string, string>,
  blocked: words.blocked as Record<BlockReason, string>,
  errors: words.errors as Record<AppErrorCode, string>,
}
