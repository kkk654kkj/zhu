#!/usr/bin/env node
'use strict'
/**
 * 「播放结束后」守卫 · 运行时回归（v2.8.102，本地版）
 *
 * 为什么需要它（事故复盘）：
 *   test/smoke.mjs 里那项「关机请求可下发可取消」直接 powerSet('shutdown')，
 *   而 cancelPowerAction() 只清 15 秒定时器、**从不回写 powerAfterQueue**。
 *   于是每跑一次冒烟，真实 data/settings.json 就被永久钉成 "shutdown"；
 *   用户之后正常双击启动器听歌、队列播完就真关机
 *   （2026-12-12 11:48:41、11-18 13:42:09 两次 1074 都出自测试留下的配置）。
 *
 * 本文件用 vm 装载 main.js 里的**真实函数体**（不是正则近似），打桩后验证：
 *   1) 后台实例（LX_TEST_HIDDEN=1）调用 power:set 不落盘、不改值
 *   2) 正常实例调用 power:set 照常落盘（守卫不能把功能一起杀掉）
 *   3) 后台实例即使配置里残留 shutdown，队列播完也不执行真关机
 *   4) 正常实例残留 shutdown 时照常进入 15 秒反悔窗口（行为不变）
 *
 * 用法：node test/power-guard.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

const mainSrc = fs.readFileSync(path.join(ROOT, 'src/main/main.js'), 'utf8')

/** 切出 `function NAME(...) { ... }`（按首个行首 `}` 收尾） */
function sliceFn(src, name) {
  const head = new RegExp('^function ' + name + '\\s*\\(', 'm')
  const m = head.exec(src)
  if (!m) return null
  const end = src.indexOf('\n}\n', m.index)
  if (end < 0) return null
  return src.slice(m.index, end + 2)
}

/** 从 `ipcMain.handle('power:set'` 起做括号配平，取出整条语句 */
function sliceHandlerCall(src, channel) {
  const at = src.indexOf(`ipcMain.handle('${channel}'`)
  if (at < 0) return null
  let depth = 0
  let started = false
  for (let i = at; i < src.length; i++) {
    const c = src[i]
    if (c === '(' || c === '{' || c === '[') { depth++; started = true }
    else if (c === ')' || c === '}' || c === ']') {
      depth--
      if (started && depth === 0) return src.slice(at, i + 1)
    }
  }
  return null
}

const setSrc = sliceFn(mainSrc, 'setPowerAfterQueue')
const runSrc = sliceFn(mainSrc, 'runPowerAction')
const cancelSrc = sliceFn(mainSrc, 'cancelPowerAction')
const setHandlerSrc = sliceHandlerCall(mainSrc, 'power:set')
const getHandlerSrc = sliceHandlerCall(mainSrc, 'power:get')
const cancelHandlerSrc = sliceHandlerCall(mainSrc, 'power:cancel')

if (!setSrc || !runSrc || !cancelSrc || !setHandlerSrc || !getHandlerSrc || !cancelHandlerSrc) {
  console.log('  ✗ 无法从 main.js 切出播放结束后相关函数/处理器')
  process.exit(1)
}
const VM_SRC = [setSrc, runSrc, cancelSrc, setHandlerSrc, getHandlerSrc, cancelHandlerSrc].join('\n')

/** 造一个干净沙箱：所有外部副作用都换成记录器 */
function makeSandbox({ testHidden, initial = 'off' }) {
  const rec = {
    patches: [],
    logs: [],
    toasts: [],
    execs: [],
    tray: 0,
    timers: []
  }
  const sandbox = {
    // ---- 被测函数依赖的外部符号 ----
    POWER_LABEL: { off: '不处理', shutdown: '关机', hibernate: '休眠', quit: '关闭播放器' },
    powerAfterQueue: initial,
    powerPending: null,
    systemShutdownPending: false,
    systemShutdownTimer: null,
    quitting: false,
    TEST_HIDDEN: () => testHidden,
    logLine: (...a) => rec.logs.push(a.join(' ')),
    store: { patch: (p) => rec.patches.push(p) },
    refreshTrayMenu: () => { rec.tray++ },
    sendToRenderer: (ch, p) => rec.toasts.push({ ch, p }),
    cancelPowerAction: () => true,
    onShutdownDone: () => {},
    execFile: (...a) => { rec.execs.push(a) },
    app: { quit: () => {} },
    // 定时器换成记录器：不改真实时间，也不真关机
    setTimeout: (fn, ms) => { rec.timers.push({ fn, ms }); return rec.timers.length },
    clearTimeout: () => {},
    console,
    // ---- IPC 接收器 ----
    ipcMain: {
      handlers: {},
      handle(ch, fn) { this.handlers[ch] = fn },
      on() {}
    }
  }
  sandbox.globalThis = sandbox
  const ctx = vm.createContext(sandbox)
  vm.runInContext(VM_SRC, ctx, { filename: 'main.js#power' })
  return { sandbox, rec, ctx }
}

console.log('\n1) 正常实例：power:set 照常落盘（守卫不许把功能一起杀掉）')
{
  const { sandbox, rec } = makeSandbox({ testHidden: false })
  const ret = sandbox.ipcMain.handlers['power:set'](null, 'shutdown')
  ok('1.1 返回值是 shutdown', ret === 'shutdown', String(ret))
  ok('1.2 内存值被改为 shutdown', sandbox.powerAfterQueue === 'shutdown', sandbox.powerAfterQueue)
  ok('1.3 落盘一次 settings.powerAfterQueue=shutdown',
    rec.patches.length === 1 && rec.patches[0].settings.powerAfterQueue === 'shutdown',
    JSON.stringify(rec.patches))
  ok('1.4 刷新托盘', rec.tray > 0)
}

console.log('\n2) 后台实例（LX_TEST_HIDDEN=1）：power:set 不落盘、不改值')
{
  const { sandbox, rec } = makeSandbox({ testHidden: true })
  const ret = sandbox.ipcMain.handlers['power:set'](null, 'shutdown')
  ok('2.1 返回值仍是当前值 off（不抛错，调用方能判断链路）', ret === 'off', String(ret))
  ok('2.2 内存值保持 off', sandbox.powerAfterQueue === 'off', sandbox.powerAfterQueue)
  ok('2.3 一次都没落盘', rec.patches.length === 0, JSON.stringify(rec.patches))
  ok('2.4 留了拒绝日志', rec.logs.some((l) => l.includes('后台实例拒绝改动')), rec.logs.join(' | '))
}

console.log('\n3) 后台实例：配置残留 shutdown 时队列播完也不真关机')
{
  const { sandbox, rec } = makeSandbox({ testHidden: true, initial: 'shutdown' })
  sandbox.runPowerAction()
  ok('3.1 没有安排 15 秒定时器', rec.timers.length === 0 && sandbox.powerPending === null)
  ok('3.2 没有调用 shutdown.exe', rec.execs.length === 0, JSON.stringify(rec.execs))
  ok('3.3 没有给界面推倒计时 toast', rec.toasts.length === 0, JSON.stringify(rec.toasts))
  ok('3.4 残留值被就地清成 off 并落盘',
    sandbox.powerAfterQueue === 'off' &&
    rec.patches.length === 1 && rec.patches[0].settings.powerAfterQueue === 'off',
    JSON.stringify(rec.patches))
  ok('3.5 留了忽略日志', rec.logs.some((l) => l.includes('后台实例忽略队列结束动作')), rec.logs.join(' | '))
}

console.log('\n4) 正常实例：残留 shutdown 时照常进入 15 秒反悔窗口（行为不变）')
{
  const { sandbox, rec } = makeSandbox({ testHidden: false, initial: 'shutdown' })
  sandbox.runPowerAction()
  ok('4.1 马上清成 off 并落盘', sandbox.powerAfterQueue === 'off' &&
    rec.patches.length === 1 && rec.patches[0].settings.powerAfterQueue === 'off')
  ok('4.2 推了 kind=shutdown / delay=15 的 toast',
    rec.toasts.length === 1 && rec.toasts[0].p.kind === 'shutdown' && rec.toasts[0].p.delay === 15,
    JSON.stringify(rec.toasts))
  ok('4.3 安排了 15000ms 定时器', rec.timers.length === 1 && rec.timers[0].ms === 15000,
    JSON.stringify(rec.timers.map((t) => t.ms)))
  ok('4.4 此刻还没执行 shutdown.exe（反悔窗口内）', rec.execs.length === 0)

  // 让定时器真的走一遍：这时才该调 shutdown /s /t 30
  rec.timers[0].fn()
  ok('4.5 定时器到点后调用 shutdown /s /t 30',
    rec.execs.length === 1 && rec.execs[0][0] === 'shutdown' &&
    JSON.stringify(rec.execs[0][1]) === JSON.stringify(['/s', '/t', '30']),
    JSON.stringify(rec.execs[0] && rec.execs[0].slice(0, 2)))
  ok('4.6 进入 30 秒系统关机窗口（systemShutdownPending）', sandbox.systemShutdownPending === true)
}

console.log('\n5) 正常实例：off 时什么都不做')
{
  const { sandbox, rec } = makeSandbox({ testHidden: false, initial: 'off' })
  sandbox.runPowerAction()
  ok('5.1 off 不推 toast / 不设定时器 / 不落盘',
    rec.toasts.length === 0 && rec.timers.length === 0 && rec.patches.length === 0)
}

console.log('\n6) 复现冒烟那一项的完整流程：跑完设置必须跟跑之前一致')
{
  // 这正是 test/smoke.mjs 现在断言的东西：
  //   before = powerGet() → powerSet('shutdown') → powerCancel() → powerSet(before) → after = powerGet()
  // 以前少了最后两步，配置就被永久留下 shutdown。
  const { sandbox, rec } = makeSandbox({ testHidden: false, initial: 'off' })
  const before = sandbox.ipcMain.handlers['power:get']()
  sandbox.ipcMain.handlers['power:set'](null, 'shutdown')
  sandbox.ipcMain.handlers['power:cancel']()
  sandbox.ipcMain.handlers['power:set'](null, before)
  const after = sandbox.ipcMain.handlers['power:get']()
  ok('6.1 前后一致（off → off）', before === 'off' && after === before && after === 'off',
    before + ' → ' + after)
  ok('6.2 落盘序列最后一条是 off，不是 shutdown',
    rec.patches.length > 0 &&
    rec.patches[rec.patches.length - 1].settings.powerAfterQueue === 'off',
    JSON.stringify(rec.patches.map((p) => p.settings.powerAfterQueue)))
}


console.log('\n' + (fail ? fail + ' 项失败 / ' + pass + ' 项通过' : '全部通过（' + pass + ' 项）'))
process.exit(fail ? 1 : 0)
