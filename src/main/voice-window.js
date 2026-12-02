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
    // v2.8.85：closeVoiceWindow() 置的 closing 必须在这里复位——旧代码只在
    // 「成功新建窗口」时复位 closed 早退路径够不着它，导致关过一次之后再开
    // createVoiceWindow 走 closing 早退、浮窗永远建不出来（重启才恢复）。
    closing = false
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

/**
 * v2.8.81：按位移量挪浮窗（渲染层按下小球拖动时调用）。
 * 不用 -webkit-app-region: drag —— 那样拿不到拖动事件，也就没法给「拖动中」的视觉反馈。
 * @param {number} dx
 * @param {number} dy
 */
function moveVoiceWindow(dx, dy) {
  if (!win || win.isDestroyed()) return false
  const [x, y] = win.getPosition()
  const area = screen.getDisplayNearestPoint({ x, y }).workArea
  const nx = Math.min(area.x + area.width - 40, Math.max(area.x - win.getBounds().width + 40, x + Math.round(dx)))
  const ny = Math.min(area.y + area.height - 40, Math.max(area.y - win.getBounds().height + 40, y + Math.round(dy)))
  win.setPosition(nx, ny)
  return true
}

module.exports = {
  createVoiceWindow,
  moveVoiceWindow,
  closeVoiceWindow,
  isVoiceWindowOpen,
  sendToVoiceWindow
}
