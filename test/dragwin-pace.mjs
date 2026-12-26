'use strict'
/**
 * 拖动下发单测 · v2.8.106 / v3.3.85
 *
 * 背景（2560×1440@240Hz + 125% 缩放实测）：v2.8.105 曾把下发限到 8ms（≈120Hz）给主进程减负，
 * 但 240Hz 屏上窗口每两帧才跳一次仍显得掉帧。真因是主进程 setBounds 每帧把窗口尺寸算抖
 * （±2px，360 次移动 226~254 次触发 resize 事件，渲染层反复重排）→ v2.8.106 改成原生
 * SetWindowPos(SWP_NOSIZE) 只改物理坐标，主进程单次 ~1.3ms、零渲染层 resize，于是渲染层
 * 曾按帧合并。现检查正常移动立即发送、突发合并、松手补齐。
 *
 * 假 DOM + 假 rAF 调度器（虚拟时钟），把 dragwin.js 原样放进 vm 跑。
 * 用法：node test/dragwin-pace.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  ' + extra : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  ' + extra : '')) }
}

function makeHarness() {
  const calls = { start: 0, end: 0, moves: [] }
  let now = 0
  let rafId = 1
  const rafQ = new Map()
  const winLs = {}
  const elLs = {}
  const bodyClasses = new Set()
  const titlebar = {
    addEventListener: (t, fn) => (elLs[t] ||= []).push(fn),
    setPointerCapture() {},
    releasePointerCapture() {}
  }
  const document = {
    body: { classList: { add: (c) => bodyClasses.add(c), remove: (c) => bodyClasses.delete(c) } },
    querySelector: (sel) => (sel === '#titlebar' ? titlebar : null)
  }
  const window = {
    api: {
      dragStart: () => { calls.start++ },
      dragMove: (dx, dy) => { calls.moves.push([dx, dy, now]) },
      dragEnd: () => { calls.end++ }
    },
    addEventListener: (t, fn, cap) => (winLs[t] ||= []).push({ fn, cap: !!cap })
  }
  const ctx = vm.createContext({
    console,
    performance: { now: () => now },
    requestAnimationFrame: (fn) => { const id = rafId++; rafQ.set(id, fn); return id },
    cancelAnimationFrame: (id) => { rafQ.delete(id) },
    window,
    document
  })
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/renderer/js/dragwin.js'), 'utf8'), ctx, { filename: 'dragwin.js' })

  const down = (x = 0, y = 0) => {
    const ev = { button: 0, detail: 1, pointerId: 7, screenX: x, screenY: y, target: { closest: () => null }, preventDefault() {} }
    for (const fn of elLs.pointerdown || []) fn(ev)
  }
  const fireWin = (type, ev) => {
    for (const l of winLs[type] || []) l.fn(ev)
  }
  const move = (x, y) => fireWin('pointermove', { screenX: x, screenY: y })
  const up = () => fireWin('pointerup', {})
  // 推进一帧：虚拟时钟设为 t，把此刻排队的 rAF 回调按顺序执行（新排的留到下一帧）
  const frame = (t) => {
    now = t
    const batch = [...rafQ.values()]
    rafQ.clear()
    for (const fn of batch) fn(t)
  }
  return { calls, down, move, up, frame, pending: () => rafQ.size, now: (t) => { now = t }, bodyClasses }
}

/* 1) 240Hz：指针每帧都在动 → 每帧下发一次（不再隔帧） */
{
  const h = makeHarness()
  const FRAME = 1000 / 240
  h.down(0, 0)
  for (let i = 1; i <= 120; i++) {
    h.move(i * 3, i)
    h.frame(i * FRAME)
  }
  const gaps = h.calls.moves.slice(1).map((m, i) => +(m[2] - h.calls.moves[i][2]).toFixed(3))
  ok('240Hz 屏：120 帧发 120 次（每帧一发，≈240Hz 跟手）', h.calls.moves.length === 120, String(h.calls.moves.length))
  ok('每次下发间隔为 1 帧（4.167ms）不跳帧',
    gaps.length === 119 && gaps.every((g) => Math.abs(g - FRAME) < 0.05), JSON.stringify([Math.min(...gaps), Math.max(...gaps)]))
  ok('每次发的是最新 pending 位移',
    h.calls.moves.every((m, i) => m[0] === (i + 1) * 3 && m[1] === i + 1), JSON.stringify(h.calls.moves.slice(0, 3)))
  h.up()
  ok('松手收尾：dragEnd 一次且清掉拖动状态类', h.calls.end === 1 && !h.bodyClasses.has('win-dragging'))
}

/* 2) 60Hz / 120Hz 屏：同样每帧一发 */
for (const [hz, FRAME] of [[60, 1000 / 60], [120, 1000 / 120]]) {
  const h = makeHarness()
  h.down(0, 0)
  for (let i = 1; i <= 30; i++) { h.move(i * 4, i); h.frame(i * FRAME) }
  ok(`${hz}Hz 屏：30 帧照发 30 次`, h.calls.moves.length === 30, String(h.calls.moves.length))
  h.up()
}

/* 3) 同一帧内多次 pointermove：首个立即发送，剩余合并 */
{
  const h = makeHarness()
  const FRAME = 1000 / 240
  h.down(0, 0)
  h.move(2, 1); h.move(5, 2); h.move(9, 4)
  h.frame(FRAME)
  ok('一帧内多次移动：首发和最新位移', h.calls.moves.length === 2 && h.calls.moves[0][0] === 2 && h.calls.moves[1][0] === 9 && h.calls.moves[1][1] === 4, JSON.stringify(h.calls.moves))
  h.up()
}

/* 4) 指针停下 / 回到已发位置：不重复发、不空转 rAF */
{
  const h = makeHarness()
  const FRAME = 1000 / 240
  h.down(0, 0)
  h.move(10, 5); h.frame(1 * FRAME)   // 发一次 (10,5)
  const sent = h.calls.moves.length
  h.frame(2 * FRAME); h.frame(3 * FRAME); h.frame(4 * FRAME) // 无 pointermove
  ok('指针不动：后续帧不再下发、不空转 rAF',
    h.calls.moves.length === sent && h.pending() === 0, JSON.stringify({ sent, now: h.calls.moves.length, pending: h.pending() }))
  // 指针回到已发过的同一位置：flush 识别为无变化直接返回，不再排 rAF
  h.now(20)
  h.move(10, 5)
  h.frame(21)
  ok('位移没变：不重复下发且不再排下一帧',
    h.calls.moves.length === sent && h.pending() === 0, JSON.stringify({ moves: h.calls.moves.length, pending: h.pending() }))
  h.up()
}

/* 5) 排队帧未执行前松手：取消排队的 rAF，松手后零下发 */
{
  const h = makeHarness()
  const FRAME = 1000 / 240
  h.down(0, 0)
  h.move(3, 1)
  ok('渲染帧暂停时立即移动', h.calls.moves.length === 1)
  h.move(6, 3)
  const pend = h.pending()
  h.up()
  h.frame(1 * FRAME); h.frame(2 * FRAME)
  ok('排队帧未执行前松手：取消 rAF，松手后零下发',
    pend === 1 && h.calls.moves.length === 2 && h.calls.moves[1][0] === 6 && h.calls.end === 1 && h.pending() === 0,
    JSON.stringify({ pend, moves: h.calls.moves.length, pending: h.pending() }))
}

/* 6) 新一轮拖动重置去重基线：松手后马上再拖，第一帧同位移也能立即下发 */
{
  const h = makeHarness()
  const FRAME = 1000 / 240
  h.down(0, 0)
  h.move(8, 4); h.frame(1 * FRAME)
  h.up()
  h.down(100, 100)
  h.move(108, 104); h.frame(1.5 * FRAME)
  ok('新拖动重置基线：按下后第一帧立即下发',
    h.calls.moves.length === 2 && h.calls.moves[1][0] === 8 && h.calls.moves[1][1] === 4, JSON.stringify(h.calls.moves))
  h.up()
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
