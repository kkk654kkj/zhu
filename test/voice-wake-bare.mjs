#!/usr/bin/env node
'use strict'
/**
 * 单字「猪」不再唤醒 · v2.8.97
 *
 * 用户口径（v2.8.97）：「本地版语音呼出召唤词把单字猪去掉，至少出现小猪或者猪猪这种召唤词再呼出」。
 * 旧版（v2.8.77）为了灵敏度把单字「猪」也当唤醒词写进 KWS 词表，并用兜底放行单音节——
 * v2.8.101 换成单模型流式识别后，KWS 词表与兜底一起删除，判定改到文本层：
 *   ① `wakeShapeIn` 只认 小+zhu 或 zhu+zhu 两个音节（单字「猪/朱/珠」一律 null）；
 *   ② 周族（周/洲/舟）还要再过一道指令门才算唤醒；
 *   ③ 真机录音里那个单独的「猪」（8.05~8.62s）在 5 种前置静音下**一次都不许唤醒**，
 *      而「小猪」「猪猪」必须一次不少。
 *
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
// 8.05~8.62 就是真机录音里那个单独的「猪」——v2.8.97 起它不该唤醒
const zhu = wav.subarray(Math.floor(8.05 * 16000), Math.floor(8.62 * 16000))
// 前置静音必须用真实房间噪声底，不能用数字全零：
// AGC 见 RMS=0 会把增益推到上限（实测 gain 3.10 vs 真实噪底 1.43~1.85），
// 把单字「猪」的尾音放大成「猪猪」幻觉——这是零信号的测试假象，不是产品缺陷。
const ROOM = wav.subarray(0, Math.floor(2.0 * 16000))
const sil = (sec) => {
  const n = Math.floor(16000 * sec)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = ROOM[i % ROOM.length]
  return out
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function cat(...arrs) {
  let n = 0
  for (const a of arrs) n += a.length
  const o = new Float32Array(n)
  let at = 0
  for (const a of arrs) { o.set(a, at); at += a.length }
  return o
}

/** 近实时喂完一段音频，返回是否唤醒以及唤醒词 */
async function feedCase(audio) {
  let hit = false, kw = ''
  const engine = new VoiceEngine({
    app: { isPackaged: false, getAppPath: () => ROOT },
    emit: (ch, p) => { if (ch === 'voice:wake') { hit = true; kw = (p && p.keyword) || '' } },
    getSettings: () => ({}),
    log: () => {}
  })
  engine.enabled = true
  if (!(await engine.ensureReady())) { console.error('模型加载失败: ' + engine.error); process.exit(1) }
  for (let i = 0; i < audio.length; i += 1024) {
    engine.feed(audio.subarray(i, Math.min(i + 1024, audio.length)), 16000)
    await sleep(35)
  }
  await sleep(700)
  engine.stop()
  return { hit, kw }
}

// ① 单字「猪」：5 种前置静音下一次都不许唤醒（旧版要求 4/5 唤醒，v2.8.97 反过来）
const leads = [0.2, 0.5, 1.0, 1.5, 2.0]
let bad = 0
const trace = []
for (const lead of leads) {
  const { hit, kw } = await feedCase(cat(sil(lead), zhu, sil(1.5)))
  if (hit) bad++
  trace.push(lead + 's:' + (hit ? '✗唤醒(' + kw + ')' : '✓不唤醒'))
  console.log('  单字「猪」前置静音 ' + lead + 's → ' + (hit ? '唤醒(' + kw + ')' : '不唤醒'))
}
ok('单喊一个「猪」，5 种前置静音下都不唤醒（旧版 4/5 唤醒，会红）', bad === 0, trace.join(' '))

// ② 「猪猪」必须唤醒
{
  const zz = readWav(path.join(ROOT, 'test/fixtures/voice-zhuzhu-cut.wav'))
  const { hit, kw } = await feedCase(cat(sil(0.5), zz, sil(1.2)))
  ok('喊「猪猪」必须唤醒', hit, hit ? 'wake=' + kw : '漏')
}
// ③ 「小猪」必须唤醒
{
  const xz = readWav(path.join(ROOT, 'test/fixtures/voice-xiaozhu.wav'))
  const { hit, kw } = await feedCase(cat(sil(0.5), xz, sil(1.2)))
  ok('喊「小猪」必须唤醒', hit, hit ? 'wake=' + kw : '漏')
}

// ④ 静态契约：文本层唤醒形态表不含单音节条目，只认两音节
{
  const { wakeShapeIn } = require(path.join(ROOT, 'src/main/voice-engine.js'))
  ok('单字「猪」在文本层不被判成唤醒（旧版词表有「zh ū @猪」，会红）',
    wakeShapeIn('猪') === null && wakeShapeIn('小猪，') !== null && wakeShapeIn('猪猪') !== null,
    JSON.stringify([wakeShapeIn('猪'), wakeShapeIn('小猪，'), wakeShapeIn('猪猪')]))
  ok('单字「猪」不在唤醒字表正则里（只有 小+zhu 或 zhu+zhu 两音节）',
    wakeShapeIn('朱') === null && wakeShapeIn('珠') === null && wakeShapeIn('猪下一首') === null)
}
// ⑤ 静态契约：兜底判定层不再有单音节放行分支
{
  const src = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
  ok('兜底不再有 bare 单字唤醒分支（旧版 `text.length === 1` 放行，会红）',
    !/text\.length\s*===\s*1/.test(src))
  ok('reportWake 带出真实唤醒词（不再是恒发「猪」）',
    /wakeWordOf\(text\)/.test(src) && !/keyword:\s*'猪',\s*source:\s*'asr'/.test(src))
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
