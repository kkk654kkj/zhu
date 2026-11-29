#!/usr/bin/env node
'use strict'
/**
 * 低信噪比回归 · v2.8.79
 *
 * 依据：2026-11-29 19:53 真机日志（`data/lx-player.log`）实测——
 *   gain 有 86% 的采样顶在 6.00（当时上限），把增益除回去推算：
 *   原始输入峰值只有 **0.018 左右**，底噪约 0.0064，信噪比 ~9dB；
 *   同一段日志里 `gate keep=18%~33%`，也就是噪声闸门把人声砍掉了七到八成，
 *   识别结果自然是「唱一首 / thank you / 八七八糟…」。
 *
 * 修法：① AGC 上限 6→12，并用「最近峰值」守住输出不逼近满幅；
 *      ② 闸门加信噪比守卫：峰值不够高时直接不闸；
 *      ③ 兜底 VAD 阈值 1.6×底噪 → 1.25×底噪。
 *
 * 本测试按日志数字还原环境（录音缩到峰值 0.018 + 白噪 0.006），要求每遍都能唤醒并执行 next。
 * 用法：node test/voice-lowsnr.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { VoiceEngine } = require(path.join(ROOT, 'src/main/voice-engine.js'))

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

function readWav(p) {
  const b = fs.readFileSync(p)
  let o = 12, data = null
  while (o < b.length - 8) {
    const id = b.toString('ascii', o, o + 4)
    const sz = b.readUInt32LE(o + 4)
    if (id === 'data') data = b.subarray(o + 8, o + 8 + sz)
    o += 8 + sz + (sz % 2)
  }
  const n = Math.floor(data.length / 2)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = data.readInt16LE(i * 2) / 32768
  return out
}
const wav = readWav(path.join(ROOT, 'test/fixtures/voice-zhu-cut.wav'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 日志反推：原始峰值 0.018（录音峰值约 0.43）→ 缩放 0.042；底噪 0.006
const K = 0.042
function degrade(a, seed) {
  const o = new Float32Array(a.length)
  let s = seed
  for (let i = 0; i < a.length; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    o[i] = a[i] * K + 0.006 * ((s / 0x7fffffff) * 2 - 1)
  }
  return o
}

let good = 0
for (let p = 1; p <= 2; p++) {
  const audio = degrade(wav, 2026 + p)
  let woke = 0
  const acts = []
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, pl) => {
      if (ch === 'voice:wake') woke++
      if (ch === 'voice:recognized' && pl && pl.intent) acts.push(pl.intent.action)
    },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  await engine.ensureReady()
  for (let i = 0; i < audio.length; i += 1024) {
    engine.feed(audio.subarray(i, Math.min(i + 1024, audio.length)), 16000)
    await sleep(20)
  }
  await sleep(1200)
  const okPass = woke >= 1 && acts.includes('next')
  if (okPass) good++
  console.log('  第 ' + p + ' 遍：唤醒 ' + woke + ' 次，动作 ' + JSON.stringify(acts) + '，gain=' + engine.gain.toFixed(1))
  if (engine.cancelCommand) engine.cancelCommand()
  await sleep(1200)
}
ok('低信噪比（峰值 0.018 + 底噪 0.006）两遍都能唤醒并下一首', good === 2, good + '/2')

ok('AGC 上限已提到 ×12 并带峰值守卫', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  return /const AGC_MAX = 12/.test(src) && /AGC_PEAK_CEIL/.test(src)
})())
ok('闸门带信噪比守卫', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  return /if \(peak < Math\.max\(0\.06, floor \* 4\)\)/.test(src)
})())

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
