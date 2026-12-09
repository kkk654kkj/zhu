'use strict'
/**
 * v2.8.90：本地声纹排他。
 *
 * 只在用户本地 userData 存不可逆声纹向量，不存原始音频、不联网、不随安装包分发。
 * 未生成 owner profile 时不启用；一旦启用，非本人唤醒直接静默丢弃。
 */
const fs = require('fs')
const path = require('path')

const MODEL_FILE = '3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx'
const PROFILE_FILE = 'voice-speaker.json'
const DEFAULT_THRESHOLD = 0.82 // 极严：宁可本人多说几遍

function modelPath(app) {
  if (app && app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', 'src', 'assets', 'voice', 'speaker', MODEL_FILE)
  }
  return path.join((app && app.getAppPath ? app.getAppPath() : process.cwd()), 'src', 'assets', 'voice', 'speaker', MODEL_FILE)
}

function profilePath(app) {
  const dir = app && app.getPath ? app.getPath('userData') : process.cwd()
  return path.join(dir, PROFILE_FILE)
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / Math.sqrt(na * nb)
}

class SpeakerVerifier {
  constructor(opts = {}) {
    this.app = opts.app
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.sherpa = null
    this.extractor = null
    this.profile = null
    this.loading = null
    this.error = null
    this.enabled = false
  }

  get threshold() {
    return this.profile && Number.isFinite(this.profile.threshold)
      ? this.profile.threshold
      : DEFAULT_THRESHOLD
  }

  hasProfile() {
    try { return fs.existsSync(profilePath(this.app)) } catch { return false }
  }

  ensureReady() {
    if (!this.hasProfile()) {
      this.enabled = false
      return Promise.resolve(false)
    }
    if (this.extractor && this.profile) {
      this.enabled = true
      return Promise.resolve(true)
    }
    if (this.loading) return this.loading
    // v2.8.94：只在真正加载模型时打一条；放这里避免每次 score() 都刷日志
    this.log('[speaker] ensureReady profile=' + profilePath(this.app))
    this.loading = (async () => {
      try {
        this.sherpa = require('sherpa-onnx-node')
        const p = profilePath(this.app)
        this.profile = JSON.parse(fs.readFileSync(p, 'utf8'))
        if (!this.profile || !Array.isArray(this.profile.centroid) || !this.profile.centroid.length) {
          throw new Error('声纹档案为空')
        }
        const cfg = {
          model: modelPath(this.app),
          numThreads: 1,
          provider: 'cpu',
          debug: 0
        }
        this.extractor = new this.sherpa.SpeakerEmbeddingExtractor(cfg)
        this.enabled = true
        this.error = null
        this.log('[speaker] 声纹排他已启用（本地特征，阈值 ' + this.threshold.toFixed(2) + '）')
        return true
      } catch (err) {
        this.error = (err && err.message) || String(err)
        this.enabled = false
        this.log('[speaker] 声纹加载失败：' + this.error)
        return false
      } finally {
        this.loading = null
      }
    })()
    return this.loading
  }

  /**
   * v2.8.91：提取本人相似度分数（0~1，或 null=无法校验）。
   * v2.8.90 成品实测踩坑：compute(stream) 默认 enableExternalBuffer=true，
   * C++ 用 napi external ArrayBuffer 包返回值，Electron 主进程直接抛
   * 「External buffers are not allowed」→ 每次校验都失败 → fail-open 全放行，
   * 声纹排他等于没开。这里固定传 false 走拷贝路径，并抽出 score() 供
   * 唤醒/兜底/指令窗三条闸门共用。
   */
  async score(samples, sampleRate = 16000) {
    if (!this.hasProfile()) return null
    const ready = await this.ensureReady()
    if (!ready) return null
    if (!samples || samples.length < sampleRate * 0.25) return null
    try {
      const stream = this.extractor.createStream()
      stream.acceptWaveform({ sampleRate: Number(sampleRate) || 16000, samples })
      if (stream.inputFinished) stream.inputFinished()
      if (!this.extractor.isReady(stream)) return null
      const emb = this.extractor.compute(stream, false)
      return cosine(emb, this.profile.centroid)
    } catch (err) {
      this.log('[speaker] 提取失败：' + ((err && err.message) || err))
      return null
    }
  }

  /** @returns {Promise<boolean>} true=放行，false=非本人 */
  async isOwner(samples, sampleRate = 16000) {
    if (!this.hasProfile()) return true // 没建档时不拦，避免锁死用户
    // 样本太短提不出可靠特征：按非本人处理（保持 v2.8.90 语义）
    if (!samples || samples.length < (Number(sampleRate) || 16000) * 0.25) return false
    const sc = await this.score(samples, sampleRate)
    if (sc == null) return true // 模型/档案异常时 fail-open，但写日志
    const ok = sc >= this.threshold
    this.log('[speaker] score=' + sc.toFixed(4) + ' threshold=' + this.threshold.toFixed(2) + ' ' + (ok ? 'pass' : 'reject'))
    return ok
  }
}

module.exports = { SpeakerVerifier, modelPath, profilePath, cosine, DEFAULT_THRESHOLD }
