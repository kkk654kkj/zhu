#!/usr/bin/env node
'use strict'
/**
 * v2.8.96 风扇噪声误唤醒回归
 *
 * 用户反馈（2026-12-11）：没人说话、只有风扇声也会触发语音（wake 弹窗）。
 * 日志实测：408 次 wake，声纹 score 全部 0.09~0.24（拦截线 0.25 以下）。
 * 修复三件套：
 *   ① onWake 主 KWS 路径：score < 拦截线静默丢弃（不开窗不弹窗）；
 *   ② ownerOk fallback 开窗路径：同样低分硬拦；
 *   ③ scoreConfig 阈值曲线抬底：5 档 0.045 → 0.12。
 * v2.8.97 追加：唤醒词表改成六条双字以上（去掉单字「猪」）后，单条路径的搜索预算变少，
 * boost 曲线整体重扫——固定 1.58（实测 18/18；1.24/1.92 会漏「猪猪」慢速），
 * 灵敏度全部交给阈值。故本文件的 boost 断言由「随档位线性」改为「固定 1.58」。
 *
 * 本测试不启窗口、不碰麦克风、不出声。用法：node test/voice-fan-noise.mjs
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

/* ---------- 1) scoreConfig 新曲线 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.sensitivity = 1
  const cases = [[1, 0.24], [2, 0.21], [3, 0.18], [4, 0.15], [5, 0.12]]
  for (const [lv, want] of cases) {
    e.sensitivity = lv
    const c = e.scoreConfig()
    ok('阈值曲线 ' + lv + ' 档 = ' + want, Math.abs(c.keywordsThreshold - want) < 1e-9,
      'got ' + c.keywordsThreshold)
    // v2.8.97：六词表下 boost 固定 1.58（见 scoreConfig 注释的实测数据），不再随档位变。
    ok('boost 固定 1.58（' + lv + ' 档）', Math.abs(c.keywordsScore - 1.58) < 1e-9,
      'got ' + c.keywordsScore)
  }
  // 最高档不再是不设防的 0.045
  e.sensitivity = 5
  ok('5 档阈值 > 0.045（风扇噪声不再随便过）', e.scoreConfig().keywordsThreshold > 0.045)
}

/* ---------- 2) onWake 低分拦截（不弹窗不开窗） ---------- */
{
  const woken = []
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null // logDecision 内部 this.app.getPath 空时静默跳过
  e.mode = 'idle'
  e.wakeEnabled = true
  e.speakerBuf = []
  e.speakerBufSamples = 0
  e.rotateKws = () => {}
  e.beginCommand = () => { woken.push('begin') }
  e.emit = (ev) => { if (ev === 'voice:wake') woken.push('emit') }
  // 伪声纹：hasProfile=true，score 返回 0.1（明显非人声，< 0.25 拦截线）
  e.speaker = {
    hasProfile: () => true,
    threshold: 0.60,
    score: async () => 0.10
  }
  await e.onWake('猪')
  ok('onWake 低分(0.10)：不开窗不弹窗', woken.length === 0)

  // 灰区 0.30（拦截线以上）：放行开窗
  woken.length = 0
  e.speaker.score = async () => 0.30
  await e.onWake('猪')
  ok('onWake 灰区(0.30)：放行开窗', woken.includes('begin') && woken.includes('emit'))

  // 无档案：放行
  woken.length = 0
  e.speaker = { hasProfile: () => false }
  await e.onWake('猪')
  ok('onWake 无档案：放行开窗', woken.includes('begin') && woken.includes('emit'))

  // 声纹抛异常：放行（不因声纹故障喊不应）
  woken.length = 0
  e.speaker = {
    hasProfile: () => true,
    threshold: 0.60,
    score: async () => { throw new Error('boom') }
  }
  await e.onWake('猪')
  ok('onWake 声纹异常：放行开窗', woken.includes('begin') && woken.includes('emit'))
}

/* ---------- 3) ownerOk 低分不开窗 ---------- */
{
  const e = Object.create(VoiceEngine.prototype)
  e.log = () => {}
  e.app = null
  e.speaker = {
    hasProfile: () => true,
    threshold: 0.60,
    score: async () => 0.08
  }
  ok('ownerOk 低分(0.08)：拒', (await e.ownerOk(new Float32Array(1600))) === false)
  e.speaker.score = async () => 0.40
  ok('ownerOk 高分(0.40)：放', (await e.ownerOk(new Float32Array(1600))) === true)
  e.speaker = { hasProfile: () => false }
  ok('ownerOk 无档案：放', (await e.ownerOk(new Float32Array(1600))) === true)
}

console.log('')
console.log('voice-fan-noise: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
