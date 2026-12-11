// Electron main process.
//
// The shell owns no session logic. It starts the existing Store + HTTP server
// in-process and points a window at it, so the dashboard works exactly as it
// does under `rakko-memo serve` and there is one implementation of everything.

import { envValue } from '../../src/paths.js'
import { app, BrowserWindow, Tray, Menu, globalShortcut, shell, nativeImage, ipcMain, clipboard, Notification } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Store } from '../../src/store.js'
import { createServer } from '../../src/server.js'
import { loadConfig, summarizerReady } from '../../src/config.js'
import { buildPacket } from '../../src/packet.js'
import { Summarizer } from '../../src/summarizer.js'
import { inject } from '../../src/inject.js'
import { wikiPointer } from '../../src/pointer.js'
import { createMirror } from '../../src/mirror.js'
import { resolveHotkey } from './hotkey.js'

// main.js lives at apps/desktop/, so the project root is two levels up.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const MANIFEST_DIR = path.join(ROOT, 'manifests')
const { config, loaded: configLoaded } = loadConfig(ROOT)

const PORT = Number(envValue('PORT') ?? 4317)
const HOST = '127.0.0.1'

let store = null
let server = null
let win = null
let tray = null
let baseUrl = null
let mirror = null

// A single instance keeps one tray and one hotkey registration.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())
  app.whenReady().then(main)
}

async function main() {
  store = new Store({ manifestDir: MANIFEST_DIR, intervalMs: 5000, config }).init()
  server = createServer(store)

  try {
    await listen(server, PORT, HOST)
  } catch (err) {
    // Most likely the port is taken by `rakko-memo serve`. Fail loudly rather
    // than silently attaching to someone else's server.
    console.error(`cannot listen on ${HOST}:${PORT}: ${err.message}`)
    app.exit(1)
    return
  }
  baseUrl = `http://${HOST}:${PORT}`
  store.start()

  // Keep published sessions current.
  //
  // Only published sessions are read, and there is normally a handful - this is
  // not a second full scan. `turnsFor` returns null for a session the harness no
  // longer reports, which is how the loop distinguishes "gone" from "empty".
  mirror = createMirror({
    config,
    intervalMs: config.publish?.intervalMs ?? 15000,
    turnsFor: (session) => {
      const key = `${session.harness}:${session.id}`
      if (!store.byKey.get(key)) return null
      return store.turnsFor(key, { maxTurns: Infinity }) || []
    },
    log: (message) => log(`mirror: ${message}`),
  })
  mirror.start()

  createTray()
  registerHotkey()

  ipcMain.handle('handoff', (_event, { key, target }) => runHandoff(key, target))
  ipcMain.handle('open-external', (_event, url) => shell.openExternal(url))
  ipcMain.handle('hide-window', () => hideWindow())

  showWindow()

  app.on('activate', () => showWindow())
  app.on('window-all-closed', () => {
    // Stay resident in the tray; do not quit when the window closes.
  })
  app.on('before-quit', () => teardown())
}

function listen(srv, port, host) {
  return new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(port, host, () => {
      srv.removeListener('error', reject)
      resolve()
    })
  })
}

function teardown() {
  globalShortcut.unregisterAll()
  // Stopped explicitly: the interval is unref'd so it would not hold the process
  // open anyway, but a cycle mid-write should be given the chance to finish rather
  // than being killed with the process.
  mirror?.stop()
  store?.stop()
  server?.close()
}

/* ----------------------------------------------------------------- window */

function showWindow() {
  if (win && !win.isDestroyed()) {
    const wasVisible = win.isVisible()
    win.show()
    win.focus()
    log(`window shown (${wasVisible ? 'already visible' : 'was hidden'})`)
    return
  }

  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 560,
    show: false,
    backgroundColor: '#0f1115',
    title: 'rakko-memo',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ROOT, 'apps', 'desktop', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // Clear the HTTP cache before the first load. During development the UI and the
  // vendor bundles are rewritten in place, and a cached copy of a bundle that has
  // since been fixed makes the fix look like it did not work - the browser keeps
  // reporting an error the file no longer contains. Not awaited: the load below
  // queues behind it anyway, and this function is not async.
  win.webContents.session.clearCache().catch(() => {})
  win.loadURL(baseUrl)
  win.once('ready-to-show', () => {
    win.show()
    win.focus()
    log('window shown (initial)')
  })

  // Closing hides to the tray. Quitting happens from the tray menu, because a
  // resident relay that disappears on an accidental close is worse than one
  // that stays put.
  win.on('close', (event) => {
    if (app.isQuitting) return
    event.preventDefault()
    hideWindow()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })
}

function hideWindow() {
  win?.hide()
}

function toggleWindow() {
  if (win && !win.isDestroyed() && win.isVisible()) hideWindow()
  else showWindow()
}

/* ------------------------------------------------------------------- tray */

function createTray() {
  const icon = trayIcon()
  tray = new Tray(icon)
  tray.setToolTip('sessionbus')
  tray.on('click', () => showWindow())
  tray.on('double-click', () => showWindow())
  refreshTrayMenu()
  // The session list changes as harnesses run, so keep the menu current.
  setInterval(refreshTrayMenu, 15000).unref()
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return
  let sessions = []
  try {
    sessions = store.listWithTail()
  } catch {
    sessions = []
  }

  const suggested = sessions.filter((s) => s.status.handoffSuggested)
  const items = [
    { label: '打开面板', click: () => showWindow() },
    { type: 'separator' },
    { label: `会话 ${sessions.length} 个 · 建议转接 ${suggested.length} 个`, enabled: false },
  ]

  for (const session of suggested.slice(0, 5)) {
    items.push({
      label: `转接 ${session.harness}: ${truncate(session.title || session.id, 32)}`,
      click: () => {
        showWindow()
        win?.webContents.send('select-session', session.key)
      },
    })
  }

  items.push(
    { type: 'separator' },
    // The pointer is the last mile of a handoff: an agent cannot read the wiki
    // unless someone tells it the wiki exists, and the only place to say that
    // is the first message of the new session.
    { label: '复制「先读 Wiki」指路句', click: () => copyWikiPointer() },
    { label: `摘要器: ${summarizerReady(config) ? 'LLM' : '确定性兜底'}`, enabled: false },
    { type: 'separator' },
    { label: '退出', click: () => quit() },
  )

  tray.setContextMenu(Menu.buildFromTemplate(items))
}

/**
 * Put the "read the wiki first" pointer on the clipboard.
 *
 * Returns whether anything useful was copied, because a pointer to a wiki that
 * does not exist yet is a failure the user needs to see, not a silent no-op.
 */
function copyWikiPointer() {
  let pointer
  try {
    pointer = wikiPointer(config)
  } catch (err) {
    log(`wiki pointer failed: ${err.message}`)
    return false
  }
  clipboard.writeText(pointer.text)
  log(`wiki pointer copied (projects: ${pointer.projects}, wiki exists: ${pointer.exists})`)

  // Copying is invisible. Without feedback the user cannot tell a successful
  // copy from a click that did nothing, and the failure case - a pointer to a
  // wiki that does not exist - would only surface as a confused agent.
  try {
    if (Notification.isSupported()) {
      new Notification({
        title: pointer.exists ? '已复制「先读 Wiki」指路句' : 'Wiki 还不存在',
        body: pointer.exists
          ? `粘贴到新会话的第一条消息。索引含 ${pointer.projects} 个项目。`
          : '先运行一次 handoff 生成交接包，才会建立 wiki。',
      }).show()
    }
  } catch {
    // A missing notification must never break the copy itself.
  }
  return pointer.exists
}

function trayIcon() {
  const file = path.join(ROOT, 'apps', 'desktop', 'icon.png')
  if (fs.existsSync(file)) {
    const image = nativeImage.createFromPath(file)
    return image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 })
  }
  // No icon asset yet: an empty image still gives a usable tray entry.
  return nativeImage.createEmpty()
}

function quit() {
  app.isQuitting = true
  teardown()
  app.quit()
}

/* ---------------------------------------------------------------- hotkey */

function registerHotkey() {
  const accelerator = resolveHotkey(envValue('HOTKEY'))
  const ok = globalShortcut.register(accelerator, () => {
    // Logged so a hotkey that registers but never fires is distinguishable
    // from one that was never registered.
    log(`hotkey fired: ${accelerator}`)
    showWindow()
    // Tell the renderer to put the hand-off controls in front of the user.
    win?.webContents.send('hotkey-pressed')
  })

  if (!ok) {
    console.error(`failed to register global hotkey ${accelerator}; another app may own it`)
    // Fall back to a second choice so the feature still exists.
    const fallback = 'Ctrl+Alt+K'
    if (globalShortcut.register(fallback, () => {
      log(`hotkey fired: ${fallback} (fallback)`)
      showWindow()
      win?.webContents.send('hotkey-pressed')
    })) {
      console.error(`registered fallback hotkey ${fallback} instead`)
    }
  } else {
    log(`hotkey registered: ${accelerator}`)
  }
}

/** Timestamped log line, so hotkey timing is visible in the log file. */
function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`)
}

/* --------------------------------------------------------------- handoff */

async function runHandoff(key, target) {
  const entry = store.byKey.get(key)
  if (!entry) return { ok: false, error: 'unknown session' }

  const { raw, ...session } = entry.session
  const turns = store.turnsFor(key) || []
  const summarizer = new Summarizer(config)

  const packet = await buildPacket({
    session,
    turns,
    config,
    summarizer: summarizer.available ? summarizer : null,
    target,
  })
  const delivery = await inject({ target, session, markdown: packet.markdown, config })

  return {
    ok: delivery.ok,
    packet: { file: packet.file, summarized: !packet.fallback, errors: packet.errors },
    delivery,
  }
}

function truncate(text, limit) {
  const str = String(text ?? '')
  return str.length <= limit ? str : `${str.slice(0, limit)}…`
}

process.on('uncaughtException', (err) => {
  console.error('uncaught:', err)
})
