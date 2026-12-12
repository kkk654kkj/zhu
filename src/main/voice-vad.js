'use strict'
/**
 * 语音端点检测（纯函数 + 纯状态机，无 Electron / 模型依赖）。
 *
 * v2.8.71 背景：旧版指令窗只有「到点才识别」一条出口（6 秒 / 8 秒），
 * 用户说完「上一首」要等整窗跑完才执行，主观上就是「上一首不灵敏」，
 * 而且等待期间新曲已经播过 3 秒，prev 的「超过 3 秒回本曲开头」规则
 * 反而把「上一首」变成了「重播本曲」。
 *
 * 这里只做两件事：
 *  1. rms()：单块 PCM 的能量；
 *  2. VadTracker：说完了就立刻给信号（静默 endSilenceMs），一直没说话就提前收工。
 * 阈值自适应：安静时按噪声底算，吵闹 / 有音乐残留时按峰值比例算，避免永远等满整窗。
 */

const SAMPLE_RATE = 16000

const DEFAULT_OPTS = {
  // 说完后静默多久判定「这句说完了」。700ms 能跨过句中的自然换气，又不至于让用户干等。
  endSilenceMs: 700,
  // 至少说过这么久才允许被静默收工，避免一声咳嗽就把窗口关掉。
  minSpeechMs: 200,
  // 唤醒后一直没人说话：提前收工，不用干等整窗。
  noSpeechMs: 3200,
  // 噪声底初值 / 上下限：太小会把风扇声当人声，太大则听不到轻声。
  floorInit: 0.012,
  floorMin: 0.004,
  floorMax: 0.05,
  // 噪声底跟随速度（每块 EMA 系数）：往上慢、往下快
  floorAdapt: 0.04,
  floorDownAdapt: 0.35,
  // 噪声底倍数：人声要比背景高这么多才算说话
  floorFactor: 2.2,
  // 峰值比例：有音乐残留时，静默判据跟着「本窗最大声」走
  peakFactor: 0.22,
  peakDecay: 0.995,
  // 绝对上限：再吵也不把阈值抬到人声之上
  thrMax: 0.5
}

function rms(samples) {
  if (!samples || !samples.length) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return Math.sqrt(sum / samples.length)
}

class VadTracker {
  constructor(opts = {}) {
    this.opts = Object.assign({}, DEFAULT_OPTS, opts)
    this.noiseFloor = this.opts.floorInit
    this.reset()
  }

  reset() {
    this.speechMs = 0
    this.silenceMs = 0
    this.peak = 0
    this.rmsPeak = 0
    this.voiced = false
    this.elapsedMs = 0
    this.done = null // 'end' | 'timeout'：判定过一次就不再重复报
  }

  /**
   * 仅在空闲（只听唤醒词）时更新噪声底，指令窗内不更新，否则人声会把自己算成背景。
   *
   * v2.8.101b：**上行必须慢且有限**。旧版对每块无差别 EMA，人声一开始就被当成背景吸进
   * noiseFloor —— 实测 TTS「小猪」这种 1.4 秒短句，第 0.4 秒 noiseFloor 就从 0.0115 冲到
   * 0.0443、门限顶到封顶值，嗓门最大的那几个块被门控切掉，流式模型只拿到半句，全程不出字。
   * 现在只在「这一块不像人声」时才允许往上跟（r < floor*1.6），往下永远跟得快，
   * 这样噪声变小能立刻恢复灵敏，人声不会再污染底噪。
   */
  observeIdle(samples) {
    const r = rms(samples)
    const o = this.opts
    if (r < this.noiseFloor * 1.6) {
      // v2.8.101b：往下要**快**。floorInit 0.012 比安静房间实测底噪（0.006~0.008）
      // 高，若按 floorAdapt=0.04 慢慢降，要 2.5 秒才降到能听见远场人声，
      // 这期间语音被判成「没在说话」、指令窗只能等整窗超时（实测 970ms 才好）。
      // 往下用 floorDownAdapt=0.35（约 6 块、0.4 秒到位），往上仍旧走 floorAdapt=0.04。
      const k = r < this.noiseFloor ? (o.floorDownAdapt || 0.35) : o.floorAdapt
      let next = this.noiseFloor * (1 - k) + r * k
      if (next < o.floorMin) next = o.floorMin
      if (next > o.floorMax) next = o.floorMax
      this.noiseFloor = next
    }
    return r
  }

  threshold() {
    const o = this.opts
    const byFloor = this.noiseFloor * o.floorFactor
    const byPeak = this.peak * o.peakFactor
    const thr = byPeak > byFloor ? byPeak : byFloor
    return Math.min(o.thrMax, thr)
  }

  /**
   * v2.8.101b：指令窗专用门限——**只看噪声底，不掺本窗峰值**。
   *
   * 旧版 threshold() 取 max(noiseFloor×2.2, peak×0.22)，而指令窗里那一块是 AGC 抬过的
   * 最大块（实测 peak 0.289），peak×0.22 = 0.064 远高于远场人声 0.024 —— 整句只有 3 块
   * 算「说话」，speechMs 192ms 卡在 minSpeechMs=200 之下，VAD 永远不给 'end'，
   * 只能等 6 秒整窗或 3.2 秒无声超时（实测响应 836~970ms）。
   * 只按噪声底算（底噪往下跟得很快，约 0.4 秒降到 0.006 → 门限 0.013）就能把
   * 0.0175~0.024 的人声块全认成说话。
   */
  thresholdForCommand() {
    const o = this.opts
    const byFloor = this.noiseFloor * o.floorFactor
    // 本窗最大声的 45%：有音乐残留/底噪较高时（背景 RMS 0.028、人声 0.283）
    // 只按噪声底算会把背景也当成说话，静默永远不累积 → 收不了工。
    // 取「本窗实测最大 RMS」而不是瞬时峰值：远场人声的瞬时峰值能到 RMS 的 10 倍以上
    // （AGC 抬过的块 peak 0.289 而 RMS 只有 0.024），用峰值比例会把门限顶到人声之上。
    const byPeak = this.rmsPeak * 0.45
    return Math.min(0.06, Math.max(o.floorMin * 2, byFloor, byPeak))
  }

  /**
   * 指令窗内喂一块 PCM。
   * @returns {'end'|'timeout'|null} end=说完了可以立刻识别；timeout=一直没人说话
   */
  observeCommand(samples, sampleRate = SAMPLE_RATE) {
    const o = this.opts
    if (this.done) return null
    const dt = (samples && samples.length ? samples.length : 0) / (Number(sampleRate) || SAMPLE_RATE) * 1000
    this.elapsedMs += dt
    const r = rms(samples)
    if (r > this.peak) this.peak = r
    else this.peak *= o.peakDecay
    if (r > this.rmsPeak) this.rmsPeak = r
    else this.rmsPeak *= o.peakDecay

    if (r >= this.thresholdForCommand()) {
      this.voiced = true
      this.speechMs += dt
      this.silenceMs = 0
      return null
    }
    if (this.voiced) {
      this.silenceMs += dt
      if (this.silenceMs >= o.endSilenceMs && this.speechMs >= o.minSpeechMs) {
        this.done = 'end'
        return 'end'
      }
      return null
    }
    if (this.elapsedMs >= o.noSpeechMs) {
      this.done = 'timeout'
      return 'timeout'
    }
    return null
  }
}

module.exports = { rms, VadTracker, DEFAULT_OPTS, SAMPLE_RATE }
