// The real window with made-up channels. Nothing here talks to Google or to anyone else.
(() => {
  try { localStorage.setItem('intro', 'seen') } catch { /* private window */ }
  document.documentElement.classList.add('mac')
  const names = ['Copper Pan Kitchen', 'Night Sky Notes', 'Slow Rail Journeys', 'Pocket Synth Lab', 'Little Garden Plot', 'Paper and Pixel', 'Desk Drum Club', 'Harbour Cats', 'Plain Maths', 'Wood Shop Sunday', 'Trail Shoe Diaries', 'Tiny Film School', 'Vinyl Corner', 'Baking by Numbers', 'Old Map Stories', 'Morning Stretch', 'Robot Bench', 'Lighthouse Radio', 'Chess in Ten', 'Weekend Canvas', 'Quiet Bike Rides', 'Kite Weather', 'Second Hand Lenses', 'Soup of the Week']
  const channel = i => ({ id: `UC${i}`, title: names[i], thumb: '', subId: `s${i}` })
  const other = { A: 'B', B: 'A' }
  const lists = { A: names.slice(0, 20).map((_, i) => channel(i)), B: [1, 8, 20, 21, 22, 23].map(channel) }
  const left = { A: 196, B: 188 }
  let job = null, listener = () => {}, turn = 0
  const has = (slot, id) => lists[slot].some(item => item.id === id)
  const undoing = () => (job && job.status === 'done' && job.label !== 'undo' ? job.ops.filter(op => op.state === 'done') : [])
  const account = (slot, name) => ({ stage: 'ready', error: null, hasKey: true, signedIn: true, name, email: `${name.toLowerCase()}@example.com`, channels: lists[slot].map(item => ({ ...item })), left: left[slot] })
  const midnight = () => { const at = new Date(); at.setHours(24, 0, 0, 0); return at.getTime() }
  const state = () => structuredClone({
    accounts: { A: account('A', 'Home'), B: account('B', 'Studio') }, job, canUndo: undoing().length > 0, resetsAt: midnight(), shared: false,
  })
  const push = () => listener(state())
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  async function work() {
    const mine = turn += 1
    for (const op of job.ops) {
      if (op.state === 'done') continue
      if (mine !== turn || job.status !== 'running') return
      op.state = op.kind === 'drop' ? 'removing' : 'adding'
      push()
      await wait(620)
      if (op.to && !has(op.to, op.channel.id)) { lists[op.to].push(op.channel); left[op.to] -= 1 }
      if (op.from && op.kind !== 'copy') { lists[op.from] = lists[op.from].filter(item => item.id !== op.channel.id); left[op.from] -= 1 }
      op.state = 'done'
      push()
      await wait(130)
    }
    if (mine === turn && job.status === 'running') { job.status = 'done'; push() }
  }
  const pick = (from, to, kind, ids) => lists[from].filter(item => (!ids || ids.includes(item.id)) && !(to && has(to, item.id))).map(item => ({ kind, channel: { ...item }, from, to }))
  function begin(label, ops) {
    if (!ops.length) return
    job = { id: String(Math.random()), label, status: 'running', accounts: {}, ops: ops.map((op, i) => ({ ...op, key: `${i}-${op.channel.id}`, state: 'queued' })) }
    push()
    setTimeout(work, 60)
  }
  const commands = {
    start(request) {
      if (request.kind === 'sync') return begin('sync', [...pick('A', 'B', 'copy'), ...pick('B', 'A', 'copy')])
      begin(request.kind, pick(request.from, request.kind === 'drop' ? null : other[request.from], request.kind, request.ids))
    },
    undo() {
      begin('undo', undoing().map(({ kind, channel, from, to }) => (kind === 'copy' ? { kind: 'drop', channel, from: to, to: null } : kind === 'drop' ? { kind: 'add', channel, from: null, to: from } : { kind: 'move', channel, from: to, to: from })))
    },
    pause() { if (job) { job.status = 'paused'; push() } },
    resume() { if (job) { job.status = 'running'; push(); work() } },
    stop() { if (job) { turn += 1; job.ops = job.ops.filter(op => op.state === 'done'); job.status = 'done'; push() } },
    dismiss() { job = null; push() },
    refresh() { push() },
  }
  window.listsubscribe = {
    call: async (name, ...args) => { if (name === 'state') return { ok: true, value: state() }; commands[name]?.(...args); return { ok: true } },
    onState: run => { listener = run },
    pathOf: () => '',
  }
  // One small show when it first comes into view; it stops being ours as soon as somebody touches it.
  let touched = false
  addEventListener('pointerdown', () => { touched = true }, { once: true })
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    new IntersectionObserver((entries, watch) => {
      if (!entries.some(entry => entry.isIntersecting)) return
      watch.disconnect()
      setTimeout(() => { if (!touched && !job) commands.start({ kind: 'copy', from: 'A', ids: ['UC12', 'UC6', 'UC3'] }) }, 900)
    }, { threshold: 0.4 }).observe(document.documentElement)
  }
})()
