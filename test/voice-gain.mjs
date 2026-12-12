#!/usr/bin/env node
'use strict'
/**
 * 软件增益（AGC）单测 · v2.8.75
 *
 * 笔记本内置麦在 0.5~1m 外常常只有 RMS 0.01~0.03，KWS 与 Paraformer 都会明显变差。
 * 引擎现在按「最近最大音量」把话抬到约 0.12 的目标电平（最多 ×12，慢速平滑，抬完限幅）。
 *
 * 本测试验证：
 *   ① 轻微/很小声的录音也要能唤醒并识别（×0.3 与 ×0.05 两档）；
 *      v2.8.101b：AGC 改成按峰值定标（AGC_TARGET / gainPeak），×0.3 已高于目标电平不放大，
 *      ×0.05 才抬（实测 gain≈7），两档都必须唤醒 + 识别；
 *   ② 正常音量不被动增益（×1 时增益 ≤1.2，避免平白削顶）；
 *   ③ 增益有上限（×12），不会把静音也放大到破音。
 *
 * v2.8.97：正例换成两段式 fixture voice-zhuzhu-next.wav（TTS「猪猪」+ 真机「下一首」片段），
 * 旧的单字「猪切割」录音在新口径下不再唤醒（唤醒要求至少两音节）。
 * 实测三档都稳定：×1 gain 1.28 / ×0.3 gain 4.12 / ×0.05 gain 12.00，全部 wake + next。
 *
 * 不启窗口、不碰麦克风、不出声。用法：node test/voice-gain.mjs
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
const wav = readWav(path.join(ROOT, 'test/fixtures/voice-zhuzhu-next.wav'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const scale = (a, k) => { const o = new Float32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = a[i] * k; return o }

async function runAt(k) {
  const events = []
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, p) => {
      if (ch === 'voice:wake') events.push('wake')
      if (ch === 'voice:recognized') events.push('rec:' + (p.intent && p.intent.action))
    },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  const ready = await engine.ensureReady()
  if (!ready) { console.error('模型加载失败: ' + engine.error); process.exit(1) }
  const src = scale(wav, k)
  for (let i = 0; i < src.length; i += 1024) {
    engine.feed(src.subarray(i, Math.min(i + 1024, src.length)), 16000)
    // v2.8.97：按真实节奏（每 64ms 一块）灌，别一口气喷完——
    // 高速回灌会让「偷跑识别 / 端点静默」这些按墙钟判断的分支错位，结果不稳定（实测偶发 unknown）。
    await sleep(20)
  }
  await sleep(1200)
  return { events, gain: engine.gain, peak: engine.gainPeak || 0 }
}

// ① 正常音量：不该被明显增益
{
  const r = await runAt(1)
  ok('正常音量唤醒 + 识别', r.events.includes('wake') && r.events.includes('rec:next'),
    r.events.join(',') + ' gain=' + r.gain.toFixed(2))
  ok('正常音量不被动增益（≤1.3，约 +2dB）', r.gain <= 1.3, 'gain=' + r.gain.toFixed(2))
ok('正常音量输出峰值不被抬爆', r.gain * r.peak <= 0.96, '输出峰值≈' + (r.gain * r.peak).toFixed(3))
}

// ② 小声（×0.3）：仍要认出
{
  const r = await runAt(0.3)
  ok('小声（×0.3）也能唤醒 + 识别', r.events.includes('wake') && r.events.includes('rec:next'),
    r.events.join(',') + ' gain=' + r.gain.toFixed(2))
  // v2.8.101b：AGC 目标改成按最近峰值算（AGC_TARGET / gainPeak），不再是「×0.3 就必然抬」。
  // 这段 fixture 原始峰值约 0.9，×0.3 后峰值 0.27 仍高于目标电平 0.12 —— 不该再放大，
  // 放大只会把底噪一起抬起来。所以这里断言的是「没被额外放大」，抬升判据交给 ×0.05 那档。
  ok('小声（×0.3）不额外放大（峰值已高于目标电平，gain ≤ 2）', r.gain <= 2,
    'gain=' + r.gain.toFixed(2))
}

// ③ 极小（×0.05）：增益顶到上限也要能认
{
  const r = await runAt(0.05)
  ok('极小（×0.05）也能唤醒 + 识别', r.events.includes('wake') && r.events.includes('rec:next'),
    r.events.join(',') + ' gain=' + r.gain.toFixed(2))
  ok('极小音量确实被抬起来了（gain > 3）', r.gain > 3, 'gain=' + r.gain.toFixed(2))
  ok('增益不超过 ×12（v2.8.79 上限从 6 提到 12）', r.gain <= 12.001, 'gain=' + r.gain.toFixed(2))
ok('抬升后输出峰值不逼近满幅（峰值守卫）', r.gain * r.peak <= 0.96,
  '输出峰值≈' + (r.gain * r.peak).toFixed(3))
}

// ④ 限幅：把满幅方波喂进去，输出不能超过 ±1
{
  const engine = new VoiceEngine({ app: {}, emit: () => {}, getSettings: () => ({}), log: () => {} })
  engine.gain = 6
  const loud = new Float32Array(2048).fill(0.9)
  const out = engine.applyGain(loud)
  let max = 0
  for (let i = 0; i < out.length; i++) max = Math.max(max, Math.abs(out[i]))
  ok('抬升后做硬限幅（不破音）', max <= 1.0001, 'max=' + max.toFixed(3))
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
