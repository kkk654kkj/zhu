#!/usr/bin/env node
'use strict'
/**
 * 单字「猪」唤醒回归 · v2.8.77
 *
 * 用户反馈：「单喊一个猪或者猪猪猪还是不灵敏」。
 * 实测（同一段录音只改前置静音长度）单条 KWS 流只有 6/10 能中 —— 单字唤醒吃的是分帧对齐的运气。
 * 修法两条：
 *   ① 第二条 KWS 流的时间轴后移 300 样本（`KWS_STAGGER_SAMPLES`），两条各抽一次签；
 *   ② 兜底最短语音降到 180ms，一声「猪」也能进整句识别。
 * 合计实测 10/10（其中 3 例是兜底捞回来的）。
 *
 * 本测试按近实时节奏喂 5 种前置静音，要求至少 4/5 唤醒。
 * 不启窗口、不碰麦克风、不出声。用法：node test/voice-wake-bare.mjs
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
// 8.05~8.62 就是那个单独的「猪」
const zhu = wav.subarray(Math.floor(8.05 * 16000), Math.floor(8.62 * 16000))
const sil = (sec) => new Float32Array(Math.floor(16000 * sec))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function cat(...arrs) {
  let n = 0
  for (const a of arrs) n += a.length
  const o = new Float32Array(n)
  let at = 0
  for (const a of arrs) { o.set(a, at); at += a.length }
  return o
}

const leads = [0.2, 0.5, 1.0, 1.5, 2.0]
let hits = 0
const trace = []
for (const lead of leads) {
  const audio = cat(sil(lead), zhu, sil(1.5))
  let hit = false, src = ''
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, p) => { if (ch === 'voice:wake') { hit = true; src = p.source || 'kws' } },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  await engine.ensureReady()
  for (let i = 0; i < audio.length; i += 1024) {
    engine.feed(audio.subarray(i, Math.min(i + 1024, audio.length)), 16000)
    await sleep(35)
  }
  await sleep(700)
  if (hit) hits++
  trace.push(lead + 's:' + (hit ? '✓' + src : '✗'))
  console.log('  前置静音 ' + lead + 's → ' + (hit ? '唤醒(' + src + ')' : '漏'))
}

ok('单喊一个「猪」，5 种前置静音下至少 4/5 唤醒', hits >= 4, trace.join(' '))
ok('多流错位已接线（KWS_STAGGERS + kwsStreams）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  return /KWS_STAGGERS\s*=\s*\[/.test(src) && /this\.kwsStreams = streams/.test(src)
})())
ok('兜底最短语音 ≤200ms（一声「猪」也能进整句识别）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  const m = src.match(/const FB_MIN_SPEECH_MS = (\d+)/)
  return !!m && Number(m[1]) <= 200
})())

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）  ${hits}/${leads.length} 唤醒`)
process.exit(fail ? 1 : 0)
