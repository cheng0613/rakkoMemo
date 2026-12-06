// Preload bridge. The renderer gets a narrow, explicit surface: it can ask for
// a handoff, open an external URL, and hide the window. Nothing else.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('sessionbus', {
  handoff: (key, target) => ipcRenderer.invoke('handoff', { key, target }),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  hide: () => ipcRenderer.invoke('hide-window'),
  onHotkey: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('hotkey-pressed', listener)
    return () => ipcRenderer.removeListener('hotkey-pressed', listener)
  },
  onSelectSession: (callback) => {
    const listener = (_event, key) => callback(key)
    ipcRenderer.on('select-session', listener)
    return () => ipcRenderer.removeListener('select-session', listener)
  },
  isDesktop: true,
})
