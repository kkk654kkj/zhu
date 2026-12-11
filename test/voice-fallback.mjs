#!/usr/bin/env node
'use strict'
/**
 * 整句识别兜底单测 · v2.8.73 / v2.8.97 口径收紧
 *
 * 兜底思路：空闲时用 VAD 切句 → Paraformer 整句识别 → 句子里喊了它才算数。
 * v2.8.97 用户口径：**告唤必须至少两个音节**（小猪 / 猪猪），单说一个「猪」不再呼出。
 *
 * 本测试把 KWS 打哑（getResult 恒空），模拟「喊了 KWS 没反应」，验证：
 *   ① 整句识别能把「猪猪切割」捞回来 → 唤醒 + next；
 *   ② 没喊它的句子一律静默丢弃（不唤醒、不执行）；
 *   ③ 只喊一声「猪」不再开窗（v2.8.97 收紧，旧版这里要求开窗）。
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

const zhuCutWav = readWav(path.join(ROOT, 'test/fixtures/voice-zhu-cut.wav'))
const wav = readWav(path.join(ROOT, 'test/fixtures/voice-zhuzhu-cut.wav'))
const xiaozhuWav = readWav(path.join(ROOT, 'test/fixtures/voice-xiaozhu.wav'))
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

// ① KWS 哑了，兜底要把「猪猪切割」捞回来
await sleep(1500)
events = []
await feedFrom(0, wav)
const w1 = events.filter((e) => e.ev === 'wake')
const r1 = events.filter((e) => e.ev === 'rec')
ok('KWS 哑火时，整句识别兜底能唤醒（来源 asr）', w1.length === 1 && w1[0].src === 'asr',
  JSON.stringify(w1))
ok('兜底识别出「猪猪切割」并执行下一首', r1.length === 1 && r1[0].action === 'next',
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

// ③ 只喊一声「猪」：v2.8.97 起不再开窗（用户口径：至少 小猪 / 猪猪 才呼出）
// 上一段噪声会让兜底降温（间隔翻倍），这里等够再喂
await sleep(3000)
events = []
const onlyWake = zhuCutWav.subarray(Math.floor(8.1 * 16000), Math.floor(8.75 * 16000))
// 真实麦克风是连续的：说完后面还要有静音，VAD 才会收句
const pad = new Float32Array(16000) // 1 秒静音
const clipWithTail = new Float32Array(onlyWake.length + pad.length)
clipWithTail.set(onlyWake, 0)
clipWithTail.set(pad, onlyWake.length)
await feedFrom(0, clipWithTail)
const w3 = events.filter((e) => e.ev === 'wake')
ok('单喊一声「猪」不再唤醒（v2.8.97 收紧到两音节）', w3.length === 0, JSON.stringify(w3))
ok('单喊「猪」不执行任何动作', events.filter((e) => e.ev === 'rec').length === 0,
  JSON.stringify(events))
ok('单喊「猪」不开指令窗', engine.mode === 'idle', 'mode=' + engine.mode)

// ③b 喊「小猪」：两音节，必须开窗等下一句
await sleep(3000)
events = []
const xiaoClip = new Float32Array(xiaozhuWav.length + pad.length)
xiaoClip.set(xiaozhuWav, 0)
xiaoClip.set(pad, xiaozhuWav.length)
await feedFrom(0, xiaoClip)
const w3b = events.filter((e) => e.ev === 'wake')
ok('喊「小猪」两音节 → 兜底唤醒', w3b.length === 1, JSON.stringify(w3b))
ok('「小猪」只喊唤醒词不执行动作', events.filter((e) => e.ev === 'rec').length === 0,
  JSON.stringify(events))
ok('「小猪」喊完没指令 → 开指令窗等下一句', engine.mode === 'wake', 'mode=' + engine.mode)
engine.cancelCommand()

// ④ v2.8.91：兜底解析-闸门链直接驱动（绕过 VAD/墙钟时序，逐 case 验证）
const seg = [noise.subarray(0, 16000)]   // ≥0.25s，够声纹/闸门用
const realDecode = engine.decodeSamples.bind(engine)
const realSpeaker = engine.speaker
engine.cancelCommand()
await sleep(300)

// 有档案 + 非本人（isOwner 恒 false）：一切兜底命中都必须静默丢弃
engine.speaker = { hasProfile: () => true, threshold: 0.6, score: async () => 0.1, isOwner: async () => false }
async function fbCase(text, speechMs = 900) {
  engine.mode = 'idle'
  events = []
  engine.decodeSamples = async () => text
  await engine.tryFallbackWake(seg, speechMs, false, 0)
  return events
}
{
  // v2.8.92：唤醒声纹 shadow——歌词误判会开窗（无副作用），但绝不能执行
  const e = await fbCase('竹林深处')
  ok('非本人：歌词「竹林深处」不执行（最多开窗）', e.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(e))
}
{
  const e = await fbCase('朱丽叶')
  ok('非本人：歌词「朱丽叶」不执行（最多开窗）', e.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(e))
}
{
  // v2.8.97：「主静音」= 单说一个「猪」→ 静音。单音节不再算唤醒，判定层直接丢弃，
  // 连执行闸门都不用走（旧版靠闸门拦，现在根本不进入执行链）。
  const e = await fbCase('主静音')
  ok('非本人：「主静音」单音节不再唤醒、不执行', e.length === 0, JSON.stringify(e))
}
{
  const e = await fbCase('逐步推进')
  ok('非本人：小模型误分类「逐步推进」不执行', e.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(e))
}

// 无档案（fail-open）：验证判定层与闸门放行链
engine.speaker = realSpeaker
{
  // 无档案（fail-open）时句首唤醒词必然开窗——与本人「猪会计」场景文本层不可分；
  // 真实已建档场景由声纹拦（见上面非本人组）。这里只要求：绝不执行。
  const e = await fbCase('竹林深处')
  ok('无档案：歌词「竹林深处」不执行（最多开窗）', e.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(e))
}
{
  const e = await fbCase('朱丽叶')
  ok('无档案：歌词「朱丽叶」不执行（最多开窗）', e.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(e))
}
{
  const e = await fbCase('祝好')
  ok('无档案：正常短词「祝好」不开窗不执行', e.length === 0, JSON.stringify(e))
}
{
  const e = await fbCase('逐步推进')
  ok('无档案：小模型误分类「逐步推进」不执行（降级 unknown）', e.length === 0, JSON.stringify(e))
}
{
  // v2.8.97：单音节「主静音」不再唤醒（旧版靠 loose 放行 + 闸门放行 mute，现在判定层就挡掉）
  const e = await fbCase('主静音')
  ok('无档案：「主静音」单音节不唤醒、不执行', e.length === 0, JSON.stringify(e))
}
{
  // v2.8.97：以前用来测「开窗等下一句」的是「猪会计」（单音节）——现在不唤醒了，
  // 换两音节正例「小猪会计」：唤醒词够了但没听出指令 → 开窗。
  const e = await fbCase('小猪会计')
  const w = e.filter((x) => x.ev === 'wake')
  const r = e.filter((x) => x.ev === 'rec')
  ok('「小猪会计」开指令窗等下一句（不误执行）', w.length === 1 && r.length === 0 && engine.mode === 'wake', JSON.stringify(e))
  engine.cancelCommand()
}
{
  // v2.8.99：KWS 哑火时送进来的是整句，口语前缀会把唤醒词推到句中
  // （真机实测「我猪猪早猪下一首」「吃完了猪猪切哥」）。句首判定曾 miss → 用户喊了没反应。
  // 现在兜底路径按「前 4 字内出现两音节唤醒形态」认，指令残渣由 stripWakeResidue 剥掉。
  const e = await fbCase('我猪猪早猪下一首')
  const w = e.filter((x) => x.ev === 'wake')
  const r = e.filter((x) => x.ev === 'rec' && x.action === 'next')
  ok('口语前缀整句「我猪猪早猪下一首」→ 唤醒 + 下一首', w.length === 1 && r.length === 1, JSON.stringify(e))
  engine.cancelCommand()
}
{
  // 单音节仍不认：前缀里的「猪」不能凑数
  const e = await fbCase('那我猪呢')
  ok('前缀单音节「那我猪呢」仍不唤醒（口径没放宽）', e.length === 0, JSON.stringify(e))
}

// ⑤ 指令窗执行闸门：窗内识别出有效指令时必须过声纹（灰区 0.5 起步）
engine.decodeSamples = async () => '猪切割'
{
  engine.speaker = { hasProfile: () => true, threshold: 0.6, score: async () => 0.2, isOwner: async () => true }
  engine.mode = 'idle'
  events = []
  engine.beginCommand('wake')
  engine.cmdChunks = [wav.subarray(0, 16000)]
  engine.cmdSamples = 16000
  await engine.finishCommand()
  ok('窗内声纹低分（0.2<0.25）不执行指令', events.filter((x) => x.ev === 'rec').length === 0, JSON.stringify(events))
}
{
  engine.speaker.score = async () => 0.9
  engine.mode = 'idle'
  events = []
  engine.beginCommand('wake')
  engine.cmdChunks = [wav.subarray(0, 16000)]
  engine.cmdSamples = 16000
  await engine.finishCommand()
  const r = events.filter((x) => x.ev === 'rec')
  ok('窗内声纹高分（0.9）放行执行 next', r.length === 1 && r[0].action === 'next', JSON.stringify(events))
}
{
  // 窗内小模型兜底路径（strict 拒识后 model 命中）同样受声纹闸门约束
  engine.speaker.score = async () => 0.2
  engine.mode = 'idle'
  events = []
  engine.decodeSamples = async () => '逐步推进'
  engine.beginCommand('wake')
  engine.cmdChunks = [noise.subarray(0, 16000)]
  engine.cmdSamples = 16000
  await engine.finishCommand()
  const r = events.filter((x) => x.ev === 'rec')
  ok('窗内小模型误分类被声纹闸门拦下（不执行 seek）', r.length === 0 || r[0].action !== 'seek', JSON.stringify(events))
}
// ⑥ v2.8.92 审查 P2-3：同一段只许执行一次
// reportWake 按 segStartAt 去重，注释写明「收句时别再报第二遍」，但直接执行分支
// 曾丢弃返回值——偷跑已 emit 后，fireFallback 的 150ms 重试会带着同一个
// segStartAt 再走一遍，指令被执行两次（例如「下一首」跳两首）。
{
  engine.speaker = realSpeaker      // 无档案 → 闸门放行，专测去重契约
  engine.decodeSamples = async () => '猪猪切割'   // v2.8.97：单字「猪切割」已不唤醒
  const segStart = 777000
  engine.mode = 'idle'
  engine.fbWokeSeg = 0
  events = []
  await engine.tryFallbackWake(seg, 900, false, segStart)   // 偷跑：先执行
  const first = events.filter((x) => x.ev === 'rec').length
  engine.mode = 'idle'
  await engine.tryFallbackWake(seg, 900, false, segStart)   // 收句重试：同一段
  const total = events.filter((x) => x.ev === 'rec').length
  ok('同一段重复进入只执行一次（reportWake 去重生效）',
    first === 1 && total === 1, `first=${first} total=${total}`)
}

engine.speaker = realSpeaker
engine.decodeSamples = realDecode
console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
