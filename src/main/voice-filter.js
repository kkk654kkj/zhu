'use strict'
/**
 * v2.8.89：指令窗声学前端（纯函数，无模型依赖）。
 *
 * 旧的 applyGate 是「帧 RMS 低于阈值就×0.15」的硬门：
 * 低信噪比时会把人声也砍掉七成（v2.8.79 踩过）。这里改成两级软处理：
 *   ① 一阶高通去直流/风扇低频；
 *   ② 20ms 帧按「相对噪声底的超出量」给连续增益，而不是二值开关。
 * 增益做 attack/release 平滑，避免帧间跳变带来咔哒声；整段太安静时原样返回。
 */
const FRAME = 320 // 20ms @ 16k

function dcBlock(samples, alpha = 0.995) {
  if (!samples || samples.length < 2) return samples
  const out = new Float32Array(samples.length)
  let prevIn = samples[0]
  let prevOut = 0
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i]
    const y = alpha * (prevOut + x - prevIn)
    out[i] = y
    prevIn = x
    prevOut = y
  }
  return out
}

/**
 * 软增益闸门。
 * @returns {{samples: Float32Array, ratio:number, avgGain:number}}
 */
function softGate(samples, noiseFloor = 0.012, opts = {}) {
  const wav = samples instanceof Float32Array ? samples : new Float32Array(samples || [])
  if (!wav.length) return { samples: wav, ratio: 1, avgGain: 1 }

  const floor = Math.max(0.004, Number(noiseFloor) || 0.012)
  const minGain = opts.minGain == null ? 0.18 : opts.minGain
  const k = opts.factor == null ? 1.35 : opts.factor
  const attack = opts.attack == null ? 1 : opts.attack
  const release = opts.release == null ? 1 : opts.release
  const threshold = Math.max(floor * k, 0.008)

  let peak = 0
  for (let i = 0; i < wav.length; i++) {
    const a = Math.abs(wav[i])
    if (a > peak) peak = a
  }
  // 和旧门一致：整段太小（轻声说话）就不处理，宁可吵也别掐死人声。
  if (peak < 0.03) return { samples: wav, ratio: 1, avgGain: 1 }

  const out = new Float32Array(wav.length)
  let smooth = 1
  let kept = 0
  let gainSum = 0
  let frames = 0
  for (let s = 0; s < wav.length; s += FRAME) {
    const end = Math.min(s + FRAME, wav.length)
    let sum = 0
    for (let i = s; i < end; i++) sum += wav[i] * wav[i]
    const rms = Math.sqrt(sum / Math.max(1, end - s))
    let target = 1
    if (rms < threshold) {
      // 噪声底附近留一段死区：帧能量只比 floor 高一点点仍当噪声，避免切窗瞬间那帧漏进来。
      const t = rms <= floor * 1.5 ? 0 : (rms - floor * 1.5) / Math.max(1e-6, threshold - floor * 1.5)
      target = minGain + (1 - minGain) * Math.max(0, Math.min(1, t))
    }
    smooth += (target > smooth ? attack : release) * (target - smooth)
    if (smooth > 0.7) kept += end - s
    gainSum += smooth
    frames++
    for (let i = s; i < end; i++) out[i] = wav[i] * smooth
  }
  const ratio = kept / wav.length
  if (ratio < 0.15) return { samples: wav, ratio: 1, avgGain: 1 }
  return { samples: out, ratio, avgGain: gainSum / Math.max(1, frames) }
}

/** 指令窗识别前统一走这里；输出仍是可直接喂 ASR 的 16kHz Float32。 */
function prepareCommandAudio(samples, noiseFloor) {
  if (!samples || !samples.length) return { samples, ratio: 1, avgGain: 1 }
  const dc = dcBlock(samples)
  return softGate(dc, noiseFloor)
}

module.exports = { dcBlock, softGate, prepareCommandAudio, FRAME }
