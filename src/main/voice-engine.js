'use strict'
/**
 * 离线语音引擎（master 本地版专用）。
 *
 * 设计要点：
 *  - 模型与原生 addon 全部本地，运行时零网络；加载失败只发状态，不让主进程崩。
 *  - KWS 常驻听唤醒词；命中后开指令窗；点击挂件另开一个更长的指令窗。
 *  - 指令窗不再「到点才识别」：说完静默 700ms 就立刻收工识别（voice-vad.js），
 *    整窗时长只是兜底上限，避免用户说完还要干等 6~8 秒（v2.8.71）。
 *  - 音频由渲染层 getUserMedia 采成 16kHz 单声道 Float32 后经 IPC 送进来。
 *  - 指令解析走 voice-intent.js（纯规则），不经过任何大模型。
 */
const path = require('path')
const { parseVoiceCommand } = require('./voice-intent')
const { VadTracker, SAMPLE_RATE } = require('./voice-vad')

const CMD_WINDOW_MS = 6000
// v2.8.66：点挂件后用户常会先想一下再说，5 秒太紧（实测出现「没听清」）；放宽到 8 秒。
const CLICK_WINDOW_MS = 8000
const MAX_BUFFER_SAMPLES = SAMPLE_RATE * 8
// v2.8.71：一条指令收工后只锁 0.4 秒唤醒，连说两句（「下一首」→「上一首」）不用干等。
const WAKE_LOCKOUT_MS = 400

function assetsDir(app) {
  if (app && app.isPackaged) {
    // 模型放在 app.asar.unpacked；ONNX Runtime 的 C++ 读文件走不到 asar 虚拟文件系统
    return path.join(process.resourcesPath, 'app.asar.unpacked', 'src', 'assets', 'voice')
  }
  return path.join(app.getAppPath(), 'src', 'assets', 'voice')
}

class VoiceEngine {
  constructor(opts = {}) {
    this.app = opts.app
    this.emit = typeof opts.emit === 'function' ? opts.emit : () => {}
    this.getSettings = typeof opts.getSettings === 'function' ? opts.getSettings : () => ({})
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.sherpa = null
    this.kws = null
    this.asr = null
    this.kwsStream = null
    this.ready = false
    this.loading = null
    this.enabled = false
    this.wakeEnabled = true
    this.sensitivity = 5
    this.mode = 'idle' // idle | wake | click
    this.cmdChunks = []
    this.cmdSamples = 0
    this.cmdTimer = null
    this.finishing = false
    this.vad = new VadTracker()
    this.lastCommandAt = 0
    this.error = null
  }

  status(state, extra = {}) {
    this.emit('voice:status', Object.assign({
      state,
      ready: this.ready,
      enabled: this.enabled,
      wakeEnabled: this.wakeEnabled,
      mode: this.mode,
      error: this.error
    }, extra))
  }

  applySettings(s = {}) {
    const v = s.voice || {}
    this.enabled = v.enabled !== false
    this.wakeEnabled = v.wakeEnabled !== false
    this.sensitivity = Math.min(5, Math.max(1, Number(v.sensitivity) || 3))
    if (this.enabled) this.start()
    else this.stop()
  }

  scoreConfig() {
    // 档位越高越灵敏：boost 越大、阈值越低（阈值越低越好触发）。
    //
    // v2.8.71 实测（真机录音「猪切割」逐档回放，keywords.txt 四条唤醒词）：
    //   boost ≤2.8 时阈值 0.02~0.3 都能命中单字「猪」；
    //   boost 一旦到 3.2，四条全部哑火 —— 加权过猛反而把关键词路径顶死。
    // 所以 5 档上限压在 2.6，靠「阈值更低」换灵敏度，而不是继续堆 boost。
    const level = this.sensitivity
    return {
      keywordsScore: +(0.9 + level * 0.34).toFixed(2),
      keywordsThreshold: +(0.42 - level * 0.075).toFixed(3)
    }
  }

  async ensureReady() {
    if (this.ready) return true
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        this.status('loading')
        // 原生 addon 只在实际启用时加载：不启用语音的用户零开销、零风险
        this.sherpa = require('sherpa-onnx-node')
        const root = assetsDir(this.app)
        const kwsDir = path.join(root, 'kws')
        const asrDir = path.join(root, 'asr')
        const kwsCfg = {
          featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
          modelConfig: {
            transducer: {
              encoder: path.join(kwsDir, 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
              decoder: path.join(kwsDir, 'decoder-epoch-12-avg-2-chunk-16-left-64.onnx'),
              joiner: path.join(kwsDir, 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx')
            },
            tokens: path.join(kwsDir, 'tokens.txt'),
            numThreads: 1,
            provider: 'cpu',
            debug: 0
          },
          keywordsFile: path.join(kwsDir, 'keywords.txt'),
          ...this.scoreConfig()
        }
        const asrCfg = {
          featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
          modelConfig: {
            paraformer: { model: path.join(asrDir, 'model.int8.onnx') },
            tokens: path.join(asrDir, 'tokens.txt'),
            numThreads: 2,
            provider: 'cpu',
            debug: 0
          }
        }
        this.kws = new this.sherpa.KeywordSpotter(kwsCfg)
        this.kwsStream = this.kws.createStream()
        this.asr = await this.sherpa.OfflineRecognizer.createAsync(asrCfg)
        this.error = null
        this.ready = true
        this.log('[voice] 模型加载完成（KWS + Paraformer int8，纯离线）')
        this.status('ready')
        return true
      } catch (err) {
        this.error = (err && err.message) || String(err)
        this.ready = false
        this.log('[voice] 模型加载失败: ' + this.error)
        this.status('error')
        return false
      } finally {
        this.loading = null
      }
    })()
    return this.loading
  }

  start() {
    // 注意：applySettings 先把 enabled 置 true 再调这里，所以不能靠 enabled 早退，
    // 否则冷启动永远不会走 ensureReady（v2.8.65 实测踩到）。
    this.enabled = true
    this.error = null
    this.ensureReady()
  }

  stop() {
    this.enabled = false
    this.cancelCommand()
    if (this.kwsStream) {
      try { this.kws.reset(this.kwsStream) } catch { /* 模型未就绪时忽略 */ }
    }
    this.status('off')
  }

  setWakeEnabled(on) {
    this.wakeEnabled = !!on
    this.status(this.enabled ? 'ready' : 'off')
  }

  setSensitivity(level) {
    this.sensitivity = Math.min(5, Math.max(1, Number(level) || 3))
    // 重建 spotter 才能换 boost/阈值；不重新加载 ASR。
    this.kws = null
    this.kwsStream = null
    this.ready = false
    this.ensureReady()
  }

  /** 渲染层送来的 16kHz 单声道 PCM */
  feed(input, sampleRate = SAMPLE_RATE) {
    if (!this.enabled || !this.ready) return
    const samples = input instanceof Float32Array ? input : new Float32Array(input || [])
    if (!samples.length) return
    if (this.mode !== 'idle') {
      this.cmdChunks.push(samples)
      this.cmdSamples += samples.length
      if (this.cmdSamples > MAX_BUFFER_SAMPLES) {
        // 旧版这里减的是「新块」长度，环形缓冲对不上，顺手修正
        const dropped = this.cmdChunks.shift()
        this.cmdSamples -= dropped ? dropped.length : 0
      }
      // v2.8.71：说完就收工。不等整窗，指令延迟从 6~8 秒降到 ~1 秒
      const verdict = this.vad.observeCommand(samples, sampleRate)
      if (verdict === 'end' || verdict === 'timeout') this.finishCommand()
      return
    }
    if (!this.wakeEnabled) return
    this.vad.observeIdle(samples)
    if (Date.now() - this.lastCommandAt < WAKE_LOCKOUT_MS) return
    try {
      this.kwsStream.acceptWaveform({ sampleRate: Number(sampleRate) || SAMPLE_RATE, samples })
      let guard = 0
      while (this.kws.isReady(this.kwsStream) && guard++ < 32) {
        this.kws.decode(this.kwsStream)
        const r = this.kws.getResult(this.kwsStream)
        if (r && r.keyword) { this.onWake(r.keyword); break }
      }
      // v2.8.72：这里本来想做「每 20 秒静音处轮换流」，实测反而更差（白噪背景 4 轮只剩 1 轮命中，
      // 不轮换是 2 轮）—— 轮换会切断正在说的词。所以定时轮换作废，只保留「唤醒命中 / 指令收工」两处换流。
    } catch (err) {
      this.log('[voice] KWS 解码失败: ' + ((err && err.message) || err))
    }
  }

  /** 换一条干净的 KWS 流（旧流跑久了会漏检，见 onWake 注释里的实测） */
  rotateKws() {
    if (!this.kws) return
    try {
      this.kwsStream = this.kws.createStream()
    } catch { /* 模型刚重建时忽略 */ }
  }

  onWake(keyword) {
    // v2.8.71：唤醒命中后必须换一条**新的** KWS 流。
    // 实测（真机录音「猪切割」连喂 4 遍，见 .tmp/kws-freshstream.js 结论）：
    //   同一条流命中过一次之后，后续整段音频全部漏检（P1 中、P2/P3 全哑，P4 才偶发恢复）；
    //   kws.reset(stream) 也不管用（复位 + 垫 1 秒静音照样漏），只有 createStream() 换新流才 4/4 全中。
    // 这就是「喊了猪没反应、要喊好几遍」的主因 —— 每成功唤醒一次，下一次就更容易漏。
    this.rotateKws()
    this.beginCommand('wake')
    this.emit('voice:wake', { keyword })
  }

  beginCommand(mode, ms = CMD_WINDOW_MS) {
    this.cancelCommand()
    this.mode = mode
    this.cmdChunks = []
    this.cmdSamples = 0
    this.finishing = false
    this.vad.reset()
    this.status('listening', { source: mode })
    // 整窗只是兜底：正常情况下 VAD 会在 700ms 静默后先收工
    this.cmdTimer = setTimeout(() => this.finishCommand(), ms)
  }

  clickTalk() {
    if (!this.enabled) {
      this.status('off')
      return
    }
    this.ensureReady().then((ok) => {
      if (!ok) return
      this.beginCommand('click', CLICK_WINDOW_MS)
    })
  }

  cancelCommand() {
    if (this.cmdTimer) { clearTimeout(this.cmdTimer); this.cmdTimer = null }
    this.cmdChunks = []
    this.cmdSamples = 0
    this.finishing = false
    if (this.vad) this.vad.reset()
    if (this.mode !== 'idle') {
      this.mode = 'idle'
      this.lastCommandAt = Date.now()
      this.status('ready')
    }
  }

  async finishCommand() {
    // VAD 收工与兜底定时器、以及 cancelCommand 都可能撞在一起：
    // 旧版这里不清 clearTimeout，端点提前收工后定时器还会再跑一次，白白多发一条「没听清」。
    if (this.finishing) return
    this.finishing = true
    if (this.cmdTimer) { clearTimeout(this.cmdTimer); this.cmdTimer = null }
    const mode = this.mode
    const chunks = this.cmdChunks
    const samples = this.cmdSamples
    this.mode = 'idle'
    this.cmdChunks = []
    this.cmdSamples = 0
    this.vad.reset()
    this.lastCommandAt = Date.now()

    if (!this.ready || !this.asr || samples < SAMPLE_RATE * 0.3) {
      this.finishing = false
      this.emit('voice:recognized', { text: '', intent: { action: 'empty' }, source: mode })
      this.status('ready')
      return
    }
    try {
      const merged = new Float32Array(samples)
      let at = 0
      for (const c of chunks) { merged.set(c, at); at += c.length }
      const stream = this.asr.createStream()
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: merged })
      const result = this.asr.decodeAsync
        ? await this.asr.decodeAsync(stream)
        : (this.asr.decode(stream), this.asr.getResult(stream))
      const text = (result && result.text) || ''
      const intent = parseVoiceCommand(text)
      this.log('[voice] ' + mode + ' → ' + JSON.stringify(text))
      this.emit('voice:recognized', { text, intent, source: mode })
    } catch (err) {
      this.log('[voice] ASR 失败: ' + ((err && err.message) || err))
      this.emit('voice:recognized', { text: '', intent: { action: 'error' }, source: mode })
    }
    this.finishing = false
    // v2.8.72：一条指令收完就换干净流，下一次唤醒不用背着上一句的残留
    this.rotateKws()
    this.status('ready')
  }
}

module.exports = { VoiceEngine, assetsDir, SAMPLE_RATE }
