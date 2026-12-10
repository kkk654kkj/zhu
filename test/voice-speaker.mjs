#!/usr/bin/env node
/** v2.8.90 声纹排他：本地特征、无联网、非本人拒绝。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = path.join(ROOT, '.tmp', 'speaker-test')
fs.mkdirSync(TMP, { recursive: true })
const { SpeakerVerifier, cosine, profilePath } = require(path.join(ROOT, 'src/main/voice-speaker.js'))
const sherpa = require(path.join(ROOT, 'node_modules/sherpa-onnx-node'))

let pass = 0
function ok(name, cond, extra = '') {
  assert.ok(cond, name + (extra ? '  ' + extra : ''))
  pass++
  console.log('  ✓ ' + name + (extra ? '  ' + extra : ''))
}

const app = { isPackaged: false, getAppPath: () => ROOT, getPath: () => TMP }
const profile = path.join(TMP, 'voice-speaker.json')
if (fs.existsSync(profile)) fs.unlinkSync(profile)

function readWav(file) {
  const b = fs.readFileSync(file)
  let off = 12, data = null
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4)
    const sz = b.readUInt32LE(off + 4)
    if (id === 'data') data = { start: off + 8, size: sz }
    off = off + 8 + sz + (sz % 2)
  }
  const a = new Float32Array(Math.floor(data.size / 2))
  for (let i = 0; i < a.length; i++) a[i] = b.readInt16LE(data.start + i * 2) / 32768
  return a
}
function embed(samples) {
  const ex = new sherpa.SpeakerEmbeddingExtractor({
    model: path.join(ROOT, 'src/assets/voice/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'),
    numThreads: 1, provider: 'cpu', debug: 0
  })
  const st = ex.createStream()
  st.acceptWaveform({ sampleRate: 16000, samples })
  if (st.inputFinished) st.inputFinished()
  assert.ok(ex.isReady(st), '测试音频太短')
  const v = ex.compute(st, false)
  let s = 0
  for (const x of v) s += x * x
  const d = Math.sqrt(s) || 1
  return Array.from(v, x => x / d)
}

console.log('voice-speaker: 基础')
ok('cosine 自己为 1', Math.abs(cosine([1, 0], [1, 0]) - 1) < 1e-6)
ok('cosine 正交为 0', Math.abs(cosine([1, 0], [0, 1])) < 1e-6)
ok('档案路径在 userData', profilePath(app) === profile)

{
  const v = new SpeakerVerifier({ app, log: () => {} })
  ok('无档案时放行', await v.isOwner(new Float32Array(16000)) === true)
}

const wav = path.join(ROOT, 'test/fixtures/voice-zhu-cut.wav')
const samples = readWav(wav)
const centroid = embed(samples)
fs.writeFileSync(profile, JSON.stringify({
  version: 1, kind: 'test', name: 'owner', dim: centroid.length,
  threshold: 0.6, centroid
}))

{
  const v = new SpeakerVerifier({ app, log: () => {} })
  ok('本人样本放行', await v.isOwner(samples, 16000) === true)
  const noise = new Float32Array(32000)
  let seed = 7
  for (let i = 0; i < noise.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    noise[i] = (seed / 0x7fffffff) * 0.02 - 0.01
  }
  ok('非本人噪声拒绝', await v.isOwner(noise, 16000) === false)
  ok('太短音频拒绝', await v.isOwner(new Float32Array(1000), 16000) === false)
}

{
  // v2.8.91：score() 接口——三条闸门（KWS/兜底/指令窗）共用
  const v = new SpeakerVerifier({ app, log: () => {} })
  const noise2 = new Float32Array(32000)
  let seed2 = 7
  for (let i = 0; i < noise2.length; i++) {
    seed2 = (seed2 * 1103515245 + 12345) & 0x7fffffff
    noise2[i] = (seed2 / 0x7fffffff) * 0.02 - 0.01
  }
  const scOwner = await v.score(samples, 16000)
  const scNoise = await v.score(noise2, 16000)
  ok('score() 本人 ≈1.0', scOwner != null && scOwner > 0.9, 'score=' + (scOwner == null ? 'null' : scOwner.toFixed(4)))
  ok('score() 噪声远低于阈值', scNoise != null && scNoise < v.threshold, 'score=' + (scNoise == null ? 'null' : scNoise.toFixed(4)))
  ok('score() 太短音频返回 null', await v.score(new Float32Array(1000), 16000) === null)
  ok('score() 无档案返回 null', await new SpeakerVerifier({ app: { isPackaged: false, getAppPath: () => ROOT, getPath: () => path.join(TMP, 'no-profile') }, log: () => {} }).score(samples, 16000) === null)
}

{
  // v2.8.94：ensureReady 的日志只在真正加载模型时打一次，缓存命中不再刷日志
  const lines = []
  const v = new SpeakerVerifier({ app, log: (s) => lines.push(s) })
  v.extractor = { fake: true }
  v.profile = { threshold: 0.6 }
  await v.ensureReady()
  await v.ensureReady()
  ok('ensureReady 缓存命中不刷日志', lines.filter((s) => s.includes('[speaker] ensureReady')).length === 0)
}

console.log('全部通过（' + pass + ' 项）')
