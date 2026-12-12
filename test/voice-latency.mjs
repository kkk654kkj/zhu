#!/usr/bin/env node
'use strict'
/**
 * 延迟回归 · v2.8.101 单模型流式链路
 *
 * 链路变了：不再是「KWS 命中 → 开窗 → 离线 Paraformer 整段识别」，而是
 * 「一条流式 zipformer 从头转到尾，文本里出现两音节唤醒形态就开窗，
 *   窗内继续吐字，出现可执行指令且静音 150ms 就收工」。
 * 所以延迟只剩三段：能量门控放行、端点静音判定、文本命中判定。
 *
 * 本测试按 1:1 实时喂「小猪 + 停顿 + 下一首」，量「最后一个语音采样 → next 动作」的墙钟差。
 * 预算 650ms，其中约 500ms 是模型自身的出字滞后，无法用代码消掉——实测原始
 * OnlineRecognizer 直接逐块喂这句（100ms / 100ms / 200ms 三种块长结果一致）：
 *   话音结束 +0.03s →「小朱」 +0.25s →「小朱下」 +0.55s →「小朱下一」（可解出 next）
 *   +0.85s →「小朱下一手」
 * 这个 160ms 流式模型的编码块就是 160ms，最后一个词要吃掉 3 块才吐出来。
 * 所以本测试守的是「我们自己加的那段等待」：CMD_SETTLE_MS 150 + 排空 260 都在预算内，
 * 代码里一旦又引入墙钟轮询或整窗等待（曾经 1036ms），这里立刻红。
 *
 * 关键前提（实测坑）：尾巴必须是**真实房间底噪**，不能是纯 0 ——
 * 纯 0 静音会让 AGC 顶到上限、也会让门控立刻关门，流式模型拿不到句尾，实测正例全灭。
 *
 * 不启窗口、不碰麦克风、不出声。用法：node test/voice-latency.mjs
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

const BASE = readWav(path.join(ROOT, 'test/fixtures/voice-zhu-cut.wav'))
// 真房间底噪取 fixture 尾部 9.3s 之后（该段 RMS 0.004~0.008、峰值 0.02，不含人声）。
// 踩坑：开头 0~2s 不是安静底噪，里面就有「小猪」那段说话（RMS 0.03、峰值 0.22），
// 拿它当尾巴会让 VAD 一直判成有人说话，收工只能等 6 秒整窗超时（实测 8087ms）。
const QUIET = BASE.subarray(Math.floor(9.3 * 16000), Math.floor(11.4 * 16000))
function tile(sec) {
  const n = Math.floor(sec * 16000)
  const o = new Float32Array(n)
  for (let at = 0; at < n; at += QUIET.length) {
    o.set(QUIET.subarray(0, Math.min(QUIET.length, n - at)), at)
  }
  return o
}
const clip = readWav(path.join(ROOT, 'test/fixtures/voice-xiaozhu-next.wav'))
  .subarray(0, Math.floor(1.30 * 16000))           // 「小猪下一首」
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function cat(...a) {
  let n = 0
  for (const x of a) n += x.length
  const o = new Float32Array(n)
  let at = 0
  for (const x of a) { o.set(x, at); at += x.length }
  return o
}

// 语音唤醒：先说 1.2 秒房间静音，再喊「小猪下一首」，再说 1.6 秒静音等收工
const LEAD = 1.2
const audio = cat(tile(LEAD), clip, tile(1.6))
// 点挂件：用户点完就开始说，没有前置静音（有的话点开就等 512ms 静音判 end 直接收工）
const clickAudio = cat(clip, tile(1.6))

async function measure(click) {
  const feed = click ? clickAudio : audio
  const speechEndSample = Math.floor(((click ? 0 : LEAD) + clip.length / 16000) * 16000)
  let done = null
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, p) => {
      if (ch === 'voice:recognized' && p && p.intent) {
        done = { at: Date.now(), action: p.intent.action, src: p.source }
      }
    },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  await engine.ensureReady()
  if (click) await engine.beginCommand('click')
  const t0 = Date.now()
  for (let i = 0; i < feed.length; i += 1024) {
    engine.feed(feed.subarray(i, Math.min(i + 1024, feed.length)), 16000)
    const wait = t0 + Math.round((i + 1024) / 16000 * 1000) - Date.now()
    if (wait > 0) await sleep(wait)
  }
  for (let i = 0; i < 40 && !done; i++) await sleep(50)
  const endWall = t0 + Math.round(speechEndSample / 16000 * 1000)
  return { done, latency: done ? done.at - endWall : null }
}

{
  const r = await measure(false)
  ok('唤醒路径：说完 650ms 内执行 next', !!r.done && r.done.action === 'next' && r.latency <= 650,
    r.done ? r.done.action + ' / ' + r.latency + 'ms' : '没有执行')
}
{
  const r = await measure(true)
  ok('点挂件路径（click）：说完 650ms 内执行 next',
    !!r.done && r.done.action === 'next' && r.latency <= 650,
    r.done ? r.done.action + ' / ' + r.latency + 'ms' : '没有执行')
}

// 实现层：端点收工的三个旋钮必须还在，且流式链路没有退化成「等整窗超时」
{
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  ok('偷跑收工：认出指令后按采样数算静音，满 CMD_SETTLE_MS 就收工',
    /const CMD_SETTLE_MS = 150/.test(src) &&
    /if \(rms >= this\.vad\.thresholdForCommand\(\)\) this\.cmdSilent = 0/.test(src) &&
    /if \(this\.pending && this\.cmdSilent >= settle\)/.test(src) &&
    /this\.finishCommand\(true\)/.test(src))
  ok('端点判定接 VAD（end / timeout 两条路径都要收工）',
    /verdict === 'end' \|\| verdict === 'timeout'/.test(src) &&
    /this\.vad\.observeCommand\(samples, sampleRate\)/.test(src))
  ok('energy gate 留 hangover（GATE_HOLD_MS = 700，句尾不被立刻关门）',
    /const GATE_HOLD_MS = 700/.test(src) && /this\.gateHoldUntil/.test(src))
  ok('唤醒与收工都换新流（同一流带着旧文本会漏检）',
    /resetStream\(\)/.test(src) &&
    (src.match(/this\.resetStream\(\)/g) || []).length >= 3)
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
