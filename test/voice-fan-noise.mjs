#!/usr/bin/env node
'use strict'
/**
 * 风扇噪声误唤醒回归 · v2.8.101 单模型链路口径
 *
 * 历史：v2.8.96 用户反馈（2026-12-11）没人说话、只有风扇声也会触发语音。
 * 当时对策是「KWS 阈值抬底 + 唤醒点声纹 score<0.25 硬拦 + 1.2s 环形缓冲 ASR 复核」三道闸。
 *
 * v2.8.100 起那三道闸全部撤回，理由都是实测（详见 docs/使用说明.txt）：
 *   · 唤醒点声纹无区分度：本人 0.09~0.21 vs 陌生人 0.08~0.14 完全重叠，108/120 条真喊被静默丢弃；
 *   · ASR 复核分不出单音节与双音节：5 个单字「猪」被复核成「猪猪」，真机 7 次把真喊判成「出租/注重/蜘蛛」；
 *   · KWS 阈值抬底反而把远场人声整段挡在模型外（thr 0.065 vs 人声峰值 0.0596）。
 *
 * v2.8.101 改用单个流式 transducer 同时做唤醒与指令，误唤醒的防线只剩两层：
 *   ① 能量门控 wakeThreshold()：静音不进模型，且**必须封顶**（噪声底顶到 floorMax 时不许高过人声）；
 *   ② 文本判定 wakeShapeIn()：必须出现两音节唤醒形态（小猪/猪猪/周周+指令），单音节与近似词一律不算。
 * 声纹只在指令执行闸门 judgeGate 保留（那一点音频更长、人声占比高，实测可分）。
 *
 * 本测试不启窗口、不碰麦克风、不出声。用法：node test/voice-fan-noise.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { VoiceEngine, wakeShapeIn } = require(path.join(ROOT, 'src/main/voice-engine.js'))
const INTENT = require(path.join(ROOT, 'src/main/voice-intent.js'))

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

/* ---------- 1) 能量门限：相对噪声底，但必须封顶 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  // 安静房间实测底噪 0.0086~0.0115
  e.vad = { noiseFloor: 0.010 }
  const cases = [[1, 0.023], [3, 0.018], [5, 0.013]]   // floor × (2.55 - 0.25×level)，四舍五入
  for (const [lv, want] of cases) {
    e.sensitivity = lv
    const got = e.wakeThreshold()
    ok('安静房间（floor 0.010）' + lv + ' 档门限 ≈ ' + want, Math.abs(got - want) < 0.0015,
      'got ' + got.toFixed(4))
  }
  e.sensitivity = 5
  // 档位越高越灵敏（门限越低）
  e.sensitivity = 1; const hi = e.wakeThreshold()
  e.sensitivity = 5; const lo = e.wakeThreshold()
  ok('档位越高门限越低（1 档 ' + hi.toFixed(4) + ' > 5 档 ' + lo.toFixed(4) + '）', hi > lo)
  // 关键防守：噪声底顶到 floorMax 时也不许高过远场人声峰值 0.0596
  e.vad.noiseFloor = 0.05
  for (const lv of [1, 2, 3, 4, 5]) {
    e.sensitivity = lv
    ok('噪声底顶格（0.05）时 ' + lv + ' 档门限仍 ≤ 0.025', e.wakeThreshold() <= 0.025,
      'got ' + e.wakeThreshold().toFixed(4))
  }
  // 底噪异常小/为 0 时不许把门限压到 0（耳语会灌满模型）
  // 底噪为 0 时 wakeThreshold 内部回落到 0.006 兜底底噪，5 档 → 0.0078，不会退化成 0
  e.vad.noiseFloor = 0
  ok('噪声底为 0 时门限有地板（≥0.005，不会退化成 0）', e.wakeThreshold() >= 0.005 && e.wakeThreshold() < 0.02,
    'got ' + e.wakeThreshold().toFixed(4))
}

/* ---------- 2) 文本判定：只有两音节唤醒形态才算唤醒 ---------- */
{
  const shouldWake = [
    ['小猪', 'zhu'], ['猪猪', 'zhu'], ['小猪小猪','zhu'], ['猪猪猪', 'zhu'],
    ['小猪下一首', 'zhu'], ['猪猪切割', 'zhu'], ['朱朱暂停', 'zhu'], ['我猪猪早猪下一首', 'zhu']
  ]
  for (const [t, kind] of shouldWake) {
    const w = wakeShapeIn(t)
    ok('「' + t + '」判为 ' + kind + ' 族唤醒', !!w && w.kind === kind, w ? w.kind : 'null')
  }
  // 单音节与近似词：一律不算唤醒（这是防风扇/歌词误唤醒的第一道文本防线）
  const noWake = ['猪', '主静音', '竹林深处', '朱丽叶', '祝好', '逐步推进', '那我猪呢', '住手', '猪肉炖粉条', '这个住宿不错']
  for (const t of noWake) {
    ok('「' + t + '」不算唤醒', wakeShapeIn(t) === null, JSON.stringify(wakeShapeIn(t)))
  }
  // 周族必须带指令才开窗（「周周」单说时信息不足，容易是「走走」类正常话）
  ok('「周周」单说不开窗（周族需配指令）', wakeShapeIn('周周').kind === 'zhou')
  ok('「周周下一首」周族且能解出 next',
    wakeShapeIn('周周下一首').kind === 'zhou' &&
    INTENT.parseVoiceCommand('周周下一首', { strict: true, afterWake: true }).action === 'next')
}

/* ---------- 3) onWake：任何声纹分数都必须开窗（shadow，不再拦） ---------- */
{
  const mk = (speaker) => {
    const woken = []
    const e = Object.create(VoiceEngine.prototype)
    e.log = () => {}
    e.app = null // logDecision 内部 app.getPath 缺失时静默跳过
    e.mode = 'idle'
    e.speakerBuf = []
    e.speakerBufSamples = 0
    e.speaker = speaker
    e.beginCommand = () => { woken.push('begin') }
    e.emit = (ev) => { if (ev === 'voice:wake') woken.push('emit') }
    return { e, woken }
  }
  const withScore = (sc) => ({ hasProfile: () => true, threshold: 0.60, score: async () => sc })

  for (const sc of [0.10, 0.30, 0.60]) {
    const { e, woken } = mk(withScore(sc))
    e.onWake('小猪')
    ok('onWake 声纹 ' + sc + '：仍开窗（shadow 不拦）', woken.includes('begin') && woken.includes('emit'),
      woken.join(','))
  }
  {
    const { e, woken } = mk({ hasProfile: () => false })
    e.onWake('小猪')
    ok('onWake 无档案：开窗', woken.includes('begin') && woken.includes('emit'))
  }
  {
    const { e, woken } = mk({ hasProfile: () => true, threshold: 0.60,
      score: async () => { throw new Error('boom') } })
    e.onWake('小猪')
    ok('onWake 声纹抛异常：开窗', woken.includes('begin') && woken.includes('emit'))
  }
  {
    // 重入：已经开着窗时不许再开一次（防止同一句重复唤醒）
    const { e, woken } = mk({ hasProfile: () => false })
    e.mode = 'wake'
    e.onWake('小猪')
    ok('onWake 非 idle 态：不重复开窗', woken.length === 0, woken.join(','))
  }
}

/* ---------- 4) 执行闸门仍然硬拦（全链路唯一声纹拦截点） ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null
  e.speaker = { hasProfile: () => true, threshold: 0.60, score: async () => 0.08 }
  const g1 = await e.judgeGate(new Float32Array(1600), { how: 'exact' })
  ok('judgeGate 低分(0.08)：拒（exact 也拒）', g1.pass === false && g1.grey === false)

  e.speaker.score = async () => 0.30 // 灰区 [0.25, 0.35)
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

/* ---------- 5) ownerOk 恒放行（唤醒点不拦） ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null
  e.speaker = { hasProfile: () => true, threshold: 0.60, score: async () => 0.08 }
  ok('ownerOk 低分(0.08)：放（唤醒点不拦）', (await e.ownerOk(new Float32Array(1600))) === true)
  e.speaker = { hasProfile: () => false }
  ok('ownerOk 无档案：放', (await e.ownerOk(new Float32Array(1600))) === true)
}

/* ---------- 6) 旧的 KWS 复核闸门已彻底作废 ---------- */
{
  const { VoiceEngine: VE } = require(path.join(ROOT, 'src/main/voice-engine.js'))
  const proto = Object.getOwnPropertyNames(VE.prototype)
  ok('引擎不再有 KWS 相关方法（rotateKws / scoreConfig / tryFallbackWake 已删）',
    !proto.includes('rotateKws') && !proto.includes('scoreConfig') && !proto.includes('tryFallbackWake'),
    proto.filter((m) => /kws|Kws|score|Fallback/.test(m)).join(','))
  ok('引擎方法表里有流式链路的 resetStream / pushStream / feedIdle / feedCommand',
    ['resetStream', 'pushStream', 'feedIdle', 'feedCommand'].every((m) => proto.includes(m)))
}

console.log('')
console.log('voice-fan-noise: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
