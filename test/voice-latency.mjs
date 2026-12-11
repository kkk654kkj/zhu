#!/usr/bin/env node
'use strict'
/**
 * 「说完 → 执行」延迟回归 · v2.8.78
 *
 * 延迟来源拆开看（按 1:1 实时喂音频实测）：
 *   ASR 本身：1.2~2.4s 音频只要 16~26ms（不是瓶颈）
 *   端点静默：旧 700ms → 现 450ms
 *   偷跑识别：静默到 250ms 就先识别一次，命中即执行（省掉后 200ms）
 *   KWS 分块：4 条错位流，块 2048（@48k ≈ 43ms）
 *
 * 本测试按真实时间喂「小猪 / 猪猪 + 停顿 + 下一首」，量「最后一个语音采样 → next 动作」的墙钟差：
 *   KWS 路径与兜底路径都要 ≤ 400ms（改前实测 680ms）。
 *
 * v2.8.97：唤醒词改成两音节后，旧的单字「猪切割」连读样本不再唤醒，
 * 正例换成两段式 fixture voice-zhuzhu-next.wav（合成唤醒词 + 真机指令片段）。
 *
 * 不启窗口、不出声。用法：node test/voice-latency.mjs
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
const wav = readWav(path.join(ROOT, 'test/fixtures/voice-xiaozhu-next.wav'))
const clip = wav.subarray(0, Math.floor(1.30 * 16000))
const sil = (s) => new Float32Array(Math.floor(16000 * s))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function cat(...a) { let n = 0; for (const x of a) n += x.length; const o = new Float32Array(n); let at = 0; for (const x of a) { o.set(x, at); at += x.length } return o }

const LEAD = 1.2
const audio = cat(sil(LEAD), clip, sil(1.6))
const speechEndSample = Math.floor((LEAD + clip.length / 16000) * 16000)

async function measure(disableKws) {
  let done = null
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, p) => { if (ch === 'voice:recognized' && p && p.intent) done = { at: Date.now(), action: p.intent.action, src: p.source } },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  await engine.ensureReady()
  if (disableKws) { engine.kws.getResult = () => ({}); engine.kws.isReady = () => false }
  const t0 = Date.now()
  for (let i = 0; i < audio.length; i += 1024) {
    engine.feed(audio.subarray(i, Math.min(i + 1024, audio.length)), 16000)
    const wait = t0 + Math.round((i + 1024) / 16000 * 1000) - Date.now()
    if (wait > 0) await sleep(wait)
  }
  for (let i = 0; i < 20 && !done; i++) await sleep(50)
  const endWall = t0 + Math.round(speechEndSample / 16000 * 1000)
  return { done, latency: done ? done.at - endWall : null }
}

{
  const r = await measure(false)
  ok('KWS 路径：说完 400ms 内执行', !!r.done && r.latency <= 400,
    r.done ? r.done.action + ' / ' + r.latency + 'ms' : '没有执行')
}
{
  const r = await measure(true)
  ok('兜底路径（KWS 哑火）：说完 400ms 内执行', !!r.done && r.latency <= 400,
    r.done ? r.done.action + ' / ' + r.latency + 'ms' : '没有执行')
}
ok('偷跑识别已接线（静默 250ms 先试识别）', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  return /SPECULATE_AT_MS = 250/.test(src) && /trySpeculate\(\)/.test(src)
})())
ok('四条错位 KWS 流', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  return /KWS_STAGGERS = \[0, 120, 240, 360\]/.test(src)
})())

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
