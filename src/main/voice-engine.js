'use strict'
/**
 * 离线语音引擎（master 本地版专用）。
 *
 * 设计要点：
 *  - 模型与原生 addon 全部本地，运行时零网络；加载失败只发状态，不让主进程崩。
 *  - KWS 常驻听唤醒词；命中后开 4 秒指令窗；点击挂件另开 5 秒指令窗。
 *  - 音频由渲染层 getUserMedia 采成 16kHz 单声道 Float32 后经 IPC 送进来。
 *  - 指令解析走 voice-intent.js（纯规则），不经过任何大模型。
 */
const path = require('path')
const { parseVoiceCommand } = require('./voice-intent')

const SAMPLE_RATE = 16000
const CMD_WINDOW_MS = 6000
// v2.8.66：点挂件后用户常会先想一下再说，5 秒太紧（实测出现「没听清」）；放宽到 8 秒。
const CLICK_WINDOW_MS = 8000
const MAX_BUFFER_SAMPLES = SAMPLE_RATE * 8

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
    // 档位越高越灵敏：boost 越大、阈值越低。两者都留余量给单字「猪」。
    const level = this.sensitivity
    return {
      keywordsScore: +(0.8 + level * 0.32).toFixed(2),
      keywordsThreshold: +(0.38 - level * 0.045).toFixed(3)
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
        this.cmdChunks.shift()
        this.cmdSamples -= samples.length
      }
      return
    }
    if (!this.wakeEnabled) return
    if (Date.now() - this.lastCommandAt < 1200) return
    try {
      this.kwsStream.acceptWaveform({ sampleRate: Number(sampleRate) || SAMPLE_RATE, samples })
      let guard = 0
      while (this.kws.isReady(this.kwsStream) && guard++ < 32) {
        this.kws.decode(this.kwsStream)
        const r = this.kws.getResult(this.kwsStream)
        if (r && r.keyword) { this.onWake(r.keyword); break }
      }
    } catch (err) {
      this.log('[voice] KWS 解码失败: ' + ((err && err.message) || err))
    }
  }

  onWake(keyword) {
    this.beginCommand('wake')
    this.emit('voice:wake', { keyword })
  }

  beginCommand(mode, ms = CMD_WINDOW_MS) {
    this.cancelCommand()
    this.mode = mode
    this.cmdChunks = []
    this.cmdSamples = 0
    this.status('listening', { source: mode })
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
    if (this.mode !== 'idle') {
      this.mode = 'idle'
      this.lastCommandAt = Date.now()
      this.status('ready')
    }
  }

  async finishCommand() {
    this.cmdTimer = null
    const mode = this.mode
    const chunks = this.cmdChunks
    const samples = this.cmdSamples
    this.mode = 'idle'
    this.cmdChunks = []
    this.cmdSamples = 0
    this.lastCommandAt = Date.now()

    if (!this.ready || !this.asr || samples < SAMPLE_RATE * 0.3) {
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
    this.status('ready')
  }
}

module.exports = { VoiceEngine, assetsDir, SAMPLE_RATE }
