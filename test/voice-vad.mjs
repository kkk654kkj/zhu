#!/usr/bin/env node
/**
 * v2.8.71 语音端点检测回归（纯状态机，不加载模型、不碰麦克风、不出声）。
 *
 * 这一层要守住的行为：
 *  1) 说完静默 700ms 就报 end —— 指令延迟从「等满整窗 6~8 秒」降到 ~1 秒；
 *  2) 一直没人说话要能 timeout，而不是让用户干等整窗；
 *  3) 一声咳嗽（<200ms）不能把窗口关掉；
 *  4) 空闲期噪声底会自适应；有音乐残留时按峰值比例判静默，不会永远等满整窗。
 */
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const { rms, VadTracker } = require('../src/main/voice-vad.js')

const SR = 16000
const CHUNK = 1024 // 64ms，接近渲染层 4096@48k 的实际块

let checked = 0
const ok = (name, cond, extra = '') => {
  assert.ok(cond, name + (extra ? '  ' + extra : ''))
  checked++
  console.log('  ✓ ' + name + (extra ? '  ' + extra : ''))
}

/** 造一段块序列：level 为振幅（0~1），ms 为时长，freq 决定是否像人声（无关紧要，只看能量） */
function chunks(level, ms, freq = 220) {
  const out = []
  const total = Math.round(ms / 1000 * SR)
  let phase = 0
  for (let at = 0; at < total; at += CHUNK) {
    const n = Math.min(CHUNK, total - at)
    const a = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      phase += 2 * Math.PI * freq / SR
      a[i] = level * Math.sin(phase)
    }
    out.push(a)
  }
  return out
}

function run(tracker, blocks) {
  const verdicts = []
  let at = 0
  for (const b of blocks) {
    at += b.length / SR * 1000
    const v = tracker.observeCommand(b)
    if (v) verdicts.push({ v, at })
  }
  return verdicts
}

// 1) 说完 + 静默 → end，且就在 700ms 附近（不是等满整窗）
{
  const t = new VadTracker()
  const blocks = [...chunks(0.35, 600), ...chunks(0.005, 1500)]
  const v = run(t, blocks)
  const end = v.find((x) => x.v === 'end')
  ok('说完静默 700ms 报 end', !!end)
  ok('end 落在 600+700ms 附近（未等满整窗）', !!end && end.at >= 1200 && end.at <= 1700, end && end.at + 'ms')
  ok('end 只报一次', v.filter((x) => x.v === 'end').length === 1)
}

// 2) 全程静音 → timeout（默认 3.2s）
{
  const t = new VadTracker()
  const v = run(t, chunks(0.005, 4200))
  const to = v.find((x) => x.v === 'timeout')
  ok('没人说话 → timeout', !!to, JSON.stringify(v))
  ok('timeout 早于整窗 6 秒', !!to && to.at <= 3600, to && to.at + 'ms')
  ok('没人说话不会报 end', !v.some((x) => x.v === 'end'))
}

// 3) 一声咳嗽（80ms）不能收工
{
  const t = new VadTracker()
  const v = run(t, [...chunks(0.3, 80), ...chunks(0.005, 1200)])
  ok('80ms 瞬态不算说完', !v.some((x) => x.v === 'end'))
}

// 4) 句中换气（400ms 停顿）不能把一句切断
{
  const t = new VadTracker()
  const v = run(t, [...chunks(0.3, 300), ...chunks(0.005, 400), ...chunks(0.3, 400), ...chunks(0.005, 900)])
  const end = v.find((x) => x.v === 'end')
  ok('400ms 换气不切断', !!end && end.at > 1800, end && end.at + 'ms')
}

// 5) 噪声底自适应 + 静音期不误报
{
  const t = new VadTracker()
  const before = t.noiseFloor
  for (const b of chunks(0.02, 1000)) t.observeIdle(b)
  ok('空闲期噪声底上抬', t.noiseFloor > before, before.toFixed(4) + ' → ' + t.noiseFloor.toFixed(4))
  const floors = []
  for (const b of chunks(0.5, 1000)) t.observeIdle(b)
  floors.push(t.noiseFloor)
  ok('噪声底有上限（不会被人声顶穿）', t.noiseFloor <= 0.05, t.noiseFloor.toFixed(4))
  ok('阈值随噪声底抬高', t.threshold() >= 0.02)
}

// 6) 有音乐残留（0.04）时仍能靠峰值比例判静默
{
  const t = new VadTracker()
  for (const b of chunks(0.04, 400)) t.observeIdle(b)
  const blocks = [...chunks(0.4, 600), ...chunks(0.04, 1200)]
  const v = run(t, blocks)
  ok('音乐残留下也能收工', v.some((x) => x.v === 'end'), JSON.stringify(v))
}

// 7) rms 基本正确
{
  ok('rms 静音为 0', rms(new Float32Array(64)) === 0)
  const amp = new Float32Array(512).fill(0.5)
  ok('rms 常幅 0.5 ≈ 0.5', Math.abs(rms(amp) - 0.5) < 1e-6, rms(amp).toFixed(4))
  ok('rms 空输入为 0', rms(new Float32Array(0)) === 0)
}

// 8) reset 回到初始态（每条指令独立计时）
{
  const t = new VadTracker()
  run(t, [...chunks(0.35, 500), ...chunks(0.005, 800)])
  t.reset()
  ok('reset 清掉说话/静默/峰值', t.speechMs === 0 && t.silenceMs === 0 && t.peak === 0 && !t.voiced)
  ok('reset 不清噪声底（跨指令继续学习）', t.noiseFloor > 0)
}

console.log('voice-vad: ' + checked + ' 项通过')
