#!/usr/bin/env node
'use strict'
/**
 * 「上一首」口径运行时单测 · v2.8.71
 *
 * 用户反馈：说完「下一首」再说「上一首」，播放器只是在重放当前这首，要来回两三次才退回去。
 * 根因链：
 *   ① 语音指令窗旧版只能等满 6~8 秒才识别，执行时新曲早就播过 3 秒；
 *   ② player.prev() 有「超过 3 秒回本曲开头」的老规则（鼠标/键盘的常规习惯）；
 *   ③ 两者叠加 ⇒ 每一句「上一首」都被 ② 截成 seek(0)，永远退不回去。
 * 修法：prev(force)，语音侧一律 force=true；鼠标/键盘保持原样。
 *
 * 这里用 vm 载入真实 player.js（不启 Electron、不出声），只测 prev() 的决策分支。
 * 用法：node test/prev-force.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

const src = fs.readFileSync(path.join(ROOT, 'src/renderer/js/player.js'), 'utf8')
// player.js 的 Emitter 来自 util.js，装载时先带上它（只取 class Emitter 定义）
const utilSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/js/util.js'), 'utf8')
const emitterSrc = (() => {
  const at = utilSrc.indexOf('class Emitter')
  if (at < 0) throw new Error('util.js 里找不到 class Emitter')
  const end = utilSrc.indexOf('\n}', at)
  return utilSrc.slice(at, end + 2)
})()

function makePlayer() {
  const audio = {
    currentTime: 0, duration: 100, src: '', muted: false, volume: 1, paused: true,
    ended: false, loop: false, playbackRate: 1,
    load() {}, play() { return Promise.resolve() }, pause() {},
    removeAttribute() {}, addEventListener() {}, removeEventListener() {}
  }
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, Date, Math, Number, String, JSON, Map, Set, Error, Float32Array,
    document: { createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }) },
    window: {}, performance
  }
  vm.runInNewContext(emitterSrc + '\n' + src + '\nglobalThis.__Player = Player', sandbox, { filename: 'player.js' })
  const P = sandbox.__Player
  const p = new P(audio, {})
  p.tracks = [
    { id: 1, title: 'A', audio: 'a.flac' },
    { id: 2, title: 'B', audio: 'b.flac' },
    { id: 3, title: 'C', audio: 'c.flac' }
  ]
  p.index = 1
  p.mode = 'list'
  const rec = { seeks: 0, loads: 0 }
  p.seek = () => { rec.seeks++ }
  p._loadCurrent = () => { rec.loads++ }
  return { p, audio, rec }
}

/* ① 鼠标/键盘口径不变：播过 3 秒仍然是「回本曲开头」 */
{
  const { p, audio, rec } = makePlayer()
  audio.currentTime = 20
  p.prev()
  ok('无参 prev() 播过 3 秒 → 回本曲开头（不换曲）',
    rec.seeks === 1 && rec.loads === 0 && p.index === 1, JSON.stringify(rec) + ' index=' + p.index)
}

/* ② 语音口径：force=true 一定退到上一首，哪怕这首已经播了 20 秒 */
{
  const { p, audio, rec } = makePlayer()
  audio.currentTime = 20
  p.prev(true)
  ok('prev(true) 播过 3 秒也切上一首',
    rec.loads === 1 && rec.seeks === 0 && p.index === 0, JSON.stringify(rec) + ' index=' + p.index)
}

/* ③ 刚刚切歌（currentTime≈0）时两种口径结果一致，都不该动手重启 */
{
  const { p, audio, rec } = makePlayer()
  audio.currentTime = 0.2
  p.prev()
  ok('开场 0.2 秒内无参 prev() 也是切上一首',
    rec.loads === 1 && rec.seeks === 0 && p.index === 0)
}

/* ④ 已是第一首时 force 回绕到最后一首（列表循环） */
{
  const { p, audio, rec } = makePlayer()
  p.index = 0
  audio.currentTime = 30
  p.prev(true)
  ok('第一首 prev(true) 回绕到最后一首', rec.loads === 1 && p.index === 2, 'index=' + p.index)
}

/* ⑤ 空队列不做事 */
{
  const { p, audio, rec } = makePlayer()
  p.tracks = []
  audio.currentTime = 30
  p.prev(true)
  ok('空队列 prev(true) 不动作', rec.loads === 0 && rec.seeks === 0)
}

/* ⑥ 接线：语音侧必须 force，按钮/键盘保持无参 */
{
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/js/app.js'), 'utf8')
  ok('LxVoiceController.prev 传 force=true', /prev: \(\) => player\.prev\(true\)/.test(appSrc))
  const btnCalls = (appSrc.match(/player\.prev\(\)/g) || []).length
  ok('按钮 / 全屏页的 prev 调用保持无参', btnCalls >= 2, 'count=' + btnCalls)
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
