#!/usr/bin/env node
'use strict'
/**
 * 指令窗噪声闸门单测 · v2.8.76
 *
 * 用户口径：「召唤了小猪之后，屏蔽除了指令相关的其他词语，杂音选择性屏蔽」。
 * 指令窗里除了人声还会有音乐残留、键盘声、环境底噪。`applyGate()` 会把明显低于人声的
 * 20ms 帧压到 15%，只留说话那几段，ASR 就不容易被杂音带跑。
 *
 * 本测试验证：
 *   ① 纯底噪段被压下去（保留能量 < 30%）；
 *   ② 人声段几乎原样保留（保留能量 ≥ 95%）；
 *   ③ 整段都很小（说话太轻）时不做闸门（宁可吵也别掐死人声）；
 *   ④ 空输入不炸。
 *
 * 不加载模型、不出声。用法：node test/voice-gate.mjs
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

const engine = new VoiceEngine({ app: {}, emit: () => {}, getSettings: () => ({}), log: () => {} })
engine.vad.noiseFloor = 0.012

function rmsOf(a, from = 0, to = a.length) {
  let s = 0
  for (let i = from; i < to; i++) s += a[i] * a[i]
  return Math.sqrt(s / Math.max(1, to - from))
}

// 0.5s 底噪 + 0.5s「人声」（用 220Hz 正弦近似）+ 0.5s 底噪
const SR = 16000
const noiseAmp = 0.012
const voiceAmp = 0.4
const seg = 0.5 * SR
const wav = new Float32Array(seg * 3)
let seed = 20261129
for (let i = 0; i < seg; i++) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  wav[i] = noiseAmp * ((seed / 0x7fffffff) * 2 - 1)
}
for (let i = 0; i < seg; i++) {
  wav[seg + i] = voiceAmp * Math.sin(2 * Math.PI * 220 * i / SR)
}
for (let i = 0; i < seg; i++) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  wav[seg * 2 + i] = noiseAmp * ((seed / 0x7fffffff) * 2 - 1)
}

const out = engine.applyGate(wav)
ok('噪声段被压下去（保留能量 < 30%）', rmsOf(out, 0, seg) < rmsOf(wav, 0, seg) * 0.3,
  (rmsOf(out, 0, seg) / rmsOf(wav, 0, seg)).toFixed(3))
ok('人声段几乎原样保留（≥95%）', rmsOf(out, seg, seg * 2) >= rmsOf(wav, seg, seg * 2) * 0.95,
  (rmsOf(out, seg, seg * 2) / rmsOf(wav, seg, seg * 2)).toFixed(3))
ok('尾部噪声同样被压', rmsOf(out, seg * 2) < rmsOf(wav, seg * 2) * 0.3,
  (rmsOf(out, seg * 2) / rmsOf(wav, seg * 2)).toFixed(3))

// 全段都很小（说话太轻）：不做闸门，原样返回
{
  const quiet = new Float32Array(SR)
  for (let i = 0; i < SR; i++) quiet[i] = 0.004 * Math.sin(2 * Math.PI * 200 * i / SR)
  const o2 = engine.applyGate(quiet)
  ok('整段过小不做闸门（不掐死人声）', o2 === quiet)
}

// v2.8.79：信噪比不够时不闸（真机 gate keep 只有 18~33%，人声被砍掉七成）
{
  const low = new Float32Array(SR)
  engine.vad.noiseFloor = 0.006
  for (let i = 0; i < SR; i++) low[i] = 0.02 * Math.sin(2 * Math.PI * 200 * i / SR)
  ok('信噪比不足时闸门直接跳过（返回原数组）', engine.applyGate(low) === low)
  engine.vad.noiseFloor = 0.012
}

ok('空输入不炸', engine.applyGate(new Float32Array(0)).length === 0)
ok('null 不炸', engine.applyGate(null) === null)

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
