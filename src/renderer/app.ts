import type { Bridge, CommandName, Commands } from '../api.ts'
import { costOf, DAILY_CHANGES, fit } from '../cost.ts'
import { otherSlot, SLOTS, type AppState, type Channel, type Op, type Slot } from '../types.ts'
import { intro } from './intro.ts'
import { language, rightToLeft, text as t } from './text.ts'

declare global {
  interface Window { listsubscribe: Bridge }
}

const $ = <E extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) => root.querySelector<E>(selector)!
const esc = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
const lower = (value: string) => value.toLocaleLowerCase(language)
const still = matchMedia('(prefers-reduced-motion: reduce)')
document.documentElement.lang = language
// The left account stays on the left in every language; only the words run the other way.
if (rightToLeft) document.documentElement.classList.add('rtl')
$('#foot').textContent = t.foot
$('#canal').setAttribute('aria-label', t.transfer)
for (const slot of SLOTS) $(`#${slot}`).setAttribute('aria-label', t.side[slot])

type Filter = 'all' | 'only' | 'both'
type Ask = null | { kind: 'move' | 'drop' | 'sync' | 'left' | 'privacy' } | { kind: 'disconnect'; slot: Slot }

let state: AppState
const view = {
  source: 'A' as Slot, picked: new Set<string>(), mode: 'copy' as 'copy' | 'move', ask: null as Ask, notice: '', leftOf: 'A' as Slot,
  query: { A: '', B: '' }, filter: { A: 'all', B: 'all' } as Record<Slot, Filter>,
}
/** Confirmed by YouTube, but still on its way across the screen. */
const landing: Record<Slot, Set<string>> = { A: new Set(), B: new Set() }
const tiles: Record<Slot, Map<string, HTMLButtonElement>> = { A: new Map(), B: new Map() }
const frames: Record<Slot, string> = { A: '', B: '' }
const members: Record<Slot, Set<string>> = { A: new Set(), B: new Set() }

async function ask<N extends CommandName>(name: N, ...args: Parameters<Commands[N]>) {
  const reply = await window.listsubscribe.call(name, ...args)
  // Problems with connecting show on their own side; a cancelled permission needs no message.
  if (!reply.ok && reply.code !== 'signin-cancelled') { view.notice = t.errors[reply.code]; draw() }
  return reply
}

// ---- pictures ----

const HUES = ['#e4405f', '#0b8f6a', '#6b4eff', '#f07f13', '#0f6fd6', '#b3277f', '#2b2f77', '#17808f']
const THUMB = /^https:\/\/yt3\.(ggpht|googleusercontent)\.com\//
function picture(channel: Pick<Channel, 'id' | 'title' | 'thumb'>) {
  let hash = 7
  for (const char of channel.id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  const [a, b, k] = [HUES[hash % 8], HUES[(hash >> 3) % 8], (hash >> 6) % 4]
  const shape = [`<circle cx="22" cy="42" r="19" fill="${b}"/>`, `<path d="M0 54V26L54 54Z" fill="${b}"/>`, `<rect x="27" width="27" height="54" fill="${b}"/>`, `<path d="M0 28q14-12 27 0t27 0V54H0Z" fill="${b}"/>`][k]
  const letter = [...channel.title.trim()][0]?.toLocaleUpperCase(language) ?? '?'
  return `<svg viewBox="0 0 54 54" aria-hidden="true"><rect width="54" height="54" fill="${a}"/>${shape}<text x="27" y="37" text-anchor="middle" font-family="Gabarito" font-weight="800" font-size="28" fill="#fff">${esc(letter)}</text></svg>${THUMB.test(channel.thumb) ? `<img src="${esc(channel.thumb)}" alt="" loading="lazy" draggable="false">` : ''}`
}
document.addEventListener('error', event => { if (event.target instanceof HTMLImageElement) event.target.remove() }, true)

// ---- what is where ----

const ready = (slot: Slot) => state.accounts[slot].stage === 'ready'
const nameOf = (slot: Slot) => state.accounts[slot].name
const working = () => state.job?.status === 'running'
const jobOpen = () => !!state.job && state.job.status !== 'done'
const has = (slot: Slot, id: string) => members[slot].has(id)
const isOpen = (op: Op) => op.state !== 'done' && op.state !== 'failed'

function shown(slot: Slot): Channel[] {
  const query = lower(view.query[slot].trim())
  const filter = view.filter[slot]
  return state.accounts[slot].channels.filter(item => !landing[slot].has(item.id)
    && (filter === 'all' || (filter === 'both') === has(otherSlot(slot), item.id)) && (!query || lower(item.title).includes(query)))
}
function choice() {
  const from = view.source, to = otherSlot(from)
  const chosen = ready(from) ? state.accounts[from].channels.filter(item => view.picked.has(item.id)) : []
  return { from, to, chosen, missing: ready(to) ? chosen.filter(item => !has(to, item.id)) : [] }
}
/** What the selection, or the question on screen, would do: all of it, and the part today's allowance covers. */
function plan() {
  const { from, to, chosen, missing } = choice()
  const kind = view.ask?.kind === 'drop' ? 'drop' as const : view.ask?.kind === 'move' ? 'move' as const : view.mode
  const wanted = view.ask?.kind === 'sync'
    ? SLOTS.flatMap(slot => state.accounts[slot].channels.filter(item => !has(otherSlot(slot), item.id)).map(() => ({ kind: 'copy' as const, from: slot, to: otherSlot(slot) })))
    : (kind === 'drop' ? chosen : missing).map(() => ({ kind, from, to: kind === 'drop' ? null : to }))
  const today = fit(wanted, { A: state.accounts.A.left, B: state.accounts.B.left }, state.shared)
  return { wanted: wanted.length, today: today.length, cost: costOf(today) }
}
/** The same numbers for both sides while a job runs and before it starts; null when nothing is planned. */
function planned(): Record<Slot, number> | null {
  if (state.job && jobOpen()) return costOf(state.job.ops.filter(isOpen))
  if (state.job) return null
  const { cost } = plan()
  return cost.A + cost.B > 0 ? cost : null
}
function renewal() {
  const at = new Date(state.resetsAt)
  return t.when(at.toDateString() !== new Date().toDateString(), at.toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' }))
}
const differences = () => SLOTS.every(ready) ? SLOTS.reduce((sum, slot) => sum + state.accounts[slot].channels.filter(item => !has(otherSlot(slot), item.id)).length, 0) : 0

function chooseSide(slot: Slot) {
  if (view.source !== slot) { view.source = slot; view.picked.clear() }
  view.ask = null
  view.notice = ''
}

// ---- the two sides ----

function setupPanel(slot: Slot) {
  const { stage, error, hasKey, signedIn } = state.accounts[slot]
  const button = (action: string, label: string, kind = 'big') => `<button class="${kind}" data-side="${action}">${label}</button>`
  const problem = error ? `<p class="err" role="alert">${t.errors[error]}</p>` : ''
  const steps = (now: number) => `<ol class="steps">${t.steps.map((name, i) => `<li class="${i < now ? 'past' : i === now ? 'now' : ''}" ${i === now ? 'aria-current="step"' : ''}>${name}</li>`).join('')}</ol>`
  // A saved account that only needs its permission again is not in the setup any more.
  const line = (now: number) => state.accounts[slot].name ? '' : steps(now)
  if (stage === 'waiting-file') {
    return `<div class="setup">${steps(0)}<h2>${t.pageOpen}</h2><ol>
      <li><b>1</b>${t.step1}</li><li><b>2</b>${t.step2}<span class="key full">Continue</span></li><li><b>3</b>${t.step3}<span class="key">Download JSON</span></li></ol>
      <p>${t.waiting}</p><div class="row">${button('pickFile', t.pick, 'text')}${button('cancelConnect', t.cancel, 'text')}</div></div>`
  }
  if (stage === 'signing-in') {
    return `<div class="setup">${line(1)}<div class="wait"></div><h2>${signedIn && !error ? t.allowChange : t.allow}</h2><p>${signedIn ? t.allowChangeText : t.allowText}</p><div class="row">${button('cancelConnect', t.cancel, 'text')}</div></div>`
  }
  if (stage === 'opening') return `<div class="setup"><div class="wait"></div><h2>${t.opening}</h2><p>${t.openingText}</p></div>`
  if (stage === 'enabling') {
    return `<div class="setup">${line(2)}<h2>${t.enabling}</h2><ol><li class="one">${t.enableStep}<span class="key full">Enable</span></li></ol>
      <p>${t.enableWait}</p><p><small>${t.enableAccount}: ${esc(state.accounts[slot].email)}</small></p><div class="row">${button('enableApi', t.openAgain, 'text')}${button('cancelConnect', t.cancel, 'text')}</div></div>`
  }
  if (stage === 'loading') return `<div class="setup">${line(2)}<div class="wait"></div><h2>${t.loading}</h2></div>`
  const canReload = signedIn && error !== 'signin-expired'
  const title = slot === 'B' || state.accounts[otherSlot(slot)].hasKey ? t.second : t.first
  return `<div class="setup"><h2>${title}</h2><p>${t.intro}</p>${problem}
    ${error === 'api-disabled' ? button('enableApi', t.openEnable) : canReload ? button('refresh', t.retryLoad) : button('connect', hasKey ? t.again : t.connect)}${title === t.second && !hasKey ? `<p class="why">${t.whySecond}</p>` : ''}
    <div class="row">${error === 'api-disabled' ? button('refresh', t.retryLoad, 'text') : ''}${error === 'download-blocked' || error === 'file-invalid' || error === 'file-web-client' ? button('pickFile', t.pick, 'text') : ''}${hasKey ? button('disconnect', t.disconnect, 'text') : ''}</div></div>`
}

function drawSide(slot: Slot) {
  const side = $(`#${slot}`)
  const account = state.accounts[slot]
  if (account.stage !== 'ready') {
    const html = setupPanel(slot)
    if (frames[slot] !== html) { frames[slot] = html; tiles[slot].clear(); side.innerHTML = html }
    return
  }
  const frame = `ready:${account.name}`
  if (frames[slot] !== frame) {
    frames[slot] = frame
    tiles[slot].clear()
    side.innerHTML = `<header class="head"><div class="who"><div><h2>${esc(account.name)}</h2><p data-count></p></div>
      <button class="left" data-side="left" title="${t.whatLeft}"><span data-left></span><span class="meter"><i></i><b></b></span><span data-spend></span></button></div>
      <div class="links"><button data-side="refresh">${t.refresh}</button><button data-side="disconnect">${t.disconnect}</button></div>
      <div class="note" role="alert" hidden><span></span></div>
      <div class="tools"><input type="search" placeholder="${t.search}" aria-label="${esc(account.name)}: ${t.search}" value="${esc(view.query[slot])}">
      <div class="seg" role="group" aria-label="${t.compare}">${(['all', 'only', 'both'] as const).map(key => `<button data-filter="${key}">${t[key]}</button>`).join('')}</div>
      <button class="all" data-side="all"></button></div></header><div class="pool"></div>`
    $<HTMLInputElement>('input', side).oninput = event => { view.query[slot] = (event.target as HTMLInputElement).value; draw() }
  }
  const visible = shown(slot)
  $('[data-count]', side).textContent = [t.count(account.channels.length - landing[slot].size), account.email].filter(Boolean).join(rightToLeft ? '، ' : ', ')
  $('[data-left]', side).textContent = t.left(account.left)
  const cost = planned(), share = (n: number) => `${Math.min(100, n / DAILY_CHANGES * 100)}%`
  // One Google project: both sides show the same allowance, so both show the whole cost.
  const spend = !cost ? 0 : Math.min(account.left, state.shared ? cost.A + cost.B : cost[slot])
  $('.meter i', side).style.width = share(account.left - spend)
  $('.meter b', side).style.width = share(spend)
  $('[data-spend]', side).textContent = !cost ? '' : spend ? t.spends(spend, account.left - spend) : t.spendsNone
  const note = $('.note', side)
  note.hidden = !account.error
  if (account.error) $('span', note).textContent = t.errors[account.error]
  const busy = !!state.job?.accounts[slot] && working()
  side.querySelectorAll<HTMLButtonElement>('.links button').forEach(button => { button.disabled = busy })
  side.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === view.filter[slot])))
  const all = $<HTMLButtonElement>('.all', side)
  all.textContent = view.source === slot && visible.length > 0 && visible.every(item => view.picked.has(item.id)) ? t.clear : t.selectAll
  all.disabled = jobOpen() || visible.length === 0
  drawPool(slot, visible)
}

function drawPool(slot: Slot, visible: Channel[]) {
  const box = $('.pool', $(`#${slot}`)), other = otherSlot(slot), map = tiles[slot]
  const list = new Map<string, { channel: Pick<Channel, 'id' | 'title' | 'thumb'>; ghost: boolean }>()
  for (const channel of visible) list.set(channel.id, { channel, ghost: false })
  // Places that will be filled: by the running job, or as a preview of the current selection.
  if (state.job && jobOpen()) {
    for (const op of state.job.ops) if (op.to === slot && !list.has(op.channel.id) && (isOpen(op) || landing[slot].has(op.channel.id)) && (landing[slot].has(op.channel.id) || !has(slot, op.channel.id))) list.set(op.channel.id, { channel: op.channel, ghost: true })
  } else if (view.source === other) {
    for (const channel of choice().missing) if (!list.has(channel.id)) list.set(channel.id, { channel, ghost: true })
  }
  for (const id of landing[slot]) if (!list.has(id)) { const channel = state.accounts[slot].channels.find(item => item.id === id); if (channel) list.set(id, { channel, ghost: true }) }
  const leaving = new Set((state.job && jobOpen() ? state.job.ops : []).filter(op => op.from === slot && op.kind !== 'copy' && (op.state === 'adding' || op.state === 'added' || op.state === 'removing')).map(op => op.channel.id))
  for (const [id, tile] of map) if (!list.has(id)) { tile.remove(); map.delete(id) }
  box.querySelector('.empty')?.remove()
  let index = 0
  for (const [id, { channel, ghost }] of list) {
    let tile = map.get(id)
    if (!tile) {
      tile = document.createElement('button')
      tile.dataset.id = id
      tile.innerHTML = `<i class="disc">${picture(channel)}</i><span>${esc(channel.title)}</span>`
      map.set(id, tile)
    }
    const shared = !ghost && has(other, id) && !landing[other].has(id)
    const name = `ch${ghost ? ' ghost' : ''}${shared ? ' both' : ''}${leaving.has(id) ? ' leaving' : ''}${tile.classList.contains('land') ? ' land' : ''}`
    if (tile.className !== name) tile.className = name
    const on = String(!ghost && view.source === slot && view.picked.has(id))
    if (tile.getAttribute('aria-pressed') !== on) tile.setAttribute('aria-pressed', on)
    if (tile.tabIndex !== (ghost ? -1 : 0)) tile.tabIndex = ghost ? -1 : 0
    tile.toggleAttribute('inert', ghost)
    tile.title = shared ? `${channel.title}\n${t.inBoth}` : channel.title
    if (box.children[index] !== tile) box.insertBefore(tile, box.children[index] ?? null)
    index += 1
  }
  if (list.size === 0) {
    const none = state.accounts[slot].channels.length === 0
    box.insertAdjacentHTML('beforeend', `<div class="empty"><h3>${none ? t.empty : t.noMatch}</h3><p>${none ? t.emptyText : t.noMatchText}</p></div>`)
  }
}

// ---- the canal ----

function deck(): string {
  const button = (action: string, label: string, kind = 'line', attrs = '') => `<button class="${kind}" data-do="${action}" ${attrs}>${label}</button>`
  const number = (n: number | string) => `<div class="num">${n}</div>`
  const notice = view.notice ? `<p role="alert">${view.notice}</p>` : ''
  const { job } = state
  if (view.ask?.kind === 'disconnect') return `<p>${esc(t.disconnectAsk(nameOf(view.ask.slot) || t.side[view.ask.slot]))}</p>${button('disconnect', t.disconnect, 'sure')}${button('back', t.cancel)}`
  if (view.ask?.kind === 'privacy') return `<p>${t.privacyTitle}</p><dl class="facts">${t.privacyFacts.map(([title, body]) => `<div><dt>${title}</dt><dd>${body}</dd></div>`).join('')}</dl>${button('back', t.close, 'go')}`
  if (view.ask?.kind === 'left') return `<p>${t.leftTitle}</p><ul class="rules">${t.leftRules.map(rule => `<li>${rule}</li>`).join('')}</ul><p>${t.renews(renewal())}</p>${state.shared ? `<small>${t.leftShared}</small>` : ''}<small>${t.leftSource}</small>${button('usage', t.leftGoogle)}${button('back', t.close, 'go')}`
  if (job && job.status !== 'done') {
    const done = job.ops.filter(op => op.state === 'done').length, failed = job.ops.filter(op => op.state === 'failed').length, total = job.ops.length
    const last = job.ops.findLast(op => op.state === 'done')
    const head = `<div class="num">${done}<small> / ${total}</small></div><div class="bar"><i style="width:${(done + failed) / total * 100}%"></i></div>`
    const stop = button('stop', t.stop)
    if (job.status === 'running') return `${head}<p>${t.running[job.label]}</p><small>${last ? esc(t.okLast(last.channel.title)) : t.starting}</small><div class="duo">${button('pause', t.pause, 'go')}${stop}</div>`
    if (job.status === 'paused') return `${head}<p>${t.paused}</p>${notice}<div class="duo">${button('resume', t.resume, 'go')}${stop}</div>`
    if (job.status === 'waiting') return `${head}<p>${t.waitTitle}</p><small>${t.waitText(total - done - failed, renewal())}</small>${stop}`
    const { reason, slot } = job.blocked ?? { reason: 'offline' as const, slot: null }
    return `${head}<p role="alert">${t.blocked[reason]}</p>${notice}${reason === 'api-disabled' && slot ? button('enable', t.openEnable) : ''}<div class="duo">${button('resume', t.resume, 'go')}${stop}</div>`
  }
  if (job) {
    const done = job.ops.filter(op => op.state === 'done').length, failed = job.ops.filter(op => op.state === 'failed')
    const undoCost = job.ops.reduce((sum, op) => sum + (op.state !== 'done' ? 0 : op.kind === 'move' ? 2 : 1), 0)
    return `${number(done)}<p>${t.finished(job.label, done)}</p>${notice}
      ${failed.length ? `<p>${t.stuck(failed.length)}</p>${failed.slice(0, 3).map(op => `<div class="stuck"><i class="disc">${picture(op.channel)}</i><span>${esc(op.channel.title)}: ${t.reason[op.error ?? 'unknown'] ?? t.reason.unknown}</span></div>`).join('')}${button('retry', t.retry, 'go')}` : ''}
      <div class="duo">${job.label === 'undo' ? '' : button('undo', t.undo, 'line', state.canUndo ? '' : `disabled title="${t.noUndo}"`)}${button('dismiss', t.done, failed.length ? 'line' : 'go')}</div>${job.label === 'undo' || !done ? '' : `<small>${state.canUndo ? t.undoCost(undoCost) : `${t.noUndo}. ${t.renews(renewal())}`}</small>`}`
  }
  const { from, to, chosen, missing } = choice()
  // An account that was connected and is at Google again: a change is waiting for its permission.
  if (SLOTS.some(slot => state.accounts[slot].stage === 'signing-in' && state.accounts[slot].signedIn && state.accounts[slot].channels.length + chosen.length > 0)) return `<p role="status">${t.allowWait}</p>`
  const { wanted, today, cost } = plan()
  const bill = today ? `<div class="bill"><small>${t.cost}</small>${SLOTS.filter(slot => cost[slot]).map(slot => `<div class="${slot}"><span>${esc(nameOf(slot))}</span><b>${cost[slot]}</b></div>`).join('')}</div>` : ''
  const short = wanted === 0 || today === wanted ? '' : `<small class="short">${today ? t.limited(today, wanted - today, renewal()) : `${t.noneLeft}. ${t.renews(renewal())}`}</small>`
  const sums = `${bill}${short}`
  const off = today ? '' : 'disabled'
  if (view.ask?.kind === 'drop') return `${number(today || wanted)}<p>${esc(t.dropAsk(today || wanted, nameOf(from)))}</p>${sums}${button('drop', t.drop, 'sure', off)}${button('back', t.cancel)}`
  if (view.ask?.kind === 'move') return `${number(today || wanted)}<p>${esc(t.moveAsk(today || wanted, nameOf(from), nameOf(to)))}</p>${sums}${button('move', t.move, 'sure', off)}${button('back', t.cancel)}`
  if (view.ask?.kind === 'sync') return `${number(today || wanted)}<p>${t.syncAsk(today || wanted)}</p>${sums}${button('sync', t.syncGo, 'go', off)}${button('back', t.cancel)}`
  if (chosen.length) {
    const move = view.mode === 'move'
    const pair = ready(to) ? `<div class="seg" role="group" aria-label="${t.mode}"><button data-mode="copy" aria-pressed="${!move}">${t.copy}</button><button data-mode="move" aria-pressed="${move}">${t.move}</button></div>
      <small>${move ? esc(t.leaves(nameOf(from))) : t.stays}</small>${sums}
      ${button('transfer', !missing.length ? t.allThere : !today ? t.noneLeft : (move ? t.moveGo : t.copyGo)(today), 'go', off)}` : `<small>${state.accounts[to].stage === 'none' || state.accounts[to].stage === 'waiting-file' ? t.needOther : t.otherBusy}</small>`
    return `${number(chosen.length)}<p>${t.picked(chosen.length)}</p>${notice}${pair}${button('askDrop', t.drop, 'cut')}`
  }
  const diff = differences()
  const both = SLOTS.every(slot => ready(slot) && state.accounts[slot].channels.length > 0)
  return `${notice}<p>${SLOTS.some(ready) ? t.hint : t.hello}</p>${diff && both ? `${button('askSync', t.sync, 'go')}<small>${t.syncDiff(diff)}</small>` : ''}`
}

let deckHtml = ''
function drawDeck() {
  const html = deck()
  if (html !== deckHtml) {
    const box = $('#deck')
    const focused = box.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.do ?? '' : null
    deckHtml = html
    box.innerHTML = html
    if (focused !== null) (box.querySelector<HTMLElement>(`[data-do="${focused}"]:not(:disabled)`) ?? box.querySelector<HTMLElement>('button:not(:disabled)'))?.focus()
  }
  const canal = $('#canal').classList
  const directions = new Set((state.job && jobOpen() ? state.job.ops : []).filter(op => isOpen(op) && op.to).map(op => op.to))
  canal.toggle('run', working())
  canal.toggle('two', directions.size > 1)
  canal.toggle('rev', directions.size === 1 && directions.has('A'))
}

function draw() {
  if (!state) return
  for (const slot of SLOTS) members[slot] = new Set(state.accounts[slot].channels.map(item => item.id))
  for (const slot of SLOTS) drawSide(slot)
  drawDeck()
}

// ---- movement: a disc leaves when a request is sent and lands only when YouTube has confirmed it ----

/**
 * A channel crosses the river inside a drop. It slides along its own row to the shore, which swells around it and holds it
 * until YouTube confirms. Then the drop tears off, takes the colour of the other side on its way, and melts into that shore.
 */
const HALF = 27, BODY = 39, STRETCH = 92
type Point = [number, number]
interface Flight { disc: HTMLElement; from: Slot | null; x: number; y: number; colour: string; size: number; held: number; speed: number; torn: Set<Slot>; out: Promise<unknown>; done: boolean }
const flights = new Map<string, Flight>()
/** Drops that already left the list but are still on screen. */
const drops = new Set<Flight>()
const splashes = new Set<{ x: number; y: number; at: number; colour: string; kind: 'shore' | 'ring' | 'spray'; dir: number }>()
const goo = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
goo.id = 'goo'
goo.setAttribute('aria-hidden', 'true')
$('#water').after(goo)

const mix = (a: number, b: number, k: number) => a + (b - a) * k
const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value))
const smooth = (k: number) => k * k * (3 - 2 * k)
const colourOf = (slot: Slot) => getComputedStyle($(`#${slot}`)).backgroundColor
function blend(from: string, to: string, k: number) {
  const [a, b] = [from, to].map(text => (text.match(/[\d.]+/g) ?? []).map(Number)) as [number[], number[]]
  return `rgb(${[0, 1, 2].map(i => Math.round(mix(a[i] ?? 0, b[i] ?? 0, k))).join(' ')})`
}
const centre = (box: DOMRect): Point => [box.left + box.width / 2, box.top + box.height / 2]

function spot(slot: Slot, id: string): Point | null {
  const pool = document.querySelector(`#${slot} .pool`)
  if (!pool) return null
  const area = pool.getBoundingClientRect(), tile = tiles[slot].get(id)
  const [x, y] = tile ? centre($('.disc', tile).getBoundingClientRect()) : centre(area)
  return [clamp(x, area.left + 30, area.right - 30), clamp(y, area.top + 20, area.bottom - 30)]
}

let painting = false
function paint() {
  const now = performance.now(), box = $('#canal').getBoundingClientRect(), shapes: string[] = []
  const n = (value: number) => value.toFixed(1)
  for (const drop of drops) {
    // Held at the shore it breathes a little, so it is clear that something is still going on.
    const wait = drop.held ? now - drop.held : 0
    const x = drop.x + Math.sin(wait / 260) * (drop.held ? 3 : 0), y = drop.y + Math.sin(wait / 410) * (drop.held ? 2 : 0)
    drop.disc.style.transform = `translate(${n(x - HALF)}px,${n(y - HALF)}px) scale(${n(drop.size * 100)}%)`
    // Waiting it lies over the buttons' edge; crossing it passes behind the words.
    drop.disc.style.zIndex = drop.held ? '4' : ''
    const cx = x - box.left, cy = y - box.top, body = BODY * drop.size
    for (const slot of SLOTS) {
      const dir = slot === 'A' ? 1 : -1, edge = slot === 'A' ? 0 : box.width, far = (cx - edge) * dir
      if (far < -body || drop.size < 0.9) continue
      const pull = clamp((far - body * 0.7) / STRETCH)
      if (pull >= 1) {
        if (drop.from === slot && !drop.torn.has(slot)) {
          drop.torn.add(slot)
          splashes.add({ x: edge, y: cy, at: now, colour: colourOf(slot), kind: 'shore', dir })
          splashes.add({ x: cx - dir * body, y: cy, at: now, colour: colourOf(slot), kind: 'spray', dir })
        }
        continue
      }
      // The neck between drop and shore gets thinner until it tears.
      const angle = mix(1.35, 0.5, pull), px = cx - dir * body * Math.cos(angle), py = body * Math.sin(angle)
      const foot = mix(body + 34, 5, pull), waist = mix(body * 0.9, 1.5, Math.sqrt(pull)), middle = (px + edge) / 2
      shapes.push(`<path fill="${pull > 0.5 ? drop.colour : colourOf(slot)}" d="M${n(edge - dir * 2)} ${n(cy - foot)}Q${n(middle)} ${n(cy - waist)} ${n(px)} ${n(cy - py)}L${n(px)} ${n(cy + py)}Q${n(middle)} ${n(cy + waist)} ${n(edge - dir * 2)} ${n(cy + foot)}Z"/>`)
    }
    shapes.push(`<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(body * (1 + drop.speed * 0.22))}" ry="${n(body * (1 - drop.speed * 0.12))}" fill="${drop.colour}"/>`)
  }
  for (const item of splashes) {
    const age = (now - item.at) / 1000
    if (age > 0.7) { splashes.delete(item); continue }
    if (item.kind === 'shore') {
      // The shore swings back after letting go.
      const reach = 30 * Math.exp(-6 * age) * Math.cos(20 * age) * item.dir
      shapes.push(`<path fill="${item.colour}" d="M${n(item.x - item.dir * 2)} ${n(item.y - 54)}Q${n(item.x)} ${n(item.y - 22)} ${n(item.x + reach)} ${n(item.y)}Q${n(item.x)} ${n(item.y + 22)} ${n(item.x - item.dir * 2)} ${n(item.y + 54)}Z"/>`)
    } else if (item.kind === 'ring') {
      shapes.push(`<ellipse cx="${n(item.x)}" cy="${n(item.y)}" rx="${n(18 + age * 90)}" ry="${n(8 + age * 38)}" fill="none" stroke="${item.colour}" stroke-width="2.5" opacity="${n(clamp(0.7 - age) * 100)}%"/>`)
    } else {
      for (const [vx, vy, r] of [[70, -150, 5], [130, -70, 4], [40, -90, 3], [95, 30, 3.5]] as const)
        shapes.push(`<circle cx="${n(item.x + item.dir * vx * age)}" cy="${n(item.y + vy * age + 420 * age * age)}" r="${n(r * clamp(1.4 - age * 2))}" fill="${item.colour}"/>`)
    }
  }
  goo.innerHTML = shapes.join('')
  painting = drops.size > 0 || splashes.size > 0
  if (painting) requestAnimationFrame(paint)
}
function show() { if (!painting) { painting = true; requestAnimationFrame(paint) } }

/** Moves by the clock. The timer finishes it even in a hidden window, where frames may never come. */
function tween(ms: number, step: (k: number) => void) {
  return new Promise<void>(resolve => {
    const began = performance.now()
    let over = false
    const frame = () => { if (over) return; step(clamp((performance.now() - began) / ms)); requestAnimationFrame(frame) }
    requestAnimationFrame(frame)
    setTimeout(() => { over = true; step(1); resolve() }, ms)
  })
}
/** The row stays the same as long as possible: straight to the shore, straight away from the other one. */
function travel(drop: Flight, to: Point, ms: number, extra?: (k: number) => void) {
  const from: Point = [drop.x, drop.y]
  drop.held = 0
  return tween(ms, k => {
    const eased = smooth(k)
    drop.x = mix(from[0], to[0], eased)
    drop.y = mix(from[1], to[1], eased)
    drop.speed = Math.sin(k * Math.PI)
    extra?.(eased)
  }).then(() => { drop.speed = 0 })
}
const shore = (slot: Slot, y: number, inside: number): Point => {
  const box = $('#canal').getBoundingClientRect()
  return [slot === 'A' ? box.left + inside : box.right - inside, clamp(y, box.top + 60, box.bottom - 60)]
}
const ring = (drop: Flight) => {
  const box = $('#canal').getBoundingClientRect()
  splashes.add({ x: drop.x - box.left, y: drop.y - box.top + 20, at: performance.now(), colour: drop.colour, kind: 'ring', dir: 1 })
}
function gone(drop: Flight) { drop.done = true; drop.disc.remove(); drops.delete(drop) }

function depart(op: Op) {
  if (still.matches || flights.has(op.key)) return
  const canal = $('#canal').getBoundingClientRect()
  // Coming back after an unsubscribe there is no shore to start from: it rises out of the river.
  const start = op.from ? spot(op.from, op.channel.id) : ([canal.left + canal.width / 2, canal.bottom + 50] as Point)
  if (!start) return
  const disc = document.createElement('div')
  disc.className = 'fly'
  disc.innerHTML = picture(op.channel)
  $('#canal').append(disc)
  const drop: Flight = { disc, from: op.from, x: start[0], y: start[1], colour: colourOf(op.from ?? op.to ?? 'A'), size: 1, held: 0, speed: 0, torn: new Set(), out: Promise.resolve(), done: false }
  flights.set(op.key, drop)
  drops.add(drop)
  if (op.from) drop.out = travel(drop, shore(op.from, start[1], 12), 400).then(() => { if (!drop.done) drop.held = performance.now() })
  show()
}
async function arrive(op: Op, target: Slot | null) {
  const drop = flights.get(op.key)
  if (target) landing[target].add(op.channel.id)
  if (drop) {
    await drop.out
    const canal = $('#canal').getBoundingClientRect()
    if (target) {
      const pool = document.querySelector(`#${target} .pool`), tile = tiles[target].get(op.channel.id)
      if (pool && tile) { const below = tile.getBoundingClientRect().bottom - pool.getBoundingClientRect().bottom + 16; if (below > 0) pool.scrollTop += below }
    }
    const end = target ? spot(target, op.channel.id) : null
    if (drop.done) { /* the job was replaced meanwhile */ }
    else if (target && end) {
      const [before, after] = [drop.colour, colourOf(target)]
      let rippled = false
      await travel(drop, shore(target, end[1], 30), 620, k => {
        drop.colour = blend(before, after, clamp((k - 0.3) / 0.4))
        if (!rippled && k > 0.5) { rippled = true; ring(drop) }
      })
      ring(drop)
      await travel(drop, end, 320)
    } else {
      // Unsubscribed: the river carries it away.
      await travel(drop, [canal.left + canal.width / 2, drop.y], 420)
      ring(drop)
      await travel(drop, [canal.left + canal.width / 2 + 24, Math.min(drop.y + 190, canal.bottom - 40)], 520, k => { drop.size = 1 - k })
    }
    gone(drop)
    flights.delete(op.key)
  }
  if (!target) return
  landing[target].delete(op.channel.id)
  draw()
  const tile = tiles[target].get(op.channel.id)
  tile?.classList.add('land')
  setTimeout(() => tile?.classList.remove('land'), 460)
}
async function turnBack(op: Op) {
  const drop = flights.get(op.key)
  if (!drop) return
  flights.delete(op.key)
  await drop.out
  const home = op.from ? spot(op.from, op.channel.id) : null
  if (home && !drop.done) await travel(drop, home, 380)
  gone(drop)
}

function follow(before: AppState | undefined, after: AppState) {
  const old = before?.job?.id === after.job?.id ? new Map(before?.job?.ops.map(op => [op.key, op.state])) : new Map<string, Op['state']>()
  for (const op of after.job?.ops ?? []) {
    const was = old.get(op.key)
    if (was === op.state || was === undefined) continue
    const moving = op.state === 'adding' || op.state === 'removing' || op.state === 'added'
    if (moving && was === 'queued') depart(op)
    if (op.state === 'done') { if (was === 'queued') depart(op); void arrive(op, op.kind === 'drop' ? null : op.to) }
    if (op.state === 'failed' || (op.state === 'queued' && was !== 'failed')) void turnBack(op)
  }
  const present = new Set(after.job?.ops.map(op => op.key))
  for (const [key, flight] of flights) if (!present.has(key) || before?.job?.id !== after.job?.id) { gone(flight); flights.delete(key) }
}

function update(next: AppState) {
  const before = state
  state = next
  const { job } = next
  for (const slot of SLOTS) members[slot] = new Set(next.accounts[slot].channels.map(item => item.id))
  follow(before, next)
  if (job && (before?.job?.id !== job.id || before.job.status !== job.status)) {
    view.ask = null
    view.notice = ''
    if (job.status === 'done') { const done = job.ops.filter(op => op.state === 'done').length; $('#say').textContent = `${done} ${t.finished(job.label, done)}` }
    else if (job.status === 'blocked' && job.blocked) $('#say').textContent = t.blocked[job.blocked.reason]
  }
  // What today's allowance could not cover stays selected for the next time.
  if (job && before?.job?.id !== job.id) for (const op of job.ops) view.picked.delete(op.channel.id)
  // Forget selected channels that are no longer there.
  if (ready(view.source)) for (const id of view.picked) if (!has(view.source, id)) view.picked.delete(id)
  draw()
  introduce()
}

// ---- clicks ----

$('#deck').addEventListener('click', event => {
  const button = (event.target as HTMLElement).closest('button')
  if (!button) return
  if (button.dataset.mode) { view.mode = button.dataset.mode as 'copy' | 'move'; return draw() }
  const { from, chosen, missing } = choice()
  const start = (kind: 'copy' | 'move' | 'drop', list: Channel[]) => { view.ask = null; void ask('start', { kind, from, ids: list.map(item => item.id) }) }
  const slot = view.ask?.kind === 'disconnect' ? view.ask.slot : null
  view.notice = ''
  switch (button.dataset.do) {
    case 'transfer': return transfer()
    case 'move': return start('move', missing)
    case 'drop': return start('drop', chosen)
    case 'askDrop': view.ask = { kind: 'drop' }; break
    case 'askSync': view.ask = { kind: 'sync' }; break
    case 'sync': view.ask = null; void ask('start', { kind: 'sync' }); break
    case 'back': view.ask = null; break
    case 'usage': void ask('openUsage', view.leftOf); return
    case 'disconnect': view.ask = null; if (slot) void ask('disconnect', slot); break
    case 'enable': if (state.job?.blocked?.slot) void ask('enableApi', state.job.blocked.slot); break
    case 'pause': case 'resume': case 'stop': case 'retry': case 'undo': case 'dismiss': void ask(button.dataset.do)
  }
  draw()
})
function transfer() {
  const { from, missing } = choice()
  if (missing.length === 0) return
  if (view.mode === 'move') { view.ask = { kind: 'move' }; return draw() }
  void ask('start', { kind: 'copy', from, ids: missing.map(item => item.id) })
}

let anchor: string | null = null
let ignoreClick = false
for (const slot of SLOTS) {
  const side = $(`#${slot}`)
  side.addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest('button')
    if (!button) return
    if (button.dataset.filter) { view.filter[slot] = button.dataset.filter as Filter; return draw() }
    const action = button.dataset.side
    if (action === 'left') { view.ask = view.ask?.kind === 'left' ? null : { kind: 'left' }; view.leftOf = slot; view.notice = ''; return draw() }
    if (action === 'all') {
      const visible = shown(slot), clear = view.source === slot && visible.every(item => view.picked.has(item.id))
      chooseSide(slot)
      for (const item of visible) if (clear) view.picked.delete(item.id); else view.picked.add(item.id)
      return draw()
    }
    if (action === 'disconnect') { view.ask = { kind: 'disconnect', slot }; return draw() }
    if (action) return void ask(action as 'connect' | 'refresh' | 'pickFile' | 'cancelConnect' | 'enableApi', slot)
    const id = button.dataset.id
    if (!id || ignoreClick || jobOpen()) { ignoreClick = false; return }
    if (state.job) void ask('dismiss')
    chooseSide(slot)
    const order = shown(slot).map(item => item.id)
    if (event.shiftKey && anchor && order.includes(anchor)) {
      const [a, b] = [order.indexOf(anchor), order.indexOf(id)].sort((x, y) => x - y) as [number, number]
      for (const item of order.slice(a, b + 1)) view.picked.add(item)
    } else if (!view.picked.delete(id)) view.picked.add(id)
    anchor = id
    draw()
  })
  // The key file can also be dropped on a side that is being set up.
  side.addEventListener('dragover', event => { event.preventDefault(); if (!ready(slot)) side.classList.add('drop') })
  side.addEventListener('dragleave', () => side.classList.remove('drop'))
  side.addEventListener('drop', event => {
    event.preventDefault()
    side.classList.remove('drop')
    const file = event.dataTransfer?.files[0]
    if (file && !ready(slot) && !state.accounts[slot].hasKey) void ask('useFile', slot, window.listsubscribe.pathOf(file))
  })
}
for (const type of ['dragover', 'drop']) document.addEventListener(type, event => event.preventDefault())
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !state) return
  if (view.ask) view.ask = null
  else view.picked.clear()
  draw()
})

// ---- dragging channels ----

let drag: { slot: Slot; id: string; x: number; y: number; hand?: HTMLElement; over?: Slot | null } | null = null
document.addEventListener('pointerdown', event => {
  ignoreClick = false
  const tile = (event.target as HTMLElement).closest<HTMLElement>('.ch:not(.ghost)')
  if (tile && event.button === 0 && !jobOpen()) drag = { slot: tile.closest('.side')!.id as Slot, id: tile.dataset.id!, x: event.clientX, y: event.clientY }
})
document.addEventListener('pointermove', event => {
  if (!drag) return
  if (!drag.hand) {
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7) return
    if (state.job) void ask('dismiss')
    chooseSide(drag.slot)
    view.picked.add(drag.id)
    draw()
    const { chosen } = choice()
    const first = [...chosen.filter(item => item.id === drag!.id), ...chosen.filter(item => item.id !== drag!.id)].slice(0, 4)
    drag.hand = document.createElement('div')
    drag.hand.className = 'held'
    drag.hand.innerHTML = first.map((item, i) => `<i class="disc" style="left:${i * 9 - 27}px;top:${i * 7 - 27}px">${picture(item)}</i>`).reverse().join('') + `<b>${chosen.length}</b>`
    document.body.append(drag.hand)
  }
  drag.hand.style.transform = `translate(${event.clientX}px,${event.clientY}px)`
  const under = document.elementFromPoint(event.clientX, event.clientY)?.closest('.side')?.id as Slot | undefined
  drag.over = under === otherSlot(drag.slot) && ready(under) ? under : null
  $(`#${otherSlot(drag.slot)}`).classList.toggle('over', !!drag.over)
})
function letGo(accept: boolean) {
  if (!drag) return
  const { hand, over, slot } = drag
  drag = null
  $(`#${otherSlot(slot)}`).classList.remove('over')
  if (!hand) return
  hand.remove()
  ignoreClick = true
  setTimeout(() => { ignoreClick = false })
  if (accept && over) transfer()
}
document.addEventListener('pointerup', () => letGo(true))
document.addEventListener('pointercancel', () => letGo(false))
window.addEventListener('blur', () => letGo(false))

// ---- water ----

new ResizeObserver(() => {
  const svg = $('#water') as unknown as SVGElement
  const { clientWidth: width, clientHeight: height } = svg
  svg.innerHTML = Array.from({ length: Math.ceil(height / 34) }, (_, i) => {
    const y = 34 * i + 17, bend = i % 2 ? 20 : -20
    return `<path d="M-10 ${y}C${width * 0.3} ${y + bend} ${width * 0.7} ${y - bend} ${width + 10} ${y}"/>`
  }).join('')
}).observe($('#canal'))

window.listsubscribe.onState(update)
$('#how').textContent = t.how
$('#privacy').textContent = t.privacy
$('#privacy').onclick = () => { view.ask = view.ask?.kind === 'privacy' ? null : { kind: 'privacy' }; view.notice = ''; draw() }
const seen = () => localStorage.setItem('intro', 'seen')
// From the footer it only explains; connecting is offered on the sides.
$('#how').onclick = () => intro(SLOTS.some(slot => state.accounts[slot].hasKey) ? null : () => void ask('connect', 'A'), () => undefined)
/** Once, as soon as it is known that no account is saved here. Reading the Keychain can take a while. */
let introduced = false
function introduce() {
  if (introduced || SLOTS.some(slot => state.accounts[slot].stage === 'opening')) return
  introduced = true
  if (SLOTS.every(slot => !state.accounts[slot].hasKey) && !localStorage.getItem('intro')) intro(() => { seen(); void ask('connect', 'A') }, seen)
}
void window.listsubscribe.call('state').then(reply => { if (reply.ok && !state) update(reply.value) })
