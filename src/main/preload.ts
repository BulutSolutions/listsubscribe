import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { Bridge } from '../api.ts'

const bridge: Bridge = {
  call: (name, ...args) => ipcRenderer.invoke('command', name, args),
  onState: listener => void ipcRenderer.on('state', (_event, state) => listener(state)),
  pathOf: file => webUtils.getPathForFile(file),
}
contextBridge.exposeInMainWorld('listsubscribe', bridge)
