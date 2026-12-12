#!/usr/bin/env node
'use strict'
/**
 * 风扇噪声误唤醒回归
 *
 * 历史：v2.8.96 用户反馈（2026-12-11）没人说话、只有风扇声也会触发语音（wake 弹窗）。
 * 当时对策是在 onWake 用声纹 score < 0.25 硬拦 + 阈值抬底。
 *
 * v2.8.100 撤回唤醒点声纹硬拦，理由（2026-12-12 实测，test/_probe/spk-sep.mjs）：
 *   本人真机唤醒点 score 0.0911~0.2147（均值 0.1317），非本人 TTS 0.0777~0.1447
 *   （均值 0.1085）——两组分布完全重叠，拦截线把本人 100% 拦死，零区分度
 *   （test/_probe/spk-selfsim.mjs：同一人两段真机录音 cosine 只有 0.15，
 *    TTS 长音频对照 0.70~0.95，说明模型正常，是唤醒点这段远场音频被噪声主导）。
 * 现实取舍：唤醒点是 0.4~1.0s 远场音频，声纹/发声时长都分不开人声与风扇声；
 * 而唤醒本身无副作用（挂件常驻、只在浮窗说一句「请说指令」，没有有效指令不执行）。
 * 所以：唤醒点声纹降级为 shadow（只落盘），拦截全部交给指令执行闸门。
 *
 * 本文件因此断言三件事：
 *   ① scoreConfig 阈值曲线仍然压住底噪（5 档 0.12，不是旧版不设防的 0.045）；
 *   ② onWake 不再因声纹低分丢弃唤醒（shadow，恒开窗）；
 *   ③ 指令执行闸门 judgeGate 仍然低分硬拦 + 灰区只放 exact。
 *
 * 本测试不启窗口、不碰麦克风、不出声。用法：node test/voice-fan-noise.mjs
 */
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

/* ---------- 1) scoreConfig 曲线 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  const cases = [[1, 0.24], [2, 0.21], [3, 0.18], [4, 0.15], [5, 0.12]]
  for (const [lv, want] of cases) {
    e.sensitivity = lv
    const c = e.scoreConfig()
    ok('阈值曲线 ' + lv + ' 档 = ' + want, Math.abs(c.keywordsThreshold - want) < 1e-9,
      'got ' + c.keywordsThreshold)
    // 六词表下 boost 固定 1.58（见 scoreConfig 注释的实测数据），不随档位变
    ok('boost 固定 1.58（' + lv + ' 档）', Math.abs(c.keywordsScore - 1.58) < 1e-9,
      'got ' + c.keywordsScore)
  }
  e.sensitivity = 5
  ok('5 档阈值 > 0.045（底噪不随便过）', e.scoreConfig().keywordsThreshold > 0.045)
  ok('maxActivePaths = 8（六词表实测需要）', e.scoreConfig().maxActivePaths === 8)
}

/* ---------- 2) onWake 声纹 shadow：任何分数都开窗 ---------- */
{
  const mk = (speaker) => {
    const woken = []
    const e = Object.create(VoiceEngine.prototype)
    e.log = () => {}
    e.app = null // logDecision 内部 this.app.getPath 空时静默跳过
    e.mode = 'idle'
    e.wakeEnabled = true
    e.waking = false
    e.speakerBuf = []
    e.speakerBufSamples = 0
    e.confirmBuf = []
    e.confirmBufSamples = 0
    e.asr = null // 复核走「ASR 未就绪」分支；本文件不测复核
    e.rotateKws = () => {}
    e.beginCommand = () => { woken.push('begin') }
    e.emit = (ev) => { if (ev === 'voice:wake') woken.push('emit') }
    e.speaker = speaker
    return { e, woken }
  }
  const withScore = (sc) => ({ hasProfile: () => true, threshold: 0.60, score: async () => sc })

  // 旧版会在这里硬拦（0.10 < 0.25）；v2.8.100 起 shadow 恒放行
  let { e, woken } = mk(withScore(0.10))
  await e.onWake('小猪')
  ok('onWake 低分(0.10)：仍开窗（shadow 不拦）', woken.includes('begin') && woken.includes('emit'))

  ;({ e, woken } = mk(withScore(0.30)))
  await e.onWake('小猪')
  ok('onWake 灰区(0.30)：开窗', woken.includes('begin') && woken.includes('emit'))

  ;({ e, woken } = mk({ hasProfile: () => false }))
  await e.onWake('小猪')
  ok('onWake 无档案：开窗', woken.includes('begin') && woken.includes('emit'))

  ;({ e, woken } = mk({ hasProfile: () => true, threshold: 0.60, score: async () => { throw new Error('boom') } }))
  await e.onWake('小猪')
  ok('onWake 声纹异常：开窗', woken.includes('begin') && woken.includes('emit'))

  // 复核未通过也必须放行（v2.8.100：复核降级为观察，不再当闸门）
  ;({ e, woken } = mk({ hasProfile: () => false }))
  e.confirmBuf = [new Float32Array(16000 * 1.0)] // 1.0s 缓冲，够长度
  e.confirmBufSamples = 16000
  e.asr = {} // 有 asr 对象 → 会走 decodeSamples
  e.decodeSamples = async () => '没没有' // 复核认不出
  e.mergeChunks = () => new Float32Array(16000)
  await e.onWake('小猪')
  ok('onWake 复核认不出：仍开窗（只落盘）', woken.includes('begin') && woken.includes('emit'))
}

/* ---------- 3) 执行闸门仍然硬拦 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null
  e.speaker = { hasProfile: () => true, threshold: 0.60, score: async () => 0.08 }
  const g1 = await e.judgeGate(new Float32Array(1600), { how: 'exact' })
  ok('judgeGate 低分(0.08)：拒（exact 也拒）', g1.pass === false && g1.grey === false)

  e.speaker.score = async () => 0.30 // 灰区
  const g2 = await e.judgeGate(new Float32Array(1600), { how: 'exact' })
  ok('judgeGate 灰区 + exact：放', g2.pass === true && g2.grey === true)
  const g3 = await e.judgeGate(new Float32Array(1600), { how: 'window' })
  ok('judgeGate 灰区 + window：拒', g3.pass === false && g3.grey === true)

  e.speaker.score = async () => 0.50 // 灰区以上
  const g4 = await e.judgeGate(new Float32Array(1600), { how: 'window' })
  ok('judgeGate 高分 + window：放', g4.pass === true && g4.grey === false)

  e.speaker = { hasProfile: () => false }
  const g5 = await e.judgeGate(new Float32Array(1600), { how: 'model' })
  ok('judgeGate 无档案：放', g5.pass === true)
}

/* ---------- 4) ownerOk 恢复纯放行 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null
  e.speaker = { hasProfile: () => true, threshold: 0.60, score: async () => 0.08 }
  ok('ownerOk 低分(0.08)：放（唤醒点不拦）', (await e.ownerOk(new Float32Array(1600))) === true)
  e.speaker = { hasProfile: () => false }
  ok('ownerOk 无档案：放', (await e.ownerOk(new Float32Array(1600))) === true)
}

console.log('')
console.log('voice-fan-noise: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)