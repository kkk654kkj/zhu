#!/usr/bin/env node
'use strict'
/**
 * 整句识别兜底单测 · v2.8.73
 *
 * 单字「猪」在 3.3M KWS 模型上本来就难命中（60~120ms 音频，跟 竹/主/住/逐 高度混淆）。
 * 兜底思路：空闲时用 VAD 切句 → Paraformer 整句识别 → 句子里喊了它（猪/朱/珠/诸）才算数。
 *
 * 本测试把 KWS 打哑（getResult 恒空），模拟「喊了猪 KWS 没反应」，验证：
 *   ① 整句识别能把「猪切割」捞回来 → 唤醒 + next；
 *   ② 没喊它的句子一律静默丢弃（不唤醒、不执行）；
 *   ③ 只喊一声「猪」时开窗等指令，不执行任何动作。
 *
 * 不启窗口、不碰麦克风、不出声。用法：node test/voice-fallback.mjs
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

const engine = new VoiceEngine({
  app: { isPackaged: false, getAppPath: () => ROOT },
  emit: (ch, p) => {
    if (ch === 'voice:wake') events.push({ ev: 'wake', kw: p && p.keyword, src: p && p.source })
    if (ch === 'voice:recognized') events.push({ ev: 'rec', text: p && p.text, action: p && p.intent && p.intent.action, src: p && p.source })
  },
  getSettings: () => ({}),
  log: () => {}
})
let events = []

engine.enabled = true
const ready = await engine.ensureReady()
if (!ready) { console.error('模型加载失败: ' + engine.error); process.exit(1) }

// 把 KWS 打哑：模拟「喊了猪但 KWS 没反应」
engine.kws.getResult = () => ({})
engine.kws.isReady = () => false

// 兜底的间隔是按墙钟算的（真实场景音频与墙钟同步），所以这里按 ~1.6 倍速喂，
// 否则「一秒内喂完 12 秒音频」会让间隔闸门误判
async function feedFrom(startSec, arr) {
  const start = Math.floor(startSec * 16000)
  for (let i = start; i < arr.length; i += 1024) {
    engine.feed(arr.subarray(i, Math.min(i + 1024, arr.length)), 16000)
    await sleep(40)
  }
  await sleep(900)   // 等兜底的 VAD 收句 + ASR 跑完
}

// ① KWS 哑了，兜底要把「猪切割」捞回来
await sleep(1500)
events = []
await feedFrom(0, wav)
const w1 = events.filter((e) => e.ev === 'wake')
const r1 = events.filter((e) => e.ev === 'rec')
ok('KWS 哑火时，整句识别兜底能唤醒（来源 asr）', w1.length === 1 && w1[0].src === 'asr',
  JSON.stringify(w1))
ok('兜底识别出「猪切割」并执行下一首', r1.length === 1 && r1[0].action === 'next',
  r1.length ? JSON.stringify(r1[0].text) + '→' + r1[0].action : '（无识别）')

// ② 没喊它的人声不能触发（拿一段不含「猪」的纯噪声模拟）
await sleep(1800)
events = []
const noise = new Float32Array(16000 * 2)
let seed = 987654321
for (let i = 0; i < noise.length; i++) {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  noise[i] = 0.12 * ((seed / 0x7fffffff) * 2 - 1)
}
await feedFrom(0, noise)
ok('没喊它的声音不触发唤醒、也不执行动作',
  events.filter((e) => e.ev === 'wake').length === 0 && events.filter((e) => e.ev === 'rec').length === 0,
  JSON.stringify(events))

// ③ 只喊一声「猪」：开窗等指令（不执行）
// 上一段噪声会让兜底降温（间隔翻倍），这里等够再喂
await sleep(3000)
events = []
const onlyWake = wav.subarray(Math.floor(8.1 * 16000), Math.floor(8.75 * 16000))
// 真实麦克风是连续的：说完后面还要有静音，VAD 才会收句
const pad = new Float32Array(16000) // 1 秒静音
const clipWithTail = new Float32Array(onlyWake.length + pad.length)
clipWithTail.set(onlyWake, 0)
clipWithTail.set(pad, onlyWake.length)
await feedFrom(0, clipWithTail)
const w3 = events.filter((e) => e.ev === 'wake')
ok('只喊一声「猪」也能唤醒（KWS 哑火时靠兜底）', w3.length === 1, JSON.stringify(w3))
ok('只喊唤醒词不执行任何动作', events.filter((e) => e.ev === 'rec').length === 0,
  JSON.stringify(events))
ok('喊完没指令 → 开指令窗等下一句', engine.mode === 'wake', 'mode=' + engine.mode)

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
