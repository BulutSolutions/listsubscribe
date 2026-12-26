import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, powerSaveBlocker, safeStorage, session, shell } from 'electron'
import { SLOTS, type AppState, type Slot } from '../types.ts'
import { commandHandler } from './commands.ts'
import { Controller } from './controller.ts'
import { GOOGLE, type GoogleUrls, type PageWords } from './oauth.ts'
import { Vault } from './vault.ts'

declare const __dirname: string

// Test runs of the source tree only: a finished app ignores this completely.
const fake = app.isPackaged ? undefined : process.env.LISTSUBSCRIBE_FAKE_GOOGLE
const urls: GoogleUrls = fake ? { auth: `${fake}/auth`, token: `${fake}/token`, revoke: `${fake}/revoke`, api: `${fake}/youtube/v3` } : GOOGLE

const textFile = (name: string) => JSON.parse(readFileSync(join(__dirname, 'text', `${name}.json`), 'utf8'))
/** Every language the app speaks, English first. */
const languages = textFile('languages') as [code: string, name: string][]
let language = 'en'
let words: { mac: Record<string, string>; page: PageWords } = textFile(language)
const languagePath = () => join(app.getPath('userData'), 'data', 'language.txt')
function readLanguage(): string {
  const known = (code: string) => languages.some(([item]) => item === code)
  try {
    const saved = readFileSync(languagePath(), 'utf8')
    if (known(saved)) return saved
  } catch { /* not chosen yet */ }
  for (const wish of [...(fake ? [] : app.getPreferredSystemLanguages()), app.getLocale()]) {
    const { language: code, script } = new Intl.Locale(wish).maximize()
    const match = code === 'zh' ? `zh-${script}` : code
    if (known(match)) return match
  }
  return 'en'
}
function speak(code: string) { language = code; words = textFile(code) }
const say = (key: string) => words.mac[key] ?? key

const BROWSER_HOSTS = new Set(['accounts.google.com', 'console.cloud.google.com'])
async function openBrowser(url: string) {
  if (fake) return void fetch(`${fake}/browser?${new URLSearchParams({ url })}`).catch(() => undefined)
  const { protocol, hostname } = new URL(url)
  if (protocol !== 'https:' || !BROWSER_HOSTS.has(hostname)) throw new Error('unexpected address')
  await shell.openExternal(url)
}

let window: BrowserWindow | null = null
const pagePath = join(__dirname, 'renderer', 'index.html')
const pageUrl = pathToFileURL(pagePath).href

function createWindow() {
  window = new BrowserWindow({
    width: 1320, height: 860, minWidth: 980, minHeight: 620, title: 'ListSubscribe', backgroundColor: '#14205a', show: false,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
  })
  window.once('ready-to-show', () => (fake ? window?.showInactive() : window?.show()))
  window.on('closed', () => { window = null })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  void window.loadFile(pagePath, { query: { lang: language } })
}

function menu(controller: Controller) {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'ListSubscribe', submenu: [
      { role: 'about', label: say('about') }, { type: 'separator' },
      { label: say('backups'), click: () => void showFolder(controller.backupFolder) }, { type: 'separator' },
      { role: 'hide', label: say('hide') }, { role: 'quit', label: say('quit') },
    ] },
    { role: 'editMenu', label: say('edit') },
    { label: say('language'), submenu: languages.map(([code, label]) => ({
      label, type: 'radio' as const, checked: language === code,
      click: () => {
        if (language === code) return
        speak(code)
        try { writeFileSync(languagePath(), code) } catch { /* asked again next time */ } // at once, so quitting right after keeps it
        menu(controller)
        void window?.loadFile(pagePath, { query: { lang: language } })
      },
    })) },
    { label: say('window'), submenu: [{ role: 'minimize', label: say('minimize') }, { role: 'togglefullscreen', label: say('fullScreen') }, { role: 'close', label: say('close') }] },
  ]))
}

async function showFolder(path: string) {
  await mkdir(path, { recursive: true })
  await shell.openPath(path)
}

async function offerTrash(path: string) {
  if (fake) return
  const options = {
    type: 'question' as const, buttons: [say('trashYes'), say('trashNo')], defaultId: 0, cancelId: 1,
    message: say('trashTitle'),
    detail: say('trashText'),
  }
  const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
  if (response === 0) await shell.trashItem(path)
}

function start() {
  speak(readLanguage())
  let blocker: number | null = null
  const atGoogle = new Set<Slot>()
  let pending: AppState | null = null
  const send = (state: AppState) => {
    // Several changes in the same moment become one update.
    if (!pending) setTimeout(() => { window?.webContents.send('state', pending); pending = null }, 30)
    pending = state
    // Back from the browser: come forward when the channels have arrived.
    for (const slot of SLOTS) {
      const { stage } = state.accounts[slot]
      if (stage === 'signing-in' || stage === 'enabling') atGoogle.add(slot)
      else if (stage !== 'loading' && atGoogle.delete(slot) && stage === 'ready' && !fake) { window?.show(); app.focus({ steal: true }) }
    }
    const working = state.job?.status === 'running'
    if (working && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension')
    if (!working && blocker !== null) { powerSaveBlocker.stop(blocker); blocker = null }
  }
  const dataFolder = join(app.getPath('userData'), 'data')
  const cipher = {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (text: string) => safeStorage.encryptStringAsync(text),
    decrypt: async (data: Buffer) => (await safeStorage.decryptStringAsync(data)).result,
  }
  const controller: Controller = new Controller({
    dataFolder,
    downloadsFolder: (fake && process.env.LISTSUBSCRIBE_DOWNLOADS) || app.getPath('downloads'),
    urls,
    vault: new Vault(dataFolder, cipher),
    openBrowser, offerTrash, words: async () => words.page, changed: send,
    ...(fake ? { pollMs: 100, timeoutMs: 1500, sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms / 20)) } : {}),
  })
  const handle = commandHandler(controller, {
    showFolder,
    pickFile: async () => {
      const options = { properties: ['openFile' as const], filters: [{ name: 'JSON', extensions: ['json'] }], defaultPath: app.getPath('downloads') }
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },
  })
  ipcMain.handle('command', (event, name, args) => {
    const frame = event.senderFrame
    if (!frame || frame !== window?.webContents.mainFrame || frame.url.split('?')[0] !== pageUrl) return { ok: false, code: 'bad-request' }
    return handle(name, Array.isArray(args) ? args : [])
  })
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, done) => done(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  menu(controller)
  createWindow()
  void controller.load()
  setInterval(() => controller.tick(), fake ? 1000 : 60_000)

  app.on('activate', () => { if (!window) createWindow() })
  app.on('second-instance', () => { window?.show(); window?.focus() })
  let leaving = false
  app.on('before-quit', event => {
    if (leaving || !controller.engine.active) return
    // Let the channel in flight finish; the rest stays saved for next time.
    event.preventDefault()
    leaving = true
    controller.engine.pause()
    const until = Date.now() + 5000
    const check = setInterval(() => {
      if (controller.engine.active && Date.now() < until) return
      clearInterval(check)
      app.quit()
    }, 50)
  })
}

app.on('window-all-closed', () => app.quit())
if (app.requestSingleInstanceLock()) void app.whenReady().then(start)
else app.quit()
