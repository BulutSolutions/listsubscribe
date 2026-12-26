import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

type Tree = string | Tree[] | { [key: string]: Tree }
const read = (name: string) => JSON.parse(readFileSync(new URL(`../src/text/${name}.json`, import.meta.url), 'utf8'))
const languages = read('languages') as [string, string][]
const en = read('en') as Record<string, Tree>
const COUNTED = new Set(['count', 'left', 'spends', 'undoCost', 'syncDiff', 'syncAsk', 'picked', 'copyGo', 'moveGo', 'limited', 'dropAsk', 'moveAsk', 'waitText', 'stuck', 'finished.copy', 'finished.move', 'finished.drop', 'finished.sync', 'finished.undo'])
const holes = (line: string) => [...new Set(line.match(/\{\w+\}/g) ?? [])].sort().join()
const isTree = (value: Tree): value is { [key: string]: Tree } => typeof value === 'object' && !Array.isArray(value)

test('the list and the files name the same languages', () => {
  assert.deepEqual(readdirSync(new URL('../src/text', import.meta.url)).filter(name => name !== 'languages.json').sort(), languages.map(([code]) => `${code}.json`).sort())
  assert.equal(languages[0]![0], 'en')
})

for (const [code] of languages) test(`${code} is complete`, () => {
  const words = read(code), problems: string[] = []
  const forms = new Set<string>(new Intl.PluralRules(code).resolvedOptions().pluralCategories)
  const compare = (mine: Tree | undefined, model: Tree, path: string) => {
    if (mine === undefined) return void problems.push(`${path}: missing`)
    if (COUNTED.has(path)) {
      const own = typeof mine === 'string' ? { other: mine } : mine as Record<string, string>
      const wanted = holes(typeof model === 'string' ? model : (model as Record<string, string>).other!)
      if (typeof mine !== 'string') {
        for (const form of Object.keys(own)) if (!forms.has(form)) problems.push(`${path}: no form "${form}" in this language`)
        for (const form of forms) if (!own[form]) problems.push(`${path}: form "${form}" missing`)
      }
      for (const [form, line] of Object.entries(own)) {
        // "one channel" may leave the number out; every name has to stay.
        const missing = wanted.split(',').filter(hole => hole && !line.includes(hole) && !(hole === '{n}' && ['zero', 'one', 'two'].includes(form)))
        const extra = holes(line).split(',').filter(hole => hole && !wanted.includes(hole))
        if (missing.length || extra.length) problems.push(`${path}.${form}: ${missing} missing, ${extra} extra`)
      }
      return
    }
    if (typeof model === 'string') {
      if (typeof mine !== 'string' || !mine.trim()) problems.push(`${path}: empty`)
      else if (holes(mine) !== holes(model)) problems.push(`${path}: has ${holes(mine)}, needs ${holes(model)}`)
    } else if (Array.isArray(model)) {
      if (!Array.isArray(mine) || mine.length !== model.length) problems.push(`${path}: other length`)
      else model.forEach((item, i) => compare(mine[i], item, `${path}.${i}`))
    } else if (!isTree(mine)) problems.push(`${path}: not an object`)
    else {
      for (const key of Object.keys(model)) compare(mine[key], model[key]!, path ? `${path}.${key}` : key)
      for (const key of Object.keys(mine)) if (!(key in model)) problems.push(`${path}.${key}: unknown`)
    }
  }
  const mine = words
  compare(mine, en, '')
  const raw = JSON.stringify(mine)
  for (const word of ['—', '<', '>', '&', '  ']) if (raw.includes(word)) problems.push(`contains "${word}"`)
  if (!words.errors['file-invalid'].includes('Download JSON') || !words.errors['file-web-client'].includes('Desktop app')) problems.push('a Google label was translated')
  if (!words.errors['api-disabled'].includes(words.openEnable)) problems.push('errors.api-disabled quotes another button name')
  assert.deepEqual(problems, [])
})
