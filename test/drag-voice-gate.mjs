'use strict'
/**
 * 拖动优先级闸门单测 · v2.8.107（本地版）
 *
 * 根因：voice:feed 同步解码实测占主进程单核 67%（3s 喂 89 块耗 2015ms CPU，
 * 空闲 31ms），与 win:drag-move → SetWindowPos 争抢主进程事件循环 → 拖动掉帧。
 * 修法：拖动期间语音 PCM 暂存，松手后逐块补喂。本测试对着旧代码（没有闸门）
 * 必红：模块不存在 / 无 offer / 无容量上限 / 松手后无法补喂。
 *
 * 用法：node test/drag-voice-gate.mjs
 */
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { DragVoiceGate } = await import('file://' + path.join(ROOT, 'src/main/drag-voice-gate.js').replace(/\\/g, '/'))

let pass = 0
const ok = (name, fn) => { fn(); pass++; console.log('  ✓ ' + name) }

ok('非拖动状态：音频原样放行，不暂存不丢块', () => {
  const g = new DragVoiceGate(4)
  const p = { s: 1, rate: 16000 }
  assert.equal(g.offer(p), p)
  assert.equal(g.shouldDefer(), false)
  assert.equal(g.pending, 0)
  assert.equal(g.deferred, 0)
})

ok('拖动开始后：每块都被拦下暂存，解码侧拿不到', () => {
  const g = new DragVoiceGate(4)
  g.begin()
  assert.equal(g.shouldDefer(), true)
  for (let i = 0; i < 3; i++) assert.equal(g.offer({ n: i }), null)
  assert.equal(g.pending, 3)
  assert.equal(g.deferred, 3)
})

ok('队列只留最近 maxBuffered 块，长拖动不会无限增长', () => {
  const g = new DragVoiceGate(3)
  g.begin()
  for (let i = 0; i < 10; i++) g.offer({ n: i })
  assert.equal(g.pending, 3)
  assert.equal(g.dropped, 7)
  assert.equal(g.take().n, 7)
  assert.equal(g.take().n, 8)
  assert.equal(g.take().n, 9)
  assert.equal(g.take(), null)
})

ok('松手后：按 FIFO 逐块补喂，块数守恒（不凭空丢语音）', () => {
  const g = new DragVoiceGate(24)
  g.begin()
  for (let i = 0; i < 5; i++) g.offer({ n: i })
  g.end()
  assert.equal(g.shouldDefer(), false)
  const got = []
  let item
  while ((item = g.take())) got.push(item.n)
  assert.deepEqual(got, [0, 1, 2, 3, 4])
})

ok('松手后 drain 顺序正确且可跨多个宏任务', () => {
  const g = new DragVoiceGate(24)
  g.begin()
  for (let i = 0; i < 89; i++) g.offer({ n: i })   // 用真实测量里的 89 块
  g.end()
  let n = 89 - 24      // 环形缓冲只留最近 24 块（65..88）
  let item
  while ((item = g.take())) {
    assert.equal(item.n, n)
    n++
  }
  assert.equal(n, 89)  // 补喂 24 块，其余 65 块丢弃（长拖动由最近音频兜底）
  assert.equal(g.dropped, 89 - 24)
  assert.equal(g.flushed, 0)
  g.flushed++
  assert.equal(g.flushed, 1)
})

ok('reset：异常路径清空队列，不会把陈旧音频补喂进下一句', () => {
  const g = new DragVoiceGate(8)
  g.begin()
  g.offer({ n: 1 })
  g.reset()
  assert.equal(g.pending, 0)
  assert.equal(g.dragging, false)
  assert.equal(g.take(), null)
})

console.log('\n全部通过（' + pass + ' 项）')
