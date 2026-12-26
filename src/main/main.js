'use strict'
/**
 * 主进程：窗口、自定义文件协议、音乐库、持久化、全局快捷键。
 */
const { app, BrowserWindow, ipcMain, protocol, net, dialog, shell, globalShortcut, Tray, Menu, nativeImage, screen, clipboard } = require('electron')
const path = require('path')
const fs = require('fs')
const fsp = require('fs/promises')
const { execFile } = require('child_process')
const { pathToFileURL } = require('url')
const { Readable } = require('stream')
const crypto = require('crypto')

const { Store } = require('./store')
const { Library, fileId, MIME_BY_EXT, resolveCoverPath, COVER_EMBEDDED, readEmbeddedLyric } = require('./library')
const { MpvEngine } = require('./mpv')
const online = require('./online')

// ---------- v3.3.24 模块拆分：子模块引入与共享状态注入 ----------
const PROTO = require('./protocols')
const SCHEMA = require('./settings-schema')
const DLYW = require('./dlyric-window')
const MPVM = require('./mpv-manager')
const DL = require('./downloader')
const OMETA = require('./online-meta')   // v3.3.64：在线曲目元数据的校验 / 按引用清理
const HTTPU = require('./http-util')     // v3.3.66：上游头过滤 + 内网地址判定（封面取色守卫）
const DC = require('./dircache')
const SP = require('./streamproxy')
const WATCHP = require('./watch-plan')   // v3.3.78：监视防抖与「只重扫变化子目录」的策略（纯函数）
// v3.3.86：与主进程拖动优先级同源的闸门基础设施（联网版无本地语音引擎，
// 当前无 PCM 需让位；保留共享模块 + 拖动状态，避免两版拖动实现漂移）
const { DragVoiceGate } = require('./drag-voice-gate')
const voiceDragGate = new DragVoiceGate()

const isDev = process.argv.includes('--dev')
/** v3.3.29 后台守卫：测试/成品实测实例绝不显示窗口、绝不抢前台焦点。
 *  所有 show / focus / restore 路径统一走这个判据（ready-to-show、showMainWindow、
 *  second-instance、activate；桌面歌词浮窗在 dlyric-window.js 里单独判同名变量）。 */
const TEST_HIDDEN = () => process.env.LX_TEST_HIDDEN === '1'
/** v2.8.42：测试静音必须覆盖**整条链路**。
 *  以前 LX_TEST_MUTE=1 只让 mpv 走 --ao=null，普通播放走 HTML5 <audio> 照样出声 ——
 *  自动化实测/成品实测会真的放音乐。这里补一个 Chromium 层面的 mute-audio，
 *  对 <audio>、WebAudio、mpv 三路一起静音，且只在测试实例上生效。 */
if (process.env.LX_TEST_MUTE === '1') {
  try { app.commandLine.appendSwitch('mute-audio') } catch { /* 拿不到 app 就退化成只静音 mpv */ }
}
const DEFAULT_MUSIC_DIR = 'D:\\音乐'
// 应用显示名（窗口标题 / 托盘提示）
const APP_NAME = '猪专属播放器·联网版'
// 内部应用名绝不能跟着改。
// 实测：把这里换成带「·」的新名字后，Chromium 会去 %APPDATA%\<新名字> 建它自己的
// 目录（某些 Windows 环境建不了），结果是自定义协议 lxfile/lxcover 全部失效、
// <audio> 只报 "Format error"，而 http 请求却照常——极难排查。
// 所以内部名沿用老名字，界面上的名字用 APP_NAME 单独给。
app.setName('猪专属播放器')

// 数据目录（便携式）：放在应用目录下的 data\
// 不用系统默认 userData —— 部分 Windows 环境下 Chromium 在 %APPDATA% 里建不了
// 锁文件与缓存目录（Error code: 5），表现为双击后进程静默退出、没有窗口。
const DATA_DIR = process.env.LX_DATA
  ? path.resolve(process.env.LX_DATA)
  : app.isPackaged
    // 打包后 __dirname 在 app.asar 内（只读），必须落在 exe 同级目录
    ? path.join(path.dirname(process.execPath), 'data')
    : path.join(__dirname, '..', '..', 'data')
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
app.setPath('userData', DATA_DIR)
app.setPath('sessionData', DATA_DIR)

// 启动日志：无控制台时也能定位崩溃点
const LOG_FILE = process.env.LX_LOG || path.join(DATA_DIR, 'lx-player.log')
// v3.3.9：日志超 5MB 就轮转成 .old.log —— 以前无限增长且每条都是同步追加
try {
  const _st = fs.statSync(LOG_FILE)
  if (_st.size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE.replace(/\.log$/, '.old.log'))
} catch (err) { /* 首次运行没有日志 */ }
function logLine(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  try { fs.appendFileSync(LOG_FILE, line + '\n') } catch {}
  try { console.log(line) } catch {}
}
process.on('uncaughtException', (err) => {
  logLine('UNCAUGHT', err.stack || String(err))
})
process.on('unhandledRejection', (err) => {
  logLine('UNHANDLED_REJECTION', (err && err.stack) || String(err))
})

/**
 * 清掉 Chromium 在 data\ 下攒的纯缓存目录。
 *
 * 便携程序把 userData 指到了 data\，于是 Cache / Code Cache / GPUCache 全堆在
 * 用户眼皮底下，几个月能涨到几百 MB，而它们对播放没有任何用处。
 * 只删白名单里的纯缓存目录，绝不碰 settings.json / library.json / covers\ / Local Storage。
 */
const CACHE_DIRS = [
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'GraphiteDawnCache', 'GrShaderCache', 'ShaderCache',
  'Shared Dictionary', 'component_crx_cache'
]
async function cleanChromiumCache() {
  // 第四轮 §4.2 #3：启动路径上的同步递归删除会阻塞首帧（11 个目录 × 上千文件），
  // 改成异步并限流，删不掉（上一实例还占着）就跳过，不影响启动
  let removed = 0
  await Promise.all(CACHE_DIRS.map(async (name) => {
    const dir = path.join(DATA_DIR, name)
    try {
      if (!fs.existsSync(dir)) return
      await fsp.rm(dir, { recursive: true, force: true })
      removed++
    } catch (err) {
      // 文件被占用 → 跳过
    }
  }))
  if (removed) logLine('stage: cache-cleaned=' + removed + ' dirs')
}

/**
 * 结束上次被强杀留下的 mpv 进程。
 *
 * 主进程被任务管理器 / taskkill /F 干掉时，before-quit 不会执行，
 * 残留的 mpv 会一直霸占 WASAPI 独占 → 用户看到的是「播放器明明没开，
 * 别的程序全都没声音」。只杀命令行带我们命名管道前缀（lxmpv-）的 mpv，不误伤用户自己的。
 */
function killOrphanMpv() {
  if (process.platform !== 'win32') return
  // 命名管道是 lxmpv-<主进程PID>-<时间戳>，所以只杀「管道名里不是当前 PID」的那些。
  // 不能无条件扫所有 lxmpv-*：启动后渲染层会在 1~2 秒内拉起自己的 mpv，
  // 而这一步恰好也是异步的，会把刚起的引擎当孤儿杀掉。
  // （v1.6.0 实测踩到：日志里 killed-orphan-mpv 之后紧跟 mpv IPC 连接失败）
  // v3.3.2 关键修复：以前只排除「本进程」的管道名，于是两个实例同时开着时，
  // 后启动的那个会把前一个正在用的 mpv 当孤儿杀掉 —— 前一个立刻失声，
  // 而进度条还在按插值往前走（用户看到「没声音但还在放」）。
  // 现在从管道名 lxmpv-<归属PID>- 里解析出主进程 PID：
  // 归属进程还活着（且是播放器自己）就绝不动它，只有 owner 已经死了才算孤儿。
  const selfPid = process.pid
  const script = [
    'Get-CimInstance Win32_Process -Filter "Name=\'mpv.exe\'" | ForEach-Object {',
    '  $m = [regex]::Match($_.CommandLine, \'lxmpv-(\\d+)-\')',
    '  if (-not $m.Success) { return }',
    '  $owner = [int]$m.Groups[1].Value',
    '  if ($owner -eq ' + selfPid + ') { return }',
    '  $p = Get-Process -Id $owner -ErrorAction SilentlyContinue',
    "  if ($p -and ($p.ProcessName -like '猪专属播放器*' -or $p.Path -like '*lx-dev*')) { return }",
    // 开发模式主进程是 electron.exe（进程名匹配不到），按路径放行开发镜像
    '  $_.ProcessId',
    '}'
  ].join("\n")
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 8000 },
    (err, stdout) => {
      if (err || !stdout) return
      const pids = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+$/.test(s))
      // 第四轮 §4.2 #3：同步 taskkill 每个最长 5 秒，N 个孤儿就是 N×5s 的主进程卡死。
      // 改并发异步，全部结束再记一条日志。
      Promise.all(pids.map((pid) => new Promise((resolve) => {
        execFile('taskkill', ['/PID', pid, '/F'], { windowsHide: true, timeout: 5000 }, (e) => {
          if (!e) logLine('stage: killed-orphan-mpv=' + pid)
          resolve()
        })
      }))).catch(() => {})
    })
}
logLine('=== boot ===', process.argv.join(' '), 'electron', process.versions.electron)
logLine('stage: require-ok app=' + typeof app + ' protocol=' + typeof protocol)

try {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'lxfile',
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true }
    },
    {
      // v2.0：内嵌封面按需从音频文件里解出来，不再往 data\covers 写文件
      scheme: 'lxcover',
      privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: true }
    }
  ])
  logLine('stage: schemes-ok')
} catch (err) {
  logLine('FATAL registerSchemesAsPrivileged', err.stack || String(err))
  throw err
}

let win = null
let tray = null
// v2.8.26 修复「放大后按钮无法还原」：Windows 无边框窗口下 isMaximized() 有滞后
// （快速连点/贴边最大化时返回旧值），用它做分支会走错（已最大化却再 maximize → 空操作）。
// maximize/unmaximize 事件维护这个权威状态，分支判断与推送都用它。
let winMaxState = false
let store = null
let library = null
let userData = null
let quitting = false
/** 正在进行的扫描 Promise；lib:list 要等它结束，避免渲染进程读到半成品曲库 */
let activeScan = null
/** 第二实例在窗口页面就绪前发来的 open-files，缓存到渲染层 did-finish-load 时补发 */
let lastOpenFiles = null

// 共享状态访问器：全部走 getter（各子模块 init 注入后即时求值，无视声明顺序）
const G = {
  get logLine() { return logLine },
  get sendToRenderer() { return sendToRenderer },
  get toClientTrack() { return toClientTrack },
  get win() { return win },
  get tray() { return tray },
  get store() { return store },
  get library() { return library },
  get userData() { return userData },
  get quitting() { return quitting },
  get activeScan() { return activeScan },
  get lastOpenFiles() { return lastOpenFiles },
  get APP_NAME() { return APP_NAME },
  get DATA_DIR() { return DATA_DIR },
  get DEFAULT_SETTINGS() { return DEFAULT_SETTINGS },
  get invalidateCurrentStream() { return invalidateCurrentStream },
  get miniActive() { return miniActive },
  get isDev() { return isDev },
  get online() { return online },
  get fsp() { return fsp },
  get Readable() { return Readable },
  get execFile() { return execFile },
  get MpvEngine() { return MpvEngine },
  get MIME_BY_EXT() { return MIME_BY_EXT },
  get cacheDirPath() { return DC.cacheDirPath },
  get downloadDir() { return DL.downloadDir },
}

const _MODS = [PROTO, SCHEMA, DLYW, MPVM, DL, DC, SP].filter(Boolean)
for (const M of _MODS) M.init(G)











































/* ---------------- 默认配置 ---------------- */

const DEFAULT_SETTINGS = {
  musicDirs: [DEFAULT_MUSIC_DIR],
  volume: 0.8,
  muted: false,
  playMode: 'list', // list | single | shuffle | order
  fadeMs: 350,
  lyricFontSize: 20,
  lyricOffset: 0,
  lyricOffsetById: {},         // 每曲歌词偏移（v1.7）：{ trackId: 秒 }，优先于 lyricOffset
  theme: 'dark',
  // v2.8.40 / v3.3.48：主题色默认改成「跟随封面」（tonal palette 默认开，可关回固定色）
  accent: 'auto',
  accentAutoMigrated: false,   // 一次性迁移标记：老的裸色值 #31c27c → auto
  viewMode: 'list',            // v3.3.48：主列表形态 list | grid
  showLyricPanel: true,
  autoScanOnStart: false,
  watchFolders: true,          // 监视音乐文件夹变化并自动增量扫描（v1.7）
  closeToTray: false,
  closeAsk: true,              // v2.4：点 × 时弹窗询问（最小化到托盘 / 直接退出），勾「不再提示」后关闭
  // 音量均衡
  normalizeVolume: false,
  targetLufs: -16,
  trackGains: {},   // { trackId: dB } 响度分析自动计算
  manualGains: {},  // { trackId: dB } 用户手动指定（优先于自动）
  // 桌面歌词
  desktopLyric: { enabled: false, locked: false, fontSize: 34, color: '#ffffff', colorIdx: 0, bounds: null },
  // 均衡器（10 段：31/62/125/250/500/1k/2k/4k/8k/16k）
  eq: { enabled: false, preset: 'flat', bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // 迷你模式：enabled=当前是否迷你；bounds=迷你窗口尺寸位置；fullBounds=进迷你前的完整窗口
  mini: { enabled: false, bounds: null, fullBounds: null },
  // 独占输出（v1.5）：真实 bit-perfect 走 mpv + WASAPI 独占；关闭时用原本的 HTML5/WebAudio 链路
  exclusiveOutput: false,      // 独占输出（v1.5）：true 时用 mpv + WASAPI exclusive
  audioDevice: '',             // 独占输出设备（v1.6）：mpv 的 --audio-device，'' = 系统默认
  powerAfterQueue: 'off',      // v2.1：整队播完后 off|shutdown|hibernate|quit
  resumePos: {},               // 长音轨断点位置（v1.6）：{ trackId: 秒 }
  // 联网版（v3.0）：在线音乐
  onlineDownloadDir: '',       // 下载目录，'' = 默认「音乐\猪专属下载」
  onlineSources: ['kw', 'qq', 'kg', 'wy'],  // 参与搜索的音源（顺序即合并优先级）
  onlineQuality: 'master',    // master（母带，最大）| lossless | best | 128k（v3.3.38 默认提到母带：能高则高）
  onlineQualityMigrated: false,// v3.1 一次性迁移标记（老版本默认 best → lossless）
  onlineQualityMasterMigrated: false, // v3.3.38 一次性迁移标记（默认 → 母带）
  onlineQingOn: true,          // v3.2：青听网关（四家通吃、含母带）；关掉就只走 GDStudio
  onlineCacheOn: true,         // 播放时顺手把音频缓存到本地
  onlineCacheDir: '',          // 缓存目录，'' = 数据目录\music-cache
  onlineCacheLimitMB: 4096,    // 缓存上限（MB），0 = 不限；超了按最久没放的删
  onlineCacheClearOnExit: false, // v3.3.58：退出时自动清空在线缓存（默认保留缓存，面板可切换）
  onlineChkszKey: '',          // 可选：ChKSz API 的 apikey，填了就能给 QQ/酷狗 的歌拿无损
  onlineRecoverSkipCurrent: true // v3.3.74（R02-01）：换源默认跳过「正在播的那条源」，避免又搜回同一条死链
}

// 迷你卡片默认尺寸 / 尺寸下限
const MINI_DEFAULT_W = 320
const MINI_DEFAULT_H = 420
const MINI_MIN_W = 300
const MINI_MIN_H = 360
const FULL_MIN_W = 1000
const FULL_MIN_H = 640

/* ---------------- 窗口 ---------------- */

/** 当前是否处于迷你模式（唯一真理，渲染层靠事件同步） */
let miniActive = false

function miniCfg() {
  const s = store && store.get().settings
  return (s && s.mini) || {}
}

/** 把尺寸/位置夹到屏幕工作区内，避免换分辨率后窗口跑到看不见的地方 */
function clampToWorkArea(b) {
  const width = Math.max(200, Math.round(b.width || MINI_DEFAULT_W))
  const height = Math.max(200, Math.round(b.height || MINI_DEFAULT_H))
  let area = null
  try {
    const hasPos = Number.isFinite(b.x) && Number.isFinite(b.y)
    // v3.3.17：没有坐标时不能拿 (0,0) 去匹配显示器 —— 副屏在主屏左侧/上方
    // 或任务栏在左/上时，(0,0) 不在主屏工作区，夹出来的位置会跑到错误的屏幕上。
    area = hasPos
      ? screen.getDisplayMatching({ x: b.x, y: b.y, width, height }).workArea
      : screen.getPrimaryDisplay().workArea
  } catch { /* screen 不可用时用默认值 */ }
  if (!area) {
    // 不能把 undefined 原样带回去：win.setBounds({x: undefined}) 会抛 TypeError
    return { x: 0, y: 0, width, height }
  }
  const w = Math.min(width, area.width)
  const h = Math.min(height, area.height)
  const x = Math.min(Math.max(Number.isFinite(b.x) ? b.x : area.x + area.width - w - 24, area.x), area.x + area.width - w)
  const y = Math.min(Math.max(Number.isFinite(b.y) ? b.y : area.y + 80, area.y), area.y + area.height - h)
  return { x, y, width: w, height: h }
}

/** 等一次窗口事件（带超时兜底），用于 unmaximize 这类异步状态切换 */
function waitWindowEvent(win, ev, timeout = 500) {
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const fin = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      try { win.removeListener(ev, fin) } catch {}
      resolve()
    }
    win.on(ev, fin)          // once 的包装函数 removeListener 匹配不到
    timer = setTimeout(fin, timeout)
  })
}

/**
 * 切换迷你模式：同一个窗口缩放，不做第二个窗口（播放状态天然连续）。
 * 进迷你前把完整窗口的尺寸位置存进 settings.mini.fullBounds，退出时原样还原。
 */
let miniBusy = false
let miniDesired = null

async function applyMini(on) {
  if (!win || win.isDestroyed()) return miniActive
  on = !!on
  // v3.3.17：进迷你时若窗口是最大化状态，会 await 一次 unmaximize（最长 500ms）。
  // 这段窗口里 miniActive 还是旧值，「on === miniActive」的早退会把**后来的**那次
  // 切换当成重复请求丢掉 —— 快速连按两次（托盘 + 全局快捷键）最终会停在你不想去的状态。
  if (miniBusy) { miniDesired = on; return miniActive }
  if (on === miniActive) return miniActive
  miniBusy = true
  try {
    return await applyMiniOnce(on)
  } finally {
    miniBusy = false
    const want = miniDesired
    miniDesired = null
    if (want != null && want !== miniActive) {
      // 异步期间攒下的最后一次请求，串行地补执行
      applyMini(want).catch(() => {})
    }
  }
}

async function applyMiniOnce(on) {
  const cfg = miniCfg()

  if (on) {
    // 记下"进迷你前是不是最大化"，回来时要还原成同样的形态
    const wasMax = win.isMaximized()
    if (wasMax) {
      // Windows 上 unmaximize 是异步的，必须先挂监听再触发，否则会漏掉事件（只剩超时兜底）
      const wait = waitWindowEvent(win, 'unmaximize')
      win.unmaximize()
      // unmaximize 在隐藏窗口上会隐式 show 且不触发 show 事件，
      // 与 win:toggleMaximize 同口径：操作后立刻压回隐藏（守 §2 不变量 #9）
      if (TEST_HIDDEN()) win.hide()
      await wait
    }
    const prev = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
    // 只有"像完整窗口"的尺寸才写进 fullBounds：万一 prev 本身是卡片尺寸
    // （例如启动时就在迷你态、或外部调用顺序异常），存进去会让退出迷你时还原成小窗
    const prevUsable = Number.isFinite(prev.width) && Number.isFinite(prev.height) &&
      prev.width >= FULL_MIN_W && prev.height >= FULL_MIN_H
    store.patch({
      settings: {
        mini: {
          enabled: true,
          fullBounds: prevUsable ? { ...prev, maximized: wasMax } : cfg.fullBounds || null,
          bounds: cfg.bounds || { width: MINI_DEFAULT_W, height: MINI_DEFAULT_H, x: prev.x, y: prev.y }
        }
      }
    })
    // 必须先放开最小尺寸，否则 setBounds 会被 1000×640 卡住
    win.setMinimumSize(MINI_MIN_W, MINI_MIN_H)
    win.setMaximizable(false)
    const b = cfg.bounds && Number.isFinite(cfg.bounds.width) ? cfg.bounds : { width: MINI_DEFAULT_W, height: MINI_DEFAULT_H }
    win.setBounds(clampToWorkArea({
      width: Math.max(MINI_MIN_W, b.width),
      height: Math.max(MINI_MIN_H, b.height),
      x: Number.isFinite(b.x) ? b.x : prev.x,
      y: Number.isFinite(b.y) ? b.y : prev.y
    }))
    miniActive = true
  } else {
    const fb = cfg.fullBounds || {}
    // fullBounds 可能是脏数据（早期版本在迷你态里存过卡片尺寸）→ 不可信就回到默认大小
    const usable = Number.isFinite(fb.width) && Number.isFinite(fb.height) &&
      fb.width >= FULL_MIN_W && fb.height >= FULL_MIN_H
    win.setMinimumSize(FULL_MIN_W, FULL_MIN_H)
    win.setMaximizable(true)
    win.setBounds(clampToWorkArea({
      width: usable ? fb.width : 1280,
      height: usable ? fb.height : 800,
      x: usable ? fb.x : undefined,
      y: usable ? fb.y : undefined
    }))
    if (fb.maximized) {
      win.maximize()
      if (TEST_HIDDEN()) win.hide()
    }
    miniActive = false
    store.patch({ settings: { mini: { enabled: false } } })
  }

  refreshTrayMenu()
  sendToRenderer('win:mini-state', { mini: miniActive })
  return miniActive
}

function createWindow() {
  const bounds = store.get().window || {}
  const mc = miniCfg()
  miniActive = !!(mc && mc.enabled)
  const mb = (mc && mc.bounds) || {}

  const width = miniActive ? Math.max(MINI_MIN_W, mb.width || MINI_DEFAULT_W) : (bounds.width || 1280)
  const height = miniActive ? Math.max(MINI_MIN_H, mb.height || MINI_DEFAULT_H) : (bounds.height || 800)
  const x = miniActive ? (Number.isFinite(mb.x) ? mb.x : bounds.x) : bounds.x
  const y = miniActive ? (Number.isFinite(mb.y) ? mb.y : bounds.y) : bounds.y

  const placed = clampToWorkArea({ width, height, x, y })
  win = new BrowserWindow({
    width: placed.width,
    height: placed.height,
    x: placed.x,
    y: placed.y,
    minWidth: miniActive ? MINI_MIN_W : FULL_MIN_W,
    minHeight: miniActive ? MINI_MIN_H : FULL_MIN_H,
    maximizable: !miniActive,
    show: false,
    // v3.3.29：后台实例不进任务栏，避免 maximize() 隐式 show 时任务栏闪烁
    skipTaskbar: TEST_HIDDEN(),
    frame: false,
    // v2.8.27 试验：去掉 WS_THICKFRAME，看能否消除 Windows 把标题栏判成 caption
    thickFrame: process.env.LX_THICK === '0' ? false : true,
    backgroundColor: '#0f1115',
    title: APP_NAME,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  // v3.3.29 最终兜底：Electron 的 maximize() / restore() 会隐式 show 窗口
  // （放大键两连击实测必触发），这是「窗口弹出」的真正来源。测试态下任何
  // show 事件立刻压回隐藏，且不进任务栏；isMaximized() 等状态不受影响。
  if (TEST_HIDDEN()) {
    win.hide()
    win.on('show', () => { if (!win.isDestroyed()) win.hide() })
  }

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))

  // v3.3.13：第二实例可能在页面加载完成前就发来 open-files，这里补发一次
  win.webContents.on('did-finish-load', () => {
    if (lastOpenFiles) {
      const payload = lastOpenFiles
      lastOpenFiles = null
      sendToRenderer('open-files', payload)
    }
  })

  win.once('ready-to-show', () => {
    // 首次加载 koffi 和绑定 Win32 函数较慢，提前完成以免阻塞第一次拖动。
    if (process.platform === 'win32') setImmediate(__getNativeWin)
    // v3.3.22 / v3.3.29：LX_TEST_HIDDEN=1 时窗口不显示（后台冒烟/成品实测），绝不抢前台焦点。
    // maximize() 在 Windows 上会隐式把窗口 show 出来，必须放在守卫之后；
    // 再显式 hide() 兜底，防止其它路径提前置了 WS_VISIBLE。
    if (TEST_HIDDEN()) { win.hide(); return }
    if (bounds.maximized && !miniActive) win.maximize()
    win.show()
  })

  const saveBounds = () => {
    if (!win || win.isDestroyed()) return
    const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds()
    // 迷你模式只记迷你尺寸，别把 320×420 写进完整窗口的位置里
    if (miniActive) {
      store.patch({ settings: { mini: { bounds: b } } })
    } else {
      store.patch({ window: { ...b, maximized: win.isMaximized() } })
    }
  }
  win.on('resize', debounce(saveBounds, 400))
  win.on('move', debounce(saveBounds, 400))

  // v2.8.26：最大化权威状态 = 事件驱动，变化即推渲染层（外部贴边最大化图标也能跟上）
  win.on('maximize', () => {
    winMaxState = true
    sendToRenderer('win:max-state', true)
  })
  win.on('unmaximize', () => {
    winMaxState = false
    sendToRenderer('win:max-state', false)
  })

  win.on('close', (e) => {
    if (!quitting) {
      const st = store.get().settings
      // v2.4：默认每次点 × 都问一次（最小化到托盘 / 直接退出），勾了「不再提示」后按记住的选择执行
      if (st.closeAsk) {
        e.preventDefault()
        // 第四轮 §4.2 #7：既不 await 也不 catch，抛错就是 unhandledRejection
        handleCloseAsk().catch((err) => logLine('[win] 关闭询问失败 ' + ((err && err.message) || err)))
        return
      }
      if (st.closeToTray) {
        e.preventDefault()
        win.hide()
        return
      }
    }
    saveBounds()
    // 主窗口真要关掉 → 桌面歌词一起收（否则只剩一个歌词窗悬空，进程也不会退出）。
    // 这里的 quitting 只用来阻止歌词窗口把 enabled 改成 false，下次启动仍能恢复。
    quitting = true
    DLYW.closeLyricWindow()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    // v3.3.7：只放行网页链接。file:// 等任何协议都交给系统打开是不必要的攻击面
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // 第四轮 §4.6：只有 setWindowOpenHandler 不够 —— 把外部文件/目录拖到非拖拽区时，
  // Chromium 会当成「导航到 file://」，整个渲染层被替换成文件内容、状态全丢。
  // 这里挡住一切非本应用页面（devtools 与内置页面除外），与渲染层的全局 preventDefault 纵深配合。
  win.webContents.on('will-navigate', (event, targetUrl) => {
    const cur = win.webContents.getURL() || ''
    // v3.3.63：以前是 targetUrl.startsWith('file://' + __dirname) —— Windows 上真实 URL 是
    // file:///D:/...（三斜杠），这个前缀永远匹配不上，等于只剩「等于当前页」一条判据。
    // 现在按 URL 解析后比较所在目录，语义与注释一致（同目录的本地页面才允许）。
    const isSelf = (() => {
      if (targetUrl === cur) return true
      try {
        const t = new URL(targetUrl)
        const c = new URL(cur)
        if (t.protocol !== 'file:' || c.protocol !== 'file:') return false
        const dirOf = (u) => path.dirname(decodeURIComponent(u.pathname)).toLowerCase()
        return dirOf(t) === dirOf(c)
      } catch (e) { return false }
    })()
    if (!isSelf) {
      event.preventDefault()
      logLine('[win] 已拦截页面导航：' + String(targetUrl).slice(0, 120))
    }
  })

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      win.webContents.toggleDevTools()
      event.preventDefault()
    }
  })

  // 任务栏悬停时的那排媒体按钮（初始为"播放"态）
  updateThumbar(false)
}

function debounce(fn, ms) {
  let t = null
  return (...args) => {
    clearTimeout(t)
    t = setTimeout(() => fn(...args), ms)
  }
}

/* ---------------- 托盘 ---------------- */

/** 托盘菜单重建（迷你开关的勾选态会变，不能只建一次） */
/* ---------------- 睡眠定时（v1.7 托盘入口，v2.2 移到 app 内播放条） ---------------- */

let sleepTimerId = null
let sleepMinutes = 0
let sleepEndsAt = 0   // 到点时刻的 Date.now()，渲染层用它显示倒计时

/** 广播当前定时状态给渲染层（minutes=0 表示无定时） */
function pushSleepState() {
  sendToRenderer('sleep-state', { minutes: sleepMinutes, endsAt: sleepEndsAt || null })
}

/** minutes=0 表示关闭。到点只做一件事：让渲染层淡出并暂停。 */
function setSleepTimer(minutes) {
  if (sleepTimerId) { clearTimeout(sleepTimerId); sleepTimerId = null }
  // v3.3.13：超 2^31-1ms 会被 Node clamp 成 1ms，定时器立刻触发
  sleepMinutes = Math.min(24 * 60, Math.max(0, Math.floor(Number(minutes) || 0)))
  sleepEndsAt = 0
  if (sleepMinutes > 0) {
    logLine('[sleep] 定时 ' + sleepMinutes + ' 分钟')
    sleepEndsAt = Date.now() + sleepMinutes * 60 * 1000
    sleepTimerId = setTimeout(() => {
      sleepTimerId = null
      sleepMinutes = 0
      sleepEndsAt = 0
      sendToRenderer('sleep-timer', { fired: true })
      pushSleepState()
    }, sleepMinutes * 60 * 1000)
  } else {
    logLine('[sleep] 已关闭')
  }
  pushSleepState()
}

/* ---------------- 播放结束后动作（v2.1） ---------------- */

const POWER_LABEL = { off: '不处理', shutdown: '关机', hibernate: '休眠', quit: '关闭播放器' }
/** 'off' | 'shutdown' | 'hibernate' | 'quit' */
let powerAfterQueue = 'off'

function setPowerAfterQueue(kind) {
  // v2.8.53 / v3.3.62：改变「播放结束后」必须先撤销已经排上队的动作。
  // runPowerAction() 会把 kind 抓进 15 秒定时器的闭包，这里只改设置/菜单/通知
  // 影响不到它 —— 用户把「关机」改成「不处理」（直觉上就是取消）后，15 秒到点
  // 照样 shutdown /s /t 30，未保存的工作就这么丢了（本轮审查 P1）。
  // cancelPowerAction() 自带「没有排队就不动作」的守卫，并能推 kind:null 让倒计时消失。
  if (powerPending || systemShutdownPending) cancelPowerAction()
  powerAfterQueue = POWER_LABEL[kind] ? kind : 'off'
  logLine('[power] 播放结束后：' + powerAfterQueue)
  store.patch({ settings: { powerAfterQueue } })
  refreshTrayMenu()
  // v3.3.63：这里与 runPowerAction 以前各推一次 'power-after-queue'，但 preload 里
  // 对应的 onPowerAfterQueue 已在「死接线清理」时移除（渲染层无消费方，界面读的是
  // settings + power-action）。两处一起删掉，别留「注释说没有、代码在发」的状态。
}

/**
 * 队列播完（渲染层上报）。只在真的"外面还有歌"时才动手：
 * 循环模式列表回卷也算一次播完，用户要的就是那个时刻关机。
 */
function runPowerAction() {
  // v3.3.82（P1）：后台/自动化实例永远不执行「播放结束后」动作。
  // 测试实例跑在真实机器上（音乐库是真的、用户是真的），一旦因为配置里残留的
  // shutdown 走到这里，15 秒后就是一次真关机 —— 而测试自己根本不关心这个副作用。
  if (TEST_HIDDEN()) {
    if (powerAfterQueue !== 'off') {
      logLine('[power] 后台实例忽略队列结束动作：' + powerAfterQueue)
      powerAfterQueue = 'off'
      store.patch({ settings: { powerAfterQueue: 'off' } })
    }
    return
  }
  if (powerAfterQueue === 'off') return
  const kind = powerAfterQueue
  powerAfterQueue = 'off'
  store.patch({ settings: { powerAfterQueue: 'off' } })
  sendToRenderer('power-action', { kind, delay: 15 })
  logLine('[power] 队列结束，执行 ' + kind + '（15 秒内可在托盘取消）')

  // 给用户 15 秒反悔时间：误触关机比少关一次机难受得多
  // v3.3.7：先清掉可能还挂着的旧定时器 —— 反悔窗口内重新设置、队列又播完一次时，
  // 直接覆盖会让第一个定时器到点照常执行（届时「取消」只能取消第二个）
  if (powerPending) { clearTimeout(powerPending); powerPending = null }
  powerPending = setTimeout(() => {
    powerPending = null
    refreshTrayMenu()
    if (kind === 'quit') { quitting = true; app.quit(); return }
    try {
      if (kind === 'shutdown') {
        // v3.3.17：标志必须**先于** execFile 立起来，并立刻重建托盘。
        // 以前它在 execFile 之后赋值，而托盘重建发生在这之前 —— 结果是
        // 「15 秒反悔窗口到点 → 30 秒系统关机窗口」这段时间里，
        // 托盘菜单上根本没有「取消关机」，用户错过 toast 就只能等关机。
        systemShutdownPending = true
        if (systemShutdownTimer) clearTimeout(systemShutdownTimer)
        systemShutdownTimer = setTimeout(() => {
          systemShutdownTimer = null
          systemShutdownPending = false
          refreshTrayMenu()
        }, 30000)
        if (systemShutdownTimer.unref) systemShutdownTimer.unref()
        refreshTrayMenu()
        execFile('shutdown', ['/s', '/t', '30'], { windowsHide: true }, (err) => onShutdownDone(err, 'shutdown'))
      } else if (kind === 'hibernate') {
        execFile('shutdown', ['/h'], { windowsHide: true }, (err) => onShutdownDone(err, 'hibernate'))
      }
    } catch (err) {
      logLine('[power] 执行失败 ' + err.message)
    }
  }, 15000)
  refreshTrayMenu()   // v3.3.13：赋值之后重建，「取消关机」菜单项才真的出现
}

let powerPending = null
/** 系统 shutdown /s /t 30 的 30 秒可取消窗口（独立于 15 秒反悔窗口） */
let systemShutdownPending = false
let systemShutdownTimer = null
function onShutdownDone(err, kind) {
  if (!err) return
  // v3.3.20：取消命令失败 ≠ 关机命令失败。以前两者共用这个回调，
  // `shutdown /a` 在「本来就没有排队关机」时报错，界面就拿走一条
  // 「系统拒绝执行关机命令」—— 用户刚点了取消，1 秒后看到红字报错。
  if (kind === 'cancel') {
    logLine('[power] 取消关机命令未生效（多半是没有排队中的关机）: ' + (err.message || String(err)))
    return
  }
  logLine('[power] shutdown 命令失败 ' + (err.message || String(err)))
  // v3.3.17：失败必须反馈到界面。界面 15 秒前已经提示「即将关机」，
  // 而组策略禁用关机 / 权限不足时什么都不会发生 —— 用户会一直等着它关。
  systemShutdownPending = false
  if (systemShutdownTimer) { clearTimeout(systemShutdownTimer); systemShutdownTimer = null }
  refreshTrayMenu()
  const what = kind === 'hibernate' ? '休眠' : '关机'
  sendToRenderer('power-action', { kind: null, error: '系统拒绝执行' + what + '命令（可能被组策略禁用）' })
}
function cancelPowerAction() {
  // v3.3.13：15 秒反悔窗口结束后系统关机还有 30 秒可取消，两种状态都要能取消
  if (!powerPending && !systemShutdownPending) return false
  // v3.3.20：只有真的发出过 shutdown /s /t 才需要 /a。
  // 以前无条件调 `shutdown /a`，没有排队中的关机时它必然失败，失败回调
  // 又走 onShutdownDone → 给界面推一条「系统拒绝执行关机命令」——
  // 用户明明取消成功了，1 秒后又看到一条红色报错（本轮 P2）。
  const needAbort = systemShutdownPending
  if (powerPending) { clearTimeout(powerPending); powerPending = null }
  if (systemShutdownTimer) { clearTimeout(systemShutdownTimer); systemShutdownTimer = null }
  systemShutdownPending = false
  // 第四轮 §4.2 #5：直接传 onShutdownDone 会把 (err, stdout, stderr) 里的 stdout 当 kind
  if (needAbort) {
    try { execFile('shutdown', ['/a'], { windowsHide: true }, (err) => onShutdownDone(err, 'cancel')) } catch (err) { logLine('[power] 取消执行失败 ' + err.message) }
  }
  logLine('[power] 已取消')
  refreshTrayMenu()   // v3.3.9：不然「⚠ 取消关机」菜单项一直残留
  sendToRenderer('power-action', { kind: null })
  return true
}

/**
 * v2.4：点 × 弹窗问「最小化到托盘还是直接退出」。
 * 勾选「不再提示」后记住这次的选择（可在托盘菜单改回来）；
 * 不勾则只对本次生效，设置不变。弹窗失败时退回旧行为（按 closeToTray 设置执行）。
 */
/** 关窗询问是否已经在弹（连点 × / 托盘退出同时触发时只能有一个对话框） */
let closeAskBusy = false

async function handleCloseAsk() {
  // v3.3.77（P3-1）：后台/自动化实例（TEST_HIDDEN）不能弹原生模态框 —— 没人点，
  // 关窗会永远卡在那里，整条 GUI 测试链断掉。直接按托盘设置执行。
  if (TEST_HIDDEN()) {
    if (win && !win.isDestroyed()) {
      if (store.get().settings.closeToTray) win.hide()
      else { quitting = true; win.close() }
    }
    return
  }
  if (closeAskBusy) return
  closeAskBusy = true
  try {
    const r = await dialog.showMessageBox(win, {
      type: 'question',
      title: '关闭播放器',
      message: '点击 × 时想做什么？',
      detail: '勾选「不再提示」后将按这次的选择执行，之后可在托盘菜单里改回来。',
      buttons: ['最小化到托盘', '直接退出', '取消'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: '不再提示',
      checkboxChecked: false,
      noLink: true
    })
    // v3.3.17：弹窗是异步模态，期间窗口可能已经被销毁（托盘退出 / 上一次 quit）。
    // 对已销毁的 BrowserWindow 调 hide()/close() 会抛 "Object has been destroyed"。
    if (r.response === 2) return
    if (!win || win.isDestroyed()) return
    const toTray = r.response === 0
    if (r.checkboxChecked) {
      store.patch({ settings: { closeToTray: toTray, closeAsk: false } })
      refreshTrayMenu()
      logLine('[close] 记住选择：' + (toTray ? '最小化到托盘' : '直接退出') + '（不再提示）')
    } else {
      logLine('[close] 本次：' + (toTray ? '最小化到托盘' : '直接退出'))
    }
    if (toTray) { win.hide(); return }
    quitting = true
    win.close()
  } catch (err) {
    logLine('[close] 询问弹窗失败 ' + err.message + '，按托盘设置执行')
    // catch 里同样要判窗口存活，且异常不能再从 catch 逸出
    if (win && !win.isDestroyed()) {
      if (store.get().settings.closeToTray) win.hide()
      else { quitting = true; win.close() }
    }
  } finally {
    closeAskBusy = false
  }
}

/**
 * 显示主窗口。窗口已被销毁（退出清理的 20 秒窗口期内 window-all-closed 已触发）
 * 时重建一个 —— 以前只判 `if (win)`，销毁后点托盘会在原生回调里抛
 * "Object has been destroyed"，之后菜单就再也没反应了。
 */
function showMainWindow() {
  // v3.3.29：后台实例不把窗口拉到前台（托盘点击 / second-instance 都会走到这里）
  if (TEST_HIDDEN()) return
  // v3.3.77（P3-2）：退出清理的 20 秒窗口期内窗口已销毁，此时点托盘会重建一个
  // 新窗口 —— 托盘已经 destroy 掉、quit 已在路上，重建出来的窗口没人管。
  if (quitting) return
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return
  }
  try { createWindow() } catch (e) { logLine('[win] 重建主窗口失败 ' + e.message) }
}

function refreshTrayMenu() {
  if (!tray) return
  try {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => showMainWindow() },
      {
        label: '迷你模式',
        type: 'checkbox',
        checked: miniActive,
        click: () => applyMini(!miniActive)
      },
      { label: '桌面歌词', click: () => sendToRenderer('shortcut', 'dlyric') },
      {
        // v2.1：整队播完之后做什么。和「睡眠定时」是两件事——那个是到点暂停，这个看进度
        label: '播放结束后' + (POWER_LABEL[powerAfterQueue] ? '（' + POWER_LABEL[powerAfterQueue] + '）' : ''),
        submenu: ['off', 'shutdown', 'hibernate', 'quit'].map((k) => ({
          label: POWER_LABEL[k],
          type: 'radio',
          checked: powerAfterQueue === k,
          click: () => setPowerAfterQueue(k)
        }))
      },
      {
        label: '关闭时询问（点 × 弹窗选择）',
        type: 'checkbox',
        checked: store.get().settings.closeAsk !== false,
        click: (item) => store.patch({ settings: { closeAsk: item.checked } })
      },
      {
        label: '关闭时最小化到托盘',
        type: 'checkbox',
        checked: store.get().settings.closeToTray === true,
        click: (item) => store.patch({ settings: { closeToTray: item.checked } })
      },
      { type: 'separator' },
      ...((powerPending || systemShutdownPending) ? [{ label: '⚠ 取消关机 / 休眠', click: () => cancelPowerAction() }] : []),
      { label: '退出', click: () => { quitting = true; app.quit() } }
    ]))
  } catch (err) {
    console.error('[tray] 菜单更新失败:', err.message)
  }
}

/**
 * 任务栏缩略图工具栏（悬停任务栏图标时出现的那排媒体按钮）。
 * Electron 没有暴露 Windows SMTC 接口，这是纯 JS 能做到的最接近的一层。
 * 图标是 make-thumbar-icons.py 生成的 16x16 单色 PNG。
 */
let thumbarPlaying = false
function updateThumbar(playing) {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return
  thumbarPlaying = !!playing
  const dir = path.join(__dirname, '..', 'assets')
  const ic = (name) => nativeImage.createFromPath(path.join(dir, name))
  try {
    win.setThumbarButtons([
      {
        tooltip: '上一首',
        icon: ic('thumb-prev.png'),
        click: () => sendToRenderer('shortcut', 'prev')
      },
      {
        tooltip: thumbarPlaying ? '暂停' : '播放',
        icon: ic(thumbarPlaying ? 'thumb-pause.png' : 'thumb-play.png'),
        click: () => sendToRenderer('shortcut', 'play-pause')
      },
      {
        tooltip: '下一首',
        icon: ic('thumb-next.png'),
        click: () => sendToRenderer('shortcut', 'next')
      }
    ])
  } catch (err) {
    logLine('WARN thumbar 设置失败', err.message)
  }
}

/* ---------------- 音乐文件夹监视（v1.7） ---------------- */

/** 只关心这些扩展名：音源、歌词、同级封面。其他文件变动忽略，避免无意义的重扫。 */
const WATCH_EXTS = new Set([
  '.flac', '.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.ape', '.wma',
  '.aiff', '.aif', '.dsf', '.dff', '.mka', '.lrc', '.jpg', '.jpeg', '.png', '.webp', '.bmp'
])
let watchers = []
let watchTimer = null
/* v3.3.78：监视扫描改成「智能防抖 + 子集扫描」。状态说明：
 *   watchBatchStart  本批第一个事件的时刻（算最大等待预算用）
 *   watchPendingDirs 本批事件落在哪些目录（只重扫这些，不再全根 walk）
 *   watchPendingAll  拿不到变化路径（filename 为空）或子集不可信 → 老实全根扫
 *   watchTailTimer   扫描后的补扫定时器（半截文件）
 *   watchTailUsed    本轮尾巴补扫是否已排过（避免稳定后每 3 秒空扫一遍） */
let watchBatchStart = 0
let watchPendingDirs = new Set()
let watchPendingAll = false
let watchTailTimer = null
let watchTailUsed = false

/** watcher 失效后的重挂定时器（见 startWatching 的 error 回调） */
let watchRebuildTimer = null
let watchRebuildCount = 0   // 连续重挂次数（成功挂上就归零）

function stopWatching() {
  for (const w of watchers) { try { w.close() } catch (e) { /* 已关 */ } }
  watchers = []
  if (watchTimer) { clearTimeout(watchTimer); watchTimer = null }
  if (watchTailTimer) { clearTimeout(watchTailTimer); watchTailTimer = null }
  if (watchRebuildTimer) { clearTimeout(watchRebuildTimer); watchRebuildTimer = null }
  watchBatchStart = 0
  watchPendingDirs = new Set()
  watchPendingAll = false
  watchTailUsed = false
}

/**
 * 监听音乐目录（递归）。Windows 支持 recursive，大目录也没问题。
 *
 * v3.3.78：以前是「任一事件 → 固定 8 秒后全根重扫」。慢在两点：8 秒是硬延迟（用户
 * 拷完一首歌要盯着看半天），而全根重扫很贵（递归 walk + 逐文件 stat），所以延迟不敢调小。
 * 现在改成两件事一起：事件只记「变化发生在哪个目录」，静默 1.2 秒即扫该目录（子集），
 * 连绵不断的事件最多等 6 秒必扫一次；扫完 3 秒再补一次尾巴扫描，把「拷贝中读到半截」的文件补全。
 */
/**
 * 排一次「整体重挂」：目录被删/改名、网络盘掉线、句柄耗尽、启动期不可达都走这里。
 * 退避上限 5 分钟，避免目录长期不可用时每 30 秒狂刷一轮 fs.watch。
 */
function scheduleWatchRebuild() {
  if (watchRebuildTimer) return
  watchRebuildCount = Math.min(watchRebuildCount + 1, 4)
  const delay = Math.min(30000 * Math.pow(2, watchRebuildCount - 1), 300000)
  watchRebuildTimer = setTimeout(() => {
    watchRebuildTimer = null
    try { startWatching() } catch (e) { /* 忽略 */ }
  }, delay)
  if (watchRebuildTimer.unref) watchRebuildTimer.unref()
}

function startWatching() {
  stopWatching()
  const s = store.get().settings
  if (s.watchFolders === false) { logLine('[watch] 已关闭'); return }
  const dirs = (Array.isArray(s.musicDirs) ? s.musicDirs.filter(Boolean) : [])
    .filter((d) => typeof d === 'string' && PROTO.isSafeMediaRoot(d))
  for (const dir of dirs) {
    try {
      const w = fs.watch(dir, { recursive: true }, (evt, filename) => {
        // v3.3.78：filename 是相对监视根的路径。拿它算出「变化所在目录」，只重扫那一块；
        // 拿不到（部分网络盘/驱动在 rename、删除时传 null）就退回全根扫。
        if (!filename) { scheduleWatchScan(null); return }
        const name = String(filename)
        if (!WATCH_EXTS.has(path.extname(name).toLowerCase())) return
        scheduleWatchScan(path.dirname(path.join(dir, name)))
      })
      // v3.3.17：FSWatcher 收到 error（目录被删/改名、网络盘掉线、句柄耗尽）后就永久失效，
      // 但以前它仍留在 watchers 里、也没有任何重建路径 —— 用户拔插移动硬盘或改名再改回，
      // 之后所有新增曲目都不再自动入库，只剩手点扫描。
      w.on('error', (err) => {
        logLine('WARN watch 错误', dir, err.message)
        try { w.close() } catch (e) { /* 已关 */ }
        const i = watchers.indexOf(w)
        if (i >= 0) watchers.splice(i, 1)
        scheduleWatchRebuild()
      })
      watchers.push(w)
    } catch (err) {
      logLine('WARN watch 启动失败（目录不存在或无权限）', dir, err.message)
      // 第四轮 §4.1 #6：fs.watch 对「启动期不可达」的目录是**同步抛错**，
      // 走这里既不会产生 watcher，也就永远不会触发 error 事件 —— 自动增量入库
      // 在整个会话里彻底失效。catch 里同样排一次重挂（30 秒后，带退避上限）。
      scheduleWatchRebuild()
    }
  }
  if (watchers.length) watchRebuildCount = 0
  logLine('[watch] 监视 ' + watchers.length + ' 个目录')
}

/**
 * 排一次监视扫描（v3.3.78）。
 * @param {string|null} dirHint 变化所在目录；null/空表示「不知道变在哪」→ 全根扫
 */
function scheduleWatchScan(dirHint) {
  if (typeof dirHint === 'string' && dirHint) watchPendingDirs.add(dirHint)
  else watchPendingAll = true
  const now = Date.now()
  if (!watchBatchStart) watchBatchStart = now
  if (watchTimer) clearTimeout(watchTimer)
  // 智能防抖：静默 1.2 秒就扫；事件连绵不断时最多等 6 秒（预算在 nextDelayMs 里算）
  watchTimer = setTimeout(() => { runWatchScan() }, WATCHP.nextDelayMs(watchBatchStart, now))
  if (watchTimer.unref) watchTimer.unref()
  // 新事件进来 → 允许再排一次尾巴补扫
  watchTailUsed = false
}

/** 取走本批累积的变化目录。取走后新到的事件重新累积，扫描期间的事件不会丢 */
function takeWatchBatch() {
  const dirs = Array.from(watchPendingDirs)
  const all = watchPendingAll
  watchPendingDirs = new Set()
  watchPendingAll = false
  watchBatchStart = 0
  return { dirs, all }
}

/**
 * 把「变化目录」收敛成可以交给 scan 的目录集合。
 *
 * 事件可能晚到：目录已被删/改名、连删多层、设置刚换过（路径已在根外）。
 * 逐个往上找第一个仍可达的祖先；任何一个定位不到就返回 null，调用方退回全根扫 ——
 * 宁可慢一次，也不能让「目录不存在」进 missingRoots 使整轮跳过清理。
 *
 * @param {string[]} hints
 * @param {string[]} roots 已过 isSafeMediaRoot 的音乐根
 * @returns {Promise<string[]|null>} null = 不可信，退回全根
 */
async function resolveWatchDirs(hints, roots) {
  const picked = []
  for (const hint of hints) {
    let dir = hint
    let found = ''
    for (let i = 0; i < 16; i++) {
      if (!roots.some((r) => WATCHP.insideRoot(dir, r))) break
      try {
        const st = await fsp.stat(dir)
        if (st.isDirectory()) { found = dir; break }
      } catch (err) { /* 不可达：继续往上找 */ }
      const up = path.dirname(dir)
      if (!up || up === dir) break
      dir = up
    }
    if (!found) return null
    picked.push(found)
  }
  const collapsed = WATCHP.collapseDirs(picked)
  if (!collapsed.length || collapsed.length > WATCHP.TUNING.MAX_DIRS) return null
  return collapsed
}

/**
 * @param {{dirs?:string[]|null, all?:boolean, tail?:boolean}} [opts]
 *   dirs 有值时用这批（尾巴补扫沿用上一轮目录），否则取走累积批次。
 */
async function runWatchScan(opts = {}) {
  watchTimer = null
  const batch = Array.isArray(opts.dirs) ? { dirs: opts.dirs, all: !!opts.all } : takeWatchBatch()
  if (library.scanning || activeScan) {
    // 正在扫（可能用户手动点了）：把这批目录塞回去，扫完立刻接上
    for (const d of batch.dirs) watchPendingDirs.add(d)
    if (batch.all || !batch.dirs.length) watchPendingAll = true
    if (!watchBatchStart) watchBatchStart = Date.now()
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => { runWatchScan(opts) }, WATCHP.TUNING.BUSY_RETRY_MS)
    if (watchTimer.unref) watchTimer.unref()
    return
  }
  const s = store.get().settings
  if (s.watchFolders === false) return
  // v3.3.77（P2-1）：文件监视的增量扫描以前直接用 s.musicDirs，是唯一没过
  // isSafeMediaRoot 的扫描入口 —— settings.json 被写进盘符根/系统目录后，
  // 每 8 秒的 watch 扫描会把整个盘索引进库（能显示、播不了）。
  const roots = (Array.isArray(s.musicDirs) ? s.musicDirs : [])
    .filter((d) => typeof d === 'string' && PROTO.isSafeMediaRoot(d))
  if (!roots.length) return
  // v3.3.78：能定位到变化目录就只扫那一块。全根 walk + 逐文件 stat 是「以前不敢把
  // 防抖降下来」的根本原因；只扫变化目录之后，1.2 秒的感知延迟才真正便宜。
  let scanDirs = null
  if (!batch.all && batch.dirs.length) {
    scanDirs = await resolveWatchDirs(batch.dirs, roots)
    if (!scanDirs) logLine('[watch] 变化目录定位失败，退回全根扫描')
  }
  const wholeTree = !scanDirs
  if (wholeTree) scanDirs = roots
  logLine('[watch] 检测到文件变化，开始增量扫描 ' + (wholeTree
    ? '(全根 ' + roots.length + ')'
    : '(子集 ' + scanDirs.length + '/' + roots.length + ')'))
  // v3.3.10：run 必须声明在 try 外 —— 上一版 const run 在 try 块内，
  // finally 里引用必然 ReferenceError → activeScan 永远清不掉，
  // 后续 watch 扫描全部失效（每 8 秒空转重试）+ 每次一个 unhandledRejection
  // v3.3.78：尾巴补扫用「失败清单有没有涨」判断文件是否还在被写
  const failBefore = library.failures ? library.failures.size : 0
  let run = null
  try {
    run = library.scan(scanDirs, (p) => {
      sendToRenderer('lib:scan-progress', {
        phase: p.phase, done: p.done, total: p.total,
        track: p.track ? toClientTrack(p.track) : null
      })
    })
    activeScan = run
    const res = await run
    if (res && res.skipped) return   // 别把 skipped 当成「扫描完成」广播出去
    logLine('[watch] 完成 ' + JSON.stringify({
      added: res.added, updated: res.updated, removed: res.removed, total: res.total, failed: res.failed
    }))
    sendToRenderer('lib:scan-done', res)
    // v3.3.78：事件到达时文件往往还在拷（读到半截 → duration=0 或解析失败）。
    // 扫完 3 秒补一次把刚落地的文件补全；补完还有新失败说明还在写，9 秒后再补最后一次。
    // 最多跳两下，之后必须收敛 —— 否则持续拷贝会变成无限的定时扫描。
    const failAfter = library.failures ? library.failures.size : 0
    const dirtyScan = !!(res.added || res.updated || res.removed || res.failed || failAfter > failBefore)
    const hops = opts.hops || 0
    if (dirtyScan && hops < 2 && (hops > 0 || !watchTailUsed)) {
      if (hops === 0) watchTailUsed = true
      if (watchTailTimer) clearTimeout(watchTailTimer)
      const snap = wholeTree ? null : scanDirs.slice()
      const delay = hops === 0 ? WATCHP.TUNING.TAIL_MS : WATCHP.TUNING.TAIL_MS * 3
      watchTailTimer = setTimeout(() => {
        watchTailTimer = null
        runWatchScan({ dirs: snap, all: !snap, tail: true, hops: hops + 1 })
      }, delay)
      if (watchTailTimer.unref) watchTailTimer.unref()
    }
  } catch (err) {
    logLine('[watch] 扫描失败 ' + err.message)
  } finally {
    // v3.3.7：必须条件清空 —— watch 扫描运行中用户手动扫了库，activeScan 已被
    // 换成手动任务的 promise，这里无条件置 null 会让 lib:list 不再等手动扫描。
    // 注意不能再 scheduleWatchScan()：它是文件事件驱动的，这里无条件排一次
    // 会变成「每 16 秒空扫一遍全库」的死循环；扫描期间来的文件事件本来就有挂起的定时器兜底
    if (activeScan === run) activeScan = null
  }
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'assets', 'tray.png')
    let img = nativeImage.createFromPath(iconPath)
    if (img.isEmpty()) {
      img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'icon.png'))
    }
    if (img.isEmpty()) return
    tray = new Tray(img.resize({ width: 16, height: 16 }))
    tray.setToolTip(APP_NAME)
    refreshTrayMenu()
    tray.on('click', () => {
      // 第四轮 §4.1 #7：窗口被销毁后模块级 win 不会置 null，win.isVisible() 直接抛
      // "Object has been destroyed"。统一走 showMainWindow()，它已处理销毁/最小化/隐藏
      if (!win || win.isDestroyed()) { showMainWindow(); return }
      if (win.isVisible()) win.hide()
      else showMainWindow()
    })
  } catch (err) {
    console.error('[tray] 创建失败:', err.message)
  }
}

/* ---------------- 全局快捷键 ---------------- */

const SHORTCUTS = {
  'MediaPlayPause': 'play-pause',
  'MediaNextTrack': 'next',
  'MediaPreviousTrack': 'prev',
  'MediaStop': 'stop',
  'CommandOrControl+Alt+Space': 'play-pause',
  'CommandOrControl+Alt+Right': 'next',
  'CommandOrControl+Alt+Left': 'prev',
  'CommandOrControl+Alt+Up': 'volume-up',
  'CommandOrControl+Alt+Down': 'volume-down',
  'CommandOrControl+Alt+D': 'dlyric',
  'CommandOrControl+Alt+M': 'mini-toggle'
}

function registerShortcuts() {
  const failed = []
  for (const [accel, action] of Object.entries(SHORTCUTS)) {
    try {
      const ok = globalShortcut.register(accel, () => sendToRenderer('shortcut', action))
      if (!ok) failed.push(accel)
    } catch {
      failed.push(accel)
    }
  }
  return failed
}

function sendToRenderer(channel, payload) {
  // v3.3.20：isDestroyed() 为 false 时 webContents 仍可能已经被销毁（窗口正在关，
  // 两个状态不同步），那时 .send() 会抛 "Object has been destroyed" —— 调用点大多在
  // 异步回调里，抛出去就是一次 uncaughtException。两道都判。
  if (!win || win.isDestroyed()) return
  const wc = win.webContents
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) return
  wc.send(channel, payload)
}

/**
 * 只盯当前这首的 lrc 文件：用户在外面改了歌词，立刻告诉渲染层重新读，
 * 不用切歌也不用重启。切到下一首会自动把上一个监听关掉。
 */
let lyricWatch = []
/** 当前在看的歌词文件（rename 后用它重建监视） */
let currentLyricFiles = []

/**
 * v3.3.63：lyric:read 的代次。handler 里有两处 await（stat / readFile），快速切歌时
 * 先发起的调用可能后返回，把 watcher 挂到**上一首**的文件上 —— 症状是「改了 .lrc
 * 歌词界面不刷新」，只有再切一次歌才恢复。所有 watchLyricFile 都先比代次。
 */
let lyricWatchSeq = 0

function watchLyricFile(files, trackId) {
  for (const w of lyricWatch) { try { w.close() } catch (err) { /* 忽略 */ } }
  lyricWatch = []
  currentLyricFiles = []
  const list = (Array.isArray(files) ? files : [files]).filter(Boolean)
  currentLyricFiles = list.slice()
  if (!list.length) return
  for (const f of list) {
    try {
      let closed = false
      const w = fs.watch(f, { persistent: false }, (evt) => {
        sendToRenderer('lyric:changed', trackId)
        // v3.3.17：多数编辑器/mp3tag 保存 .lrc 是「写临时文件 + rename 覆盖」。
        // Windows 上旧 watcher 钉的是 inode，rename 后最多收到一次事件就永久静默 ——
        // 以前没有任何重建路径，用户在外面改完歌词界面就不再刷新。
        if (evt === 'rename' && !closed) {
          closed = true
          try { w.close() } catch (e) { /* 已关 */ }
          const i = lyricWatch.indexOf(w)
          if (i >= 0) lyricWatch.splice(i, 1)
          setTimeout(() => {
            if (currentLyricFiles.includes(f)) watchLyricFile(currentLyricFiles, trackId)
          }, 800).unref?.()
        }
      })
      // 第四轮 §4.2 #6：error 分支以前只吞错，watcher 永久失效 —— 用户在外面改 .lrc
      // 就再也不刷新。与 rename 分支一致地 close + 摘链 + 重建。
      w.on('error', () => {
        if (closed) return
        closed = true
        try { w.close() } catch (e) { /* 已关 */ }
        const i = lyricWatch.indexOf(w)
        if (i >= 0) lyricWatch.splice(i, 1)
        setTimeout(() => {
          if (currentLyricFiles.includes(f)) watchLyricFile(currentLyricFiles, trackId)
        }, 800).unref?.()
      })
      lyricWatch.push(w)
    } catch (err) { /* 监视不了就算了，mtime 兜底 */ }
  }
}

/* ---------------- 内嵌歌词（按音频 mtime 缓存） ---------------- */

/** trackId → { audioMtime, text }：同一份文件没被改过就不重复解析标签 */
const embLyricCache = new Map()
async function readEmbeddedCached(trackId, audioPath, audioMtime) {
  if (!audioPath || !audioMtime) return null
  const hit = embLyricCache.get(trackId)
  if (hit && hit.audioMtime === audioMtime) {
    // 第四轮 §4.2 #6：命中不刷新顺序 → 500 条上限实际是 FIFO，
    // 热门曲目被反复淘汰后每次都要重新解析整首音频的标签
    embLyricCache.delete(trackId)
    embLyricCache.set(trackId, hit)
    return hit.text
  }
  const text = await readEmbeddedLyric(audioPath)
  embLyricCache.delete(trackId)   // v3.3.9：先删再插，淘汰才真的是「最久未用」
  embLyricCache.set(trackId, { audioMtime, text })
  // v3.3.7：加上限 —— 几千首全听一遍会攒几十 MB 歌词全文，不能无限涨
  if (embLyricCache.size > 500) embLyricCache.delete(embLyricCache.keys().next().value)
  return text
}












/**
 * 从「当前正在加载的流地址」反推回 song，作废它的直链缓存。
 * 只处理主进程自己拼的两种地址：lxstream://play/<source>/<id> 与本地代理的 /stream?src=&id=
 */
function invalidateCurrentStream() {
  const file = String((MPVM.mpvEngine && MPVM.mpvEngine._lastFile) || '')
  if (!file) return
  try {
    // 第四轮 §3.3 #3：旧的 legacy 分支是死代码 —— lxstream://play/<src>/<id> 里 "play" 是 host，
    // 换成 http:// 后 hostname='play'、pathname='/<src>/<id>'，`parts[0] === 'play'` 恒假，
    // 于是这条分支从来没作废过任何东西。这里按真实形态分别解析。
    if (file.startsWith('lxstream://')) {
      const u = new URL(file)
      if (u.hostname !== 'play' && !u.hostname) return
      const parts = u.pathname.replace(/^\/+/, '').split('/').filter(Boolean)
      if (parts.length >= 2) {
        // v3.3.18：传 null 清掉这首歌所有档位（含 flac: 前缀与降级 best 键）
        online.invalidateUrl({ source: decodeURIComponent(parts[0]), id: decodeURIComponent(parts[1]) }, null)
      }
      return
    }
    const u = new URL(file)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return
    if (u.pathname !== '/stream') return
    const src = u.searchParams.get('src')
    const id = u.searchParams.get('id')
    if (src && id) online.invalidateUrl({ source: src, id }, null)
  } catch (e) { /* 不是流地址（本地文件），忽略 */ }
}
































/**
 * 注册全部 IPC 通道。
 *
 * 这里只做分发，具体通道按业务域拆到下面的 registerXxxIpc()：
 * 库 / 设置 / 歌单 / 用户数据 / 歌词 / 联网 / 系统 / 窗口 / 桌面歌词 / mpv / 诊断 / 电源。
 * 拆分前是一个 800+ 行的巨型函数，改任意一个通道都要在整段里翻找；
 * 现在按域定位，通道名的先后顺序与原来完全一致（不影响行为）。
 */
function registerIpc() {
  registerLibraryIpc()
  registerSettingsIpc()
  registerPlaylistIpc()
  registerUserDataIpc()
  registerLyricIpc()
  registerOnlineIpc()
  registerSystemIpc()
  registerWindowIpc()
  registerDlyricIpc()
  registerMpvIpc()
  registerDiagIpc()
  registerPowerIpc()
}

/** 音乐库：列表与扫描 */
function registerLibraryIpc() {
  // —— 音乐库 ——
  // 扫库期间 lib:list 必须等待扫描结束，否则渲染进程会读到半成品列表
  ipcMain.handle('lib:list', async () => {
    if (activeScan) {
      try { await activeScan } catch { /* 扫描失败也用现有数据 */ }
    }
    return library.list().map(toClientTrack)
  })

  ipcMain.handle('lib:scan', async (event, dirs) => {
    // v3.3.13：已有扫描在跑时 library.scan() 会立刻返回 { skipped: true }。
    // 绝不能把这个 skipped 的 run 赋给 activeScan（会覆盖真扫描引用，
    // lib:list 的 await activeScan 便不再等待 → 渲染层读到半成品曲库），
    // 也不能广播「扫描完成」让界面提前收起进度。
    if (library.scanning || activeScan) {
      return { skipped: true, added: 0, updated: 0, removed: 0, failed: 0, total: library.list().length }
    }
    // v3.3.20：入参必须与 settings:patch 走同一把尺子。以前直接把渲染层传来的
    // dirs 交给 library.scan，任何目录都能被索引（越权读到文件名），
    // 而不在白名单里的根扫出来的曲目又播不了 —— 用户只看到「有歌名但放不出来」。
    // 全部被拒时不能退化成空扫描（空扫描会走清理阶段把曲目删光），直接报错。
    // 而且必须与 settings.musicDirs **求交集**：只做形状校验的话，路径照样能被索引，
    // 但扫出来的曲目过不了 isAllowedMediaPath —— 用户看到「有歌名、点了放不出来」。
    const fallbackDirs = store.get().settings.musicDirs
    const allowed = new Set((Array.isArray(fallbackDirs) ? fallbackDirs : [])
      .filter((d) => typeof d === 'string' && PROTO.isSafeMediaRoot(d))
      .map((d) => path.resolve(PROTO.fixDriveRoot(d)).toLowerCase()))
    const rawDirs = Array.isArray(dirs) && dirs.length ? dirs : fallbackDirs
    const targetDirs = (Array.isArray(rawDirs) ? rawDirs : [])
      .filter((d) => typeof d === 'string' && PROTO.isSafeMediaRoot(d)
        && allowed.has(path.resolve(PROTO.fixDriveRoot(d)).toLowerCase()))
    if (!targetDirs.length) {
      return { ok: false, error: '没有可用的音乐目录（路径不在允许范围内）', added: 0, updated: 0, removed: 0, failed: 0, total: library.list().length }
    }
    const sender = event.sender
    const run = library.scan(targetDirs, (p) => {
      if (!sender.isDestroyed()) {
        sender.send('lib:scan-progress', {
          phase: p.phase,
          done: p.done,
          total: p.total,
          track: p.track ? toClientTrack(p.track) : null
        })
      }
    })
    activeScan = run
    try {
      const res = await run
      if (res && res.skipped) return res   // 竞态兜底：不要广播 skipped
      if (!sender.isDestroyed()) sender.send('lib:scan-done', res)
      // v3.3.23：扫描完成后后台预热内嵌封面（重启预热循环，自动停掉旧循环）
      try { library.startCoverWarmup() } catch (err) { /* 忽略 */ }
      return res
    } finally {
      if (activeScan === run) activeScan = null
    }
  })

}

/** 设置读写：patch 走键白名单 + 形状校验；目录/监视开关变化后重挂 watcher */
/**
 * v3.3.63：settings 里混着主进程私有凭据（onlineChkszKey），不能整份下发到渲染层。
 * 「填没填」这种信息走 online:extraKeyGet（只回头尾掩码）。
 */
function publicSettings(s) {
  if (!s || typeof s !== 'object') return s
  // 用浅拷贝 + delete，不用解构 rest —— 本仓库的 check-decls 扫描器不认 rest 变量，
  // 会把它报成「引用了但没声明」。
  const out = Object.assign({}, s)
  delete out.onlineChkszKey
  return out
}

function registerSettingsIpc() {
  // —— 设置 ——
  ipcMain.handle('settings:get', () => publicSettings(store.get().settings))
  ipcMain.handle('settings:patch', (e, patch) => {
    const before = store.get().settings || {}
    // v3.3.13：键白名单 + 按 DEFAULT_SETTINGS 形状做值校验 + 递归防原型污染
    const filtered = SCHEMA.sanitizeSettingsPatch(patch, DEFAULT_SETTINGS)
    const blocked = []
    for (const k of Object.keys(patch && typeof patch === 'object' ? patch : {})) {
      if (!Object.prototype.hasOwnProperty.call(filtered, k)) blocked.push(k)
    }
    if (blocked.length) logLine('[settings] 拒绝非法/未知设置键:', blocked.join(', '))
    const prevDirs = JSON.stringify(before.musicDirs || [])
    const prevWatch = before.watchFolders
    const next = store.patch({ settings: filtered }).settings
    // 目录列表或监视开关变了 → 重新挂 watcher（v1.7）
    const dirsChanged = JSON.stringify(next.musicDirs || []) !== prevDirs
    if (dirsChanged || next.watchFolders !== prevWatch) {
      startWatching()
    }
    // v3.3.77（P2-3）：被移除目录下的曲目要跟着清掉，否则库里留一堆幽灵曲
    if (dirsChanged) {
      library.pruneOutsideRoots(next.musicDirs).then((n) => {
        if (n > 0) logLine('[library] 移除目录后清理曲目 ' + n + ' 首')
      }).catch((err) => logLine('[library] 清理移除目录失败 ' + (err && err.message)))
    }
    return publicSettings(next)
  })

}

/**
 * v3.3.64：在线曲目元数据表（收藏 / 歌单里的在线曲靠它重播）。
 *
 * 为什么必须单独存：favorites / playlists[].trackIds 只有字符串 id，
 * 渲染层拿 `state.byId` 反查本地曲库。在线曲不在曲库里，id 反查必然落空，
 * 结果就是「收藏了但我的收藏里看不见」。所以收藏/入歌单的在线曲要把
 * 标题/歌手/时长/原音源一起落盘，重播时按记录重新解析取流。
 *
 * 清理规则：只留「仍被收藏或被任一歌单引用」的条目。收藏与歌单的每次变更
 * 都调一次 pruneOnlineTracks()，表不会随使用时间无限膨胀。
 */
function pruneOnlineTracks() {
  const g = store.get()
  const r = OMETA.pruneToRefs(g.onlineTracks, g.favorites, g.playlists)
  // 必须 setKey 不能 patch：patch 走 deepMerge，它只「增/覆盖」不删键 ——
  // 传一个更小的表进去，被清掉的条目会原样留下（实测：移出歌单后记录永不消失）。
  if (r.dropped) store.setKey('onlineTracks', r.out)
}

/** 歌单：增删改 + m3u/m3u8 导入导出 */
function registerPlaylistIpc() {
  // —— 歌单 ——
  ipcMain.handle('playlists:get', () => store.get().playlists || [])
  ipcMain.handle('playlists:create', (e, name) => {
    const list = store.get().playlists || []
    const item = {
      id: 'pl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      // v3.3.77（P3）：与 update 同一口径 —— 允许空名回落，但要 trim + 限长
      name: String(name || '').trim().slice(0, 80) || '新建歌单',
      trackIds: [],
      createdAt: Date.now()
    }
    list.push(item)
    store.patch({ playlists: list })
    return item
  })
  ipcMain.handle('playlists:update', (e, payload) => {
    const { id, patch } = payload && typeof payload === 'object' ? payload : {}
    if (typeof id !== 'string' || !id) return null
    const list = store.get().playlists || []
    const idx = list.findIndex((p) => p.id === id)
    if (idx < 0) return null
    // v3.3.67：只放行展示字段。以前整段 spread：patch 能覆盖 id、
    // trackIds 传字符串会逐字符入库（'abc' → 'a','b','c'），且换 trackIds 后
    // onlineTracks 不会 prune → 留下永远显示不出来的孤儿元数据。
    const safe = {}
    if (patch && typeof patch === 'object') {
      if (typeof patch.name === 'string' && patch.name.trim()) safe.name = patch.name.trim().slice(0, 80)
      if (typeof patch.cover === 'string') safe.cover = patch.cover
      if (Array.isArray(patch.trackIds)) {
        safe.trackIds = patch.trackIds.filter((t) => typeof t === 'string' && t)
      }
    }
    list[idx] = { ...list[idx], ...safe }
    store.patch({ playlists: list })
    if (safe.trackIds) pruneOnlineTracks()
    return list[idx]
  })
  ipcMain.handle('playlists:remove', (e, id) => {
    store.patch({ playlists: (store.get().playlists || []).filter((p) => p.id !== id) })
    pruneOnlineTracks()
    return true
  })
  // v3.3.69：这两条通道原先只查 pl 存在，id / trackIds 都没校验 ——
  // trackIds 传字符串会逐字符写成 ['a','b','c']，传 undefined 直接抛错；
  // 从损坏存档读回的 pl.trackIds 非数组时 .includes / filter 也会崩。
  // 与同文件 playlists:update 的 Array.isArray 过滤口径对齐。
  ipcMain.handle('playlists:addTracks', (e, { id, trackIds } = {}) => {
    if (typeof id !== 'string' || !id || !Array.isArray(trackIds)) return null
    const ids = trackIds.filter((t) => typeof t === 'string' && t)
    const list = store.get().playlists || []
    const pl = list.find((p) => p.id === id)
    if (!pl) return null
    if (!Array.isArray(pl.trackIds)) pl.trackIds = []
    for (const t of ids) if (!pl.trackIds.includes(t)) pl.trackIds.push(t)
    store.patch({ playlists: list })
    pruneOnlineTracks()
    return pl
  })
  ipcMain.handle('playlists:removeTracks', (e, { id, trackIds } = {}) => {
    if (typeof id !== 'string' || !id || !Array.isArray(trackIds)) return null
    const ids = trackIds.filter((t) => typeof t === 'string' && t)
    const list = store.get().playlists || []
    const pl = list.find((p) => p.id === id)
    if (!pl) return null
    if (!Array.isArray(pl.trackIds)) pl.trackIds = []
    const set = new Set(ids)
    pl.trackIds = pl.trackIds.filter((t) => !set.has(t))
    store.patch({ playlists: list })
    pruneOnlineTracks()
    return pl
  })

  /**
   * 导出 m3u 歌单。渲染层只有曲目 id，路径由主进程按 library 反查（渲染层拿不到真实路径）。
   * 优先写相对路径（m3u 与音乐在同一棵树里时更耐搬动），跨盘时自动退化为绝对路径。
   */
  ipcMain.handle('playlist:exportM3u', async (e, { name, trackIds } = {}) => {
    if (!win) return { ok: false, error: '窗口未就绪' }
    // v3.3.77（P3-1）：后台实例不弹原生保存框（没人点会挂住）
    if (TEST_HIDDEN()) return { ok: false, canceled: true }
    // v3.3.77（P3）：trackIds 非数组（真值）以前直接 .map 抛 TypeError
    const ids = Array.isArray(trackIds) ? trackIds : []
    const tracks = ids.map((id) => library.get(id)).filter(Boolean)
    if (!tracks.length) return { ok: false, error: '歌单是空的' }
    const safe = String(name || '播放列表').replace(/[\\/:*?"<>|]/g, '_')
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '导出 m3u 歌单',
      defaultPath: safe + '.m3u8',
      filters: [{ name: 'M3U 播放列表', extensions: ['m3u8', 'm3u'] }]
    })
    if (canceled || !filePath) return { ok: false, canceled: true }
    const base = path.dirname(filePath)
    const lines = ['#EXTM3U']
    for (const t of tracks) {
      const rel = path.relative(base, t.path)
      const useRel = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
      const line = useRel ? rel : t.path
      // v3.3.67：以 '#' 开头的行会被 m3u 解析当作注释/指令（导入处也是这么判的），
      // 文件名恰好以 # 开头时加 './' 前缀，保证能原样导回来
      lines.push(line.startsWith('#') ? './' + line : line)
    }
    try {
      fs.writeFileSync(filePath, lines.join('\r\n') + '\r\n', 'utf8')
      return { ok: true, filePath, count: tracks.length }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  /** 导入 m3u：路径就地映射成 trackId，未在曲库里的条目单独计数（不报错） */
  ipcMain.handle('playlist:importM3u', async () => {
    if (!win) return { ok: false, error: '窗口未就绪' }
    if (TEST_HIDDEN()) return { ok: false, canceled: true }
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: '导入 m3u 歌单',
      filters: [{ name: 'M3U 播放列表', extensions: ['m3u8', 'm3u'] }],
      properties: ['openFile']
    })
    if (canceled || !filePaths.length) return { ok: false, canceled: true }
    const file = filePaths[0]
    let entries = []
    try {
      entries = PROTO.decodeText(fs.readFileSync(file)).split(/\r?\n/)
    } catch (err) {
      return { ok: false, error: err.message }
    }
    const base = path.dirname(file)
    const trackIds = []
    const seen = new Set()
    let unmatched = 0
    for (const raw of entries) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const abs = path.isAbsolute(line) ? line : path.resolve(base, line)
      const id = fileId(abs)
      if (!library.get(id)) { unmatched++; continue }
      if (seen.has(id)) continue
      seen.add(id)
      trackIds.push(id)
    }
    return {
      ok: true,
      name: path.basename(file, path.extname(file)),
      trackIds,
      unmatched
    }
  })

}

/** 收藏 / 历史 / 播放次数 / 上次会话 */
function registerUserDataIpc() {
  // —— 收藏 / 历史 / 播放次数 ——
  ipcMain.handle('favorites:get', () => store.get().favorites || [])
  ipcMain.handle('favorites:toggle', (e, trackId) => {
    // v3.3.66：非字符串会污染收藏数组，还会让 pruneToRefs 的 keep 集合（字符串）
    // 与表里那条对不上 —— 误删元数据，并留下一条永远点不开的收藏
    if (typeof trackId !== 'string' || !trackId) return store.get().favorites || []
    const favs = store.get().favorites || []
    const i = favs.indexOf(trackId)
    if (i >= 0) favs.splice(i, 1)
    else favs.unshift(trackId)
    store.patch({ favorites: favs })
    pruneOnlineTracks()
    return favs
  })
  /**
   * v3.3.63：批量收藏/取消。
   *
   * 以前渲染层对 N 首选中曲目串行调 N 次 favorites:toggle —— 每首一次 IPC 往返，
   * 且每次 store.patch 都要「原子写 tmp + fsync + rename」整份 settings.json。
   * 全选几十首点收藏就是几十次同步 fsync，右键菜单看着像卡死。
   */
  ipcMain.handle('favorites:setMany', (e, { ids, fav } = {}) => {
    // v3.3.77（P3）：单次批量上限 —— 每次 setMany 都会全量重写 settings.json，
    // 渲染层被注入后可以传一个超长数组把主进程拖死
    const list = Array.isArray(ids) ? ids.filter((x) => typeof x === 'string' && x).slice(0, 1000) : []
    if (!list.length) return store.get().favorites || []
    const set = new Set(store.get().favorites || [])
    for (const id of list) { if (fav) set.add(id); else set.delete(id) }
    const out = Array.from(set)
    store.patch({ favorites: out })
    pruneOnlineTracks()
    return out
  })

  /* ---- v3.3.64：在线曲目元数据（收藏 / 歌单持久化 + 重播） ---- */

  /** 全表（渲染层启动时取一次，用来把收藏/歌单里的在线 id 还原成可播放曲目） */
  ipcMain.handle('online:tracksGet', () => store.get().onlineTracks || {})

  /**
   * 记住若干在线曲目。只收「长得像曲目」的条目：渲染层传来的对象不可信，
   * 字段类型不对就跳过（否则一个畸形条目会让整表反序列化后渲染层崩）。
   */
  ipcMain.handle('online:tracksRemember', (e, metas) => {
    const list = OMETA.sanitizeMetas(metas)
    const cur = store.get().onlineTracks || {}
    if (!list.length) return cur
    const out = Object.assign({}, cur)
    // v3.3.66：逐条合并而不是整条覆盖 —— 后到的一条可能没有 spec（探测未完成 /
    // 省流量），整条替换会把已存的档位洗成「在线」（见 online-meta.mergeMeta）
    for (const m of list) out[m.id] = OMETA.mergeMeta(cur[m.id], m)
    store.setKey('onlineTracks', out)   // 同上：整表替换，别用会合并旧键的 patch
    return out
  })

  /** 忘掉若干在线曲目（取消收藏 / 移出歌单后兜底清理） */
  ipcMain.handle('online:tracksForget', (e, ids) => {
    const list = Array.isArray(ids) ? ids : [ids]
    const cur = store.get().onlineTracks || {}
    const out = Object.assign({}, cur)
    let changed = 0
    for (const id of list) {
      if (typeof id === 'string' && out[id]) { delete out[id]; changed++ }
    }
    if (changed) store.setKey('onlineTracks', out)
    else pruneOnlineTracks()
    return out
  })

  ipcMain.handle('history:get', () => store.get().history || [])
  ipcMain.handle('history:add', (e, trackId) => {
    // v3.3.67：与 favorites:toggle 同一把尺子 —— 非字符串 id 会污染 history/playCounts
    // （对象键被强转成 '[object Object]'，purge/prune 的 keep 集合对不上）
    if (typeof trackId !== 'string' || !trackId) return false
    const hist = (store.get().history || []).filter((h) => h.id !== trackId)
    hist.unshift({ id: trackId, at: Date.now() })
    store.patch({ history: hist.slice(0, 300) })
    return true
  })

  ipcMain.handle('playcount:get', () => store.get().playCounts || {})
  ipcMain.handle('playcount:inc', (e, trackId) => {
    if (typeof trackId !== 'string' || !trackId) return 0
    const pc = store.get().playCounts || {}
    pc[trackId] = (pc[trackId] || 0) + 1
    store.patch({ playCounts: pc })
    return pc[trackId]
  })

  ipcMain.handle('session:get', () => store.get().session || null)
  ipcMain.handle('session:set', (e, session) => {
    // v3.3.10：改整体替换（Store.setKey）—— deepMerge 会让旧 session 的键永久残留，
    // 恢复播放可能拿到过时字段
    store.setKey('session', session && typeof session === 'object' ? session : {})
    return true
  })

}

/** 歌词读取：返回 { text, mtimeMs }，并顺手监听对应 .lrc 的改动 */
function registerLyricIpc() {
  // —— 歌词 ——
  /**
   * v3.3.3：返回值从「纯文本」改成 { text, mtimeMs }，并顺手监听这个 lrc 文件。
   *
   * 之前渲染层按 trackId 永久缓存解析结果，用户在资源管理器里改完 .lrc，
   * 不重启播放器就一直是旧歌词（用户反馈的「改了歌词软件里还是旧的」）。
   * 现在渲染层用 mtime 判断要不要重新读；文件一改还会推 lyric:changed 让它立刻刷新。
   */
  ipcMain.handle('lyric:read', async (e, trackId) => {
    // v3.3.63：本调用一旦过期（用户又切了歌），就只返回文本、不再改 watcher
    const seq = ++lyricWatchSeq
    const watch = (files, id) => { if (seq === lyricWatchSeq) watchLyricFile(files, id) }
    const track = library.get(trackId)
    if (!track) {
      watch(null)
      return null
    }

    const lrc = track.lyric || null
    const audio = track.path || null
    // 切歌热路径：两次 stat 改异步，避免网络盘/冷盘时同步阻塞主进程事件循环
    const mtimeOf = async (p) => { try { return p ? (await fsp.stat(p)).mtimeMs : 0 } catch (err) { return 0 } }
    const lrcMtime = await mtimeOf(lrc)
    const audioMtime = await mtimeOf(audio)

    // v3.3.4：外置 .lrc 与内嵌 LYRICS 谁改得新用谁。
    // 只比「文件修改时间」：改 .lrc 会让 lrc 变新，改标签（Mp3tag 等）会让音频文件变新，
    // 两边都不用手动选。之前固定外置优先，才出现「标签改了但界面还是旧词」。
    if (lrc && lrcMtime && lrcMtime >= audioMtime) {
      try {
        const buf = await fsp.readFile(lrc)
        watch([lrc, audio], trackId)
        return { text: PROTO.decodeText(buf), mtimeMs: lrcMtime, source: 'lrc' }
      } catch (err) { /* 读不到就往下试内嵌 */ }
    }

    const emb = await readEmbeddedCached(trackId, audio, audioMtime)
    if (emb) {
      watch([audio], trackId)
      return { text: emb, mtimeMs: audioMtime, source: 'embedded' }
    }

    if (lrc) {
      try {
        const buf = await fsp.readFile(lrc)
        watch([lrc], trackId)
        return { text: PROTO.decodeText(buf), mtimeMs: lrcMtime, source: 'lrc' }
      } catch (err) { /* 忽略 */ }
    }
    watch(null)
    return null
  })

}

/** 联网版：在线搜索 / 解析 / 播放代理 / 下载管理 / 缓存 / 高级音源 */
function registerOnlineIpc() {
  // —— 联网版：在线音乐 ——
  ipcMain.handle('online:sources', () => online.listSources())
  // v3.3.79：音源清单状态（版本/来源/生效线路/每线档位），诊断面板与设置页可用
  ipcMain.handle('online:manifest', () => online.getManifestInfo())
  // v3.3.80：汽水分享链接 → 曲目（汽水没有搜索接口，只能按链接/ID 取）
  ipcMain.handle('online:resolveLink', (e, text) => online.resolveQishuiLink(String(text || '')))
  // v3.3.71（T02-03）：端口绑定失败（安全软件临时拦 / TIME_WAIT）属于可恢复故障。
  // 以前直接把空串交给渲染层，渲染层拿去拼出相对 /stream，<audio> 报
  // ERR_FILE_NOT_FOUND（错误链当 ENOENT），接着换源 → 再失败 → 连跳。
  // 这里只做有限次重试（2 次、间隔 250ms），拿不到就明确回空，由界面提示重试。
  ipcMain.handle('online:proxyBase', async () => {
    let base = await SP.ensureStreamBase()
    if (base) return base
    await new Promise((r) => setTimeout(r, 250))
    base = await SP.ensureStreamBase()
    return base || ''
  })

  ipcMain.handle('online:search', async (e, { keyword, page, limit, sources } = {}) => {
    const kw = String(keyword || '').trim()
    if (!kw) return { list: [], keyword: '' }
    const rawSources = Array.isArray(sources) && sources.length
      ? sources
      : (store.get().settings.onlineSources || ['kw', 'qq', 'kg', 'wy'])
    // v3.3.18：limit=1e9 / page=-1 / 畸形源 id 会原样灌进四家的接口与合并逻辑
    const useSources = rawSources.filter((s) => !!online.SOURCES[s])
    const pg = Math.min(1000, Math.max(1, Number(page) || 1))
    const lim = Math.min(50, Math.max(1, Number(limit) || 30))
    const t0 = Date.now()
    const list = await online.search(kw, pg, lim, useSources)
    logLine(`[online] 搜索「${kw}」p${pg} → ${list.length} 条 ${Date.now() - t0}ms`)
    return { list, keyword: kw, page: pg }
  })

  /**
   * 播放前先解析：这样「无版权/只有试听」能在界面上说清楚，
   * 而不是让 <audio> 或 mpv 直接报一个用户看不懂的错误。
   */
  const playableCtrls = new WeakMap()
  // v3.3.31：按「搜索轮次」分组的探测控制器。第四轮按 sender 一刀切会把渲染层
  // 同一轮 3 路并发探测互相 abort，只有最后一个能活到出结果。
  const probeRounds = new WeakMap()   // sender -> { round, ctrls: Set<AbortController> }

  ipcMain.handle('online:playable', async (e, song) => {
    if (!song || !song.source || !song.id) return { ok: false, error: '参数不完整' }
    // v3.3.18：连点几首时旧解析链不该继续跑完（含 ChKSz 请求与 urlCache 写入）
    const prev = playableCtrls.get(e.sender)
    if (prev) { try { prev.abort() } catch (err) { /* 忽略 */ } }
    const ctrl = new AbortController()
    playableCtrls.set(e.sender, ctrl)
    const prefer = DL.qualityPref()
    // 第四轮 §4.5.2 #3：online:probe 有 13s/9s 总超时，而真正决定「点歌后多久出声」的
    // online:playable 反而没有 —— 内部预算再全，也不该让一个 IPC 无限挂着。
    // 无损档要等 7s/12s 的无损窗口，给 16s；其它档 12s。
    const totalMs = (prefer === 'lossless' || prefer === 'master') ? 16000 : 12000
    let playTimer = null
    const timerP = new Promise((r) => { playTimer = setTimeout(() => r(null), totalMs) })
    try {
      const info = await Promise.race([online.getPlayable(song, prefer, { signal: ctrl.signal }), timerP])
      if (!info) {
        // race 输了（或上游 cancel 让 getPlayable 返回 null）→ 收掉在途请求
        try { ctrl.abort() } catch (err) { /* 忽略 */ }
        return { ok: false, error: '解析超时，各音源都没有及时返回可用地址（可重试或换源）' }
      }
      const actual = info.song || song
      // v3.3.13：streamUrl 是无人读取的死字段（渲染层走 online:proxyBase 自己拼 /stream），移除
      return {
        ok: true,
        song: actual,
        fallback: !!info.fallback,
        partial: !!info.partial,
        lossless: !!info.lossless,
        level: info.level || '',
        from: info.from || '',
        bitrate: info.bitrate || 0,
        ext: info.ext || 'mp3',
        size: info.size || 0
      }
    } catch (err) {
      return { ok: false, error: err.message || '解析失败' }
    } finally {
      // 超时后必须把整条解析链收掉，否则它会在后台跑完并继续扣 ChKSz 每日额度
      clearTimeout(playTimer)
      if (playableCtrls.get(e.sender) === ctrl) playableCtrls.delete(e.sender)
    }
  })

  /**
   * v3.3.18（第四轮 P1 #7）：作废某首歌的直链缓存。
   *
   * 以前只有 mpv **独占**输出下的 file-error 会走 invalidateCurrentStream()，
   * 而默认共享输出时 mpvEngine 为空，那条链第一行就 return —— 死链在 20 分钟缓存里
   * 被反复命中，换源不触发，用户只能重启。渲染层 <audio> 报错时改走这个 IPC 对称作废。
   */
  ipcMain.handle('online:invalidate', (e, song) => {
    if (!song || !song.source || !song.id) return { ok: false }
    try {
      const hit = online.invalidateUrl({ source: String(song.source), id: String(song.id) }, song.prefer || null)
      return { ok: true, hit: !!hit }
    } catch (err) {
      return { ok: false }
    }
  })

  /**
   * v3.2.1：列表里的「音质」探测。
   *
   * 搜索接口给的码率是平台标称值（酷我一律 128k、QQ 一律 128k），既不反映实际，
   * 也看不出有没有无损——用户看到一列 128k 就以为放不了 flac。
   * 这里对可见的十几行各问一次解析服务，拿真实文件大小算码率，
   * 顺带把直链塞进缓存：真点播放时就不用再解析了。
   */
  ipcMain.handle('online:probe', async (e, song, round) => {
    if (!song || !song.source || !song.id) return { ok: false }
    const prefer = DL.qualityPref()
    if (prefer === '128k') return { ok: false, skipped: true }
    // v3.3.31：母带档无损窗口 12s，老的 8s 总超时会在网关返回前先判失败；
    // 其它档窗口 7s，给 9s 余量。与 online.js 的 losslessWait 对齐。
    const probeBudget = prefer === 'master' ? 13000 : 9000
    const ck = `${song.source}:${song.id}:${prefer}`
    const hit = DL.probeCache.get(ck)
    if (hit && Date.now() - hit.at < DL.PROBE_TTL) return hit.data
    // v3.3.31：换关键词只递增渲染层的 probeToken 并作为 round 传进来。
    // 同一轮内的并发探测共用一个 Set，互不取消；只有新轮到达才整轮作废，
    // 既保住「旧轮不再烧解析额度」，也不再让 3 路 worker 互相 abort。
    const rk = String(round ?? '')
    const prevRound = probeRounds.get(e.sender)
    if (prevRound && prevRound.round !== rk) {
      for (const c of prevRound.ctrls) { try { c.abort() } catch (err) { /* 忽略 */ } }
      prevRound.ctrls.clear()
    }
    const rs = (prevRound && prevRound.round === rk)
      ? prevRound
      : { round: rk, ctrls: new Set() }
    probeRounds.set(e.sender, rs)
    const probeCtrl = new AbortController()
    rs.ctrls.add(probeCtrl)
    const run = async () => {
      const probeRun = online.getPlayable(song, prefer, { signal: probeCtrl.signal })
      probeRun.catch(() => {})   // v3.3.9：超时后丢弃的那份别变成 unhandledRejection
      let probeTimer = null
      const timerP = new Promise((r) => { probeTimer = setTimeout(() => r(null), probeBudget) })
      let info = null
      try {
        info = await Promise.race([probeRun, timerP])
      } finally {
        clearTimeout(probeTimer)   // v3.3.13：成功也要清，别留空定时器
        // v3.3.18：超时后必须收掉输家，否则无损链仍后台跑完并扣每日额度
        if (!info) probeCtrl.abort()
      }
      if (!info) {
        // 失败也短缓存 30 秒：滚动列表反复重发同一首的探测同样会烧额度
        DL.probeCache.set(ck, { at: Date.now() - (DL.PROBE_TTL - 30000), data: { ok: false } })
        throw new Error('no info')
      }
      const data = {
        ok: true,
        lossless: !!info.lossless,
        level: info.level || '',
        bitrate: info.bitrate || 0,
        ext: info.ext || 'mp3',
        size: info.size || 0
      }
      DL.probeCache.set(ck, { at: Date.now(), data })
      // v3.3.7：加上限淘汰，长会话不再缓慢膨胀
      if (DL.probeCache.size > 500) {
        const now = Date.now()
        for (const [k, v] of DL.probeCache) { if (now - v.at > DL.PROBE_TTL) DL.probeCache.delete(k) }
        while (DL.probeCache.size > 500) DL.probeCache.delete(DL.probeCache.keys().next().value)
      }
      return data
    }
    try {
      return await DL.probeLimit(run)
    } catch (err) {
      return { ok: false }
    } finally {
      rs.ctrls.delete(probeCtrl)
      if (!rs.ctrls.size && probeRounds.get(e.sender) === rs) probeRounds.delete(e.sender)
    }
  })

  ipcMain.handle('online:lyric', async (e, song) => {
    if (!song || !song.source || !song.id) return null
    try {
      return await online.getLyric(song)
    } catch (err) {
      return null
    }
  })

  // —— 在线音乐下载管理（v3.3）：任务可见 / 可暂停 / 可删除 ——
  ipcMain.handle('online:download', async (e, song) => {
    if (!song || !song.source || !song.id) return { ok: false, error: '参数不完整' }
    const key = `${song.source}:${song.id}`
    for (const t of DL.dlTasks.values()) {
      if (t.key !== key) continue
      if (t.status === 'paused') return { ok: false, error: '这首在下载列表里（已暂停），去列表点继续', id: t.id }
      if (t.status === 'downloading' || t.status === 'queued' || t.status === 'pausing') return { ok: false, error: '这首正在下载中', id: t.id }
      // v3.3.66：已下载完的再点一次以前会新建任务，dlPickPath 用 wx 占位后序号化，
      // 落成「歌名 (2).mp3」—— 扫描后曲库多一首重复曲。已完成就不再重下。
      if (t.status === 'done') return { ok: false, error: '这首已经下载过了', id: t.id, done: true, path: t.path || '' }
      // 第四轮 §4.5.2 #8：已失败的任务直接复用并重跑，别在列表里再堆一条同 key 的
      if (t.status === 'error') {
        t.error = ''
        t.received = 0
        t.total = 0
        t.speed = 0
        t.status = 'queued'
        DL.dlBroadcast(true)
        DL.dlRun(t)
        return { ok: true, id: t.id, dir: DL.downloadDir() }
      }
    }
    const task = {
      id: 'd' + Date.now().toString(36) + (++DL.dlSeq),
      key,
      song: { source: song.source, id: song.id, title: song.title || '', artist: song.artist || '', duration: song.duration || 0 },
      status: 'queued',
      received: 0, total: 0, speed: 0,
      path: '', ext: '', at: Date.now()
    }
    DL.dlTasks.set(task.id, task)
    DL.dlBroadcast(true)
    DL.dlRun(task)
    return { ok: true, id: task.id, dir: DL.downloadDir() }
  })

  ipcMain.handle('online:dlList', () => Array.from(DL.dlTasks.values()).map(DL.toDownloadDto))

  ipcMain.handle('online:dlPause', (e, id) => {
    const t = DL.dlTasks.get(String(id))
    if (!t || t.status !== 'downloading') return { ok: false }
    t.status = 'pausing'
    // 保留本次直链记录：续传前由 downloader 与重新解析结果比对，直链变了才丢残片；
    // 这里删掉会让「暂停→继续」每次都无条件重下，或绕过一致性校验写出坏文件
    try { if (t.abort) t.abort.abort() } catch (err) { /* 忽略 */ }
    DL.dlBroadcast(true)
    return { ok: true }
  })

  ipcMain.handle('online:dlResume', (e, id) => {
    const t = DL.dlTasks.get(String(id))
    // v3.3.9：pausing 必须拦 —— abort 还在途时续传会双写同一个 .part（文件损坏），
    // 且旧循环的 finally 会把新任务的 abort 控制器抹掉，任务从此无法暂停/删除
    // v3.3.13：done/error 也拒绝，避免重跑覆盖已完成/已失败的任务
    if (!t || t.status === 'downloading' || t.status === 'queued' || t.status === 'pausing' ||
        t.status === 'done') return { ok: false }
    // 第四轮 §4.5.2 #7：error 状态必须可重试 —— UI 上的「重试」按钮以前点了没反应
    if (t.status === 'error') {
      t.error = ''
      t.received = 0
      t.total = 0
      t.speed = 0
    }
    t.status = 'paused'
    DL.dlRun(t)
    return { ok: true }
  })

  ipcMain.handle('online:dlDelete', (e, id) => {
    const t = DL.dlTasks.get(String(id))
    if (!t) return { ok: false }
    // v3.3.10：卡在 pausing 且下载循环已退出（abort 控制器已被 finally 清掉）的
    // 兜底 —— abort() 不会有人响应，直接当 paused 走下面的正常删除路径
    if (t.status === 'pausing' && !t.abort) t.status = 'paused'
    if (t.status === 'downloading' || t.status === 'queued' || t.status === 'pausing') {
      // 让下载线程自己收尾：abort → catch 里发现 deleted → 删残片、摘任务
      // v3.3.9：pausing 也走这条路 —— 在途写盘没结束时直接摘任务会与写盘竞态
      t.deleted = true
      try { if (t.abort) t.abort.abort() } catch (err) { /* 忽略 */ }
      return { ok: true }
    }
    DL.dlTasks.delete(t.id)
    DL.dlTargetCache.delete(t.id)
    if (t.rescanTimer) { clearTimeout(t.rescanTimer); t.rescanTimer = null }
    // 已完成的文件是用户的音乐，不删；没完成的残片才清（带重试，见 dlUnlinkRetry）
    if (t.status !== 'done' && t.path) DL.dlUnlinkRetry(t.path + '.part')
    DL.dlBroadcast(true)
    return { ok: true }
  })

  ipcMain.handle('online:dlClearDone', () => {
    let n = 0
    for (const [id, t] of DL.dlTasks) {
      if (t.status === 'done' || t.status === 'error') {
        // v3.3.13：error/未完成任务的 .part 残片别留着
        if (t.status !== 'done' && t.path) DL.dlUnlinkRetry(t.path + '.part')
        if (t.rescanTimer) { clearTimeout(t.rescanTimer); t.rescanTimer = null }
        DL.dlTasks.delete(id); DL.dlTargetCache.delete(id); n++
      }
    }
    DL.dlBroadcast(true)
    return { ok: true, removed: n }
  })

  ipcMain.handle('online:dlReveal', (e, id) => {
    const t = DL.dlTasks.get(String(id))
    if (!t || !t.path) return false
    try { shell.showItemInFolder(t.path) } catch (err) { /* 忽略 */ }
    return true
  })

  ipcMain.handle('online:pickDownloadDir', async () => {
    const dir = await pickMediaDir('选择下载目录')
    if (!dir) return null
    store.patch({ settings: { onlineDownloadDir: dir } })
    return dir
  })

  ipcMain.handle('online:openDownloadDir', async () => {
    const dir = DL.downloadDir()
    try {
      await fsp.mkdir(dir, { recursive: true })
      shell.openPath(dir)
    } catch (err) { /* 忽略 */ }
    return dir
  })

  // —— 联网版：在线缓存 ——
  ipcMain.handle('online:cacheInfo', () => DC.cacheStats())

  ipcMain.handle('online:cacheClear', () => {
    const r = DC.cacheClear()
    logLine('[cache] 用户清理缓存，删除', r.removed, '首')
    // v3.3.32：这里写的是裸 cacheStats()，main.js 无此函数 → 缓存已删但 IPC reject，
    // 渲染层 .catch(()=>null) 吞掉后界面统计不刷新、也无成功反馈。
    return { ...DC.cacheStats(), removed: r.removed }
  })

  ipcMain.handle('online:pickCacheDir', async () => {
    const dir = await pickMediaDir('选择缓存目录')
    if (!dir) return null
    // 换目录不动老文件：用户可能还想手动找回；真要腾地方有「清理缓存」
    DC.cacheIdx = null
    store.patch({ settings: { onlineCacheDir: dir } })
    return DC.cacheStats()
  })

  ipcMain.handle('online:openCacheDir', async () => {
    const dir = DC.cacheDirPath()
    try {
      await fsp.mkdir(dir, { recursive: true })
      shell.openPath(dir)
    } catch (err) { /* 忽略 */ }
    return dir
  })

  // —— 联网版：可选的高级音源（ChKSz，用户自己的 apikey） ——
  ipcMain.handle('online:extraKeyGet', () => {
    const k = String(store.get().settings.onlineChkszKey || '')
    return {
      set: !!k,
      // 只回显头尾，避免截屏/录屏时整串漏出去
      masked: k ? k.slice(0, 4) + '••••' + k.slice(-4) : ''
    }
  })

  ipcMain.handle('online:extraKeySet', async (e, key) => {
    const k = String(key || '').trim()
    if (!k) {
      online.setExtraKey('')
      store.patch({ settings: { onlineChkszKey: '' } })
      return { ok: true, cleared: true }
    }
    const r = await online.testExtraKey(k)
    if (!r.ok) return { ok: false, error: r.error }
    online.setExtraKey(k)
    store.patch({ settings: { onlineChkszKey: k } })
    logLine('[online] 已配置 ChKSz key')
    return { ok: true, gotUrl: !!r.gotUrl }
  })

  ipcMain.handle('online:openChksz', () => {
    shell.openExternal('https://api.chksz.com/login.html')
    return true
  })

  // —— 联网版 v3.2：青听网关（四家通吃，含母带档） ——
  ipcMain.handle('online:qingGet', () => ({
    on: store.get().settings.onlineQingOn !== false
  }))

  ipcMain.handle('online:qingSet', (e, on) => {
    const v = on !== false
    online.setQingEnabled(v)
    store.patch({ settings: { onlineQingOn: v } })
    logLine('[online] 青听网关', v ? '已启用' : '已关闭')
    return { ok: true, on: v }
  })

  ipcMain.handle('online:qingTest', async () => online.qingSelfTest())

}

/**
 * 选一个「媒体根」目录（在线下载目录 / 在线缓存目录共用）。
 *
 * v3.3.42：这个函数在 v3.3.24 的模块拆分里丢了 —— `online:pickDownloadDir` 与
 * `online:pickCacheDir` 都还在调它，于是「选择下载目录」「选择缓存目录」两个按钮
 * 点下去只是 invoke 立刻 reject（ReferenceError: pickMediaDir is not defined），
 * 渲染层 .catch 弹一句 toast，系统目录对话框根本不会出现。
 *
 * 为什么不能随便返回：选中的目录会被写成 lxfile 协议的白名单根
 * （protocols.isAllowedMediaPath 按 musicDirs + onlineDownloadDir + onlineCacheDir 前缀判定），
 * 盘符根 / 系统目录 / UNC / 设备路径必须挡掉，否则等于给协议开了整盘读权限。
 *
 * @returns {Promise<string|null>} 目录绝对路径；用户取消或选了不允许的目录 → null
 */
async function pickMediaDir(title) {
  if (TEST_HIDDEN()) return null
  const parent = win && !win.isDestroyed() ? win : undefined
  const res = await dialog.showOpenDialog(parent, {
    title: title || '选择目录',
    buttonLabel: '选择此目录',
    properties: ['openDirectory', 'createDirectory']
  })
  if (!res || res.canceled || !Array.isArray(res.filePaths) || !res.filePaths.length) return null
  const picked = String(res.filePaths[0] || '')
  if (!PROTO.isSafeMediaRoot(picked)) {
    // 必须让用户看见原因：目录不安全属于「点了没反应」之外的可解释失败
    // v3.3.77（P3-1）：后台实例不弹原生提示框（没人点会挂住）
    if (!TEST_HIDDEN()) {
      await dialog.showMessageBox(parent, {
        type: 'warning',
        title: '目录不可用',
        message: '这个目录不能用作下载 / 缓存目录',
        detail: '盘符根目录、系统目录、网络共享（\\\\server\\share）与设备路径都不允许，'
          + '请换一个普通文件夹（例如 D:\\音乐\\猪专属下载）。',
        buttons: ['知道了'],
        noLink: true
      })
    }
    return null
  }
  return picked
}

/** 对话框与系统集成（选目录、资源管理器定位、版本信息） */
function registerSystemIpc() {
  // —— 对话框 / 系统集成 ——
  ipcMain.handle('dialog:pickDirs', async () => {
    if (TEST_HIDDEN()) return []
    const res = await dialog.showOpenDialog(win, {
      title: '选择音乐文件夹',
      properties: ['openDirectory', 'multiSelections']
    })
    return res.canceled ? [] : res.filePaths
  })
  ipcMain.handle('shell:showItem', (e, filePath) => {
    if (filePath && fs.existsSync(filePath) && PROTO.isAllowedMediaPath(filePath)) shell.showItemInFolder(filePath)
  })

  // —— v2.8.25 UI 美化：封面主色提取（渲染层主题色 =「跟随封面」时用） ——
  // 渲染层 canvas 取色会被 CSP / 跨域污染卡住，这里用 nativeImage 在主进程做：
  // 封面缓冲本来就按专辑缓存在 library 里（getCover），命中时零磁盘 IO。
  const accentCache = new Map()   // trackId -> '#rrggbb'
  ipcMain.handle('ui:accentForTrack', async (e, trackId, coverUrl) => {
    try {
      if (!trackId || typeof trackId !== 'string') return null
      if (accentCache.has(trackId)) return accentCache.get(trackId)
      let buf = null
      const cov = G.library ? await G.library.getCover(trackId) : null
      if (cov && cov.buf && cov.buf.length) buf = cov.buf
      // v3.3.48：在线曲不在本地曲库里，取不到内嵌封面 —— 按 https 地址拉一次
      // （限 512KB / 8 秒，失败静默，渲染层保持上一个颜色，不闪烁）
      // v3.3.66：只放行公网 https —— 地址来自渲染层，以前任何 host 都会被主进程
      // 拉一次（盲 SSRF：能探内网服务的 GET 副作用）
      if (!buf && coverUrl && /^https:\/\//i.test(String(coverUrl))) {
        // v3.3.77（P2-8）：逐跳校验 + 手动跟随都在 fetchCoverBuffer 里做（含 DNS）
        buf = await fetchCoverBuffer(String(coverUrl))
      }
      if (!buf || !buf.length) return null
      const img = nativeImage.createFromBuffer(buf)
      if (img.isEmpty()) return null
      const hex = accentFromImage(img)
      if (hex) {
        if (accentCache.size > 500) accentCache.clear()
        accentCache.set(trackId, hex)
      }
      return hex
    } catch {
      return null
    }
  })

}

/**
 * v3.3.48：「跟随封面」对在线曲也生效 —— 按封面 https 地址拉一次缓冲。
 * 限 512KB / 8 秒，任何失败都返回 null（纯装饰，不能拖慢播放）。
 * v3.3.77（P2-8）：手动跟随跳转，每一跳都重新过私网闸门 —— 以前默认 follow，
 * 公网封面 302 到 127.0.0.1 / 169.254.169.254 也会被主进程照样拉一次。
 */
async function fetchCoverBuffer(url) {
  let cur = String(url)
  for (let hop = 0; hop <= COVER_MAX_HOPS; hop++) {
    const chk = await HTTPU.checkUrlAllowed(cur)
    if (!chk.ok) return null
    const r = await fetchCoverOnce(cur)
    if (r.redirect) {
      try { cur = new URL(r.redirect, cur).href } catch (e) { return null }
      continue
    }
    return r.buf
  }
  return null
}

const COVER_MAX_HOPS = 4

/** 单跳请求；3xx 只回跳转目标，正文交给调用方决定要不要跟 */
function fetchCoverOnce(url) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    let timer = null
    try {
      const req = net.request({ method: 'GET', url, redirect: 'manual' })
      timer = setTimeout(() => { try { req.abort() } catch { /* 已结束 */ } finish({ buf: null }) }, 8000)
      const chunks = []
      let size = 0
      req.on('response', (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          clearTimeout(timer)
          const raw = res.headers && res.headers.location
          const loc = Array.isArray(raw) ? String(raw[0] || '') : String(raw || '')
          try { res.resume() } catch (e) { /* 忽略 */ }
          finish({ redirect: loc })
          return
        }
        if (res.statusCode !== 200) { clearTimeout(timer); finish({ buf: null }); return }
        res.on('data', (d) => {
          size += d.length
          if (size > 512 * 1024) {
            clearTimeout(timer)
            try { req.abort() } catch { /* 已结束 */ }
            finish(null)
            return
          }
          chunks.push(d)
        })
        res.on('end', () => { clearTimeout(timer); finish({ buf: Buffer.concat(chunks) }) })
        res.on('error', () => { clearTimeout(timer); finish({ buf: null }) })
      })
      req.on('error', () => { clearTimeout(timer); finish({ buf: null }) })
      req.end()
    } catch {
      if (timer) clearTimeout(timer)
      finish({ buf: null })
    }
  })
}

/**
 * v2.8.25 UI 美化：从封面取一个可做主题色的主色。
 * 缩到 24x24 逐像素打分：饱和度高、亮度居中的像素入选，求平均后做
 * 亮度 / 饱和度规整（太暗提亮、太亮压暗、太灰拉开），保证做高亮色可读。
 * 失败一律返回 null，渲染层保持现有主题色（纯装饰，不能影响播放）。
 */
function accentFromImage(img) {
  try {
    const small = img.resize({ width: 24, height: 24 })
    const buf = small.toBitmap()   // BGRA
    let rs = 0, gs = 0, bs = 0, n = 0      // 入选像素
    let fr = 0, fg = 0, fb = 0, fn = 0     // 全图平均（兜底）
    for (let i = 0; i + 3 < buf.length; i += 4) {
      const b = buf[i], g = buf[i + 1], r = buf[i + 2]
      if (buf[i + 3] < 40) continue
      const max = Math.max(r, g, b), min = Math.min(r, g, b)
      const l = (max + min) / 510
      const sat = max === 0 ? 0 : (max - min) / max
      fr += r; fg += g; fb += b; fn++
      if (sat > 0.28 && l > 0.2 && l < 0.78) { rs += r; gs += g; bs += b; n++ }
    }
    if (!fn) return null
    let r, g, b
    if (n >= 8) { r = rs / n; g = gs / n; b = bs / n }
    else { r = fr / fn; g = fg / fn; b = fb / fn }
    const max0 = Math.max(r, g, b), min0 = Math.min(r, g, b)
    const l0 = (max0 + min0) / 510
    const sat0 = max0 === 0 ? 0 : (max0 - min0) / max0
    if (l0 < 0.32) { const k = 0.32 / Math.max(l0, 0.01); r *= k; g *= k; b *= k }
    if (l0 > 0.72) { const k = 0.72 / l0; r *= k; g *= k; b *= k }
    if (sat0 < 0.45) {
      const avg = (r + g + b) / 3
      const k = 1 + (0.45 - sat0)
      r = avg + (r - avg) * k
      g = avg + (g - avg) * k
      b = avg + (b - avg) * k
    }
    const cl = (v) => Math.max(0, Math.min(255, Math.round(v)))
    return '#' + [r, g, b].map((v) => cl(v).toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

/** v2.8.32：窗口拖动状态（事件驱动，见 registerWindowIpc 里 win:drag-move 的注释） */
let windowDragOrigin = null
let windowDragBase = null
let windowDragLast = null
let windowDragNative = null
function stopWindowDrag() {
  windowDragBase = null
  windowDragLast = null
  windowDragNative = null
  voiceDragGate.end()   // v3.3.86：与主版同步的拖动状态闸门
}

/* v3.3.85：原生 SetWindowPos 移动窗口（koffi → user32），与本地版 v2.8.106 同源。
   为什么弃用 Electron 的 setBounds / setPosition（125% 缩放 + 2560×1440@240Hz 实测）：
   - setBounds 带 width/height：DIP↔物理取整让窗口实际尺寸在 1280×800 / 1282×802 之间抖，
     360 次移动里 226~254 次触发 resize 事件 → 渲染层整页重排 + ResizeObserver 全跑，
     播放中（普通 / 全屏页）拖动就掉帧；拖完尺寸还会累积漂移。
   - setBounds 只传 x/y：宽度被撑成 2000。
   - setPosition 连续调用尺寸持续变大（基准 1280×800 → 1762×1292），resize 同样每次触发。
   直接 SetWindowPos(SWP_NOSIZE) 只改物理坐标：尺寸一像素不动、渲染层零 resize，精度到
   1 物理像素。koffi / user32 不可用或调用失败时回退旧的 setBounds（行为不变）。 */
let __nativeWin = null
function __getNativeWin() {
  if (__nativeWin) return __nativeWin
  try {
    const koffi = require('koffi')
    const u32 = koffi.load('user32.dll')
    koffi.struct('LXRECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
    __nativeWin = {
      setWindowPos: u32.func('bool __stdcall SetWindowPos(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags)'),
      getWindowRect: u32.func('bool __stdcall GetWindowRect(intptr_t hWnd, _Out_ LXRECT *rc)')
    }
  } catch (err) {
    try { logLine('[drag] koffi / user32 不可用，拖动回退 Electron setBounds: ' + ((err && err.message) || err)) } catch {}
    __nativeWin = { fail: true }
  }
  return __nativeWin
}
function __winHwnd() {
  try { return Number(win.getNativeWindowHandle().readBigUInt64LE(0)) } catch { return 0 }
}

/** 窗口控制：最小化 / 最大化 / 关闭 / 迷你模式 */
function registerWindowIpc() {
  // —— 窗口控制 ——
  ipcMain.handle('win:minimize', () => win && win.minimize())
  ipcMain.handle('win:toggleMaximize', () => {
    if (!win) return false
    // v3.3.27：分支判断改用事件维护的 winMaxState（isMaximized() 只做兜底，
    // 覆盖「启动早期事件还没来得及触发」的边缘情况），返回值 = 切换意图。
    // v3.3.7 已知问题：isMaximized() 在无边框窗口上有滞后，快速连点时分支走错。
    const wasMax = winMaxState || win.isMaximized()
    if (wasMax) win.unmaximize()
    else win.maximize()
    // v3.3.29：maximize()/unmaximize() 在隐藏窗口上会隐式 show（放大键两连击
    // 实测必弹窗，且不触发 Electron 的 show 事件）。操作后立刻压回隐藏；
    // isMaximized() 状态不受 hide 影响，功能断言仍成立。
    if (TEST_HIDDEN()) win.hide()
    return !wasMax
  })
  ipcMain.handle('win:close', () => win && win.close())
  ipcMain.handle('win:isMaximized', () => (win ? win.isMaximized() : false))
  /* v2.8.27：标题栏拖动改主进程实现（渲染层 mousedown → 这里跟随光标 setPosition）。
     为什么弃用 -webkit-app-region: drag —— 实测（WM_NCHITTEST，125% 缩放）：
     drag 区域的系统命中矩形整体下移约 19px（恰等于系统标题栏高度 SM_CYCAPTION），
     y<19 返回 HTCLIENT、y>=19 全变 HTCAPTION，与 CSS 怎么改都无关。
     结果就是右上角按钮的下半截被当成标题栏，点击被系统吞掉（「按钮点不动，
     只能从窗口顶边往下点」）。改主进程拖动后窗口不再有 drag 矩形，整条标题栏
     都是 HTCLIENT，按钮怎么点都生效。 */
  ipcMain.on('win:drag-start', (e) => {
    if (!win || win.isDestroyed() || winMaxState || win.isFullScreen()) return
    if (BrowserWindow.fromWebContents(e.sender) !== win) return
    const b0 = win.getBounds()
    windowDragOrigin = { width: b0.width, height: b0.height }
    windowDragBase = { x: b0.x, y: b0.y }
    windowDragLast = null
    windowDragNative = null
    voiceDragGate.begin()   // v3.3.86：拖动优先级闸门（联网版无语音 PCM，仅维持状态同步）
    if (process.platform === 'win32') {
      const nat = __getNativeWin()
      if (nat && !nat.fail) {
        const hwnd = __winHwnd()
        const rc = { left: 0, top: 0, right: 0, bottom: 0 }
        try {
          if (hwnd && nat.getWindowRect(hwnd, rc)) {
            const pw = rc.right - rc.left, ph = rc.bottom - rc.top
            windowDragNative = { hwnd, left: rc.left, top: rc.top, scale: b0.width > 0 ? pw / b0.width : 1, w: pw, h: ph, lastPx: NaN, lastPy: NaN }
          }
        } catch { windowDragNative = null }
      }
    }
  })
  /* v2.8.32：改事件驱动。v2.8.27 的 16ms 定时器轮询 cursor 实测只有
     34.6fps（60 次光标移动仅 34 次窗口更新），且每帧 screen.getCursorScreenPoint()
     + 同步 setBounds 双重开销。渲染层 pointermove（rAF 节流）送相对按下点的
     累计位移，这里只按位移落一次 setBounds，与合成器节奏对齐。
     v3.3.63：入参先过 Number.isFinite —— 否则 base.x + undefined 得 NaN，
     setBounds 收到 NaN 会抛 TypeError，异常从 ipcMain 回调逸出到 uncaughtException，
     表现是「拖到一半不跟手了」且只能重启。 */
  ipcMain.on('win:drag-move', (e, dx, dy) => {
    if (!win || win.isDestroyed() || !windowDragBase || !windowDragOrigin) return
    if (BrowserWindow.fromWebContents(e.sender) !== win) return
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
    if (Math.abs(dx) > 20000 || Math.abs(dy) > 20000) return
    const x = windowDragBase.x + dx
    const y = windowDragBase.y + dy
    // 位移没变就不调 setBounds —— 每次调用都要过一遍 DIP↔物理换算
    if (windowDragLast && x === windowDragLast.x && y === windowDragLast.y) return
    windowDragLast = { x, y }
    // v3.3.85：原生路径只改物理坐标（SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE = 0x15），
    // 不再把 width/height 交给 Electron 做 DIP↔物理换算（那会每帧把尺寸算抖）。
    if (windowDragNative) {
      const n = windowDragNative
      const px = n.left + Math.round(dx * n.scale)
      const py = n.top + Math.round(dy * n.scale)
      if (px === n.lastPx && py === n.lastPy) return
      n.lastPx = px
      n.lastPy = py
      let ok = false
      try { ok = !!__getNativeWin().setWindowPos(n.hwnd, 0, px, py, 0, 0, 0x0001 | 0x0004 | 0x0010) } catch { ok = false }
      if (ok) return
      windowDragNative = null
    }
    // 回退：koffi/user32 不可用或调用失败时保留旧行为
    win.setBounds({ x, y, width: windowDragOrigin.width, height: windowDragOrigin.height })
  })
  ipcMain.on('win:drag-end', () => {
    const nat = windowDragNative
    stopWindowDrag()
    windowDragNative = null
    if (!win || win.isDestroyed() || !windowDragOrigin) return
    if (nat) {
      // 原生路径正常尺寸一像素不变；若中途被系统 / DPI 事件改了尺寸，用物理像素拨回
      try {
        const u32 = __getNativeWin()
        const rc = { left: 0, top: 0, right: 0, bottom: 0 }
        if (u32 && !u32.fail && u32.getWindowRect(nat.hwnd, rc) && (rc.right - rc.left !== nat.w || rc.bottom - rc.top !== nat.h)) {
          u32.setWindowPos(nat.hwnd, 0, rc.left, rc.top, nat.w, nat.h, 0x0002 | 0x0004 | 0x0010)
        }
      } catch { /* 忽略 */ }
      return
    }
    // 回退路径：拖动过程中难免累积一两个像素的舍入误差，松手后把尺寸拨回起始值
    const b = win.getBounds()
    if (b.width !== windowDragOrigin.width || b.height !== windowDragOrigin.height) {
      win.setBounds({ x: b.x, y: b.y, width: windowDragOrigin.width, height: windowDragOrigin.height })
    }
  })
  // 迷你模式：渲染层只表达意图，缩放/持久化都在主进程做
  ipcMain.handle('win:setMini', (e, on) => applyMini(!!on))
  ipcMain.handle('win:isMini', () => miniActive)
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    userData,
    // v2.8.42：渲染层据此把 <audio> 直接压静音（测试实例双保险，正常启动恒 false）
    testMute: process.env.LX_TEST_MUTE === '1'
  }))

}

/** 桌面歌词窗口：开关 / 解锁 / 数据与配置同步 */
function registerDlyricIpc() {
  // —— 桌面歌词 ——
  ipcMain.handle('dlyric:open', () => {
    store.patch({ settings: { desktopLyric: { enabled: true } } })
    DLYW.createLyricWindow()
    DLYW.notifyDlyricState()
    return DLYW.dlyricCfg()
  })
  ipcMain.handle('dlyric:close', () => {
    DLYW.closeLyricWindow()
    DLYW.notifyDlyricState()
    return true
  })
  ipcMain.handle('dlyric:isOpen', () => !!(DLYW.dlyricWin && !DLYW.dlyricWin.isDestroyed()))
  ipcMain.handle('dlyric:unlock', () => {
    store.patch({ settings: { desktopLyric: { locked: false } } })
    DLYW.applyDlyricLock()
    DLYW.notifyDlyricState()
    return DLYW.dlyricCfg()
  })
  // 主窗口 → 歌词窗口：当前歌词行（同时缓存，供窗口就绪时补发）
  ipcMain.handle('dlyric:state', (e, payload) => {
    DLYW.lastDlyricData = payload || null
    DLYW.sendToDlyric('dlyric:data', payload)
    return true
  })
  // 歌词窗口 → 主进程：配置修改（锁定/字号/颜色）→ 同步主窗口按钮
  ipcMain.handle('dlyric:cfg', (e, patch) => {
    // v3.3.13：复用 settings patch 过滤（只允许 desktopLyric 已有键 + 值校验 + 防原型污染）
    const clean = SCHEMA.sanitizeSettingsPatch(patch, DEFAULT_SETTINGS.desktopLyric)
    store.patch({ settings: { desktopLyric: clean } })
    DLYW.applyDlyricLock()
    DLYW.notifyDlyricState()
    return DLYW.dlyricCfg()
  })
  // 歌词窗口加载完成：立即回推一次完整配置 + 当前歌词行（否则要等下一句才出词）
  ipcMain.handle('dlyric:ready', (e) => {
    DLYW.replayDlyricState()
    return true
  })

}

/** 独占输出（mpv 后端）：启停 / 加载 / 传输控制 / 设备枚举与切换 / 释放 */
/**
 * v3.3.73（A06）：mpv:load 对本地文件走媒体白名单，但 http(s) 以前一律放行 ——
 * 渲染层一旦被注入（恶意歌词 / 外部链接），可以借 mpv 去请求内网地址（SSRF-lite）。
 * 本地代理只监听回环，所以：回环放行，其余私有网段一律拦；公网直链不受影响。
 * @returns {boolean} true = 应当拒绝
 */
async function isBlockedMpvHttp(u) {
  // v3.3.77（P2-9）：以前只认 IPv4 字面量 —— 域名（哪怕是 evil.com 解析到 127.0.0.1）
  // 直接放行。现在走统一闸门：字面量 + DNS 解析结果都过私网表；
  // 本机代理（127.0.0.1:port）要照常放行，所以 allowLoopback=true。
  const chk = await HTTPU.checkUrlAllowed(u, { allowLoopback: true })
  if (chk.ok) return false
  logLine('[mpv] 拦截内网或非法地址', String(u).slice(0, 80), chk.reason)
  return true
}

function registerMpvIpc() {
  // —— 独占输出（mpv 后端） ——
  ipcMain.handle('mpv:start', (e, exclusive) => MPVM.ensureMpv(exclusive !== false, { forceMode: true }))
  ipcMain.handle('mpv:load', async (e, filePath, opts) => {
    let target = filePath
    // 旧会话里可能还存着 lxstream:// 地址（早期实现），这里兜一下；新地址都是 http 代理
    if (typeof filePath === 'string' && filePath.startsWith('lxstream://')) {
      const info = await online.resolveStreamUrl(filePath)
      if (!info || !info.url) {
        logLine('[mpv] 在线直链解析失败', filePath)
        return false
      }
      target = info.url
    }
    // v3.3.7：引擎没跑起来还返回 true，渲染层会以为加载成功，界面假「播放中」
    if (!MPVM.mpvEngine || !MPVM.mpvEngine.running) return false
    // v3.3.9：本地文件只放行曲库/下载/数据目录之内（网址不受限，播放走的是本机代理）
    if (!/^https?:\/\//i.test(target) && !PROTO.isAllowedMediaPath(target)) {
      logLine('[mpv] 拒绝加载曲库目录之外的文件:', target)
      return false
    }
    // v3.3.73（A06）：网址不再无条件放行 —— 私有网段/非法地址一律拒，回环（本地代理）照旧
    if (/^https?:\/\//i.test(target) && await isBlockedMpvHttp(target)) {
      logLine('[mpv] 拒绝加载内网或非法地址:', target)
      return false
    }
    MPVM.mpvEngine.load(target, opts || {})
    return true
  })
  ipcMain.handle('mpv:play', () => { if (MPVM.mpvEngine) MPVM.mpvEngine.play(); return true })
  ipcMain.handle('mpv:pause', () => { if (MPVM.mpvEngine) MPVM.mpvEngine.pause(); return true })
  // v3.3.13：日常「停止播放」用 reset()（不报废引擎）；stop() 是关独占/退出语义，
  // 会置 _disposed 让引擎永久报废，绝不能用于这里
  ipcMain.handle('mpv:stop', () => { if (MPVM.mpvEngine) MPVM.mpvEngine.reset(); return true })
  ipcMain.handle('mpv:seek', (e, sec) => { if (MPVM.mpvEngine) MPVM.mpvEngine.seek(Number(sec) || 0); return true })
  ipcMain.handle('mpv:volume', (e, v) => { if (MPVM.mpvEngine) MPVM.mpvEngine.setVolume(Number(v) || 0); return true })
  ipcMain.handle('mpv:mute', (e, m) => { if (MPVM.mpvEngine) MPVM.mpvEngine.setMute(!!m); return true })
  // A-B 循环（v2.1）：a=null 清除
  ipcMain.handle('mpv:setAbLoop', (e, a, b) => {
    if (MPVM.mpvEngine) MPVM.mpvEngine.setAbLoop(a, b)
    return true
  })
  // v3.3.17：必须等进程真的退出。以前同步返回 true，渲染层紧接着的 mpv:start 会在
  // 旧进程还占着 WASAPI 设备时起新引擎 —— 两个 mpv 抢同一个设备，
  // 新进程独占打不开，走回退分支，用户看到「独占失败，已回退共享」。
  ipcMain.handle('mpv:quit', async () => { await MPVM.stopMpv().catch(() => {}); return true })
  // v3.3.6 / v2.8.6：完整的「释放独占」流程 —— 等进程真退出 + 扫残留孤儿 + 实测声卡
  ipcMain.handle('mpv:release', async () => {
    try {
      return await MPVM.releaseMpv({ probe: true })
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })
  // 只探测「声卡现在能不能给别人用」，不动引擎（诊断面板用）
  ipcMain.handle('mpv:probeDevice', async () => {
    try {
      return await MPVM.probeDeviceFree()
    } catch (err) {
      return { blocked: false, detail: err.message }
    }
  })
  // 开启独占前的确认框（把不可逆的副作用说清楚，避免误触）
  ipcMain.on('win:play-state', (e, playing) => updateThumbar(!!playing))

  ipcMain.handle('mpv:confirmEnable', async () => {
    if (!win) return false
    if (TEST_HIDDEN()) return false   // 后台实例不弹确认框，也不开独占
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['开启独占输出', '取消'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      title: '开启独占输出（位完美）',
      message: '改用 mpv + WASAPI 独占输出',
      detail: [
        '· 独占期间声卡被本程序占用，浏览器、微信、视频等其他程序没有声音；',
        '· 均衡器、音量均衡、实时频谱会自动禁用（任何软件处理都会破坏位完美）；',
        '· 音量 100% 时是位完美，拖低音量即为软件增益，界面会标注状态；',
        '· 开启后界面会重新加载，播放中断一次（队列与进度会保留）。',
        '',
        '如果声卡驱动不支持独占或已被占用，会自动回退共享输出。'
      ].join('\n')
    })
    return response === 0
  })

  /**
   * 枚举 WASAPI 输出设备。独占需求的人基本都接了 USB DAC，
   * 而系统默认设备经常不是它 —— 没有这个就无法把独占输出指到指定设备。
   */
  ipcMain.handle('mpv:devices', async () => {
    let startedHere = false
    let eng = null
    try {
      if (!MPVM.mpvEngine || !MPVM.mpvEngine.running) {
        const r = await MPVM.ensureMpv(false)
        if (!r.ok) return { ok: false, devices: [], error: r.error || '引擎未启动' }
        startedHere = true
      }
      eng = MPVM.mpvEngine
      const devices = await eng.listDevices()
      return { ok: true, devices }
    } catch (err) {
      return { ok: false, devices: [], error: err.message }
    } finally {
      // 只为枚举而临时拉起的引擎用完即关，不留空闲进程。
      // v3.3.9：但枚举的几百毫秒里用户可能点了播放（引擎被复用加载了文件），
      // 这时不能杀 —— 用「引擎还是同一个且从未加载过文件」作判据。
      // v3.3.13：枚举期间被切成独占的引擎（restart 不换实例也不改 _lastFile）不能误杀
      if (startedHere && MPVM.mpvEngine === eng && !eng._lastFile && eng.exclusive === false) MPVM.stopMpv().catch(() => {})
    }
  })

  /** 切换输出设备：存设置；正在独占播放时重启引擎并回到原位置 */
  ipcMain.handle('mpv:setDevice', async (e, device) => {
    const name = String(device || '')
    const prevDevice = String(store.get().settings.audioDevice || '')
    store.patch({ settings: { audioDevice: name } })
    if (!MPVM.mpvEngine || !MPVM.mpvEngine.running) return { ok: true, applied: false }
    if (!store.get().settings.exclusiveOutput) return { ok: true, applied: false }
    // v2.5：重启时带上当前音量（重启后不再被重置成 100；播放状态由 restart 内部恢复）
    const startVolume = Math.max(0, Math.min(1, Number(store.get().settings.volume ?? 1)))
    const r = await MPVM.mpvEngine.restart({ exclusive: true, audioDevice: name, volume: startVolume })
    // v3.3.13：重启彻底失败 → 设置回退到调用前的值，避免界面显示的设备与实际不符
    // v2.8.59 / v3.3.72（P2 重审）：只写回 audioDevice 这一个键（以前把整份 settings 铺进
    // patch 重放一遍，运行期才改的键会被当成用户意图再写一次）；并且**必须带 reverted 回包** ——
    // 只回滚磁盘不回包，面板还把失败设备标成「（当前）」，界面与实际仍然不一致。
    if (!r.ok) {
      store.patch({ settings: { audioDevice: prevDevice } })
      return {
        ok: false,
        applied: true,
        reverted: true,
        device: prevDevice,
        error: '切换失败，已回退原设备' + (r.error ? '：' + r.error : '')
      }
    }
    // 新设备起不来时 mpv.js 会退回原设备；这时设置也得跟着回退，否则界面显示的和实际用的不一致
    if (r.audioDevice && r.audioDevice !== name) {
      store.patch({ settings: { audioDevice: r.audioDevice } })
      return { ok: true, applied: true, reverted: true, device: r.audioDevice, error: '该设备不可用，已退回原设备' }
    }
    return { ok: true, applied: true, error: r.error }
  })

}

/** 诊断面板：环境快照 / 失败清单 / mpv 日志 / 日志文件 */
function registerDiagIpc() {
  /* ---------------- 诊断面板（v1.8） ---------------- */

  // 环境快照：版本、路径、引擎状态、曲库规模
  ipcMain.handle('diag:info', () => {
    const s = store.get().settings || {}
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      packaged: app.isPackaged,
      dataDir: DATA_DIR,
      logFile: LOG_FILE,
      musicDirs: s.musicDirs || [],
      exclusiveOutput: s.exclusiveOutput === true,
      audioDevice: s.audioDevice || '',
      watchFolders: s.watchFolders !== false,
      mpvExe: MPVM.mpvExePath(),
      mpvExeExists: (() => { try { return fs.existsSync(MPVM.mpvExePath()) } catch { return false } })(),
      mpvRunning: !!(MPVM.mpvEngine && MPVM.mpvEngine.running),
      mpvExclusive: MPVM.mpvEngine ? !!MPVM.mpvEngine.exclusive : null,
      mpvFellBack: MPVM.mpvEngine ? !!MPVM.mpvEngine.fellBack : false,
      trackCount: library.list().length,
      failureCount: library.listFailures().length,
      scanning: !!activeScan || library.scanning
    }
  })

  // 解析失败清单（完整路径 + 原因；文件是否还在另行核对）
  ipcMain.handle('diag:failures', async () => {
    const raw = library.listFailures()
    // v3.3.17：改成异步 + 限流并发。以前逐条同步 existsSync，失败清单可能有几千条，
    // 里面又有已掉线的网络盘路径时，单次调用能阻塞主进程数秒 ——
    // 诊断面板一打开，UI 与本地流代理一起停顿。
    const limit = 16
    const out = new Array(raw.length)
    let cursor = 0
    const worker = async () => {
      for (;;) {
        const i = cursor++
        if (i >= raw.length) return
        let exists = false
        try { exists = !!(await fsp.stat(raw[i].path)) } catch (e) { exists = false }
        out[i] = { ...raw[i], exists }
      }
    }
    await Promise.all(new Array(Math.min(limit, raw.length)).fill(0).map(worker))
    const counts = { parse: 0, metadata: 0, stat: 0, duration: 0 }
    for (const f of out) counts[f.stage] = (counts[f.stage] || 0) + 1
    return { ok: true, failures: out, counts }
  })

  // mpv 实时日志：按 seq 增量取，避免每次重画整个列表
  ipcMain.handle('diag:mpvLog', (e, sinceSeq) => {
    const since = Number(sinceSeq) || 0
    return {
      ok: true,
      seq: MPVM.mpvLogSeq,
      entries: MPVM.mpvLogs.filter((x) => x.seq > since),
      running: !!(MPVM.mpvEngine && MPVM.mpvEngine.running),
      exclusive: MPVM.mpvEngine ? !!MPVM.mpvEngine.exclusive : null
    }
  })

  // 日志文件尾部（含启动阶段 stage:* 与外挂进程相关行）
  ipcMain.handle('diag:logTail', async (e, maxLines) => {
    const n = Math.max(50, Math.min(4000, Number(maxLines) || 400))
    try {
      const st = await fsp.stat(LOG_FILE)
      const readBytes = Math.min(st.size, 256 * 1024)   // 只读尾部 256 KB，日志再大也不卡
      const fd = await fsp.open(LOG_FILE, 'r')
      let text = ''
      try {
        const buf = Buffer.alloc(readBytes)
        await fd.read(buf, 0, readBytes, st.size - readBytes)
        text = buf.toString('utf8')
      } finally {
        await fd.close()
      }
      // v3.3.17：从文件中间切会切在多字节字符上 —— 首行可能是半个汉字。
      // 文件非空且读的不是从头时，丢掉第一个换行之前的内容。
      if (readBytes < st.size) {
        const nl = text.indexOf('\n')
        text = nl >= 0 ? text.slice(nl + 1) : text
      }
      const lines = text.split(/\r?\n/).filter((l) => l.length)
      // truncated 必须同时看「文件还有更多内容」：以前只比较行数，
      // 日志 1MB 而 n=4000 时会报 truncated:false，看日志的人以为这就是全部
      const fileHasMore = readBytes < st.size
      return {
        ok: true,
        lines: lines.slice(-n),
        file: LOG_FILE,
        size: st.size,
        readBytes,
        truncated: fileHasMore || lines.length > n
      }
    } catch (err) {
      return { ok: false, error: err.message, lines: [], file: LOG_FILE }
    }
  })

  ipcMain.handle('diag:openLog', () => {
    try {
      if (fs.existsSync(LOG_FILE)) shell.showItemInFolder(LOG_FILE)
      else shell.openPath(DATA_DIR)
    } catch {}
    return true
  })

  ipcMain.handle('diag:clearFailures', async () => {
    const n = library.clearAllFailures()
    await library.persistFailures()
    logLine('[diag] 已清空失败清单 ' + n + ' 条')
    return { ok: true, cleared: n }
  })

  // 剪贴板：file:// 页面里 navigator.clipboard 与 execCommand('copy') 都不可靠，
  // 必须走主进程的 clipboard 模块（诊断面板要能一键复制给下一个人看）
  ipcMain.handle('diag:copy', (e, text) => {
    try {
      clipboard.writeText(String(text == null ? '' : text))
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

}

/** 播放结束后动作（关机/休眠）+ 睡眠定时 */
function registerPowerIpc() {
  /* ---------------- 播放结束后动作 / A-B（v2.1） ---------------- */

  // 渲染层上报"整队播完"（列表回卷 / 顺序模式最后一首结束）
  // v3.3.13：只接受主窗口 webContents，别让其它窗口/注入内容触发关机
  ipcMain.on('player:queue-end', (e) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return
    runPowerAction()
  })
  ipcMain.handle('power:get', () => powerAfterQueue)
  ipcMain.handle('power:set', (e, kind) => {
    // v3.3.82（P1）：后台/自动化实例不许改「播放结束后」设置。
    // setPowerAfterQueue() 会 store.patch 落盘，而 test/smoke.mjs 以前只断言「能下发、能取消」
    // 就收工 —— cancelPowerAction() 从不回写 powerAfterQueue。结果是每跑一次冒烟，真实
    // data/settings.json 就被永久钉成 "shutdown"；用户之后正常双击启动器听歌、队列播完
    // 就真关机（2026-12-12 11:48:41、11-18 13:42:09 两次 1074 都出自测试留下的配置）。
    // 本文件别处还有 20 多个 TEST_HIDDEN 守卫，唯独这条会造成跨会话的不可逆副作用。
    // 返回当前值而不是抛错：调用方拿得到返回值就足以判断链路通不通。
    if (TEST_HIDDEN() && kind !== powerAfterQueue) {
      logLine('[power] 后台实例拒绝改动「播放结束后」：' + kind + '（保持 ' + powerAfterQueue + '）')
      return powerAfterQueue
    }
    setPowerAfterQueue(kind)
    return powerAfterQueue
  })
  ipcMain.handle('power:cancel', () => cancelPowerAction())

  // 睡眠定时（v2.2：入口从托盘移到 app 内播放条）
  ipcMain.handle('sleep:set', (e, minutes) => { setSleepTimer(minutes); return { minutes: sleepMinutes, endsAt: sleepEndsAt || null } })
  ipcMain.handle('sleep:get', () => ({ minutes: sleepMinutes, endsAt: sleepEndsAt || null }))
}


/** 转成渲染层用的精简结构（路径换成自定义协议 URL） */
function toClientTrack(t) {
  return {
    id: t.id,
    path: t.path,
    // 所属目录（v1.7）：文件夹视图按它分组，渲染层不好自己切路径
    dir: t.path ? path.dirname(t.path) : '',
    fileName: t.fileName,
    title: t.title,
    artist: t.artist,
    artists: t.artists,
    album: t.album,
    albumArtist: t.albumArtist,
    year: t.year,
    trackNo: t.trackNo,
    genre: t.genre,
    duration: t.duration,
    bitrate: t.bitrate,
    sampleRate: t.sampleRate,
    bitsPerSample: t.bitsPerSample,
    codec: t.codec,
    lossless: t.lossless,
    ext: t.ext,
    size: t.size,
    // 入库时间（v1.9）：「最近添加」视图与 addedAt 排序用
    addedAt: t.addedAt || t.mtime || 0,
    // v2.0：DSD 标记（普通输出放不了，界面要标注）与 ReplayGain 标签
    isDsd: !!t.isDsd,
    rgTrackDb: t.rgTrackDb == null ? null : t.rgTrackDb,
    rgAlbumDb: t.rgAlbumDb == null ? null : t.rgAlbumDb,
    hasLyric: !!t.lyric,
    // 拼音检索字段（v1.6）：主进程预先算好，渲染层只做 includes
    py: t.py || '',
    pyf: t.pyf || '',
    // 内嵌封面走 lxcover://（内存 LRU），同目录的封面图仍走 lxfile://
    cover: t.cover === COVER_EMBEDDED
      ? 'lxcover://local/' + encodeURIComponent(t.id)
      : PROTO.toLxUrl(resolveCoverPath(t.cover, library.coverDir)),
    audio: PROTO.toLxUrl(t.path)
  }
}

/* ---------------- 启动 ---------------- */

logLine('stage: dataDir=' + DATA_DIR)
// v3.3.29：后台模式自检日志。排查「窗口弹出」时先看这一行的 testHidden 值。
logLine('stage: testHidden=' + TEST_HIDDEN() + ' raw=' + String(process.env.LX_TEST_HIDDEN))

// 单实例锁：拿不到锁 = 已有实例在运行（Electron 会向其发送 second-instance 事件，
// 由那边弹出/聚焦窗口）。此时本进程必须直接退出，否则会开双实例（抢 mpv、抢缓存）。
let gotLock = false
try {
  // v3.3.82：后台实测专用。某些目录（权限不足 / 网络盘）Chromium 建不了 SingletonLock，
  // 报 "Lock file can not be created! Error code: 5" 后主进程直接退出，CDP 起不来，
  // 冒烟与成品实测都跑不了。测试实例本来就该独立运行；两个开关同时给才放行，
  // 不影响正常单实例语义（本地版 v3.3.29 早已有同款守卫，这里补的是版本差异）。
  gotLock = (process.env.LX_TEST_HIDDEN === '1' && process.env.LX_TEST_NO_LOCK === '1')
    ? true
    : app.requestSingleInstanceLock()
} catch (err) {
  // v3.3.10：锁 API 抛异常 ≠ 已有实例在跑。以前 gotLock 保持 false 直接退出，
  // 变成「永远启动不了」（data 目录被杀软锁定等便携环境常见）。fail-open 更安全：
  // 双实例的最坏后果（抢 mpv）远好过永远起不来
  logLine('WARN 单实例锁异常，按拿到锁处理', err.message)
  gotLock = true
}
logLine('stage: lock=' + gotLock)
if (!gotLock) {
  logLine('已有实例在运行，本进程退出')
  app.exit(0)
}

// 只在确认是唯一实例时清缓存：多实例情况下删的是正在运行实例的文件（多半删不掉）
if (gotLock) cleanChromiumCache().catch(() => {})
{
  app.on('second-instance', async (event, argv) => {
    // v3.3.29：第二实例启动绝不把已有窗口 show/restore/focus —— 这是「窗口弹出 +
    // 抢前台焦点」的直接来源。argv 文件参数处理保持原样，不因后台模式丢失。
    if (!TEST_HIDDEN()) {
      if (win && !win.isDestroyed()) {
        if (!win.isVisible()) win.show()
        if (win.isMinimized()) win.restore()
        win.focus()
      } else {
        showMainWindow()
      }
    }
    // v3.3.10：第二实例带的文件参数以前被完全忽略（双击关联文件/拖到 exe 上毫无反应）。
    // 应用按「文件夹」组织曲库、单文件导入尚未实现，先把路径转给渲染层给出可见反馈
    // v3.3.13：路径统一 resolve 成绝对路径；stat 改异步；缓存 payload 供窗口就绪后补发
    const media = []
    for (const raw of (argv || [])) {
      const a = String(raw)
      if (a.length > 240 || a.startsWith('\\\\') ||
          !/\.(mp3|flac|m4a|wav|ogg|opus|dsf|dff|aac|wma|ape|alac|m3u|m3u8)$/i.test(a)) continue
      const abs = path.resolve(a)
      try {
        const st = await fsp.stat(abs)
        if (st.isFile()) media.push(abs)
      } catch (e) { /* 排除目录/不存在/UNC 阻塞 */ }
    }
    if (media.length) {
      const payload = { paths: media }
      const wc = win && !win.isDestroyed() ? win.webContents : null
      const ready = wc && !(typeof wc.isDestroyed === 'function' && wc.isDestroyed()) && !wc.isLoading()
      // 页面已就绪就直接送达并清空缓存；否则留给 did-finish-load 补发。
      // 以前送达后不清空，页面重载时会重复补发一批旧文件
      if (ready) {
        sendToRenderer('open-files', payload)
        lastOpenFiles = null
      } else {
        lastOpenFiles = payload
      }
    }
  })

  app.whenReady().then(async () => {
    logLine('stage: ready')
    userData = app.getPath('userData')
    logLine('stage: userData=' + userData)
    store = new Store(path.join(userData, 'settings.json'), {
      settings: DEFAULT_SETTINGS,
      playlists: [],
      favorites: [],
      // v3.3.64：在线曲目元数据 { 'on:<src>:<id>': meta }，收藏/歌单里的在线曲靠它重播
      onlineTracks: {},
      history: [],
      playCounts: {},
      session: null,
      window: {}
    }, { onError: (msg) => logLine('STORE_ERROR', msg) })
    // v3.3.63：读取失败回落默认值时必须在日志里留一条显眼的记录 ——
    // 否则用户只看到「歌单全没了」，事后连从哪儿捡回来都不知道。
    if (store._recovered) {
      logLine('STORE_RECOVERED settings.json 读取失败，已回落默认值' +
        (store._unreadableBackup
          ? '（原文件已备份为 ' + store._unreadableBackup + '）'
          : '（原文件未能备份，请手工保留 ' + path.join(userData, 'settings.json') + '）'))
    }
    // v2.1：恢复「播放结束后」的设定（关机这类动作要跨重启记住）
    powerAfterQueue = store.get().settings.powerAfterQueue || 'off'

    // v3.1 一次性迁移：老版本的音质默认是 best，新版本默认无损。
    // 只在「从没迁移过」时动一次，之后用户自己选什么就是什么。
    {
      const st0 = store.get().settings
      if (!st0.onlineQualityMigrated) {
        const q = st0.onlineQuality === '128k' ? '128k' : 'lossless'
        store.patch({ settings: { ...st0, onlineQuality: q, onlineQualityMigrated: true } })
        logLine('[settings] 音质迁移到', q)
      }
    }

    // v3.3.38 一次性迁移：默认音质提到母带（用户口径：能高则高）。
    // 选过「省流量」的保留 128k，其余一律抬到 master；之后用户手动改就是最终值。
    {
      const st1 = store.get().settings
      if (!st1.onlineQualityMasterMigrated) {
        const q = st1.onlineQuality === '128k' ? '128k' : 'master'
        store.patch({ settings: { ...st1, onlineQuality: q, onlineQualityMasterMigrated: true } })
        logLine('[settings] 音质迁移到', q)
      }
    }

    // v2.8.40 / v3.3.48：主题色一次性迁到「跟随封面」。
    // 老版本默认是裸色值 #31c27c，用户从没改过的话应跟着新默认走；
    // 自己选过预设（green/cyan/purple/orange/ocean）的保持原样，不硬改。
    {
      const st0 = store.get().settings
      if (!st0.accentAutoMigrated) {
        const legacy = String(st0.accent || '').toLowerCase()
        const patch = { accentAutoMigrated: true }
        if (!legacy || legacy === '#31c27c') patch.accent = 'auto'
        store.patch({ settings: { ...st0, ...patch } })
        logLine('[settings] 主题色迁移 →', patch.accent || st0.accent)
      }
    }

    // 异步清上次残留的 mpv，不阻塞启动
    killOrphanMpv()

    library = new Library({
      cacheFile: path.join(userData, 'library.json'),
      coverDir: path.join(userData, 'covers'),
      lyricDir: path.join(userData, 'lyrics')
    })

    DC.cacheCleanupParts()
    DL.dlLoad()
    PROTO.registerFileProtocol()
    PROTO.registerCoverProtocol()
    online.setLogger(logLine)
    online.setExtraKey(store.get().settings.onlineChkszKey || '')
    online.setQingEnabled(store.get().settings.onlineQingOn !== false)
    // v3.3.79：音源清单（music.json）—— 先用磁盘缓存恢复线路，再后台刷新，不阻塞开窗
    online.initManifest(path.join(userData, 'qing-manifest.json'))
    SP.startStreamServer()
    await library.init()
    registerIpc()

    // 首次启动（或解析器升级导致缓存作废）时自动建库。
    // 必须在 createWindow 之前启动，好让渲染进程的首次 lib:list 能与它串行。
    // 设置里开了「启动时扫描音乐文件夹」也会自动扫一次（增量、很快）。
    const needScan = library.list().length === 0 || store.get().settings.autoScanOnStart === true
    if (needScan) {
      // v3.3.67：启动扫描与 lib:scan 用同一把尺子。以前直接用 settings.musicDirs ——
      // settings.json 被手改/被旧版本写进盘符根、系统目录、UNC、设备路径时，
      // 会把整个盘（或共享树）当媒体库索引，曲库瞬间被无关文件撑爆。
      // v3.3.77（P2-5）：非数组真值（手改 settings.json 成字符串）以前会直接
      // `.filter` 抛错 → 启动链 catch 弹「启动失败」并 app.exit(1)。
      const startDirs = (Array.isArray(store.get().settings.musicDirs) ? store.get().settings.musicDirs : [])
        .filter((d) => typeof d === 'string' && PROTO.isSafeMediaRoot(d))
      if (!startDirs.length && library.list().length === 0) {
        logLine('[library] 启动扫描跳过：没有可用的音乐目录')
      }
      const run = startDirs.length
        ? library.scan(startDirs, (p) => {
          sendToRenderer('lib:scan-progress', {
            phase: p.phase, done: p.done, total: p.total,
            track: p.track ? toClientTrack(p.track) : null
          })
        })
        : Promise.resolve({ skipped: true, reason: 'no-safe-dirs' })
      activeScan = run
      run
        .then((res) => {
          if (res && res.skipped) return
          sendToRenderer('lib:scan-done', res)
          // v3.3.23：扫描完成后后台预热内嵌封面（串行节流，不抢 IO）
          try { library.startCoverWarmup() } catch (err) { /* 忽略 */ }
        })
        .catch((err) => console.error('[library] 首次扫描失败:', err))
        .finally(() => { if (activeScan === run) activeScan = null })
    } else {
      // v3.3.23：缓存直接加载（无扫描）——避开启动高峰 5 秒后开始预热
      setTimeout(() => { try { if (library) library.startCoverWarmup() } catch (err) { /* 忽略 */ } }, 5000).unref?.()
    }

    createWindow()
    createTray()
    startWatching()
    const failed = registerShortcuts()
    if (failed.length) console.warn('[shortcut] 注册失败:', failed.join(', '))

    // 上次开着桌面歌词 → 启动时恢复
    if (store.get().settings.desktopLyric && store.get().settings.desktopLyric.enabled) {
      DLYW.createLyricWindow()
    }

    app.on('activate', () => {
      if (TEST_HIDDEN()) return
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else if (win) win.show()
    })
  }).catch((err) => {
    // v3.3.20：启动链任何一步抛错（store/library 初始化、registerIpc、createWindow）
    // 以前都是一个没人接的 rejection —— 界面永远不出现，用户只看到「双击没反应」，
    // 连日志都不知道去哪找。这里至少给出可见提示再退出。
    try { logLine('FATAL 启动失败: ' + ((err && err.stack) || err)) } catch (e) { /* 忽略 */ }
    try {
      const { dialog } = require('electron')
      // v3.3.77（P3-1）：后台实例用日志代替阻塞式错误框（否则测试链永远等在那里）
      if (!TEST_HIDDEN()) dialog.showErrorBox('启动失败', '播放器初始化出错，无法打开窗口。\n\n' + String((err && err.message) || err))
    } catch (e) { /* 无 GUI 环境 */ }
    app.exit(1)
  })

  // v3.3.10：托盘「退出」的最后一次窗口 bounds patch 发生在窗口 close 事件里
  // （晚于 before-quit 里的 flush），这里再兜一次，不然 250ms 的去抖定时器会被进程退出吞掉
  app.on('will-quit', () => { try { if (store) store.flush() } catch (err) { /* 忽略 */ } })

  // v3.3.7：退出前必须等清理真正做完再退 ——
  // 以前 stopMpv 的 Promise 没 await，后面的同步清扫还会阻塞事件循环，
  // 让「等 mpv 进程退出」形同虚设；进程万一没死透就退出，声卡就被孤儿占着。
  let quitCleanupDone = false
  let cleanupStarted = false
  app.on('before-quit', (event) => {
    // v3.3.13：一进入就置位，清理窗口内重复 app.quit() 不再重复跑整条链；
    // 未清理完前顺手 preventDefault，避免重复退出请求把进程提前带走、腰斩清理
    if (cleanupStarted) {
      if (!quitCleanupDone) event.preventDefault()
      return
    }
    cleanupStarted = true
    event.preventDefault()
    quitting = true
    stopWatching()
    // v3.3.23：中止封面后台预热，退出链不再被 setTimeout 拖着
    try { if (library) library.stopCoverWarmup() } catch (err) { /* 忽略 */ }
    const hadEngine = !!MPVM.mpvEngine
    // v3.3.13：清理链必须能收敛 —— stopMpv 的 Promise 万一永不 settle，
    // 也不能让用户只能 taskkill。20 秒后无条件退出（> _stopProcess 最坏 8.2s + sweep 8s）。
    const finishQuit = () => {
      if (quitCleanupDone) return
      quitCleanupDone = true
      try { SP.closeStreamServer() } catch (err) { /* 忽略 */ }   // v3.3.32：关掉本地代理的 keep-alive 连接，退出不再被拖住
      try { DL.dlSaveNow() } catch (err) { /* 忽略 */ }   // 任何退出路径都不丢下载任务（幂等）
      // 缓存索引走 1s 去抖 + unref 定时器，退出时会随 app.quit() 被丢弃，必须补一次
      try { DC.cacheSave() } catch (err) { /* 忽略 */ }
      // v3.3.58：缓存面板可切换「退出时自动清除在线缓存」，默认 false = 保留缓存。
      // 放在 cacheSave 之后：cacheClear 内部会写回空索引，不会被旧索引覆盖回去。
      try {
        const st = store && store.get()
        if (st && st.settings && st.settings.onlineCacheClearOnExit === true) {
          const r = DC.cacheClear()
          logLine('[cache] 退出自动清理缓存，删除', r.removed, '首')
        }
      } catch (err) { /* 忽略 */ }
      try { if (store) store.flush() } catch (err) { /* 忽略 */ }
      try { if (tray) tray.destroy() } catch (err) { /* 忽略 */ }
      app.quit()
    }
    const quitGuard = setTimeout(() => {
      // 兜底：清理链没收敛也要退。best-effort 短超时清一次孤儿 mpv，
      // 用硬超时保证 finishQuit 一定执行，绝不长时间阻塞事件循环
      const hard = setTimeout(finishQuit, 3500)
      try {
        MPVM.sweepOurMpv(2000, 1500).catch(() => {}).finally(() => {
          clearTimeout(hard)
          finishQuit()
        })
      } catch (e) { clearTimeout(hard); finishQuit() }
    }, 20000)
    try {
      MPVM.stopMpv().catch(() => {}).finally(() => {
        (async () => {
          if (hadEngine) { try { await MPVM.sweepOurMpv() } catch (err) { /* 忽略 */ } }
          try { DL.dlSaveNow() } catch (err) { /* 忽略 */ }
          clearTimeout(quitGuard)
          finishQuit()
        })()
      })
    } catch (err) {
      clearTimeout(quitGuard)
      finishQuit()
    }
  })

  app.on('will-quit', () => globalShortcut.unregisterAll())

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
