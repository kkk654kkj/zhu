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
let onStateChange = null
let getPlayback = null
/** v2.8.87：窗口当前是否处于「展开详情」态，以及小球态的实测尺寸（Windows 会把 132 撑到 135） */
let expandedNow = false
let smallSize = { width: 132, height: 132 }

/** 主进程注入状态回写与播放信息读取，避免语音窗口模块反向依赖 main.js。 */
function initVoiceWindow(options) {
  const opts = options || {}
  onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : null
  getPlayback = typeof opts.getPlayback === 'function' ? opts.getPlayback : null
}

function notifyState(open) {
  if (!onStateChange) return
  try { onStateChange(!!open) } catch (err) { console.error('[voice] 状态同步失败:', err) }
}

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
      sandbox: false,
      // v2.8.87：挂件常驻后台，关掉节流，缩放/进度更新不被隐藏窗口的降频拖住
      backgroundThrottling: false
    }
  })
  win.setAlwaysOnTop(true, 'floating')
  // v2.8.87：记下小球态的真实尺寸（Windows 最小窗口宽度会把 132 顶到 135），
  // 收起详情时按这个尺寸还原，避免每次展开/收起都缩水几像素。
  expandedNow = false
  try {
    const b = win.getBounds()
    smallSize = { width: b.width, height: b.height }
  } catch (err) { /* 拿不到就沿用默认值 */ }
  win.webContents.on('did-finish-load', () => {
    // 浮窗可能晚于主窗口启动；加载完成立即补发当前播放信息，避免详情卡空白。
    if (!getPlayback || !win || win.isDestroyed()) return
    const payload = getPlayback()
    if (payload) sendToVoiceWindow('voice:playback', payload)
  })
  win.loadFile(path.join(__dirname, '..', 'renderer', 'voice-widget.html'))
  win.on('closed', () => {
    win = null
    expandedNow = false
    if (isTestHidden()) { /* 测试态不显示 */ }
    // v2.8.85：closeVoiceWindow() 置的 closing 必须在这里复位——旧代码只在
    // 「成功新建窗口」时复位 closed 早退路径够不着它，导致关过一次之后再开
    // createVoiceWindow 走 closing 早退、浮窗永远建不出来（重启才恢复）。
    closing = false
    if (reopen) { reopen = false; createVoiceWindow(isTestHidden); notifyState(true); return }
    // 系统关闭、Alt+F4、面板关闭统一在这里回写；退出应用由 main.js 的 quitting 区分。
    notifyState(false)
  })
  closing = false
  if (isTestHidden()) win.hide()
  else win.showInactive()
  notifyState(true)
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

/** 小球默认 132×132；展开详情时扩大透明窗口，收起时保持小球屏幕位置不变。
 * v2.8.87：原来靠 `bounds.width > 132` 猜当前状态——Windows 对无边框窗口有最小宽度
 * （实测内容宽 135），这个判据恒为真，展开时直接早退、窗口永远不放大，详情卡被裁在 135 里。
 * 改为显式记录展开状态，并用创建后实测的小球尺寸还原。
 * 另：锚点必须按「小球在图里的位置」算——小球态是 18px 内边距，展开态是右下 20px 内边距，
 * 旧公式用固定的 46/38 换算，收起时会整体偏出约 50px，表现就是挂件瞬移。 */
const ORB_SIZE = 92      // .voice-float .voice-orb 的尺寸
const SMALL_INSET = 18   // 小球态：小球距窗口左上 18px
const LARGE_INSET = 20   // 展开态：小球距窗口右下 20px

function resizeVoiceWindow(expanded) {
  if (!win || win.isDestroyed()) return false
  const open = !!expanded
  if (open === expandedNow) return true
  const bounds = win.getBounds()
  const size = open
    ? { width: 430, height: 350 }
    : { width: smallSize.width, height: smallSize.height }
  const area = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y }).workArea
  // 先取小球左上角的屏幕坐标，再按目标窗口算出窗口原点 —— 两种状态小球原地不动
  const orbX = open ? bounds.x + SMALL_INSET : bounds.x + bounds.width - LARGE_INSET - ORB_SIZE
  const orbY = open ? bounds.y + SMALL_INSET : bounds.y + bounds.height - LARGE_INSET - ORB_SIZE
  const offX = open ? size.width - LARGE_INSET - ORB_SIZE : SMALL_INSET
  const offY = open ? size.height - LARGE_INSET - ORB_SIZE : SMALL_INSET
  const x = Math.max(area.x, Math.min(area.x + area.width - size.width, orbX - offX))
  const y = Math.max(area.y, Math.min(area.y + area.height - size.height, orbY - offY))
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: size.width, height: size.height })
  expandedNow = open
  if (!open) smallSize = { width: size.width, height: size.height }
  return true
}

/**
 * v2.8.87：拖动改成「绝对光标坐标 + 固定尺寸」。
 * 旧写法每帧把 dx/dy 累加到 getPosition() 上：125% 缩放下 DIP 取整会逐帧丢零点几像素，
 * 越拖越偏；而且 setPosition 在小数缩放的无边框窗上会顺手把高度改大 1px（实测 136→140），
 * 表现就是「拖着拖着挂件变大/跟不上手」。
 * 现在由主进程记住「按下时光标与窗口原点的差」，每帧用光标绝对坐标反推窗口原点，
 * 并用 setBounds 锁死宽高，误差不累积。
 */
let dragOrigin = null

function beginVoiceDrag(cursorX, cursorY) {
  if (!win || win.isDestroyed()) return false
  const b = win.getBounds()
  dragOrigin = {
    cx: Number(cursorX) || 0,
    cy: Number(cursorY) || 0,
    x: b.x,
    y: b.y,
    w: b.width,
    h: b.height,
    lastX: b.x,
    lastY: b.y,
    area: screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) }).workArea
  }
  return true
}

function moveVoiceDrag(cursorX, cursorY) {
  if (!win || win.isDestroyed()) return false
  const st = dragOrigin
  if (!st) return false
  const rawX = st.x + ((Number(cursorX) || 0) - st.cx)
  const rawY = st.y + ((Number(cursorY) || 0) - st.cy)
  // 按「目标位置」选显示器，但只在真的越出当前 workArea 时才重算 —— 每帧调一次没必要
  const midX = Math.round(rawX + st.w / 2)
  const midY = Math.round(rawY + st.h / 2)
  if (midX < st.area.x || midY < st.area.y ||
      midX >= st.area.x + st.area.width || midY >= st.area.y + st.area.height) {
    st.area = screen.getDisplayNearestPoint({ x: midX, y: midY }).workArea
  }
  const area = st.area
  const nx = Math.min(area.x + area.width - 40, Math.max(area.x - st.w + 40, Math.round(rawX)))
  const ny = Math.min(area.y + area.height - 40, Math.max(area.y - st.h + 40, Math.round(rawY)))
  // 位置没变就别再敲窗口（拖到边界时会连着几十帧都停在同一处）
  if (nx === st.lastX && ny === st.lastY) return true
  st.lastX = nx
  st.lastY = ny
  win.setBounds({ x: nx, y: ny, width: st.w, height: st.h })
  return true
}

function endVoiceDrag() {
  dragOrigin = null
  return true
}

module.exports = {
  initVoiceWindow,
  createVoiceWindow,
  beginVoiceDrag,
  moveVoiceDrag,
  endVoiceDrag,
  resizeVoiceWindow,
  closeVoiceWindow,
  isVoiceWindowOpen,
  sendToVoiceWindow
}
