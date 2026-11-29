'use strict'
/**
 * 语音挂件桌面浮窗。沿用桌面歌词浮窗的口径：透明、无边框、置顶、不进任务栏。
 * 测试态（LX_TEST_HIDDEN）下只创建不显示，绝不抢用户前台。
 */
const path = require('path')
const { BrowserWindow, screen } = require('electron')

let win = null
let closing = false
let reopen = false

function createVoiceWindow(isTestHidden) {
  if (win && !win.isDestroyed()) {
    if (isTestHidden()) win.hide()
    else win.showInactive()
    return win
  }
  if (closing) { reopen = true; return null }

  const size = 132
  const area = screen.getPrimaryDisplay().workArea
  win = new BrowserWindow({
    width: size,
    height: size,
    x: Math.max(area.x, area.x + area.width - size - 24),
    y: Math.max(area.y, area.y + area.height - size - 96),
    transparent: true,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win.setAlwaysOnTop(true, 'floating')
  win.loadFile(path.join(__dirname, '..', 'renderer', 'voice-widget.html'))
  win.on('closed', () => {
    win = null
    if (isTestHidden()) { /* 测试态不显示 */ }
    if (reopen) { reopen = false; createVoiceWindow(isTestHidden) }
  })
  closing = false
  if (isTestHidden()) win.hide()
  else win.showInactive()
  return win
}

function closeVoiceWindow() {
  if (!win || win.isDestroyed()) return
  closing = true
  win.close()
}

function isVoiceWindowOpen() { return !!(win && !win.isDestroyed()) }

/** 把语音状态推给浮窗（主窗口由 main.js 自己推） */
function sendToVoiceWindow(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload)
}

module.exports = {
  createVoiceWindow,
  closeVoiceWindow,
  isVoiceWindowOpen,
  sendToVoiceWindow
}
