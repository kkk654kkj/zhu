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
    this.log('[speaker] ensureReady profile=' + profilePath(this.app))
    if (!this.hasProfile()) {
      this.enabled = false
      return Promise.resolve(false)
    }
    if (this.extractor && this.profile) {
      this.enabled = true
      return Promise.resolve(true)
    }
    if (this.loading) return this.loading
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

  /** @returns {Promise<boolean>} true=放行，false=非本人 */
  async isOwner(samples, sampleRate = 16000) {
    if (!this.hasProfile()) return true // 没建档时不拦，避免锁死用户
    const ready = await this.ensureReady()
    if (!ready) return true // 模型/档案异常时 fail-open，但写日志
    if (!samples || samples.length < sampleRate * 0.25) return false
    try {
      const stream = this.extractor.createStream()
      stream.acceptWaveform({ sampleRate: Number(sampleRate) || 16000, samples })
      if (stream.inputFinished) stream.inputFinished()
      if (!this.extractor.isReady(stream)) return false
      const emb = this.extractor.compute(stream)
      const score = cosine(emb, this.profile.centroid)
      const ok = score >= this.threshold
      this.log('[speaker] score=' + score.toFixed(4) + ' threshold=' + this.threshold.toFixed(2) + ' ' + (ok ? 'pass' : 'reject'))
      return ok
    } catch (err) {
      this.log('[speaker] 校验失败：' + ((err && err.message) || err))
      return true
    }
  }
}

module.exports = { SpeakerVerifier, modelPath, profilePath, cosine, DEFAULT_THRESHOLD }
