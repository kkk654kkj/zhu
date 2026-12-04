#!/usr/bin/env node
/**
 * v2.8.89：离线小模型 / 声学前端 / 上下文消歧回归。
 * 全程纯本地：不联网、不加载模型运行期依赖、不出声。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = process.env.LX_REPO || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const MODEL = 'src/assets/voice/intent/intent-model.json'
let pass = 0
function ok(name, cond, extra = '') {
  assert.ok(cond, name + (extra ? '  ' + extra : ''))
  pass++
  console.log('  ✓ ' + name + (extra ? '  ' + extra : ''))
}

const model = JSON.parse(read(MODEL))
const C = require(path.join(ROOT, 'src/main/voice-classifier.js'))
const F = require(path.join(ROOT, 'src/main/voice-filter.js'))
const { VoiceEngine } = require(path.join(ROOT, 'src/main/voice-engine.js'))

console.log('voice-offline: 纯本地小模型')
ok('权重文件存在且为本地 NB', model.version === 1 && model.kind === 'char-ngram-multinomial-nb')
ok('小模型识别切歌', C.confident('嗯那个切歌吧')?.action === 'next')
ok('小模型识别上一首', C.confident('上一手')?.action === 'prev')
ok('小模型拒歌词混句', C.confident('想听一首歌') === null)
ok('小模型拒闲聊', C.confident('今天天气不错') === null)
ok('小模型不把继续播放当点歌', C.confident('继续播放')?.action === 'play')

console.log('voice-offline: 声学软前端')
{
  const SR = 16000
  const n = SR
  const wav = new Float32Array(n * 3)
  let seed = 7
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    wav[i] = 0.012 * ((seed / 0x7fffffff) * 2 - 1)
  }
  for (let i = 0; i < n; i++) wav[n + i] = 0.4 * Math.sin(2 * Math.PI * 220 * i / SR)
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    wav[n * 2 + i] = 0.012 * ((seed / 0x7fffffff) * 2 - 1)
  }
  const rms = (a, f, t) => {
    let s = 0
    for (let i = f; i < t; i++) s += a[i] * a[i]
    return Math.sqrt(s / (t - f))
  }
  const out = F.prepareCommandAudio(wav, 0.012).samples
  ok('噪声被压到 30% 以下', rms(out, 0, n) / rms(wav, 0, n) < 0.3,
    (rms(out, 0, n) / rms(wav, 0, n)).toFixed(3))
  ok('人声保留 95% 以上', rms(out, n, n * 2) / rms(wav, n, n * 2) > 0.95,
    (rms(out, n, n * 2) / rms(wav, n, n * 2)).toFixed(3))
  ok('尾部噪声同样被压', rms(out, n * 2, n * 3) / rms(wav, n * 2, n * 3) < 0.3,
    (rms(out, n * 2, n * 3) / rms(wav, n * 2, n * 3)).toFixed(3))
  ok('prepareCommandAudio 去掉直流', Math.abs(F.dcBlock(new Float32Array(n).fill(0.2))[0]) < 0.01)
}

console.log('voice-offline: 上下文消歧')
{
  const engine = new VoiceEngine({
    getContext: () => ({ playing: false, visibleCount: 10, recentActions: [] })
  })
  ok('模型 pause 与当前状态矛盾时拒绝', engine.applyContext({ action: 'pause', how: 'model' }).action === 'unknown')
  ok('空曲库时模型不猜切歌', new VoiceEngine({ getContext: () => ({ visibleCount: 0 }) })
    .applyContext({ action: 'next', how: 'model' }).action === 'unknown')
  ok('strict 精确命令不受上下文影响', engine.resolveIntent('切歌').action === 'next')
  const playing = new VoiceEngine({
    getContext: () => ({ playing: true, visibleCount: 10, recentActions: ['play'] })
  })
  ok('模型 play 与当前状态矛盾时拒绝', playing.applyContext({ action: 'play', how: 'model' }).action === 'unknown')
  const justPaused = new VoiceEngine({
    getContext: () => ({ playing: true, visibleCount: 10, recentActions: ['pause'] })
  })
  ok('刚暂停后的模型 play 允许', justPaused.applyContext({ action: 'play', how: 'model' }).action === 'play')
}

console.log('voice-offline: 接线静态检查')
const ve = read('src/main/voice-engine.js')
const main = read('src/main/main.js')
const cls = read('src/main/voice-classifier.js')
const filt = read('src/main/voice-filter.js')
ok('引擎接小模型', /VOICE_MODEL\.confident\(text\)/.test(ve))
ok('引擎接软前端', /VOICE_FILTER\.prepareCommandAudio/.test(ve))
ok('主进程提供上下文', /getContext:\s*\(/.test(main) && /recentActions: voiceRecentActions\.slice\(\)/.test(main))
ok('分类器无网络调用', !/https?:|fetch\(|require\(['"]https?['"]\)/.test(cls))
ok('前端无网络调用', !/https?:|fetch\(|require\(['"]https?['"]\)/.test(filt))

console.log('全部通过（' + pass + ' 项）')
