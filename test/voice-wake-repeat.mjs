#!/usr/bin/env node
'use strict'
/**
 * 唤醒可重复性运行时单测 · v2.8.71（口径迁移 v2.8.97）
 *
 * 用户反馈：「召唤词喊了没反应，要喊两三遍」。
 * 真机录音逐遍回放（用户本人 12.4s 录音「猪切割」）实测：
 *   同一条 KWS 流命中过一次之后，后续整段音频全部漏检（P1 中 → P2/P3 全哑 → P4 偶发恢复）；
 *   kws.reset(stream) 无效（复位 + 垫 1 秒静音照样漏）；
 *   每次命中后 this.kwsStream = this.kws.createStream() 才 4/4 全中。
 *
 * 本文件把「连喂 3 遍，每遍都必须唤醒 + 识别 + 出 next」钉成回归：
 * 旧实现（同流 / 只 reset）第 2 遍就断，会红。
 *
 * v2.8.97 口径迁移：正例从 voice-zhu-cut.wav（单字「猪」）换成 voice-zhuzhu-next.wav
 * （真机噪声底 + TTS「猪猪」+ 真机「下一首」）——新规则两音节才唤醒，单字样本已不唤醒。
 * 灌音节奏也改成每块 sleep(20)（≈半速）：一口气快灌会让「偷跑识别/端点静默」按墙钟错位，
 * 实测快灌第 1 遍会掉成 unknown。
 *
 * 只加载 KWS + Paraformer 模型，不开窗口、不碰麦克风、不出声。
 * 用法：node test/voice-wake-repeat.mjs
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
  else { fail++; console.log('  ✗ ' + name + '  [' + extra + ']') }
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
const LEAD_SEC = 1.0            // fixture 前 1 秒是真机房间噪声底
let audioSec = 0
const events = []

const engine = new VoiceEngine({
  app: { isPackaged: false, getAppPath: () => ROOT },
  emit: (ch, p) => {
    if (ch === 'voice:wake') events.push({ ev: 'wake', at: audioSec, kw: p && p.keyword })
    if (ch === 'voice:recognized') events.push({ ev: 'rec', at: audioSec, text: p && p.text, action: p && p.intent && p.intent.action })
  },
  getSettings: () => ({}),
  log: () => {}
})

engine.enabled = true // 引擎按设置项开门；测试里直接等价于「语音已启用」
const ready = await engine.ensureReady()
if (!ready) { console.error('模型加载失败: ' + engine.error); process.exit(1) }

const PASSES = 3
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function feedFrom(startSec) {
  const start = Math.floor(startSec * 16000)
  for (let i = start; i < wav.length; i += 1024) {
    audioSec = i / 16000
    engine.feed(wav.subarray(i, Math.min(i + 1024, wav.length)), 16000)
    await sleep(20)
  }
  await sleep(600)
}

// 场景一：整段连喂 3 遍（每遍前面约 1 秒环境声 + 句尾 3 秒静音）
for (let p = 1; p <= PASSES; p++) await feedFrom(0)

const wakes = events.filter((e) => e.ev === 'wake')
const recs = events.filter((e) => e.ev === 'rec')
ok('连喂 ' + PASSES + ' 遍，每遍都能唤醒', wakes.length === PASSES,
  wakes.map((e) => (e.kw || '?') + '@' + e.at.toFixed(2) + 's').join(',') || '（无唤醒）')
ok('连喂 ' + PASSES + ' 遍，每遍都识别成下一首 next',
  recs.length === PASSES && recs.every((e) => e.action === 'next'),
  recs.map((e) => JSON.stringify(e.text) + '→' + e.action).join(',') || '（无识别）')

// 说完就能收工：识别点不该拖到「唤醒 + 整窗 6 秒」
const gaps = wakes.map((w, i) => (recs[i] ? recs[i].at - w.at : null)).filter((x) => x != null)
ok('说完即识别（唤醒→识别 < 4s 音频位置，不是等满 6s 整窗；含 0.4s 预卷）',
  gaps.length === PASSES && gaps.every((g) => g > 0 && g < 4),
  gaps.map((g) => g.toFixed(2) + 's').join(','))

// 场景二（用户口径：一次指令完成之后再喊召唤词）：
// 上一句刚收工就立刻再喊 —— 跳过 fixture 的前置噪声，直接续喊两遍
events.length = 0
await feedFrom(0)            // 第 1 句：完整指令
await feedFrom(LEAD_SEC)     // 第 2 句：紧接再喊
await feedFrom(LEAD_SEC)     // 第 3 句：紧接再喊
const w2 = events.filter((e) => e.ev === 'wake')
const r2 = events.filter((e) => e.ev === 'rec')
ok('指令一收工就再喊「小猪/猪猪」也能应（紧接三句，旧实现在第 2 句必哑）',
  w2.length === 3 && r2.length === 3 && r2.every((e) => e.action === 'next'),
  '唤醒 ' + w2.length + ' / 识别 ' + r2.length + (r2.length ? ' → ' + r2.map((e) => e.action).join(',') : ''))

// 实现层：命中与收工都要换新流（定时轮换实测更差，已作废，别再写回来）
const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
ok('唤醒命中后换新 KWS 流', /rotateKws\(\)[\s\S]{0,40}?beginCommand\('wake'\)/.test(src))
ok('指令收工后也换新流', /this\.rotateKws\(\)[\s\S]{0,80}?this\.status\('ready'\)/.test(src))
ok('没有残留的定时轮换（20 秒轮换实测更差）', !/KWS_ROTATE_SAMPLES/.test(src))

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
