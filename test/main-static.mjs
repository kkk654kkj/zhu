#!/usr/bin/env node
'use strict'
/**
 * 主进程静态断言（第四轮审查 §九，v3.3.18 新增）
 *
 * 为什么需要这个文件：
 *   `test/smoke.mjs` 的 17 项断言全部打在渲染层 DOM / state 上，**主进程零断言**；
 *   `node --check` 只查语法。于是 v2.8.16 出现了「17/17 全过」与「5 个必抛
 *   ReferenceError」并存 —— 退出链、关机链、桌面歌词配置、文件关联四条链路全废。
 *
 * 本文件不启动 Electron、不出声，做三件事：
 *   1) 全量 `node --check`（src / test / tools / 根目录脚本）
 *   2) 关键函数体装载 + 打桩调用：sanitizeSettingsPatch / isSafeMediaRoot /
 *      cancelPowerAction 的依赖标识符必须都有声明
 *   3) 已知的 5 个「曾经漏声明」标识符 + 退出链/关机链关键字的回归哨兵
 *
 * 用法：node test/main-static.mjs        （退出码 0 = 全过）
 */

import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  ' + extra : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')) }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

/** 从源码里切出 `function NAME(...) { ... }`（按行首 `}` 收尾） */
function sliceFn(src, name) {
  const head = new RegExp('^function ' + name + '\\s*\\(', 'm')
  const m = head.exec(src)
  if (!m) return null
  const end = src.indexOf('\n}\n', m.index)
  if (end < 0) return null
  return src.slice(m.index, end + 2)
}

/** 从源码里切出 `const NAME = ...` 到该语句结束（简单实现：到行尾，或平衡括号） */
function sliceConst(src, name) {
  const re = new RegExp('^const ' + name + '\\s*=', 'm')
  const m = re.exec(src)
  if (!m) return null
  let i = m.index
  // 初始化式是正则字面量时直接取整行 —— 按括号配平会被正则里的 () 打断
  const headEnd = src.indexOf('\n', m.index)
  const firstLine = src.slice(m.index, headEnd < 0 ? src.length : headEnd)
  if (/^const \w+\s*=\s*\//.test(firstLine)) return firstLine
  let depth = 0
  let seen = false
  for (; i < src.length; i++) {
    const c = src[i]
    if (c === '(' || c === '{' || c === '[') { depth++; seen = true }
    else if (c === ')' || c === '}' || c === ']') { depth--; if (seen && depth === 0) { i++; break } }
    else if (c === '\n' && depth === 0) { break }
  }
  return src.slice(m.index, i)
}

function main() {
  const mainSrc = read('src/main/main.js')
  // v3.3.24 模块拆分后：设置清洗在 settings-schema.js、路径白名单在 protocols.js。
  // 直接 require 真模块（比切片+vm 更接近运行时），G 注入只喂测试用到的最小集。
  let SCHEMA = null
  let PROTO = null
  let modErr = ''
  try {
    const req = createRequire(import.meta.url)
    // electron 在纯 node 下 require 不到 —— 测试只调纯函数，桩掉即可
    const Module = req('module')
    const origLoad = Module._load
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') {
        return { app: {}, protocol: {}, shell: {}, BrowserWindow: class {}, ipcMain: {}, net: {}, dialog: {}, screen: {} }
      }
      return origLoad.apply(this, arguments)
    }
    PROTO = req(path.join(ROOT, 'src/main/protocols.js'))
    SCHEMA = req(path.join(ROOT, 'src/main/settings-schema.js'))
    const G = { PROTO, cacheDirPath: () => '', downloadDir: () => '', logLine: () => {}, store: null, library: null, DATA_DIR: '' }
    PROTO.init(G); SCHEMA.init(G)
  } catch (err) { modErr = err.message }

  console.log('=== 1) 全量语法检查 ===')
  const targets = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(js|mjs|cjs)$/.test(e.name)) targets.push(p)
    }
  }
  for (const d of ['src', 'test', 'tools']) {
    const p = path.join(ROOT, d)
    if (fs.existsSync(p)) walk(p)
  }
  for (const f of ['make-lnk.js', 'make-vbs.js', 'make-lnk-online.js']) {
    if (fs.existsSync(path.join(ROOT, f))) targets.push(path.join(ROOT, f))
  }
  let bad = 0
  for (const t of targets) {
    const r = spawnSync(process.execPath, ['--check', t], { encoding: 'utf8' })
    if (r.status !== 0) {
      bad++
      console.log('  ✗ ' + path.relative(ROOT, t) + ' ' + String(r.stderr || '').slice(0, 200))
    }
  }
  ok('node --check 全量通过', bad === 0, targets.length + ' 个文件')

  console.log('\n=== 2) 关键函数装载（真模块 require，不启动 Electron）===')
  // v3.3.24：设置清洗与白名单已拆到独立模块，直接 require 真模块验证
  const schemaSrc = read('src/main/settings-schema.js')
  const protoSrc = read('src/main/protocols.js')
  ok('模块 require 成功（settings-schema / protocols）', !!SCHEMA && !!PROTO, modErr)

  if (SCHEMA) {
    // 数值夹取：volume:5 必须变 1（以前只过滤键名，值原样落盘 → IndexSizeError）
    try {
      const out = SCHEMA.sanitizeSettingsPatch({ volume: 5, fadeMs: -1000 }, {
        volume: 0, fadeMs: 0, musicDirs: [], onlineCacheLimitMB: 0, desktopLyric: null
      })
      ok('sanitizeSettingsPatch 把 volume 夹到 1', out && out.volume === 1, JSON.stringify(out))
      ok('sanitizeSettingsPatch 把 fadeMs 夹到 0', out && out.fadeMs === 0)
    } catch (err) {
      ok('sanitizeSettingsPatch 可调用', false, err.message)
    }
    try {
      // 数组上限：这条会真的执行到 `v.length > SETTING_ARRAY_MAX`，
      // 常量没声明就会抛 ReferenceError —— 比字符串哨兵更硬
      const big = new Array(500).fill('D:/Music')
      const out2 = SCHEMA.sanitizeSettingsPatch({ musicDirs: big }, { musicDirs: [] })
      ok('musicDirs 超长数组被拒（SETTING_ARRAY_MAX 有声明）', !('musicDirs' in out2))
    } catch (err) {
      ok('musicDirs 超长数组被拒（SETTING_ARRAY_MAX 有声明）', false, err.message)
    }
    try {
      ok('未知键被拒', !('evilKey' in SCHEMA.sanitizeSettingsPatch({ evilKey: 1 }, { volume: 0 })))
      // 注意不能用 `'__proto__' in out` 判断 —— 原型链上永远为真
      const polluted = SCHEMA.sanitizeSettingsPatch(JSON.parse('{"__proto__":{"x":1}}'), { volume: 0 })
      ok('原型污染键被拒',
        !Object.prototype.hasOwnProperty.call(polluted, '__proto__') && !('x' in Object.prototype))
    } catch (err) {
      ok('键白名单可调用', false, err.message)
    }
  }
  if (PROTO) {
    try {
      ok('isSafeMediaRoot 接受普通目录', PROTO.isSafeMediaRoot('D:/Music') === true)
      ok('isSafeMediaRoot 拒绝 UNC', PROTO.isSafeMediaRoot('\\\\server\\share') === false)
      ok('isSafeMediaRoot 拒绝盘符根', PROTO.isSafeMediaRoot('D:\\') === false)
    } catch (err) {
      ok('isSafeMediaRoot 可调用', false, err.message)
    }
  }

  console.log('\n=== 3) 「曾漏声明」标识符哨兵 ===')
  // 这 5 个在 v2.8.16 的 master 上只有引用没有声明，4 条 P1 的根因
  // v2.8.18：SETTING_ARRAY_MAX 就是「引用搬过来了、声明没搬」的复发 —— 加进哨兵
  // v3.3.24：哨兵覆盖全部主进程模块（拆分后声明散在多文件）
  const allMainSrc = ['main.js', 'protocols.js', 'settings-schema.js', 'mpv-manager.js',
    'dlyric-window.js', 'downloader.js', 'dircache.js', 'streamproxy.js']
    .map((f) => { try { return read('src/main/' + f) } catch { return '' } }).join('\n')
  const mustDeclare = ['cleanupStarted', 'systemShutdownPending', 'systemShutdownTimer',
    'FORBIDDEN_SETTING_KEYS', 'lastOpenFiles', 'SETTING_ARRAY_MAX', 'SETTING_MAP_MAX']
  for (const n of mustDeclare) {
    const re = new RegExp('^\\s*(?:let|var|const)\\s+' + n + '\\b', 'm')
    ok('有声明：' + n, re.test(allMainSrc))
  }

  console.log('\n=== 4) 链路接线哨兵 ===')
  ok('before-quit 前 preventDefault 且读 cleanupStarted',
    /before-quit/.test(mainSrc) && /if \(cleanupStarted\)/.test(mainSrc))
  ok('settings:patch 接入 sanitizeSettingsPatch',
    /ipcMain\.handle\('settings:patch'[\s\S]{0,800}?sanitizeSettingsPatch\(patch/.test(mainSrc))
  ok('托盘取消项覆盖系统关机窗口',
    /powerPending \|\| systemShutdownPending/.test(mainSrc))
  /* v2.8.102（P1 回归哨兵）：power:set 必须有 TEST_HIDDEN 守卫。
     事故：test/smoke.mjs 一条 powerSet('shutdown') 直接 store.patch 落盘，
     而 cancelPowerAction() 从不回写 powerAfterQueue —— 每跑一次冒烟，真实
     data/settings.json 就被永久钉成 "shutdown"，用户之后正常听歌、队列播完
     就真关机（2026-12-12 11:48:41、11-18 13:42:09 两次 1074）。
     这条哨兵盯两件事：① 后台实例不许写；② 前端拿得到返回值（不抛错）。 */
  ok('power:set 带 TEST_HIDDEN 守卫（后台实例不许改「播放结束后」）',
    /ipcMain\.handle\('power:set'[\s\S]{0,900}?TEST_HIDDEN\(\)[\s\S]{0,300}?setPowerAfterQueue\(kind\)/.test(mainSrc))
  ok('power:set 被拒时返回当前值而不是抛错（调用方可判断链路）',
    /if \(TEST_HIDDEN\(\) && kind !== powerAfterQueue\)[\s\S]{0,400}?return powerAfterQueue/.test(mainSrc))
  /* 反方向也要拦：就算配置里残留了 shutdown（老版本/手工改的），后台实例到点也不许执行。 */
  ok('runPowerAction 在后台实例里直接短路（配置残留 shutdown 也不会真关机）',
    /function runPowerAction\(\) \{[\s\S]{0,500}?TEST_HIDDEN\(\)[\s\S]{0,400}?return/.test(mainSrc))
  /* 冒烟脚本自身不许把生产配置写脏：必须读原值 → 复原 → 断言前后一致。 */
  ok('smoke 的关机项读原值并复原（跑完不留下 shutdown）',
    (() => {
      const smokeSrc = read('test/smoke.mjs')
      return /powerGet\(\)/.test(smokeSrc) &&
        /powerSet\(before\)/.test(smokeSrc) &&
        /after === v\.before/.test(smokeSrc)
    })())
  /* v2.8.104 修 A03：同一个坑的另一半 —— 桌面歌词字号。
     以前冒烟里只有 `dlyricCfg({fontSize:34})`，写进去不还原。34 正好是默认值，
     所以没暴露；默认值一改就会变成「每跑一次冒烟就把用户字号永久改成 34」。
     哨兵盯三件事：① 现行值；② 还原调用；③ 断言前后一致（缺一条就又会退化成只写不还原）。 */
  ok('smoke 的桌面歌词字号项读原值、复原并断言前后一致（v2.8.104）',
    (() => {
      const smokeSrc = read('test/smoke.mjs')
      return /dlyricCfg\(\{\}\)\)\.fontSize/.test(smokeSrc) &&
        /dlyricCfg\(\{ fontSize: before \}\)/.test(smokeSrc) &&
        /v\.after === v\.before/.test(smokeSrc)
    })())
  /* 静态哨兵只能证明「代码里写了守卫」，守卫生不生效要靠运行时单测。
     power-guard.mjs 用 vm 装载真实函数体、打桩 store/execFile/setTimeout，
     验证后台实例既不落盘也不真调 shutdown.exe。 */
  if (fs.existsSync(path.join(ROOT, 'test/power-guard.mjs'))) {
    const pgRun = spawnSync(process.execPath, ['test/power-guard.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('播放结束后守卫运行时单测 power-guard（22 项：正常实例照常 / 后台实例不落盘不关机 / 冒烟流程前后一致）',
      pgRun.status === 0, (pgRun.stdout || '').trim().split('\n').slice(-1)[0])
  }
  /* v2.8.102（P2）：打包自检清单不许指向已删资产。
     a8dcabc 换掉 KWS 后删了 src/assets/voice/asr/* 与 voice/kws/*，但
     tools/stage-asar.sh 的自检 need 清单还留着那两个路径 —— 而自检段在
     `set -euo pipefail` 下会 exit 1，等于**打包必挂**：改完代码打不出包。
     这里直接把清单里的路径逐个对磁盘核对，删资产却忘改清单会当场红。 */
  ok('stage-asar.sh 自检清单里的资产都真实存在（防「删了资产忘改清单 → 打包必挂」）',
    (() => {
      const sh = read('tools/stage-asar.sh')
      const m = /' "\$ASAR" "\$OUT" "([^"]+)"/.exec(sh)
      if (!m) return false
      return m[1].split(',').every((f) => fs.existsSync(path.join(ROOT, f)))
    })(),
    (() => {
      const sh = read('tools/stage-asar.sh')
      const m = /' "\$ASAR" "\$OUT" "([^"]+)"/.exec(sh)
      if (!m) return 'need 清单没找到'
      const miss = m[1].split(',').filter((f) => !fs.existsSync(path.join(ROOT, f)))
      return miss.length ? '缺: ' + miss.join(',') : '9 项全在'
    })())
  ok('dlyric 配置入口用同一把清洗尺子',
    /dlyric:cfg[\s\S]{0,800}?sanitizeSettingsPatch\(/.test(mainSrc))

  console.log('\n=== 5) 标题栏拖动 + 虚拟滚动哨兵（v2.8.27 / v3.3.28） ===')
  /* 为什么盯这两条：
     1) 125% 缩放下 -webkit-app-region: drag 的系统命中矩形会整体下移约 19px，
        右上角按钮下半截被判成 HTCAPTION、点击被吞。修法是把拖动搬到主进程，
        一旦有人把 CSS 的 drag 写回来，问题会原样复发 —— 所以直接哨兵 CSS。
     2) 虚拟滚动以前每滚 40px 就把可视区 20+ 行 innerHTML 重建一次，行内封面
        重新请求 + 重新解码，表现为滚动时整屏封面闪。修法是头尾增删复用节点。 */
  ok('主进程接管标题栏拖动（drag-start / drag-move / drag-end）',
    /ipcMain\.on\('win:drag-start'/.test(mainSrc) &&
    /ipcMain\.on\('win:drag-move'/.test(mainSrc) &&
    /ipcMain\.on\('win:drag-end'/.test(mainSrc))
  ok('拖动改事件驱动，不再用 setInterval 轮询光标（16ms 定时器实测仅 34.6fps）',
    !/windowDragTimer\s*=\s*setInterval/.test(mainSrc) &&
    !/win:drag-start[\s\S]{0,1200}?setInterval/.test(mainSrc))
  ok('drag-move 走原生 SetWindowPos(SWP_NOSIZE) 只改物理坐标（125% 缩放不再尺寸抖动 / resize 风暴）',
    /require\('koffi'\)/.test(mainSrc) && /koffi\.load\('user32\.dll'\)/.test(mainSrc) &&
    /SetWindowPos\(intptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags\)/.test(mainSrc) &&
    /getNativeWindowHandle\(\)/.test(mainSrc) &&
    /setWindowPos\(n\.hwnd, 0, px, py, 0, 0, 0x0001 \| 0x0004 \| 0x0010\)/.test(mainSrc) &&
    !/setPosition\(x, y\)/.test(mainSrc))
  ok('原生移动不可用 / 调用失败时回退旧 setBounds（显式带 width/height）',
    /win\.setBounds\(\{ x, y, width: windowDragOrigin\.width, height: windowDragOrigin\.height \}\)/.test(mainSrc) &&
    /if \(windowDragNative\) \{[\s\S]{0,700}?windowDragNative = null\n    \}/.test(mainSrc))
  ok('原生路径拖完按物理像素校验尺寸、不做 Electron setBounds 校正（防尺寸漂移累积）',
    /if \(nat\) \{[\s\S]{0,520}?return\n    \}\n    \/\/ 回退路径/.test(mainSrc) &&
    /0x0002 \| 0x0004 \| 0x0010/.test(mainSrc))
  ok('拖动松手把尺寸拨回起始值',
    /win:drag-end[\s\S]{0,1600}?windowDragOrigin\.width/.test(mainSrc))
  /* v2.8.107：拖动掉帧根因——voice:feed 同步解码占主进程 67% 单核，与
     win:drag-move → SetWindowPos 抢事件循环。闸门必须在拖动期间挡住解码，
     松手后逐块补喂；旧代码没有这些调用，本哨兵会红。 */
  ok('v2.8.107 拖动期间语音解码让位（voice:feed 经闸门、松手补喂、15s 兜底解除）',
    /require\('\.\/drag-voice-gate'\)/.test(mainSrc) &&
    /new DragVoiceGate\(\)/.test(mainSrc) &&
    /voiceDragGate\.begin\(\)/.test(mainSrc) &&
    /voiceDragGate\.shouldDefer\(\)/.test(mainSrc) &&
    /voiceDragGate\.offer\(payload\)/.test(mainSrc) &&
    /voiceDragGate\.end\(\)/.test(mainSrc) &&
    /drainVoiceDragFeed\(\)/.test(mainSrc) &&
    /voiceDragGate\.take\(\)/.test(mainSrc) &&
    /}, 15000\)/.test(mainSrc))
    const vdgRun = spawnSync(process.execPath, ['test/drag-voice-gate.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('v2.8.107 拖动语音闸门运行时单测 drag-voice-gate（6 项：让位 / 容量 / FIFO 补喂 / 兜底）',
      vdgRun.status === 0, (vdgRun.stdout || '').trim().split('\n').slice(-1)[0])
  const preloadSrc = read('src/main/preload.js')
  ok('preload 暴露 dragStart / dragMove / dragEnd',
    /dragStart:\s*\(\)\s*=>\s*ipcRenderer\.send\('win:drag-start'\)/.test(preloadSrc) &&
    /dragMove:\s*\(dx,\s*dy\)\s*=>\s*ipcRenderer\.send\('win:drag-move',\s*dx,\s*dy\)/.test(preloadSrc) &&
    /dragEnd:\s*\(\)\s*=>\s*ipcRenderer\.send\('win:drag-end'\)/.test(preloadSrc))
  const appCss = read('src/renderer/css/app.css')
  ok('CSS 不再声明 app-region: drag（回退即复发按钮点不动）',
    !/^\s*-webkit-app-region:\s*drag\s*;/m.test(appCss))
  const dragSrc = read('src/renderer/js/dragwin.js')
  ok('渲染层 pointermove + rAF 节流 + 指针捕获驱动拖动',
    /pointermove/.test(dragSrc) && /requestAnimationFrame\(/.test(dragSrc) &&
    /setPointerCapture/.test(dragSrc) && /dragMove\(pendingDx, pendingDy\)/.test(dragSrc))
  ok('拖动渲染层恢复每帧一发（合并最新位移、去重未变位移；不再 8ms 限流）',
    /pendingDx === lastDx && pendingDy === lastDy/.test(dragSrc) &&
    /lastDx = NaN/.test(dragSrc) && !/MIN_SEND_GAP_MS/.test(dragSrc))
  ok('拖动态保留全屏页封面模糊层（v2.8.38：#fsView 成拖动源后不能关 filter）',
    !/body\.win-dragging\s+#fsView::before/.test(appCss) &&
    /#fsView::before\s*\{[\s\S]{0,300}?filter:\s*blur\(/.test(appCss) &&
    /body\.win-dragging #miniView::before\s*\{\s*filter:\s*none;/.test(appCss) &&
    /body\.win-dragging\s+\.scan-overlay[\s\S]{0,220}?backdrop-filter:\s*none/.test(appCss) &&
    !/body\.win-dragging\s*\*\s*\{/.test(appCss))
  // v2.8.39 帧率轮：合成层 / 视觉不变量
  ok('帧率轮：整屏 blur 与常驻动画提到独立合成层，且不用绘制裁剪裁掉 blur',
    /#fsView::before\s*\{[\s\S]{0,400}?will-change:\s*transform/.test(appCss) &&
    /#miniView::before\s*\{[\s\S]{0,300}?will-change:\s*transform/.test(appCss) &&
    /body::before\s*\{[\s\S]{0,300}?will-change:\s*transform/.test(appCss) &&
    !/#fsView::before\s*\{[^}]*contain:/.test(appCss))
  ok('帧率轮：视觉参数一字未动（blur 值 / 动画时长）',
    /blur\(52px\) saturate\(1\.35\) brightness\(\.42\)/.test(appCss) &&
    /blur\(52px\) saturate\(1\.15\) brightness\(1\.02\)/.test(appCss) &&
    /blur\(46px\) saturate\(1\.4\) brightness\(\.5\)/.test(appCss) &&
    /uixMesh 30s/.test(appCss) && /uixGallery 68s/.test(appCss) &&
    /uixCoverPulse 5s/.test(appCss) && /eqjump 1s/.test(appCss))
  // v3.3.40（master 2.8.36）：右上角按钮组整块带 no-drag 时，那 400px 宽的空白带
  // （按钮左侧到搜索框之间）全按不动窗口 —— 只留容器不排除，按钮本身仍由 button 规则挡住。
  const tbHtml = read('src/renderer/index.html')
  ok('标题栏右上按钮组不再整块 no-drag（空白带可拖）',
    /<div class="tb-right">/.test(tbHtml) && !/<div class="tb-right no-drag">/.test(tbHtml))
  ok('「⋯」折叠菜单容器排除在拖动之外（点它开菜单）',
    /\.row-act,\s*\.tb-fold'/.test(dragSrc) || /,\s*\.tb-fold'/.test(dragSrc))
  const uiSrc = read('src/renderer/js/ui.js')
  // v2.8.40：虚拟滚动内核搬到 vlist.js（列表/网格共用），断言跟着内核走
  const vlSrc = read('src/renderer/js/vlist.js')
  ok('虚拟滚动改为头尾增删（行模板单点：列表 _rowHtml / 网格 _gridRowHtml）',
    /_rowHtml\(i\)/.test(uiSrc) && /_gridRowHtml\(row\)/.test(uiSrc) &&
    /data-sp="top"/.test(vlSrc) && /opts\.renderRow\(i\)/.test(vlSrc))
  // 旧断言要求 `<div ` 后紧跟 `style="height:${start`，而实际模板是
  // `<div data-sp="top" style=...`，全库零匹配 → 48/48 里有一项恒真空转。
  // 改为：跳跃分支必须走增量插入，且整块重建只允许首帧/强制分支那一处。
  ok('滚动帧不再整块重建行容器（只有首帧/强制分支能整块重建一次）',
    /b\.insertAdjacentHTML\('beforebegin', buildRows\(s, e\)\)/.test(vlSrc) &&
    /t\.insertAdjacentHTML\('afterend', buildRows\(s, oldS\)\)/.test(vlSrc) &&
    (vlSrc.match(/host\.innerHTML\s*=\s*[\s\S]{0,120}<div data-sp="top"/g) || []).length === 1)
  const fxSrc = read('src/renderer/js/audiofx.js')
  ok('帧率轮：--beat 只在全屏页显示时写、值未变不写；隐藏画布零绘制',
    /classList\.contains\('open'\)/.test(fxSrc) &&
    /_beatVal === v/.test(fxSrc) &&
    /c\.hidden \|\| w < 24/.test(fxSrc) &&
    /_drawExtra\(bins\)/.test(fxSrc) && /_updateBeat\(bins\)/.test(fxSrc))
  ok('帧率轮：虚拟滚动缓存容器高度、滚动帧只读一次 scrollTop；歌词读写分离',
    /let viewH = 0/.test(vlSrc) && /const st = scroller\.scrollTop/.test(vlSrc) &&
    /fsScroll !== null/.test(uiSrc) && /boxScroll !== null/.test(uiSrc) &&
    /TABLE_ROW_H = 52/.test(vlSrc))
  ok('帧率轮：虚拟滚动高度缓存只认 clientHeight，禁止用内容矩形高度',
    /viewH = Math\.max\(1, scroller\.clientHeight \|\| 600\)/.test(vlSrc) &&
    !/contentRect/.test(vlSrc) && !/contentRect/.test(uiSrc))
  const dragSrc2 = read('src/renderer/js/dragwin.js')
  ok('双击标题栏只由 dblclick 处理（拖动链路不重复 toggleMaximize）',
    !/toggleMaximize/.test(dragSrc2) && /e\.detail === 2/.test(dragSrc2))
  const miniMainSrc = read('src/main/main.js')
  const miniApply = miniMainSrc.slice(miniMainSrc.indexOf('async function applyMiniOnce'), miniMainSrc.indexOf('function createWindow'))
  ok('进出迷你的 unmaximize/maximize 也压回隐藏（守 §2 #9）',
    (miniApply.match(/TEST_HIDDEN\(\)\)\s*win\.hide\(\)/g) || []).length >= 2)
  const appSrc = read('src/renderer/js/app.js')
  ok('迷你关闭同样串行等待落盘',
    /miniClose[\s\S]{0,320}await flushSaveSettingsForExit\(\)/.test(appSrc))

  console.log('\n=== 6) 浅色主题列表哨兵（v3.3.30） ===')
  /* .tr 行底是硬编码 #1a1f27；浅色模式若缺少 html[data-theme="light"] 的行级覆盖，
     整个列表会变回黑底 + 低对比文字（真机截图复现）。同时严禁把浅色专用变量
     搬进 :root —— 那会让深色主题一起变色。 */
  const lightFix = appCss.slice(appCss.indexOf('/* --- v3.4.0 浅色主题'))
  ok('浅色模式有行级白底覆盖（.tr 深色残留不再外露）',
    /html\[data-theme="light"\]\s*\.tr\s*\{[^}]*background:\s*var\(--row-bg\)/.test(appCss))
  ok('浅色专用变量定义在 data-theme="light" 块内',
    /html\[data-theme="light"\]\s*\{[^}]*--row-ink:/.test(appCss) &&
    !/^:root\s*\{[^}]*--row-ink:/m.test(appCss))
  // v3.4.0：列表行去掉卡片底（bg #1a1f27 + 圆角 + 左右内缩），改为透明连续列表。
  // 旧断言「.tr 硬编码深色底仍在」保护的是卡片设计，设计变了就得跟着改口径 ——
  // 现在反过来守「不许把卡片底加回来」。
  ok('列表行已扁平化（无 #1a1f27 卡片底 / 无行内圆角）',
    !/\.tr\s*\{[^}]*background:\s*#1a1f27/.test(appCss) &&
    /\.tr\s*\{[^}]*background:\s*transparent/.test(appCss))
  ok('CSS 行高与 TABLE_ROW_H 严格一致（52px，漂移即整屏错位）',
    /\.tr\s*\{[^}]*height:\s*52px/.test(appCss) && /TABLE_ROW_H = 52/.test(vlSrc) &&
    !/TABLE_ROW_H\s*=/.test(uiSrc))
  ok('浅色覆盖延伸到在线列表与队列抽屉',
    /html\[data-theme="light"\]\s*\.op-body\s*\.op-tr\s*\{/.test(appCss) &&
    /html\[data-theme="light"\]\s*\.qp-item\.active/.test(appCss))
  ok('浅色修复块内无硬编码深色底（防止回退）',
    lightFix.length > 0 &&
    !/html\[data-theme="light"\][^{}]*\{[^}]*background:\s*#(?:0|1|2)[0-9a-f]{5}/i.test(lightFix))
  ok('浅色行禁用背景过渡（防隐藏窗口切主题时底色卡在旧值）',
    /html\[data-theme="light"\]\s*\.tr\s*\{[^}]*transition-property:\s*transform,\s*box-shadow,\s*color/.test(appCss))

  console.log('\n=== 7) 拆分与渲染层回归哨兵（v3.3.32） ===')
  ok('sanitizeSettingsPatch 不再用裸 DEFAULT_SETTINGS 默认参数',
    !/sanitizeSettingsPatch\(patch,\s*template\s*=\s*DEFAULT_SETTINGS\)/.test(schemaSrc) &&
    /if \(!template\) template = G && G\.DEFAULT_SETTINGS/.test(schemaSrc))
  ok('卡片网格先清空虚拟滚动状态（专辑/文件夹滚动不再被旧列表覆盖）',
    /_renderCardGrid\([\s\S]{0,400}?this\._tTracks\s*=\s*\[\]/.test(uiSrc))
  const uixSrc = read('src/renderer/js/uix.js')
  ok('队列徽标只数真实队列项（空队列占位块不算 1）',
    /querySelectorAll\('\.qp-item\[data-qi\]'\)/.test(uixSrc))
  ok('打开画廊前先收起全屏页（双击封面两次 click 不再残留）',
    /function openGallery\(\)[\s\S]{0,400}?UI\.setFullscreen\(false\)/.test(uixSrc))
  const appJs = read('src/renderer/js/app.js')
  ok('行内 / 多选收藏快捷钮都接住 Promise 失败',
    (appJs.match(/handleCtxAction\('fav'\)\.catch\(/g) || []).length === 2)
  ok('音质列选择器与 DOM 一致（.op-c-q，不是永不命中的 .op-q）',
    !/\.op-q\b/.test(appCss) && /\.op-c-q\s*\{/.test(appCss))
  ok('浅色下无损行改用高对比文字色',
    /html\[data-theme="light"\]\s*\.op-c-q\.lossless\s*\{\s*color:\s*var\(--row-ink\)/.test(appCss))
  const htmlSrc = read('src/renderer/index.html')
  ok('mediasession.js 只引入一次（重复加载会抛顶层 let 重复声明）',
    (htmlSrc.match(/js\/mediasession\.js/g) || []).length === 1)
  // v3.3.37 / v2.8.35：全屏播放页 #fsLyrics 的歌词行以前没有 click 代理，
  // 只有侧栏 #lpLyrics 能点行跳进度。两个容器必须共用同一个时间轴处理器。
  ok('全屏页与侧栏歌词行共用点击跳转（点歌词改进度）',
    /for \(const id of \['lpLyrics', 'fsLyrics'\]\)/.test(appJs) &&
    /addEventListener\('click', seekByLyricLine\)/.test(appJs) &&
    /const seekByLyricLine = \(e\) =>/.test(appJs) &&
    /player\.seek\(item\.t - state\.lyricOffset\)/.test(appJs))

  console.log('\n=== 8) G 注入完整性 + 桌面歌词启动链（v2.8.31 / v3.3.33） ===')
  /* v3.3.24 拆分后各模块靠 init(G) 拿共享状态。漏加 getter 时调用点在冷路径上
     （例如「启动时恢复桌面歌词」），默认设置 + LX_TEST_HIDDEN 实测都碰不到，
     直到用户双击桌面快捷方式才 FATAL。这里做根因级扫描：所有 G.xxx 引用必须
     都在 main.js 的 G getters 里。 */
  const gBlock = (mainSrc.match(/const G = \{([\s\S]*?)\n\}/) || ['', ''])[1]
  const gGetters = new Set([...gBlock.matchAll(/get\s+(\w+)\s*\(/g)].map((m) => m[1]))
  const gMissing = new Set()
  const mainDir = fs.readdirSync(path.join(ROOT, 'src/main')).filter((f) => f.endsWith('.js'))
  // 注释里讲解反例时可能写出 G.xxx 字面量，不算真实引用
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  for (const f of mainDir) {
    const s = stripComments(fs.readFileSync(path.join(ROOT, 'src/main', f), 'utf8'))
    for (const m of s.matchAll(/\bG\.(\w+)/g)) if (!gGetters.has(m[1])) gMissing.add(m[1] + ' @ ' + f)
  }
  ok('所有 G.xxx 引用都在 G getters 里（漏注入会让冷路径启动即崩）',
    gGetters.size > 0 && gMissing.size === 0, [...gMissing].join(', ') || `${gGetters.size} 个 getter`)
  const dlyricSrc = stripComments(read('src/main/dlyric-window.js'))
  ok('桌面歌词浮窗自带 debounce，不依赖 G 注入',
    /function debounce\(fn, ms\)/.test(dlyricSrc) && !/G\.debounce/.test(dlyricSrc))

  // 运行时冒烟：用「不含 debounce」的 G 真正跑一遍 createLyricWindow。
  // electron 全部打桩，不创建任何真实窗口；临时摘掉 LX_TEST_HIDDEN 让守卫放行。
  let lyricBootErr = ''
  try {
    const req2 = createRequire(import.meta.url)
    const Module2 = req2('module')
    const origLoad2 = Module2._load
    const fakeWin = new Proxy({}, {
      get: (_t, k) => {
        if (k === 'webContents') return new Proxy({}, { get: () => () => {} })
        if (k === 'isDestroyed') return () => false
        if (k === 'getNormalBounds' || k === 'getBounds') return () => ({ x: 0, y: 0, width: 900, height: 120 })
        return () => {}
      },
      set: () => true
    })
    Module2._load = function (request) {
      if (request === 'electron') return {
        BrowserWindow: class { constructor() { return fakeWin } },
        screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
        ipcMain: {}, app: {}, protocol: {}, shell: {}
      }
      return origLoad2.apply(this, arguments)
    }
    const DLYW = req2(path.join(ROOT, 'src/main/dlyric-window.js'))
    DLYW.init({
      store: { get: () => ({ settings: { desktopLyric: { enabled: true, bounds: null } } }), patch: () => {} },
      sendToRenderer: () => {}, logLine: () => {}, quitting: false
    })
    const savedHidden = process.env.LX_TEST_HIDDEN
    delete process.env.LX_TEST_HIDDEN
    try { DLYW.createLyricWindow() } finally {
      if (savedHidden === undefined) delete process.env.LX_TEST_HIDDEN
      else process.env.LX_TEST_HIDDEN = savedHidden
      Module2._load = origLoad2
    }
  } catch (e) { lyricBootErr = e.message }
  ok('桌面歌词浮窗在「G 无 debounce」下仍能创建（启动链不再崩）', !lyricBootErr, lyricBootErr)

  /* === 9) 九条 UI 建议全实装（v2.8.40 / v3.3.48） === */
  {
    const html = read('src/renderer/index.html')
    const thSrc = read('src/renderer/js/theme.js')
    const mSrc = read('src/main/main.js')
    const appJs = read('src/renderer/js/app.js')
    const scSrc = read('src/renderer/js/shortcuts.js')

    ok('九条·图标：线性描边体系（24 网格 + 1.5 描边，只有主控 4 枚实心）',
      (html.match(/fill="currentColor"/g) || []).length === 4 &&
      /stroke-width: 1\.5/.test(appCss) && /stroke-linecap: round/.test(appCss))
    ok('九条·图标：列表/卡片两枚切换图标 + 全屏页文字钮全部图标化',
      /id="i-grid"/.test(html) && /id="i-list-view"/.test(html) &&
      !/>◉</.test(html) && !/>▦</.test(html) && !/>✦</.test(html))
    ok('九条·网格：卡片视图按行虚拟化（列数按容器宽算，行高与 CSS 同源）',
      /_gridRowHtml\(row\)/.test(uiSrc) && /function gridCols/.test(vlSrc) &&
      /function gridRowHeight/.test(vlSrc) &&
      /--gcols/.test(appCss) && /--growh/.test(appCss))
    ok('九条·网格：视图模式持久化到 settings.viewMode（白名单已放行）',
      /saveSettings\(\{ viewMode: next \}\)/.test(appJs) && /viewMode: 'list'/.test(mSrc))
    ok('九条·sticky：单一滚动容器 + 表头吸顶',
      /id="viewScroll"/.test(html) &&
      /\.view-scroll\s*\{[\s\S]{0,220}?overflow-y: auto/.test(appCss) &&
      /\.table-head\s*\{[\s\S]{0,160}?position: sticky[\s\S]{0,80}?top: 0/.test(appCss))
    ok('九条·键盘：列表有焦点时方向键选行、Enter 播放、Ctrl+Enter 插播',
      /function bindListKeyboard/.test(appJs) && /case 'ArrowDown'/.test(appJs) &&
      /addToQueue\(t, \{ next: true \}\)/.test(appJs) &&
      /activeElement !== document\.getElementById\('tableBody'\)/.test(appJs))
    ok('九条·队列：右侧滑出侧栏（transform 过渡 + .show 两段式）',
      /#queuePanel\s*\{[\s\S]{0,500}?transform: translateX/.test(appCss) &&
      /#queuePanel\.show/.test(appCss) && /classList\.add\('show'\)/.test(uiSrc))
    ok('九条·队列：Esc 收起 + 全屏页之上 z-index 60',
      /queuePanel\.classList\.contains\('show'\)[\s\S]{0,160}?toggleQueue\(false\)/.test(scSrc) &&
      /body\.fs-open #queuePanel[\s\S]{0,120}?z-index: 60/.test(appCss))
    ok('九条·tonal：OKLCH 保色相派生 + on-accent 自动黑白',
      /rgbToOklab/.test(thSrc) && /oklabToRgb/.test(thSrc) &&
      /function normalize/.test(thSrc) && /--on-accent/.test(thSrc))
    ok('九条·tonal：默认跟随封面 + 存量裸色值一次性迁移',
      /accent: 'auto'/.test(mSrc) && /accentAutoMigrated/.test(mSrc))
    ok('九条·tonal：换曲钩子把封面色带进取色链路（本地版只查内嵌封面）',
      /accentForTrack\(track\.id, track\.cover \|\| ''\)/.test(thSrc) &&
      /ipcMain\.handle\('ui:accentForTrack'/.test(mSrc))
    ok('九条·逐词：词级 clip-path 填充 + rAF 推进（无 words 仍整行高亮）',
      /data-t="\$\{esc\(w\.text\)\}"/.test(uiSrc) &&
      /clip-path: inset\(0 var\(--rest/.test(appCss) &&
      /_ensureWordLoop/.test(uiSrc) && /--rest/.test(uiSrc))
    ok('九条·交互态：hover/active/selected token + 全站 focus-visible',
      /--state-hover/.test(appCss) && /--state-selected/.test(appCss) &&
      /:focus-visible\s*\{/.test(appCss))
    ok('九条·WCAG：三级文字达到 4.5:1（深 #8a92a0 / 浅 #5f6b7d）',
      /--txt-3: #8a92a0/.test(appCss) && /--txt-3: #5f6b7d/.test(appCss))
    ok('九条·reduced-motion：滚动/侧栏/卡片变换一并降级',
      /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,900}?#queuePanel \{ transition: none; \}/.test(appCss) &&
      /\.mc:hover \.mc-cv[\s\S]{0,80}?transform: none !important/.test(appCss))
    ok('九条·aria：按钮均有可读标签（≥50 处）',
      (html.match(/aria-label=/g) || []).length >= 50)
    ok('九条·脚本顺序：vlist.js 必须先于 ui.js（ui.js 依赖内核与行高常量）',
      html.indexOf('js/vlist.js') > 0 && html.indexOf('js/vlist.js') < html.indexOf('js/ui.js'))
    ok('九条·不变量收窄：#fsView::before 的 blur 参数仍一字未改',
      /blur\(52px\) saturate\(1\.35\) brightness\(\.42\)/.test(appCss) &&
      /blur\(52px\) saturate\(1\.15\) brightness\(1\.02\)/.test(appCss))
    ok('播放图标：音波节点常驻、靠 .playing 显隐（切歌不再残留 / 新行立刻有图标）',
      !/isCur \? '<span class="eq-bars">/.test(uiSrc) &&
      (uiSrc.match(/const eq = '<span class="eq-bars">/g) || []).length === 2 &&
      /\.tr\.playing \.eq-bars, \.mc\.playing \.eq-bars \{ display: inline-flex; \}/.test(appCss) &&
      /el\.classList\.remove\('paused'\)/.test(uiSrc))
    ok('歌词：渲染完立刻按当前时间落高亮（切歌瞬间不留空窗）',
      /this\.updateLyricIndex\(audio\.currentTime \+ off\)/.test(uiSrc))
    // v2.8.43 / v3.3.51：行内爱心就地同步 —— 收藏后不必切视图/刷新才看见红心
    ok('收藏：行内爱心就地翻状态（右键/行内钮/多选条/迷你卡四条链路都接）',
      /syncFavMarks\(ids, favorites\) \{/.test(uiSrc) &&
      /el\.querySelector\('\.row-act\[data-act="fav"\]'\)/.test(uiSrc) &&
      /UI\.syncFavMarks\(targets\.map\(\(t\) => t\.id\), state\.favorites\)/.test(read('src/renderer/js/menus.js')) &&
      /UI\.syncFavMarks\(\[state\.currentId\], state\.favorites\)/.test(read('src/renderer/js/mini.js')))
    ok('收藏：行内爱心带 aria-pressed（初始态也交给屏幕阅读器）',
      /data-act="fav" aria-pressed="\$\{favOn \? 'true' : 'false'\}"/.test(uiSrc))
    // v2.8.44：主进程拉起的每个子进程都要隐藏控制台窗口。
    // `shutdown.exe` 是控制台程序、Electron 主进程没有控制台 —— 少一个
    // `windowsHide: true` 就会新开一个黑框一闪（用户实报「测试时一直闪黑窗」）。
    {
      const bad = []
      const dir = path.join(ROOT, 'src', 'main')
      for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8')
        const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
        const re = /(?<![.\w])(?:G\.)?(execFile|execFileSync|spawn|exec)\s*\(/g
        let m
        while ((m = re.exec(src))) {
          // 排除「get execFile() { return execFile }」这类 getter 定义，不是真的调用
          if (/\b(get|set)\s+$/.test(src.slice(0, m.index))) continue
          if (/^\(\s*\)\s*\{/.test(src.slice(re.lastIndex - 1))) continue
          let i = re.lastIndex - 1
          let depth = 0
          for (; i < src.length; i++) {
            if (src[i] === '(') depth++
            else if (src[i] === ')') { depth--; if (!depth) break }
          }
          const call = src.slice(m.index, i + 1)
          if (!/windowsHide:\s*true/.test(call)) bad.push(f + ' → ' + call.replace(/\s+/g, ' ').slice(0, 90))
        }
      }
      ok('主进程子进程一律带 windowsHide（shutdown / taskkill / mpv / powershell 都不许闪控制台）',
        bad.length === 0, bad.join(' || '))
    }
    // v2.8.44：频谱 —— 附加画布/节拍取数必须在主画布尺寸检查之前（不变量 #39），
    // 否则主画布一缩小，全屏页频谱与 --beat 会一起断。
    {
      const fxSrc = read('src/renderer/js/audiofx.js')
      const iExtra = fxSrc.indexOf('this._drawExtra(bins)')
      const iBeat = fxSrc.indexOf('this._updateBeat(bins)')
      const iSmall = fxSrc.indexOf('if (this._w < 24 || this._h < 8) return')
      ok('频谱：附加画布 + --beat 在尺寸早退之前（全屏页不再随主画布一起断）',
        iExtra > 0 && iBeat > 0 && iSmall > 0 && iExtra < iSmall && iBeat < iSmall)
      const uSrc = read('src/renderer/js/uix.js')
      ok('频谱光效开关：关闭时给可见提示 + aria-pressed（误触后能自己找回来）',
        /id = 'fsFxHint'/.test(uSrc) && /setAttribute\('aria-pressed'/.test(uSrc) &&
        /\.uix-btn\.off \{/.test(appCss))
      ok('频谱：附加画布缓存为 0 时会补测尺寸（RO 没投递也能画出来）',
        /if \(w < 24 \|\| h < 8\) \{/.test(fxSrc) && /item\.w = cw/.test(fxSrc))
    }
    // v2.8.42 / v3.3.50：歌词同步体检 —— 直接跑解析器，断言语义而不是字面
    {
      const lyricSrc2 = read('src/renderer/js/lyric.js')
      const { parseLrc: parse2 } = new Function(lyricSrc2 + '\nreturn { parseLrc }')()
      const sample = '[ti:测试]\n[00:00.00]测试歌 - 某歌手\n[00:00.50]词：甲\n[00:01.00]曲：乙\n'
        + '[00:01.50]编曲：丙\n[00:02.10]混音/母带：丁\n[00:05.00]第一句歌词\n[00:09.00]第二句歌词'
      const sp = parse2(sample)
      ok('歌词体检：开头制作信息整段脱同步（不再抢跑）',
        sp.sync.creditSkip === true &&
        sp.lines.filter((l) => l.skip).length === 5 &&
        Math.abs(sp.sync.firstVocal - 5) < 1e-6 &&
        sp.lines[sp.lines.length - 1].skip === undefined)
      const np = parse2('[00:01.00]他说：别走\n[00:03.00]我没有说话')
      ok('歌词体检：正常歌词里的冒号不被误判成制作信息',
        np.sync.creditSkip === false && np.lines.every((l) => !l.credit))
      ok('歌词体检：高亮索引跳过 skip 行 + 面板提示已接线',
        /while \(idx >= 0 && st\.lines\[idx\] && st\.lines\[idx\]\.skip\) idx--/.test(uiSrc) &&
        /setLyricDiag\(parsed && parsed\.sync, track\.duration\)/.test(read('src/renderer/js/app.js')) &&
        /id="lpDiag"/.test(read('src/renderer/index.html')))
      ok('测试静音双保险：Chromium mute-audio + 渲染层 audio.muted（不再只静音 mpv）',
        /appendSwitch\('mute-audio'\)/.test(read('src/main/main.js')) &&
        /testMute: process\.env\.LX_TEST_MUTE === '1'/.test(read('src/main/main.js')) &&
        /info\.testMute && audio\) audio\.muted = true/.test(read('src/renderer/js/app.js')))
    }

    // v2.8.45：toast 两条用户实报 —— ① 浅色主题下深底 + 深字看不见；
    // ② 30 秒同类去重把用户主动点击的回执也吞了（外观模式 / 频谱开关点几次后不弹）。
    {
      const cssSrc = read('src/renderer/css/app.css')
      ok('浅色主题 toast 给独立墨色（白底 + 深字，不再深底叠深字）',
        /html\[data-theme="light"\] #toast \{\s*background: rgba\(255, 255, 255, \.97\);\s*border-color: rgba\(8, 19, 31, \.14\);\s*color: #172031;/.test(cssSrc))

      // 真跑一遍 toast（切出配置段 + 打桩 $ / window / 定时器），断言语义而不是字面
      const utilSrc = read('src/renderer/js/util.js')
      const seg = utilSrc.slice(
        utilSrc.indexOf('let toastTimer = null'),
        utilSrc.indexOf('/** 极简事件器 */')
      )
      const el = { hidden: true, textContent: '', classList: { s: new Set(), add(c) { this.s.add(c) }, remove(c) { this.s.delete(c) } } }
      const mkToast = () => new Function(
        '$', 'window', 'setTimeout', 'clearTimeout',
        seg + '\nreturn { toast, setInput: (t) => { lastUserInputAt = t } }'
      )(() => el, { addEventListener() {} }, () => 1, () => {})

      const u1 = mkToast()
      u1.setInput(Date.now())
      u1.toast('外观：浅色')
      const firstShown = el.hidden === false && el.textContent === '外观：浅色'
      el.hidden = true
      u1.toast('外观：浅色')          // 同文本立刻再点一次（用户主动操作）
      const againShown = el.hidden === false

      const a1 = mkToast()
      a1.setInput(Date.now() - 5000)  // 非交互：模拟自动循环触发
      a1.toast('设备已断开')
      el.hidden = true
      a1.toast('设备已断开')          // 30 秒内第二条必须仍被去重
      const autoDeduped = el.hidden === true

      ok('toast 去重不再吞用户主动操作的提示（交互 1.5 秒内必弹）', firstShown && againShown)
      ok('toast 去重仍拦住自动循环的重复提示（防刷屏不回退）', autoDeduped)
    }

    // v2.8.46 / v3.3.54：全屏页歌词滚轮滚动（用户实报「全屏页也加个滚轮条滚动歌词」）。
    // 口径：滚轮可自由滚 + 滚动条悬停才着色；手动滚动后暂停自动居中 4 秒，到期归位。
    {
      const cssSrc = read('src/renderer/css/app.css')
      const uiSrc = read('src/renderer/js/ui.js')
      const appSrc = read('src/renderer/js/app.js')

      ok('全屏歌词面板可滚轮滚动（overflow-y:auto / overflow-x:hidden）',
        /#fsLyrics \{\r?\n  height: min\(44vh, 340px\);\r?\n  overflow-y: auto;\r?\n  overflow-x: hidden;/.test(cssSrc))

      ok('滚动条默认透明、仅悬停/聚焦时着色，槽位常驻不引起横向跳动',
        /#fsLyrics::-webkit-scrollbar-thumb \{\r?\n  background: transparent;/.test(cssSrc) &&
        /#fsLyrics:hover::-webkit-scrollbar-thumb,/.test(cssSrc) &&
        /#fsLyrics:focus-within::-webkit-scrollbar-thumb \{/.test(cssSrc) &&
        /color-mix\(in srgb, var\(--txt-3\) 42%, transparent\)/.test(cssSrc) &&
        /#playlistNav, \.qp-body, \.lp-lyrics, #fsLyrics \{ scrollbar-gutter: stable; \}/.test(cssSrc))

      ok('滚轮 / 触控板 / 拖动滚动条都接了手动浏览（点歌词行不算）',
        /box\.addEventListener\('wheel', note, \{ passive: true \}\)/.test(appSrc) &&
        /box\.addEventListener\('touchstart', note, \{ passive: true \}\)/.test(appSrc) &&
        /if \(e\.target === box\) note\(\)/.test(appSrc) &&
        /e\.target === box && e\.buttons === 1/.test(appSrc) &&
        /UI\.noteFsLyricScroll\(\)/.test(appSrc))

      ok('手动浏览期间只换高亮不抢位置；4 秒到期归位；切歌清 hold',
        /if \(Date\.now\(\) >= this\._fsHoldUntil\) fsScroll = this\._fsCenterTop\(fsBox, idx\)/.test(uiSrc) &&
        /FS_HOLD_MS: 4000/.test(uiSrc) &&
        /this\._fsRecenterFs\(\)/.test(uiSrc) &&
        /renderLyric\(parsed, trackTitle\) \{\r?\n    this\.clearFsLyricScrollHold\(\)/.test(uiSrc))

      // 真跑这组方法（打桩定时器 / DOM / 时间），断言语义而不是字面
      const seg = uiSrc.slice(uiSrc.indexOf('  _fsHoldUntil: 0,'),
        uiSrc.indexOf('  renderLyric(parsed, trackTitle)'))
      const mkBox = () => ({
        scrollTop: 500, clientHeight: 300, scrollHeight: 900,
        children: [{}, {}, { getBoundingClientRect: () => ({ top: 100, height: 30 }) }, {}, {}],
        getBoundingClientRect: () => ({ top: 0, height: 300 }),
        classList: {
          s: new Set(),
          toggle(c, on) { on ? this.s.add(c) : this.s.delete(c) },
          contains(c) { return this.s.has(c) }
        }
      })
      const mk = () => {
        const box = mkBox(), side = mkBox(), timers = [], cleared = []
        const obj = new Function('setTimeout', 'clearTimeout', 'Date', 'Math',
          'return {' + seg + '}')(
          (fn, ms) => { timers.push({ fn, ms }); return timers.length },
          (id) => { cleared.push(id) }, Date, Math)
        obj.els = { fsLyrics: box, lpLyrics: side }
        obj.lyricState = { index: 2 }
        return { obj, box, side, timers, cleared }
      }

      const a = mk()
      a.obj.noteFsLyricScroll()
      const held = a.obj._fsHoldUntil > Date.now() &&
        a.timers.length === 2 && a.timers.every((t) => t.ms === 4000) &&
        a.box.classList.contains('lyric-browsing') && a.side.classList.contains('lyric-browsing')
      if (a.timers[0]) a.timers[0].fn()     // 浏览态 4 秒到期
      const browseCleared = !a.box.classList.contains('lyric-browsing') &&
        !a.side.classList.contains('lyric-browsing')
      if (a.timers[1]) a.timers[1].fn()     // 自动跟随 4 秒到期 → 归位
      const centered = a.obj._fsHoldUntil === 0 && a.box.scrollTop === 465
      const b = mk()
      b.obj.noteFsLyricScroll()
      b.obj.clearFsLyricScrollHold()
      ok('真跑：滚轮后暂停 4 秒、浏览态全清晰、到期写回当前行居中位置；切歌立即撤销',
        held && browseCleared && centered && b.obj._fsHoldUntil === 0 &&
        !b.box.classList.contains('lyric-browsing') && b.cleared.includes(1),
        'scrollTop=' + a.box.scrollTop)

      const c = mk()
      c.box.scrollTop = 900
      ok('真跑：居中位置被夹在 [0, 可滚动上限]，没有当前行时安全返回 null',
        c.obj._fsCenterTop(c.box, 2) === 600 &&
        c.obj._fsCenterTop(c.box, -1) === null &&
        c.obj._fsCenterTop(c.box, 99) === null)
    }

    // v2.8.47 / v3.3.55：歌词景深模糊（参考 Apple Music / Salt Player）。
    // 口径：当前句清晰，±1/±2/≥3 行按 1/2/3px 渐糊渐淡；手动滚动 4 秒全清晰；
    // 桌面浮窗改上中下三行、上下两行轻糊。无高亮行（前奏/纯文本）不糊。
    {
      const cssSrc = read('src/renderer/css/app.css')
      const uiSrc2 = read('src/renderer/js/ui.js')
      const appSrc2 = read('src/renderer/js/app.js')
      const dlHtml = read('src/renderer/dlyric.html')
      const dlJs = read('src/renderer/js/dlyric.js')
      const pushJs = read('src/renderer/js/desktop-lyric.js')

      ok('景深只在有高亮行时启用，三档模糊半径与透明度渐变齐全',
        /\.lp-lyrics:has\(\.lyric-line\.active\) \.lyric-line,/.test(cssSrc) &&
        /#fsLyrics:has\(\.lyric-line\.active\) \.lyric-line \{/.test(cssSrc) &&
        /filter: blur\(3px\)/.test(cssSrc) &&
        /filter: blur\(1px\); opacity: var\(--lyric-depth-1\)/.test(cssSrc) &&
        /filter: blur\(2px\); opacity: var\(--lyric-depth-2\)/.test(cssSrc) &&
        /:has\(\+ \.lyric-line\.active\)/.test(cssSrc) &&
        /--lyric-depth-3: \.38/.test(cssSrc) && /--lyric-depth-3: \.5/.test(cssSrc))

      ok('浏览态全部清晰（!important 覆盖三档）+ reduced-motion 关过渡',
        /\.lp-lyrics\.lyric-browsing \.lyric-line,/.test(cssSrc) &&
        /#fsLyrics\.lyric-browsing \.lyric-line \{ filter: none !important; opacity: 1 !important; \}/.test(cssSrc) &&
        /\.lyric-line, \.lyric-line \.kw \{ transition: none !important; \}/.test(cssSrc))

      ok('两处歌词面板都绑了浏览态手势；全屏页仍走 4 秒 hold',
        /const note = \(\) => id === 'fsLyrics' \? UI\.noteFsLyricScroll\(\) : UI\.noteLyricBrowsing\(\)/.test(appSrc2) &&
        /box\.addEventListener\('wheel', note, \{ passive: true \}\)/.test(appSrc2) &&
        /_setLyricBrowsing\(on\)/.test(uiSrc2) && /noteLyricBrowsing\(\)/.test(uiSrc2) &&
        /this\.noteLyricBrowsing\(\)/.test(uiSrc2) &&
        /clearTimeout\(this\._lyricBrowseTimer\)/.test(uiSrc2) &&
        /this\._setLyricBrowsing\(false\)/.test(uiSrc2))

      ok('桌面歌词浮窗改成上中下三行：上下轻糊、缺句时占位隐藏',
        /<div id="prev"><\/div>/.test(dlHtml) &&
        /<div id="line">/.test(dlHtml) && /<div id="next"><\/div>/.test(dlHtml) &&
        /#prev, #next \{[\s\S]*?filter: blur\(\.6px\) drop-shadow/.test(dlHtml) &&
        /body\.noprev #prev, body\.nolyric #next \{ visibility: hidden; \}/.test(dlHtml) &&
        /#prev, #line, #next, #ctrl \{ transition: none !important; \}/.test(dlHtml))

      ok('浮窗三行数据链路：主窗口发 prev（含 idx>0 守卫）→ 浮窗写 prev + noprev 类',
        /if \(idx > 0 && st\.lines\[idx - 1\] && st\.lines\[idx - 1\]\.t != null\)/.test(pushJs) &&
        /const key = .*\+ prev \+/.test(pushJs) &&
        /line, next, prev,/.test(pushJs) &&
        /els\.prev\.textContent = d\.prev \|\| ''/.test(dlJs) &&
        /document\.body\.classList\.toggle\('noprev', !d\.prev\)/.test(dlJs) &&
        /els\.prev\.style\.color/.test(dlJs))

      ok('真跑：侧栏浏览只切景深，不动全屏自动跟随 hold（不变量 #50）',
        (() => {
          const seg2 = uiSrc2.slice(uiSrc2.indexOf('  _fsHoldUntil: 0,'),
            uiSrc2.indexOf('  renderLyric(parsed, trackTitle)'))
          const mkCls = () => ({
            s: new Set(),
            toggle(c, on) { on ? this.s.add(c) : this.s.delete(c) },
            contains(c) { return this.s.has(c) }
          })
          const box = { classList: mkCls() }, side = { classList: mkCls() }
          const timers = []
          const obj = new Function('setTimeout', 'clearTimeout', 'Date', 'Math',
            'return {' + seg2 + '}')(
            (fn, ms) => { timers.push({ fn, ms }); return timers.length },
            () => {}, Date, Math)
          obj.els = { lpLyrics: side, fsLyrics: box }
          obj.lyricState = { index: 2 }
          obj.noteLyricBrowsing()
          const on = box.classList.contains('lyric-browsing') && side.classList.contains('lyric-browsing')
          const noHold = obj._fsHoldUntil === 0 && timers.length === 1 && timers[0].ms === 4000
          if (timers[0]) timers[0].fn()
          return on && noHold && !box.classList.contains('lyric-browsing') &&
            !side.classList.contains('lyric-browsing')
        })())
    }

    // v2.8.48 / v3.3.56：桌面歌词浮窗上下两行太小（用户实报「几乎不可见」）。
    // 根因：.55em 相对的是父容器默认 16px（实际 8.8px），而当前句是 34px；
    // 再叠 .55 透明度 + 1px 模糊。口径：字号按当前句 .6 倍、透明度 .8、模糊 .6px，
    // 默认窗口 160px，已保存的矮窗口启动补到 160。
    {
      const dlHtml2 = read('src/renderer/dlyric.html')
      const dlJs2 = read('src/renderer/js/dlyric.js')
      const winSrc = read('src/main/dlyric-window.js')

      ok('浮窗上下行字号改按当前句 .6 倍（CSS 变量），不再用相对父级的 .55em',
        /#wrap \{[\s\S]{0,220}?--dl-side-fs: 20\.4px;/.test(dlHtml2) &&
        /#prev, #next \{[\s\S]{0,320}?font-size: var\(--dl-side-fs\);/.test(dlHtml2) &&
        !/font-size: \.55em/.test(dlHtml2))

      ok('上下行提亮到 .8、模糊减到 .6px；暂停态单独提亮，不回到全暗',
        /#prev, #next \{[\s\S]{0,420}?opacity: \.8;/.test(dlHtml2) &&
        /filter: blur\(\.6px\) drop-shadow/.test(dlHtml2) &&
        /body\.paused #line \{ opacity: \.45; \}/.test(dlHtml2) &&
        /body\.paused #prev, body\.paused #next \{ opacity: \.6; \}/.test(dlHtml2) &&
        !/filter: blur\(1px\) drop-shadow/.test(dlHtml2))

      ok('A- / A+ 调字号时上下行同步（applyCfg 按 fs×.6 写变量）',
        /const fs = Math\.max\(16, Math\.min\(80, cfg\.fontSize \|\| 34\)\)/.test(dlJs2) &&
        /els\.wrap\.style\.setProperty\('--dl-side-fs', \(fs \* \.6\)\.toFixed\(1\) \+ 'px'\)/.test(dlJs2) &&
        /els\.line\.style\.fontSize = fs \+ 'px'/.test(dlJs2))

      ok('浮窗默认高度 160px；已保存的矮窗口启动时补到 160（拖更高则保留）',
        /const MIN_DLYRIC_H = 160/.test(winSrc) &&
        /const winHeight = Number\.isFinite\(b\.height\) && b\.height >= 150 \? b\.height : MIN_DLYRIC_H/.test(winSrc) &&
        /height: winHeight,/.test(winSrc) &&
        !/height: b\.height \|\| 120/.test(winSrc))

      ok('真跑：窗口高度迁移（120→160 / 90→160 / 未保存→160 / 160→160 / 200→200）',
        (() => {
          const from = winSrc.indexOf('  const MIN_DLYRIC_H = 160')
          const to = winSrc.indexOf('  dlyricWin = new BrowserWindow')
          if (from < 0 || to < from) return false
          const seg = winSrc.slice(from, to)
          const calc = new Function('b', seg + '\nreturn winHeight')
          return calc({ height: 120 }) === 160 && calc({ height: 90 }) === 160 &&
            calc({}) === 160 && calc({ height: 160 }) === 160 && calc({ height: 200 }) === 200
        })())
    }

    // v2.8.49：本地版同源带音频加载看门狗（在线流式链路为联网版专属，master 无 streamproxy）
    {
      const plSrc = read('src/renderer/js/player.js')
      ok('加载看门狗：20 秒无数据明确报错，progress 续期，元数据收掉',
        /_armLoadWatchdog = \(\) => \{/.test(plSrc) && /\}, 20000\)/.test(plSrc) &&
        /音频加载超时（上游无数据）/.test(plSrc) &&
        /audio\.addEventListener\('progress'/.test(plSrc) &&
        /audio\.addEventListener\('canplay'/.test(plSrc) &&
        /loadedmetadata', \(\) => \{\r?\n      this\._loadReady = true/.test(plSrc))
      ok('切歌 / 停止时收掉旧看门狗，避免误报新曲',
        /_loadCurrent\(autoplay = true\) \{[\s\S]{0,220}?this\._clearLoadWatchdog\(\)/.test(plSrc) &&
        /stop\(\) \{\r?\n    this\._clearLoadWatchdog\(\)/.test(plSrc) &&
        /this\.audio\.load\(\)\r?\n    this\._armLoadWatchdog\(\)/.test(plSrc))
    }

  // v2.8.51：保留 AO 看门狗兜底；坏帧解码警告改回静默（不打断单曲循环）。
  const mvSrc = read('src/main/mpv.js')
  const mgrSrc = read('src/main/mpv-manager.js')
  const maSrc = read('src/renderer/js/mpvaudio.js')
  const appSrc4 = read('src/renderer/js/app.js')
  const wd = spawnSync(process.execPath, ['test/mpv-watchdog.mjs'], {
    cwd: ROOT, encoding: 'utf8'
  })
  ok('独占看门狗运行时单测 mpv-watchdog（19 项：AO 兜底 / 坏帧静默 / 曲末 idle 恢复 / pause 轴）',
    wd.status === 0, (wd.stdout || '').trim().split('\n').slice(-1)[0])
  ok('file-loaded 不来时用 load 时刻兜底，起播宽限不再永久豁免',
    /const graceBase = this\._fileLoadedAt \|\| this\._loadAt/.test(mvSrc) &&
    /this\._loadAt = Date\.now\(\)/.test(mvSrc))
  ok('坏帧解码警告改回静默：主进程 / 渲染层都不再接 decode-error 失败链',
    !/type: 'decode-error'/.test(mvSrc) &&
    !/decode-error/.test(mgrSrc) &&
    !/case 'decode-error'/.test(maSrc) &&
    !/decodeFailed/.test(appSrc4))
  ok('独占 error 分支恢复 v3.3.18 原判据（坏帧不打断单曲循环）',
    /if \(state\.exclusive && !state\.exclusiveFellBack\) \{/.test(appSrc4))
  ok('诊断轮：看门狗早退原因 + 状态快照写进主进程日志（只观测不改行为）',
    /_wdDiag\(/.test(mvSrc) &&
    /wd-diag/.test(mgrSrc) &&
    /G\.logLine\('\[wd\] '/.test(mgrSrc))
  ok('诊断轮 2：wantPlaying 进快照；异常 idle 单独标注',
    /wantPlaying: !!this\._wantPlaying/.test(mvSrc) &&
    /this\._wantPlaying = !paused/.test(mvSrc) &&
    /idle-while-want-playing/.test(mvSrc))
  ok('诊断轮 3：EOF 时序（pos/dur/seek/配对结果）写进快照',
    /pos: this\._lastPos, dur: this\._lastDur/.test(mvSrc) &&
    /end-file-eof-paired/.test(mvSrc) &&
    /end-file-eof-standalone/.test(mvSrc) &&
    /this\._wdDiag\('seek'\)/.test(mvSrc))

  const plSrc2 = read('src/renderer/js/player.js')
  const eofLoop = spawnSync(process.execPath, ['test/eof-loop.mjs'], {
    cwd: ROOT, encoding: 'utf8'
  })
  ok('曲末循环运行时单测 eof-loop（6 项：旧写法不重载 / 新写法自动重载）',
    eofLoop.status === 0, (eofLoop.stdout || '').trim().split('\n').slice(-1)[0])
  ok('v2.8.52：曲末单曲循环不再先 seek(0)，ended 态直接 play() 触发重载',
    (plSrc2.match(/if \(this\.audio\.ended\) this\.play\(\)/g) || []).length === 2 &&
    !/this\._endingHandled = false\n      this\.seek\(0\)/.test(plSrc2))
  ok('MpvAudio currentTime setter 会复位 _ended（先 seek(0) 会让 play() 重载分支失效）',
    /set currentTime\(v\)[\s\S]{0,400}this\._ended = false/.test(maSrc) &&
    /if \(this\._ended && this\._srcPath\)[\s\S]{0,300}this\.load\(\)/.test(maSrc))
  ok('v2.8.52：异常 idle（wantPlaying=true）继续走 2.5 秒恢复，不再静默清零',
    /if \(this\._idle && !this\._wantPlaying\)/.test(mvSrc) &&
    /if \(this\._idle\) \{[\s\S]{0,500}Date\.now\(\) - this\._loadAt < 2000/.test(mvSrc) &&
    !/if \(this\._idle \|\| this\._paused \|\| !this\._lastFile\)/.test(mvSrc))

  // v2.8.53 / v3.3.62：pause 轴不能再单看 _paused，否则「想播 + mpv 报 paused」永久无声
  ok('v2.8.53：pause 轴早退必须同时看播放意图（想播时不许静默跳过）',
    /if \(\(this\._paused && !this\._wantPlaying\) \|\| !this\._lastFile\)/.test(mvSrc) &&
    !/if \(this\._paused \|\| !this\._lastFile\)/.test(mvSrc) &&
    /if \(this\._wantPlaying\) this\._send\(\['set_property', 'pause', false\]\)/.test(mvSrc) &&
    /const wantResume = wasPlaying \|\| this\._wantPlaying/.test(mvSrc))

  // ===== v2.8.54 独立复核后的修复哨兵（每条对应一处修复，回退即报红） =====
  {
    const mj63 = read('src/main/main.js')
    const st63 = read('src/main/store.js')
    const pl63 = read('src/renderer/js/player.js')
    const sc63 = read('src/renderer/js/shortcuts.js')
    const sel63 = read('src/renderer/js/selection.js')
    const scan63 = read('src/renderer/js/scan.js')
    const pre63 = read('src/main/preload.js')
    const menus63 = read('src/renderer/js/menus.js')

    ok('v2.8.54：settings 不再把私有凭据下发给渲染层',
      /function publicSettings\(s\)[\s\S]{0,300}delete out\.onlineChkszKey/.test(mj63) &&
      /handle\('settings:get', \(\) => publicSettings\(store\.get\(\)\.settings\)\)/.test(mj63) &&
      /return publicSettings\(next\)/.test(mj63))

    ok('v2.8.54：批量收藏一次落盘（favorites:setMany + preload + 渲染层不再串行循环）',
      /handle\('favorites:setMany'/.test(mj63) &&
      /setFavoritesMany: \(ids, fav\) => invoke\('favorites:setMany'/.test(pre63) &&
      !/for \(const t of targets\) \{[\s\S]{0,120}toggleFavorite\(t\.id\)/.test(menus63))

    ok('v2.8.54：随机模式放完一轮也算整队播完（queue-end 会发）',
      /this\._shuffleWrapped = true/.test(pl63) &&
      /if \(this\._shuffleWrapped && auto && !fromError\) this\.emit\('queue-end'\)/.test(pl63))

    ok('v2.8.54：按住键不连发（e.repeat 守卫）+ 卡片视图选中态会刷新',
      /if \(e\.repeat\) return/.test(sc63) &&
      /#tableBody \.tr, #tableBody \.mc/.test(sel63))

    ok('v2.8.54：保存音乐目录失败不关弹窗、不静默（try/catch 后才 hideDirModal）',
      /patchSettings\(\{ musicDirs: draftDirs\.slice\(\), watchFolders \}\)[\s\S]{0,200}UI\.hideDirModal\(\)/.test(scan63) &&
      /catch \(err\) \{\n      toast\('保存失败：'/.test(scan63))

    ok('v2.8.54：引擎 stop() 不再同名重复定义；补刀条件不再被 p.killed 短路',
      (mvSrc.match(/^  (async )?stop\(/gm) || []).length === 1 &&
      /p\.exitCode === null\) p\.kill\('SIGKILL'\)/.test(mvSrc) &&
      /catch \{ wasPlaying = false \}/.test(mvSrc))

    ok('v2.8.54：配置读失败走 onError（能落进 lx-player.log）',
      !/console\.error\('\[store\] 读取失败/.test(st63) &&
      /this\.onError\('\[store\] 读取失败/.test(st63) &&
      /STORE_RECOVERED/.test(mj63))
  }

  }

// ===== v2.8.55 共享修复哨兵（与联网版 v3.3.67 同源；回退即报红） =====
  {
    const lib55 = read('src/main/library.js')
    const mj55 = read('src/main/main.js')
    const app55 = read('src/renderer/js/app.js')
    const ui55 = read('src/renderer/js/ui.js')
    const mv55 = read('src/main/mpv.js')
    const qt55 = read('src/renderer/js/queue-tools.js')
    const fs55 = read('src/renderer/js/fullscreen.js')
    const css55 = read('src/renderer/css/app.css')
    const pkg55 = read('package.json')

    ok('v2.8.55：扫描清理只删本次扫描范围内的曲目（子集扫描不再清空其它根）',
      lib55.includes('const scopeRoots = scanDirs') &&
      lib55.includes('const inScope = (p) =>') &&
      lib55.includes('if (!old || !inScope(old.path)) continue') &&
      lib55.includes('inScope(f.path)'))

    ok('v2.8.55：内嵌歌词 tmp+rename 原子落盘',
      lib55.includes("const tmp = out + '.tmp'") &&
      lib55.includes('await fsp.rename(tmp, out)'))

    ok('v2.8.55：封面预热停止时提前结算延时 promise（不再挂住协程）',
      lib55.includes('this._coverWarmupResolve = null') &&
      lib55.includes('const done = this._coverWarmupResolve') &&
      lib55.includes('if (done) done()'))

    ok('v2.8.55：history:add / playcount:inc 挡非字符串 id',
      mj55.includes("if (typeof trackId !== 'string' || !trackId) return false") &&
      mj55.includes("if (typeof trackId !== 'string' || !trackId) return 0"))

    ok('v2.8.55：playlists:update 只放行 name/cover/trackIds 且过滤类型',
      mj55.includes("handle('playlists:update', (e, payload)") &&
      mj55.includes('if (Array.isArray(src.trackIds)) safe.trackIds') &&
      mj55.includes("if (typeof src.name === 'string') safe.name"))

    ok('v2.8.55：启动扫描与 watcher 都过 isSafeMediaRoot（settings 手改不再整盘索引）',
      (mj55.split('PROTO.isSafeMediaRoot(d)').length - 1) >= 2 &&
      mj55.includes("'no-safe-dirs'") &&
      mj55.includes('启动扫描跳过：没有可用的音乐目录'))

    ok('v2.8.55：m3u 导出给 # 开头的文件名加 ./ 前缀',
      mj55.includes("startsWith('#') ? './' + line : line"))

    ok('v2.8.55：首屏 7 路读取逐个兜底（单个失败不换整页堆栈）',
      app55.includes('const soft = (p, fallback) => Promise.resolve(p).catch') &&
      app55.includes('soft(window.api.getSession(), null)'))

    ok('v2.8.55：同视图刷新保滚动（renderView keepScroll + 三处调用 + 表格恢复位置）',
      app55.includes('function renderView(opts)') &&
      (app55.split('renderView({ keepScroll: true })').length - 1) === 3 &&
      ui55.includes('if (keepScroll && scroller && prevTop) scroller.scrollTop = prevTop'))

    ok('v2.8.55：侧栏歌单补回删除按钮（模板 + 定位样式）',
      ui55.includes('class="pl-del" type="button"') &&
      css55.includes('position: absolute; right: 8px; top: 50%; transform: translateY(-50%)'))

    ok('v2.8.55：清空队列同时清网格高亮；Esc 在全屏页截断；mpv running 认退出码',
      qt55.includes('#tableBody .tr.playing, #tableBody .mc.playing') &&
      fs55.includes('e.stopPropagation()') &&
      fs55.includes('}, true)') &&
      mv55.includes('this.proc.exitCode === null && this.proc.signalCode === null'))

    // v2.8.57：原来写死 2.8.55，升到 2.8.56 就假失败；改成「2.8.x 且不低于 55」
    ok('v2.8.55：版本号已升 + 扫描作用域回归测试入仓',
      /"version": "2\.8\.(\d+)"/.test(pkg55) &&
      Number(/"version": "2\.8\.(\d+)"/.exec(pkg55)[1]) >= 55 &&
      fs.existsSync(path.join(ROOT, 'test/scan-scope.mjs')))
  }

  // ===== v2.8.56 IPC 参数校验（放宽口径重审的 2 条 P1） =====
  {
    const mj56 = read('src/main/main.js')
    ok('v2.8.56：favorites:toggle 挡非字符串 id（移植联网版 v3.3.66）',
      /favorites:toggle', \(e, trackId\) => \{[\s\S]{0,160}typeof trackId !== 'string' \|\| !trackId/.test(mj56))
    ok('v2.8.56：歌单增删曲校验 id 与 trackIds 数组（两版同源）',
      /playlists:addTracks', \(e, \{ id, trackIds \} = \{\}\) => \{[\s\S]{0,120}Array\.isArray\(trackIds\)/.test(mj56) &&
      /playlists:removeTracks', \(e, \{ id, trackIds \} = \{\}\) => \{[\s\S]{0,120}Array\.isArray\(trackIds\)/.test(mj56) &&
      (mj56.match(/typeof t === 'string' && t\)/g) || []).length >= 2)
  }

  // ===== v2.8.57 全屏页右上角窗口控制条（独占 / 最小化 / 最大化 / 关闭，两版同源） =====
  {
    const html57 = read('src/renderer/index.html')
    const css57 = read('src/renderer/css/app.css')
    const fs57 = read('src/renderer/js/fullscreen.js')
    const app57 = read('src/renderer/js/app.js')
    const ui57 = read('src/renderer/js/ui.js')
    ok('v2.8.57：全屏页四个窗口键齐全且都在 #fsView 内',
      /<div class="fs-winbar"[\s\S]{0,900}id="fsHifi"[\s\S]{0,400}id="fsMin"[\s\S]{0,400}id="fsMax"[\s\S]{0,400}id="fsWinClose"/.test(html57) &&
      html57.indexOf('id="fsWinbar"') > html57.indexOf('<div id="fsView">'))
    ok('v2.8.57：控制条贴右上角 + 工具组让位 + 关闭键危险态',
      /\.fs-winbar\s*\{[^}]*position:\s*absolute[^}]*right:\s*0/.test(css57) &&
      /#fsHeadTools\s*\{[^}]*margin-right:\s*168px/.test(css57) &&
      /\.fs-win\s*\{[^}]*width:\s*38px[^}]*height:\s*34px/.test(css57) &&
      /\.fs-win\.danger:hover\s*\{[^}]*var\(--danger\)/.test(css57))
    ok('v2.8.57：四键只转发不给逻辑，最大化图标与独占态两处同源',
      /fsWin\('fsMin', 'btnMin'\)/.test(fs57) &&
      /fsWin\('fsMax', 'btnMax'\)/.test(fs57) &&
      /fsWin\('fsWinClose', 'btnClose'\)/.test(fs57) &&
      /fsWin\('fsHifi', 'btnHifi'/.test(fs57) &&
      /for \(const id of \['btnMax', 'fsMax'\]\)/.test(app57) &&
      /\[this\.els\.btnHifi, this\.els\.fsHifi\]/.test(ui57))
  }

  // ===== v2.8.59 / v3.3.72 全屏页右键独占键 → 音频设备面板（两版同源） =====
  {
    const css72 = read('src/renderer/css/app.css')
    const fs72 = read('src/renderer/js/fullscreen.js')
    const app72 = read('src/renderer/js/app.js')
    ok('v2.8.59：全屏页右键独占键开设备面板，面板抬到 #fsView(50) 之上',
      /fsHifi\.addEventListener\('contextmenu'/.test(fs72) &&
      /typeof openAudioPanel === 'function'/.test(fs72) &&
      /body\.fs-open #audioPanel\s*\{[^}]*z-index:\s*60/.test(css72) &&
      /!e\.target\.closest\('#fsHifi'\)/.test(app72))
  }

  // ===== v2.8.59 / v3.3.72 放宽口径重审余下 P2/P3（两版同源） =====
  {
    const proto72 = read('src/main/protocols.js')
    const mj72 = read('src/main/main.js')
    const ui72 = read('src/renderer/js/ui.js')
    const eq72 = read('src/renderer/js/eq.js')
    ok('v2.8.59：realpath 负结果不入缓存 / 设备回滚带 reverted 回包 / 行播放态尊重参数',
      /if \(val === null\) return null/.test(proto72) &&
      /reverted: true,\s*device: prevDevice/.test(mj72) &&
      /const hit = on && el\.dataset\.id === id/.test(ui72) &&
      /Esc 可中断/.test(eq72))
  }

  // ===== v2.8.65 离线语音挂件（master 本地版专用；旧代码全红） =====
  {
    const tryRead65 = (f) => { try { return read(f) } catch { return '' } }
    const mj65 = tryRead65('src/main/main.js')
    const pre65 = tryRead65('src/main/preload.js')
    const html65 = tryRead65('src/renderer/index.html')
    const app65 = tryRead65('src/renderer/js/app.js')
    const stage65 = tryRead65('tools/stage-asar.sh')
    const deploy65 = tryRead65('tools/deploy.sh')
    const engine65 = tryRead65('src/main/voice-engine.js')
    const widget65 = tryRead65('src/renderer/js/voice-widget.js')
    ok('v2.8.65：语音设置白名单 + voice IPC 全链路接线',
      /voice: \{ enabled: true, wakeEnabled: true, sensitivity: 5, floating: false \}/.test(mj65) &&
      /ipcMain\.on\('voice:feed'/.test(mj65) &&
      /ipcMain\.handle\('voice:patch'/.test(mj65) &&
      /ipcMain\.handle\('voice:clickTalk'/.test(mj65) &&
      /voiceFeed: \(samples, sampleRate\)/.test(pre65) &&
      /onVoiceRecognized: \(cb\)/.test(pre65))
    ok('v2.8.65：挂件主界面内嵌 + 桌面浮窗 + 播放动作桥',
      /id="voiceDock"/.test(html65) &&
      /js\/voice-widget\.js/.test(html65) &&
      /window\.LxVoiceController = \{/.test(app65) &&
      /voiceDock|voiceOrb/.test(widget65) &&
      /createVoiceWindow/.test(mj65))
    ok('v2.8.67：主窗口判定延迟到执行时，避免 boot 竞态吞指令',
      /function isMain\(\) \{ return !!window\.LxVoiceController \}/.test(widget65) &&
      /if \(isMain\(\) && p\.intent\) execute\(p\.intent\)/.test(widget65) &&
      /var waitController = setInterval/.test(widget65))
    ok('v2.8.65：原生 addon 与 ONNX 模型走 asar unpack',
      /--unpack "\*\.\{node,dll\}"/.test(stage65) &&
      /--unpack-dir "src\/assets\/voice"/.test(stage65) &&
      /app\.asar\.unpacked/.test(deploy65) &&
      /app\.asar\.unpacked/.test(engine65))
    // v2.8.101：KWS 词表与离线 Paraformer 随双模型链路一起删除，只剩一条流式 transducer
    const modelFiles = [
      'src/assets/voice/asr-stream/encoder.int8.onnx',
      'src/assets/voice/asr-stream/decoder.onnx',
      'src/assets/voice/asr-stream/joiner.int8.onnx',
      'src/assets/voice/asr-stream/tokens.txt',
      'src/assets/voice/asr-stream/bpe.model'
    ]
    ok('v2.8.65/2.8.101：离线流式模型齐备，旧 KWS / 离线 ASR 资产已清掉',
      modelFiles.every((f) => {
        try { return fs.statSync(path.join(ROOT, f)).size > 0 } catch { return false }
      }) &&
      !fs.existsSync(path.join(ROOT, 'src/assets/voice/kws')) &&
      !fs.existsSync(path.join(ROOT, 'src/assets/voice/asr')))
  }

  {
    // v2.8.71：语音「上一首」必须真的退一首 + 说完就识别 + 单字「猪」拉到最灵敏
    const vadRun = spawnSync(process.execPath, ['test/voice-vad.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('端点检测运行时单测 voice-vad（17 项：说完即收工 / 咳嗽不算 / 换气不切断）',
      vadRun.status === 0, (vadRun.stdout || '').trim().split('\n').slice(-1)[0])
    const prevRun = spawnSync(process.execPath, ['test/prev-force.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('上一首口径运行时单测 prev-force（7 项：force 切曲 / 无参回本曲 / 回绕）',
      prevRun.status === 0, (prevRun.stdout || '').trim().split('\n').slice(-1)[0])
    const player71 = read('src/renderer/js/player.js')
    const app71 = read('src/renderer/js/app.js')
    const engine71 = read('src/main/voice-engine.js')
    const css71 = read('src/renderer/css/voice-widget.css')
    const widget71 = read('src/renderer/js/voice-widget.js')
    ok('v2.8.71：prev 支持 force，语音「上一首」绕开「超过 3 秒回本曲」',
      /prev\(force = false\) \{/.test(player71) &&
      /if \(!force && this\.audio\.currentTime > 3\) \{ this\.seek\(0\); return \}/.test(player71) &&
      /prev: \(\) => player\.prev\(true\)/.test(app71))
    ok('v2.8.71：指令窗接 VAD 端点，说完即识别',
      /require\('\.\/voice-vad'\)/.test(engine71) &&
      /this\.vad = new VadTracker\(\{ endSilenceMs: 450 \}\)/.test(engine71) &&
      /this\.vad\.observeCommand\(samples, sampleRate\)/.test(engine71) &&
      /verdict === 'end' \|\| verdict === 'timeout'/.test(engine71) &&
      (() => { try { return fs.statSync(path.join(ROOT, 'src/main/voice-vad.js')).size > 0 } catch { return false } })())
    ok('v2.8.71：finishCommand 清定时器 + 可重入守卫（端点与兜底不再双发）',
      /if \(this\.finishing\) return[\s\S]{0,160}?clearTimeout\(this\.cmdTimer\)/.test(engine71) &&
      /this\.finishing = false/.test(engine71))
    ok('v2.8.71/2.8.101：唤醒命中与指令收工都换新流（同一条流命中过之后整段漏检）',
      /onWake\([\s\S]{0,2600}?this\.resetStream\(\)/.test(engine71) &&
      /async finishCommand\([\s\S]{0,3000}?this\.resetStream\(\)/.test(engine71) &&
      /resetStream\(\) \{[\s\S]{0,600}?this\.rec\.createStream\(\)/.test(engine71) &&
      !/rotateKws/.test(engine71) &&
      !/KWS_ROTATE_SAMPLES/.test(engine71) &&
      /WAKE_LOCKOUT_MS = 250/.test(engine71))
    ok('v2.8.101：单模型流式链路（唤醒与指令共用一条 transducer 流，兜底路径已删）',
      /const \{ parseVoiceCommand, wakeWordOf, normalize \} = require\('\.\/voice-intent'\)/.test(engine71) &&
      /this\.rec = new this\.sherpa\.OnlineRecognizer\(cfg\)/.test(engine71) &&
      /transducer: \{/.test(engine71) &&
      /modelingUnit: 'bpe'/.test(engine71) &&
      /bpeVocab: path\.join\(dir, 'bpe\.model'\)/.test(engine71) &&
      /decodingMethod: 'greedy_search'/.test(engine71) &&
      /enableEndpoint: 0/.test(engine71) &&
      !/KeywordSpotter/.test(engine71) && !/OfflineRecognizer/.test(engine71) &&
      !/tryFallbackWake|trackFallback|fireFallback|decodeSamples/.test(engine71))
    ok('v2.8.74/2.8.101：麦克风电平体检 + 尾音 hangover（句尾不被立刻关门）',
      /this\.noteMic\(idleRms\)/.test(engine71) &&
      /\[voice\] mic avg=/.test(engine71) &&
      /const GATE_HOLD_MS = 700/.test(engine71) &&
      /this\.gateHoldUntil = Date\.now\(\) \+ GATE_HOLD_MS/.test(engine71))
    ok('v2.8.75：软件增益（AGC）接在麦克风入口，抬升有上限且限幅',
      /samples = this\.applyGain\(samples\)/.test(engine71) &&
      /updateGain\(samples\) \{/.test(engine71) &&
      /const AGC_TARGET = 0\.12/.test(engine71) &&
      /const AGC_MAX = 12/.test(engine71) &&
      /out\[i\] = v > 1 \? 1 : \(v < -1 \? -1 : v\)/.test(engine71) &&
      /' gain=' \+ this\.gain\.toFixed\(2\)/.test(engine71))
    ok('v2.8.76：指令窗噪声闸门（喊完猪之后只留人声，杂音压掉）',
      /applyGate\(wav\) \{/.test(engine71) &&
      /merged = this\.applyGate\(this\.mergeChunks\(chunks\)\)/.test(engine71) &&
      /\[voice\] soft gate keep=/.test(engine71) &&
      /case 'unknown': label = '没听清，再说一次'/.test(read('src/renderer/js/voice-widget.js')))
    ok('v2.8.89：离线小模型 + 软声学前端 + 上下文消歧',
      /VOICE_MODEL\.confident\(text\)/.test(engine71) &&
      /VOICE_FILTER\.prepareCommandAudio/.test(engine71) &&
      /this\.applyContext\(intent\)/.test(engine71) &&
      /getContext:\s*\(/.test(read('src/main/main.js')) &&
      /recentActions: voiceRecentActions\.slice\(\)/.test(read('src/main/main.js')) &&
      fs.existsSync(path.join(ROOT, 'src/assets/voice/intent/intent-model.json')))
    ok('v2.8.90/2.8.101：本地声纹排他（档案只在 userData，唤醒点异步记账且绝不拦开窗）',
      /VOICE_SPEAKER = require\('.\/voice-speaker'\)/.test(engine71) &&
      // v2.8.101：唤醒点声纹丢到微任务里算，只写日志、不 await、不参与判定。
      // 依据：真机唤醒点本人 score 0.09~0.21 与陌生人 0.08~0.14 完全重叠，
      // 任何阈值都会把本人拦死（旧版 120 条日志里 115 条真喊被闸门吃掉）。
      /Promise\.resolve\(\)[\s\S]{0,120}?\.then\(\(\) => this\.speaker\.score\(merged, SAMPLE_RATE\)\)/.test(engine71) &&
      /this\.beginCommand\('wake', CMD_WINDOW_MS, \{ keepStream: true \}\)/.test(engine71) &&
      !/action: 'wake-shadow'/.test(engine71) &&
      !/action: 'wake-blocked'/.test(engine71) &&
      fs.existsSync(path.join(ROOT, 'src/assets/voice/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx')) &&
      !/voice-speaker\.json[\s\S]{0,400}assets\/voice/.test(engine71))
    ok('v2.8.77/2.8.101：多流错位全部撤掉（流式识别器一条流就够，不再需要 4 条时间轴）',
      !/KWS_STAGGERS/.test(engine71) &&
      !/kwsStreams/.test(engine71) &&
      !/FB_MIN_SPEECH_MS|FB_END_SILENCE_MS/.test(engine71) &&
      /this\.stream = this\.rec\.createStream\(\)/.test(engine71))
    ok('v2.8.78/2.8.101：模型加载完就建流（首句不白跑）',
      /this\.rec = new this\.sherpa\.OnlineRecognizer\(cfg\)[\s\S]{0,200}?this\.resetStream\(\)/.test(engine71) &&
      !/this\.rec = new this\.sherpa\.OnlineRecognizer\(cfg\)[\s\S]{0,200}?this\.asr/.test(engine71))
    ok('v2.8.78/2.8.101：延迟优化（认出指令即收工 / 端点 450ms / 块 2048）',
      /this\.finishCommand\(true\)/.test(engine71) &&
      /const CMD_SETTLE_MS = 150/.test(engine71) &&
      /const DRAIN_MS = 260/.test(engine71) &&
      /new VadTracker\(\{ endSilenceMs: 450 \}\)/.test(engine71) &&
      /createScriptProcessor\(2048, 1, 1\)/.test(read('src/renderer/js/voice-widget.js')))
    ok('v2.8.81：语音小球换成 7k7k 小猫 + 点击/拖动动效',
      /class="voice-face"/.test(read('src/renderer/index.html')) &&
      /class="voice-face"/.test(read('src/renderer/voice-widget.html')) &&
      read('src/renderer/index.html').indexOf('class="voice-face"') < read('src/renderer/index.html').indexOf('voice-ring') &&
      /@keyframes voice-pop/.test(css71) &&
      /@keyframes voice-breathe/.test(css71) &&
      /@keyframes voice-drag-wobble/.test(css71) &&
      /\.voice-orb\.is-pressed/.test(css71) &&
      /\.voice-orb\.is-dragging/.test(css71))
    ok('v2.8.83/2.8.87：主界面小球可拖动（拖动走 transform，松手落 left/top + localStorage + 贴边吸附）',
      /function dockApply\(pos, save\)/.test(widget71) &&
      /localStorage\.setItem\(DOCK_KEY/.test(widget71) &&
      /function dockRestore\(\)/.test(widget71) &&
      /window\.LxVoiceDockReset = dockReset/.test(widget71) &&
      /dock\.style\.transform = 'translate3d\('/.test(widget71) &&
      /dockApply\(dockClamp\(left, top\), true\)/.test(widget71) &&
      /id="voiceDockReset"/.test(read('src/renderer/index.html')) &&
      /\.voice-reset \{/.test(css71))
    ok('v2.8.81/2.8.87：浮窗拖动走 IPC（光标绝对坐标，按下/移动/抬起三段）',
      /ipcMain\.handle\('voice:dragStart'/.test(read('src/main/main.js')) &&
      /voiceDragStart: \(cx, cy\) => invoke\('voice:dragStart', cx, cy\)/.test(read('src/main/preload.js')) &&
      /function beginVoiceDrag\(cursorX, cursorY\)/.test(read('src/main/voice-window.js')) &&
      /function moveVoiceDrag\(cursorX, cursorY\)/.test(read('src/main/voice-window.js')) &&
      /orb\.addEventListener\('pointerdown'/.test(widget71) &&
      /api\.voiceDragMove\(p\.x, p\.y\)/.test(widget71) &&
      /requestAnimationFrame\(flushDrag\)/.test(widget71) &&
      /api\.voiceDragEnd\(\)/.test(widget71) &&
      /suppressClick = true/.test(widget71))
    ok('v2.8.80：语音点歌走主进程拼音打分（同音错字也能中），文件名先清洗',
      /function findSong\(tracks, query, limit = 3\)/.test(read('src/main/library.js')) &&
      /ipcMain\.handle\('lib:find'/.test(read('src/main/main.js')) &&
      /findSong: \(q\) => invoke\('lib:find', q\)/.test(read('src/main/preload.js')) &&
      /playSong: async \(q\) =>/.test(read('src/renderer/js/app.js')) &&
      /function cleanFileBase\(name\)/.test(read('src/main/library.js')))
    const songRun = spawnSync(process.execPath, ['test/song-find.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('点歌匹配单测 song-find（25 项：同音 / 拼音 / 首字母 / 文件名清洗）',
      songRun.status === 0, (songRun.stdout || '').trim().split('\n').slice(-1)[0])
    ok('v2.8.80：图标换成 7k7k 精灵物语那张（各尺寸都从 ICO 抽出）',
      fs.existsSync(path.join(ROOT, 'src/assets/icon.png')) &&
      fs.statSync(path.join(ROOT, 'src/assets/icon-256.png')).size === 140933 &&
      fs.statSync(path.join(ROOT, 'src/assets/icon-48.png')).size === 6269 &&
      fs.statSync(path.join(ROOT, 'src/assets/icon-16.png')).size === 1160)
    ok('v2.8.79/2.8.101：AGC 上限 12 + 峰值守卫 / 闸门信噪比守卫 / 指令窗门限只看噪声底',
      /const AGC_MAX = 12/.test(engine71) &&
      /const AGC_PEAK_CEIL = 0\.95/.test(engine71) &&
      /g = Math\.min\(g, AGC_PEAK_CEIL \/ peak\)/.test(engine71) &&
      /if \(peak < Math\.max\(0\.06, floor \* 4\)\)/.test(engine71) &&
      // v2.8.101：指令窗「还在说话」判据统一走 thresholdForCommand（噪声底 × floorFactor + 本窗最大 RMS 45%）
      /rms >= this\.vad\.thresholdForCommand\(\)/.test(engine71) &&
      /thresholdForCommand\(\) \{[\s\S]{0,400}?this\.rmsPeak \* 0\.45/.test(read('src/main/voice-vad.js')))
    const lowSnr = spawnSync(process.execPath, ['test/voice-lowsnr.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('低信噪比回归 voice-lowsnr（v2.8.99 两音节 fixture：×0.08 + 白噪 0.002 也要唤醒）',
      lowSnr.status === 0, (lowSnr.stdout || '').trim().split('\n').slice(-1)[0])
    const latRun = spawnSync(process.execPath, ['test/voice-latency.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('延迟回归 voice-latency（说完 650ms 内执行，两条路径都要）',
      latRun.status === 0, (latRun.stdout || '').trim().split('\n').slice(-1)[0])
    const bareRun = spawnSync(process.execPath, ['test/voice-wake-bare.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('单字「猪」不唤醒回归 voice-wake-bare（5 种前置静音全部不许唤醒 + 猪猪/小猪必须唤醒）',
      bareRun.status === 0, (bareRun.stdout || '').trim().split('\n').slice(-1)[0])
    const gateRun = spawnSync(process.execPath, ['test/voice-gate.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('噪声闸门运行时单测 voice-gate（6 项：噪声压到 15% / 人声原样 / 太轻不闸）',
      gateRun.status === 0, (gateRun.stdout || '').trim().split('\n').slice(-1)[0])
    const gainRun = spawnSync(process.execPath, ['test/voice-gain.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('软件增益运行时单测 voice-gain（7 项：×0.05 也要能唤醒 / 不破音 / 上限 ×6）',
      gainRun.status === 0, (gainRun.stdout || '').trim().split('\n').slice(-1)[0])
    const fanRun = spawnSync(process.execPath, ['test/voice-fan-noise.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('误唤醒压测 voice-fan-noise（45 项：底噪门限封顶 / 文本层唤醒形态 / 周族需配指令）',
      fanRun.status === 0, (fanRun.stdout || '').trim().split('\n').slice(-1)[0])
    ok('v2.8.73：唤醒同音（朱/珠/诸/竹）与五个高频动作的近似匹配',
      /const WAKE_WORDS = \[/.test(read('src/main/voice-intent.js')) &&
      /'诸', '竹'/.test(read('src/main/voice-intent.js')) &&
      /function matchAction\(body\)/.test(read('src/main/voice-intent.js')) &&
      /function levenshtein\(a, b\)/.test(read('src/main/voice-intent.js')))
    ok('v2.8.72：语音面板显示版本号（换装后没重启一眼可见）',
      /id="voiceVer"/.test(read('src/renderer/index.html')) &&
      /id="voiceVer"/.test(read('src/renderer/voice-widget.html')) &&
      /function showVersion\(\)/.test(widget71) &&
      /showVersion\(\)/.test(widget71))
    const wakeRun = spawnSync(process.execPath, ['test/voice-wake-repeat.mjs'], { cwd: ROOT, encoding: 'utf8' })
    ok('唤醒可重复性运行时单测 voice-wake-repeat（7 项：连喂三遍 + 收工紧接再喊都要唤醒）',
      wakeRun.status === 0, (wakeRun.stdout || '').trim().split('\n').slice(-1)[0])
    ok('v2.8.101：唤醒判定改到文本层，单字绝不唤醒（小猪/猪猪 两个音节才开窗）',
      // 旧 KWS 词表与 boost 参数全删；现在靠识别出的文字配字表判形态，
      // 单字「猪」不可能命中两音节正则（用户口径：至少 小猪 / 猪猪 才呼出）。
      /const WAKE_XIAO = '小晓筱'/.test(engine71) &&
      /const WAKE_ZHU = '猪朱诸珠竹茱'/.test(engine71) &&
      /const WAKE_ZHOU = '周洲舟'/.test(engine71) &&
      engine71.includes("const WAKE_ZHU_RE = new RegExp('[' + WAKE_XIAO + '][' + WAKE_ZHU + ']") &&
      engine71.includes("WAKE_ZHOU_RE = new RegExp('^(?:那个|嗯|啊|哎|来|我)?") &&
      /function wakeShapeIn\(text\)/.test(engine71) &&
      /module\.exports = \{ VoiceEngine, assetsDir, SAMPLE_RATE, wakeShapeIn \}/.test(engine71) &&
      !/keywordsScore|keywordsThreshold|maxActivePaths/.test(engine71))
    ok('v2.8.71/2.8.75：麦克风关降噪与浏览器增益，软件增益由主进程做',
      /noiseSuppression: false/.test(widget71) &&
      /autoGainControl: false/.test(widget71) &&
      /echoCancellation: true/.test(widget71) &&
      /applyGain\(samples\)/.test(engine71))
  }

  console.log('\n' + (fail ? `${fail} 项失败 / ${pass} 项通过` : `全部通过（${pass} 项）`))
  process.exit(fail ? 1 : 0)
}

main()
