import { text as t } from './text.ts'

const COLOURS = ['#e4405f', '#0b8f6a', '#6b4eff', '#f07f13', '#0f6fd6']
const disc = (x: number, y: number, i: number, kind = '') =>
  `<g transform="translate(${x} ${y})"><g class="${kind}" style="--i:${i}"><circle r="17" fill="${COLOURS[i % 5]}"/><circle r="6" fill="#fff" opacity=".9"/></g></g>`
const pill = (y: number, label: string, i: number, full: boolean) =>
  `<g class="press" style="--i:${i}"><rect x="170" y="${y}" width="220" height="44" rx="22" fill="${full ? '#0b57d0' : '#fff'}"/><text x="280" y="${y + 28}" text-anchor="middle" fill="${full ? '#fff' : '#0b57d0'}">${label}</text><g class="tick"><circle cx="420" cy="${y + 22}" r="14" fill="#6fe3a5"/><path d="M413 ${y + 22}l5 5 9-10" fill="none" stroke="var(--ink)" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></g></g>`

/** Three small drawings: what it does, where everything stays, what to press. Drawn here, so nothing is loaded from anywhere. */
const SCENES = [
  `<rect width="250" height="230" fill="var(--a)"/><rect x="310" width="250" height="230" fill="var(--b)"/>
   ${disc(65, 70, 0)}${disc(65, 160, 1)}${disc(495, 70, 4)}${disc(140, 70, 2, 'cross')}${disc(140, 160, 3, 'cross')}`,
  `<rect width="560" height="230" fill="#1f5866"/><path d="M130 188h300l24 22H106Z" fill="var(--soft)"/><rect x="146" y="24" width="268" height="164" rx="14" fill="#fff"/><rect x="158" y="36" width="122" height="140" rx="6" fill="var(--a)"/><rect x="280" y="36" width="122" height="140" rx="6" fill="var(--b)"/>
   ${disc(196, 72, 0)}${disc(196, 134, 1)}${disc(364, 72, 4)}${disc(364, 134, 2)}
   <g class="lock"><path class="bow" d="M263 98V84a17 17 0 0 1 34 0v14" fill="none" stroke="var(--ink)" stroke-width="8"/><rect x="250" y="96" width="60" height="46" rx="10" fill="var(--ink)"/><circle cx="280" cy="119" r="6" fill="var(--a)"/></g>`,
  `<rect width="560" height="230" fill="#1f5866"/>${pill(12, 'Continue', 0, true)}${pill(66, 'Download JSON', 1, false)}${pill(120, t.introAllow, 2, true)}${pill(174, 'Enable', 3, true)}`,
]

/** Shown once, before the first account. `start` goes straight to connecting it, `look` only closes. */
export function intro(start: (() => void) | null, look: () => void) {
  const box = document.createElement('div')
  box.className = 'intro'
  box.setAttribute('role', 'dialog')
  box.setAttribute('aria-modal', 'true')
  box.setAttribute('aria-labelledby', 'intro-title')
  box.innerHTML = `<div><h1 id="intro-title">${t.introTitle}</h1>
    <ol>${t.introSteps.map(([title, body], i) => `<li style="--n:${i}"><svg viewBox="0 0 560 230" aria-hidden="true">${SCENES[i]}</svg><h2>${title}</h2><p>${body}</p></li>`).join('')}</ol>
    ${start ? `<button class="big" data-start>${t.introStart}</button><button class="text" data-look>${t.introLook}</button>` : `<button class="big" data-look>${t.done}</button>`}<p class="small">${t.foot}</p></div>`
  const app = document.querySelector('main')!
  app.inert = true
  const close = (next: () => void) => { box.remove(); app.inert = false; next() }
  if (start) box.querySelector<HTMLElement>('[data-start]')!.onclick = () => close(start)
  box.querySelector<HTMLElement>('[data-look]')!.onclick = () => close(look)
  box.onkeydown = event => { if (event.key === 'Escape') { event.stopPropagation(); close(look) } }
  document.body.append(box)
  box.querySelector<HTMLElement>('.big')!.focus()
}
