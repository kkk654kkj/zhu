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
const { parseVoiceCommand, hasWakeWord, hasWakeIn, hasWakeLoose, wakeWordOf, normalize } = require('./voice-intent')
const { VadTracker, SAMPLE_RATE } = require('./voice-vad')
const VOICE_MODEL = require('./voice-classifier')
const VOICE_FILTER = require('./voice-filter')
const VOICE_SPEAKER = require('./voice-speaker')

const CMD_WINDOW_MS = 6000
// v2.8.66：点挂件后用户常会先想一下再说，5 秒太紧（实测出现「没听清」）；放宽到 8 秒。
const CLICK_WINDOW_MS = 8000
const MAX_BUFFER_SAMPLES = SAMPLE_RATE * 8
// v2.8.71：一条指令收工后只锁 0.4 秒唤醒，连说两句（「下一首」→「上一首」）不用干等。
const WAKE_LOCKOUT_MS = 250

// v2.8.92：执行闸门灰区宽度。拦截线 = 档案阈值 - 这个值。
// 真机实测本人分数 0.2~0.45、纯背景 0.09~0.2 → 0.25（0.60-0.35）起步，
// 日志攒够真实分布后再收紧；不许直接改档案阈值（那是安静口令校准的基准）。
const SPK_GATE_DELTA = 0.35
// v2.8.95：灰区宽度。score 落在 [拦截线, 拦截线+0.10) 时只放行精确命中（exact），
// window/model 等低置信证据必须 score ≥ 拦截线+0.10（即 0.35）才放行。
const SPK_GREY_BAND = 0.10

/* v2.8.73：整句识别兜底。
 * 单字「猪」在 3.3M KWS 模型上本来就难（60~120ms 音频，跟 竹/主/住/逐 高度混淆）。
 * 所以空闲时另开一条「VAD 切句 → Paraformer 识别 → 看有没有喊它」的兜底：
 * KWS 漏了的「猪，下一首」，靠整句识别还能抓到。代价是每段人声多一次 ASR（约 100~200ms）。
 * 没喊它的一律静默丢弃（不弹「没听懂」），并且连续空转会自动降温拉长间隔。 */
const FB_MIN_SPEECH_MS = 180
const FB_MAX_SPEECH_MS = 2800
const FB_END_SILENCE_MS = 400
const FB_PREROLL_SAMPLES = SAMPLE_RATE * 0.3
const PRE_ROLL_SAMPLES = SAMPLE_RATE * 0.4

/* v2.8.97：唤醒复核（KWS 幻觉闸门）。
 * 问题：KWS 词表里已经没有单音节「猪」，但实测它仍会把**单独一声 zhu** 解码成
 * 两音节词（score=1.24 时 10 段单字猪里 2 段报「小猪」，详见 test/_probe/kws-sweep.mjs）。
 * 这是 3.3M 小模型的固有幻觉，阈值调不动：1.24→2/10、1.58→1/10 且正例开始漏、1.92→4~7/10。
 *
 * 对策：KWS 命中后不直接开窗，先拿「命中瞬间最近 1.2 秒音频」跑一次 Paraformer 复核，
 * 认出句首是「小猪/猪猪」这种两音节唤醒形态才开窗。实测（test/_probe/confirm-ring.mjs）：
 *   窗=1.2s、命中即复核 → 单字猪 0/3 误放过、两音节正例 10/10 全中；
 *   窗=1.2s 但延后 250ms → 正例误拒 6/10（音频尾巴混进杂音）；
 *   窗=1.5s 延后 350ms → 正例误拒 1/10。
 * 所以取「1.2s + 命中即复核」。复核 ASR 只要 20~30ms，代价可忽略。
 * 截断实测（test/_probe/confirm-len.mjs）：短于 0.5s 的片段识别不稳（0.4s 还是「小镇/祝中国」），
 * 1.2s 窗足够覆盖唤醒词本体 + 前后余量。 */
const CONFIRM_WINDOW_SAMPLES = SAMPLE_RATE * 1.2
// 单字唤醒吃的是「分帧对齐」的运气：同一段录音只改前置静音，单流只中 6/10。
// 多开几条时间轴错开的流，各抽一次签（实测 2 条 8/10、3 条 9/10、4 条 10/10）。
// 一条流每分钟音频只花 ~0.8% CPU，四条也就 3~4%，很划算。
const KWS_STAGGERS = [0, 120, 240, 360]

/* v2.8.75：软件增益（AGC）。
 * 笔记本内置麦在 0.5~1m 外常常只有 RMS 0.01~0.03，KWS 与 Paraformer 都会明显变差。
 * 这里按「最近一段时间的最大音量」把信号抬到约 0.12 的目标电平，只在确实小的时候抬，
 * 抬升上限 ×6，慢速平滑（避免忽大忽小），并且抬完做硬限幅防破音。 */
const AGC_TARGET = 0.12
const AGC_MAX = 12
// 抬升后峰值不许超过这个（留 5% 余量给后面的限幅）
const AGC_PEAK_CEIL = 0.95
const AGC_MIN_LEVEL = 0.008
const AGC_DECAY = 0.99
// 两次兜底识别之间至少隔 0.7 秒。原先是「空转就翻倍降温」，实测反而把真正的那一句饿死了
// （噪声小段先吃掉配额，2 秒后的「猪」直接被跳过），所以改回固定间隔。
const FB_MIN_GAP_MS = 600
// v2.8.78：说完 250ms 就先试识别一次（ASR 只要 20ms），认出来了立刻执行，
// 不必等满 450ms 的端点。认不出就照常在 450ms 收工，等于白捡 200ms。
const SPECULATE_AT_MS = 250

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
    // v2.8.88：曲库二次核对。返回 null=曲库未就绪（不拦），数组=按相似度排序的候选。
    this.findSong = typeof opts.findSong === 'function' ? opts.findSong : null
    // v2.8.89：本地上下文（播放状态 / 最近动作 / 曲目数），只约束小模型的低置信结果。
    this.getContext = typeof opts.getContext === 'function' ? opts.getContext : null
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    // v2.8.90：本地声纹排他（档案只在 userData，未建档时自动关闭）。
    // 注意 this.log 必须先赋值，否则模块内日志会静默丢失。
    this.speaker = new VOICE_SPEAKER.SpeakerVerifier({ app: this.app, log: this.log })
    this.speakerBuf = []
    this.speakerBufSamples = 0
    this.sherpa = null
    this.kws = null
    this.asr = null
    this.kwsStream = null
    this.kwsStreams = null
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
    this.speculating = false
    this.preDecoded = null
    this.vad = new VadTracker({ endSilenceMs: 450 })
    this.lastCommandAt = 0
    // v2.8.73 整句识别兜底的状态
    this.fbBuf = []            // 预卷（说「猪」之前的 0.3s，避免切掉声母）
    this.fbBufSamples = 0
    this.fbSeg = []
    this.fbSpeechMs = 0
    this.fbSilenceMs = 0
    this.fbOn = false
    this.fbDrop = false
    this.fbBusy = false
    this.fbSpeculated = false
    this.fbGap = FB_MIN_GAP_MS
    this.lastFallbackAt = 0
    this.asrChain = Promise.resolve()
    this.fbPeak = 0
    this.micStat = { sum: 0, n: 0, max: 0, at: 0 }
    // v2.8.74：唤醒瞬间的前 0.4 秒音频。指令窗从这里起算，避免从词中间开始截，
    // 真机日志里出现过「什么了好贝」这种把声母切掉后的乱码。
    this.preRoll = []
    this.preRollSamples = 0
    // v2.8.97：唤醒复核用的环形缓冲（最近 1.2 秒），与 preRoll 分开——复核要更长的上下文
    this.confirmBuf = []
    this.confirmBufSamples = 0
    this.waking = false
    // v2.8.75 软件增益
    this.gain = 1
    this.gainLevel = 0
    this.error = null
  }

  status(state, extra = {}) {
    this.emit('voice:status', Object.assign({
      state,
      ready: this.ready,
      enabled: this.enabled,
      wakeEnabled: this.wakeEnabled,
      mode: this.mode,
      // v2.8.88：只在指令窗压低播放音量；唤醒前不 duck，免得把环境音判成轻声。
      duck: state === 'listening',
      error: this.error
    }, extra))
  }

  /**
   * v2.8.88 + v2.8.89：执行前的二次核对。
   *  ① strict 解析器只接受同音归一后的精确/高置信滑窗；
   *  ② strict 拒识时用本地小模型兜底（纯离线，不联网不上传）；
   *  ③ 小模型结果再过本地上下文闸门，只对低置信动作做约束；
   *  ④ 点歌用本地曲库再查一遍，查得到就规整到库内标题，查不到就不执行。
   *
   * v2.8.98：opts.afterWake —— 调用方已确认这句是「唤醒后的指令」（指令窗内 or
   * 兜底刚刚在同句里验到唤醒词），此时给 strictHit 放宽句首残留 1→3 字。
   * 真机实测窗内常出现「导朱侠一首」「小猪侠一首」，唤醒残渣占掉贴边余量后
   * 旧规则整条拒识，表现为「喊了、也应了，但没执行」。
   */
  resolveIntent(text, opts = {}) {
    let intent = parseVoiceCommand(text, { strict: true, afterWake: !!opts.afterWake })
    let fromModel = false
    if ((intent.action === 'unknown' || intent.action === 'empty') && VOICE_MODEL) {
      const guess = VOICE_MODEL.confident(text)
      if (guess && guess.action !== 'playSong') {
        intent = {
          action: guess.action,
          raw: text,
          how: 'model',
          model: { score: guess.score, margin: guess.margin }
        }
        fromModel = true
      }
    }
    if (fromModel) intent = this.applyContext(intent)

    if (intent.action !== 'playSong' || !this.findSong) return intent
    const rawQuery = String(intent.query || '')
    const query = rawQuery
      .replace(/^(那个|嗯|啊|哎|请|帮我|给我)+/, '')
      .replace(/(吧|啊|呀|哦|呢|嘛|啦|咯|的|了)+$/, '')
      .trim()
    if (!query) return Object.assign({}, intent, { action: 'unknown' })
    let found = null
    try { found = this.findSong(query) } catch { found = null }
    if (found === null || !Array.isArray(found)) return intent // 曲库未就绪：沿用原查询，别拦
    if (!found.length) return Object.assign({}, intent, { action: 'unknown', missSong: true })
    const best = found[0] || {}
    return Object.assign({}, intent, {
      query: best.title || query,
      match: { title: best.title || '', artist: best.artist || '', id: best.id || '' }
    })
  }

  /**
   * v2.8.89：上下文消歧。只约束小模型兜底，strict 精确命中永远直通。
   * 播放/暂停与当前状态矛盾时拒执行；空曲库时不猜切歌；快进/快退只在播放中有意义
   * （v2.8.91：「逐步推进」被小模型判成 seek，没放歌时不许动）。
   */
  applyContext(intent) {
    if (!this.getContext) return intent
    let ctx = {}
    try { ctx = this.getContext() || {} } catch { return intent }
    const recent = Array.isArray(ctx.recentActions) ? ctx.recentActions.slice(-3) : []
    const unknown = Object.assign({}, intent, { action: 'unknown', contextReject: true })
    if (intent.action === 'pause' && ctx.playing === false) return unknown
    if (intent.action === 'play' && ctx.playing === true && recent[recent.length - 1] !== 'pause') return unknown
    if ((intent.action === 'next' || intent.action === 'prev') && ctx.visibleCount === 0) return unknown
    if (intent.action === 'seek' && ctx.playing === false) return unknown
    return Object.assign({}, intent, { context: { playing: !!ctx.playing, recent: recent } })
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
    // 档位越高越灵敏：boost 固定在最优点、靠「阈值更低」换灵敏度。
    //
    // v2.8.71 实测（真机录音逐档回放，旧四词表含单字「猪」）：
    //   boost ≤2.8 时阈值 0.02~0.3 都能命中单字「猪」；boost 到 3.2 全部哑火。
    //
    // v2.8.96：fan-noise 误唤醒后把阈值下限抬到 0.12（最高档）、3 档默认 0.24。
    //
    // v2.8.97：唤醒词表去掉单字「猪」，改为六条双字以上唤醒词
    //（小猪小猪小猪 / 小猪小猪 / 小猪猪 / 猪猪猪 / 小猪 / 猪猪）。
    // 词更多 → 单条路径分配到的搜索预算更少，boost 曲线重扫：
    //   score=1.24 时 17/18（「猪猪」慢速漏），1.58 时 18/18，
    //   1.92 时 17/18，2.26/2.60 时也开始漏——boost 过高反而压掉长词。
    // 所以 boost 固定 1.58（实测最优），档位灵敏度全部交给阈值；
    // maxActivePaths 抬到 8（默认 4 会在六词表上漏检 3 例）。
    // 误唤醒面：10 段×12 秒白噪/风扇/音乐/敲击在本曲线下 0 次误唤醒。
    const level = Math.min(5, Math.max(1, Number(this.sensitivity) || 3))
    return {
      keywordsScore: 1.58,
      keywordsThreshold: +(0.27 - level * 0.03).toFixed(3),
      maxActivePaths: 8,
      numTrailingBlanks: 1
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
        // v2.8.78 修复：这里原本只建一条流，多流错位要等第一次唤醒后才生效
        //（rotateKws 才会建 KWS_STAGGERS 条）——首句唤醒等于白跑单流。
        this.rotateKws()
        this.asr = await this.sherpa.OfflineRecognizer.createAsync(asrCfg)
        this.error = null
        this.ready = true
        this.log('[voice] 模型加载完成（KWS + Paraformer int8，纯离线）')
        if (this.speaker) this.speaker.ensureReady().catch(() => {})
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
    if (this.kws && this.kwsStreams) {
      for (const st of this.kwsStreams) {
        try { this.kws.reset(st) } catch { /* 模型未就绪时忽略 */ }
      }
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
    this.kwsStreams = null
    this.ready = false
    this.ensureReady()
  }

  /** 渲染层送来的 16kHz 单声道 PCM */
  feed(input, sampleRate = SAMPLE_RATE) {
    if (!this.enabled || !this.ready) return
    let samples = input instanceof Float32Array ? input : new Float32Array(input || [])
    if (!samples.length) return
    samples = this.applyGain(samples)
    this.pushSpeakerBuf(samples)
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
      // v2.8.78：静默到 250ms 先偷跑一次识别，认得出就直接执行（省掉一半等待）
      else if (this.vad.voiced && this.vad.silenceMs >= SPECULATE_AT_MS) this.trySpeculate()
      return
    }
    if (!this.wakeEnabled) return
    const idleRms = this.vad.observeIdle(samples)
    this.noteMic(idleRms)
    if (Date.now() - this.lastCommandAt < WAKE_LOCKOUT_MS) return
    this.pushPreRoll(samples)
    this.pushConfirmBuf(samples)
    // 复核未回来之前不再重复触发 KWS 分支（同一句会被多条错位流各报一次）
    if (this.waking) return
    let woke = false
    try {
      const lists = this.kwsStreams || (this.kwsStream ? [this.kwsStream] : [])
      for (const st of lists) st.acceptWaveform({ sampleRate: Number(sampleRate) || SAMPLE_RATE, samples })
      // 几条流都问一遍；谁先中算谁
      for (const stream of lists) {
        if (woke || !stream) break
        let guard = 0
        while (this.kws.isReady(stream) && guard++ < 32) {
          this.kws.decode(stream)
          const r = this.kws.getResult(stream)
          if (r && r.keyword) { this.onWake(r.keyword).catch(() => {}); woke = true; break }
        }
      }
      // v2.8.72：这里本来想做「每 20 秒静音处轮换流」，实测反而更差（白噪背景 4 轮只剩 1 轮命中，
      // 不轮换是 2 轮）—— 轮换会切断正在说的词。所以定时轮换作废，只保留「唤醒命中 / 指令收工」两处换流。
    } catch (err) {
      this.log('[voice] KWS 解码失败: ' + ((err && err.message) || err))
    }
    // KWS 没醒的时候走整句识别兜底（醒了就由指令窗接管，别重复识别同一句）
    if (!woke && this.mode === 'idle') this.trackFallback(samples, sampleRate, idleRms)
  }

  /* ---------------- 软件增益（v2.8.75） ---------------- */

  /** 按最近的最大音量把话抬到目标电平；只在偏小时抬，最多 ×6 */
  applyGain(samples) {
    const g = this.updateGain(samples)
    if (g <= 1.001) return samples
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i] * g
      out[i] = v > 1 ? 1 : (v < -1 ? -1 : v)
    }
    return out
  }

  updateGain(samples) {
    let sum = 0
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
    const rms = Math.sqrt(sum / samples.length)
    // 慢衰减地跟住「最近最大的那点音量」
    this.gainLevel = Math.max(rms, this.gainLevel * AGC_DECAY)
    const level = Math.max(this.gainLevel, AGC_MIN_LEVEL)
    let target = Math.min(AGC_MAX, Math.max(1, AGC_TARGET / level))
    // 真机上见过原始峰值只有 0.018 的麦（gain 已经顶满 6 还是听不清），
    // 上限提到 12，但用「最近峰值」兜住，抬完不许接近满幅。
    let peak = 0
    for (let i = 0; i < samples.length; i++) {
      const a = samples[i] < 0 ? -samples[i] : samples[i]
      if (a > peak) peak = a
    }
    this.gainPeak = Math.max(peak, (this.gainPeak || 0) * AGC_DECAY)
    if (this.gainPeak > 0.001) target = Math.min(target, AGC_PEAK_CEIL / this.gainPeak)
    // 平滑：升得快一点（约 4 块到位），降得慢（避免背景一响就掉增益）
    const k = target > this.gain ? 0.25 : 0.05
    this.gain += (target - this.gain) * k
    if (this.gain < 1) this.gain = 1
    if (this.gain > AGC_MAX) this.gain = AGC_MAX
    return this.gain
  }

  /* ---------------- 唤醒前预卷（v2.8.74） ---------------- */

  /**
   * v2.8.92：缓冲从 1.5s 缩到 1.0s。KWS 命中时缓冲里唤醒词只占尾部 ~0.2-0.3s，
   * 1.5s 意味着 80% 是背景（音乐/环境），CAMPPlus 的 embedding 被背景严重稀释
   * ——这是 v2.8.91 真机本人分数掉到 0.09~0.45 的主因之一。1.0s 仍覆盖
   * 最大错位流（360ms）+ 唤醒词全长，人声占比明显提高。
   */
  pushSpeakerBuf(samples) {
    if (!samples || !samples.length) return
    this.speakerBuf.push(samples)
    this.speakerBufSamples += samples.length
    const max = SAMPLE_RATE * 1.0
    while (this.speakerBufSamples > max && this.speakerBuf.length > 1) {
      const d = this.speakerBuf.shift()
      this.speakerBufSamples -= d.length
    }
  }

  pushPreRoll(samples) {
    this.preRoll.push(samples)
    this.preRollSamples += samples.length
    while (this.preRollSamples > PRE_ROLL_SAMPLES && this.preRoll.length > 1) {
      const d = this.preRoll.shift()
      this.preRollSamples -= d.length
    }
  }

  /** v2.8.97：唤醒复核环形缓冲（最近 1.2 秒，KWS 命中瞬间直接取它送 ASR） */
  pushConfirmBuf(samples) {
    this.confirmBuf.push(samples)
    this.confirmBufSamples += samples.length
    while (this.confirmBufSamples > CONFIRM_WINDOW_SAMPLES && this.confirmBuf.length > 1) {
      const d = this.confirmBuf.shift()
      this.confirmBufSamples -= d.length
    }
  }

  /* ---------------- 麦克风电平体检（v2.8.74，只写日志不改行为） ---------------- */

  noteMic(rms) {
    const st = this.micStat
    st.sum += rms
    st.n += 1
    if (rms > st.max) st.max = rms
    if (!st.at) st.at = Date.now()
    if (Date.now() - st.at < 5000) return
    const avg = st.sum / Math.max(1, st.n)
    this.log('[voice] mic avg=' + avg.toFixed(4) + ' peak=' + st.max.toFixed(4) +
      ' gain=' + this.gain.toFixed(2) +
      ' floor=' + this.vad.noiseFloor.toFixed(4) + ' thr=' + this.vad.threshold().toFixed(4) +
      ' mode=' + this.mode)
    st.sum = 0; st.n = 0; st.max = 0; st.at = Date.now()
  }

  /* ---------------- v2.8.73：整句识别兜底 ---------------- */

  resetFallback() {
    this.fbBuf = []
    this.fbBufSamples = 0
    this.fbSeg = []
    this.fbSpeechMs = 0
    this.fbSilenceMs = 0
    this.fbOn = false
    this.fbDrop = false
    this.fbSpeculated = false
  }

  /** 空闲期切句：说一段就攒一段，静默 650ms 收句后交给 ASR 看有没有喊它 */
  trackFallback(samples, sampleRate, rms) {
    if (!this.asr || !this.wakeEnabled) return
    const dt = samples.length / (Number(sampleRate) || SAMPLE_RATE) * 1000
    // 预卷：始终保留最近 0.3 秒，切句时一起带上，免得把「猪」的声母切掉
    this.fbBuf.push(samples)
    this.fbBufSamples += samples.length
    while (this.fbBufSamples > FB_PREROLL_SAMPLES && this.fbBuf.length > 1) {
      const d = this.fbBuf.shift()
      this.fbBufSamples -= d.length
    }
    if (rms > (this.fbPeak || 0)) this.fbPeak = rms

    // v2.8.74：阈值放宽到「噪声底 ×1.6」，太严会把小声说话的段整个跳过
    const thr = Math.max(0.006, this.vad.noiseFloor * 1.25)
    if (rms >= thr) {
      if (!this.fbOn) {
        this.fbOn = true
        this.fbSeg = this.fbBuf.slice()
        this.fbSpeechMs = dt
        this.fbSilenceMs = 0
        this.fbDrop = false
        this.fbPeak = rms
        this.fbSegStartAt = Date.now()
        return
      }
      this.fbSeg.push(samples)
      this.fbSpeechMs += dt
      this.fbSilenceMs = 0
      // 太长（放歌 / 一直在说）：不再等静音，直接拿前 2.8 秒去识别，别整段丢掉
      if (this.fbSpeechMs > FB_MAX_SPEECH_MS && !this.fbDrop) {
        this.fbDrop = true
        this.fireFallback(this.fbSeg, this.fbSpeechMs, this.fbPeak)
      }
      return
    }

    if (!this.fbOn) return
    this.fbSeg.push(samples)
    this.fbSilenceMs += dt
    // v2.8.78：静默到 250ms 先偷跑一次整句识别，认得出「猪+指令」就立刻执行，
    // 不必等 400ms 收句（兜底路径本来就是最稳的一条，把它的延迟也压下来）
    if (this.fbSilenceMs >= SPECULATE_AT_MS && !this.fbSpeculated && !this.fbDrop) {
      this.fbSpeculated = true
      this.tryFallbackWake(this.fbSeg.slice(), this.fbSpeechMs, true, this.fbSegStartAt || 0)
    }
    if (this.fbSilenceMs < FB_END_SILENCE_MS) return

    const seg = this.fbSeg
    const speechMs = this.fbSpeechMs
    const peak = this.fbPeak || 0
    const dropped = this.fbDrop
    const segStartAt = this.fbSegStartAt || 0
    this.resetFallback()
    if (!dropped) this.fireFallback(seg, speechMs, peak, segStartAt)
  }

  /** 一段话收口：先过闸门，再交给 ASR 判断有没有喊它 */
  fireFallback(seg, speechMs, peak, segStartAt = 0) {
    this.log('[voice] seg ' + (speechMs / 1000).toFixed(2) + 's peak=' + (peak || 0).toFixed(3))
    if (speechMs < FB_MIN_SPEECH_MS) return
    if (Date.now() - this.lastCommandAt < 600) return
    // 同一段里的偷跑不该被「两次兜底间隔」挡住（否则收句时永远开不了窗）
    const sameSeg = this.lastFallbackAt >= (this.fbSegStartAt || 0)
    if (!sameSeg && Date.now() - this.lastFallbackAt < this.fbGap) return
    // 偷跑的那次 ASR 还没回来就别硬塞（会因 fbBusy 被丢掉），等它一会儿再来
    if (this.fbBusy) {
      setTimeout(() => {
        if (this.mode === 'idle' && !this.fbBusy) this.tryFallbackWake(seg, speechMs, false, segStartAt)
      }, 150)
      return
    }
    this.tryFallbackWake(seg, speechMs, false, segStartAt)
  }

  /** KWS 漏了就用整句识别再看一眼：句子里喊了它才算，没喊就静默丢掉 */
  async tryFallbackWake(chunks, speechMs = 0, early = false, segStartAt = 0) {
    if (this.fbBusy || this.mode !== 'idle' || !this.ready || !this.asr) return
    // v2.8.98：KWS 正在做 ASR 复核（waking=true）时兜底不要再抢一遍。
    // 实测量到同一句会报两次唤醒（KWS 命中 + 兜底「珠猪」），唤醒数 4 > 指令数 3：
    // 复核还在 await，兜底已经把窗开了并 emit，随后复核通过又 emit 一遍。
    // 挂件会闪两次、voice-log 记账也对不上；复核是主路径，这里让路并稍后重试。
    if (this.waking) {
      if (!early) {
        setTimeout(() => {
          if (this.mode === 'idle' && !this.fbBusy && !this.waking) {
            this.tryFallbackWake(chunks, speechMs, false, segStartAt)
          }
        }, 150)
      }
      return
    }
    this.fbBusy = true
    this.lastFallbackAt = Date.now()
    try {
      const merged = this.mergeChunks(chunks)
      const text = await this.decodeSamples(merged)
      if (!text) return
      if (this.mode !== 'idle') return // 这期间 KWS 已经醒了，交给指令窗
      // v2.8.99：兜底路径的唤醒判定放宽到「整句前 4 字内出现两音节唤醒形态」。
      // KWS 哑火时送进来的是整句识别结果，口语前缀会把唤醒词推到第二字往后
      // （实测「我猪猪早猪下一首」「吃完了猪猪切哥」），句首判定会 miss → 喊了没反应。
      // 口径没变：仍然要求 小猪 / 猪猪 两个音节，单说一个「猪」照样不认。
      const hitStrict = hasWakeWord(text)
      const hitAny = hitStrict || hasWakeIn(text)
      const loose = speechMs > 0 && speechMs <= 1000 && hasWakeLoose(text)
      if (!hitAny && !loose) {
        this.log('[voice] fb miss "' + text + '"')
        return
      }
      this.log('[voice] fb hit "' + text + '"')
      this.fbGap = FB_MIN_GAP_MS
      let intent = this.resolveIntent(text, { afterWake: hitAny })
      // v2.8.91：小模型兜底只允许在指令窗里救命令。空闲兜底路径上正常话被
      // 小模型误分类会**直接执行**（实测「逐步推进」被判成 seek），一律降级为
      // unknown，走下面的开窗/丢弃判定。
      if (intent.how === 'model') {
        intent = Object.assign({}, intent, { action: 'unknown', modelDowngraded: true })
      }
      // v2.8.95：loose 唤醒（非句首唤醒词的家族字命中，如「煮下一首」「住手」）
      // 只允许开窗等下一句，一律不得直接执行——loose 本身就是低置信信号。
      // v2.8.95b：「主静音」这条实测正样例救回——mute 类指令无副作用（主诉里
      // 本人喊不应是更痛的问题），且 strict 解析里静音必须整词命中，误伤面小。
      const looseOnly = !hitAny && loose
      if (looseOnly && intent.action !== 'empty' && intent.action !== 'unknown' &&
          intent.action !== 'mute' && intent.action !== 'unmute') {
        intent = Object.assign({}, intent, { action: 'unknown', looseOnlyDowngraded: true })
      }
      this.log('[voice] fallback(' + text + ') → ' + intent.action)
      const effective = intent.action !== 'empty' && intent.action !== 'unknown'
      // v2.8.97：唤醒判定收紧到「至少两个字」——单说一个字不再开窗。
      // 旧版这里 bare 分支专门放行「整句只剩一个字」的兜底唤醒（喊一声「猪」被 ASR 写歪），
      // 现在与用户口径冲突（必须有 小猪 / 猪猪 这种才算召唤），整条分支删掉。
      if (!effective) {
        if (!hitAny) {
          this.log('[voice] fb ambiguous "' + text + '" → 静默丢弃')
          return
        }
        if (early) return // 偷跑阶段先不弹窗，等正常收句再说
        if (!(await this.ownerOk(merged))) return
        // v2.8.98：await 期间 KWS 可能已经命中并进了复核（waking=true），
        // 复核通过会自己开窗 —— 这里再报一次就是同一句两次唤醒（实测唤醒 4 > 指令 3）。
        if (this.waking || this.mode !== 'idle') return
        if (!this.reportWake(segStartAt, text)) return
        this.beginCommand('wake')
        return
      }
      // v2.8.92：直接执行前过执行闸门（0.25 档，挡纯背景 0.09~0.2，放行本人 0.2+）。
      // 唤醒本身已 shadow 放行（见 ownerOk），拦截集中在这一道。
      // v2.8.95：灰区分级 + 误判流水落盘。
      const gate = await this.judgeGate(merged, intent)
      this.logDecision({
        mode: 'fallback', raw: text, action: intent.action, how: intent.how,
        speaker: gate.score, gate: gate.pass ? (gate.grey ? 'grey-pass' : 'pass') : 'reject'
      })
      if (!gate.pass) {
        this.log('[voice] fallback 指令被声纹闸门拒 score=' +
          (gate.score == null ? 'n/a' : gate.score.toFixed(4)) +
          (gate.grey ? ' (灰区·低置信证据)' : '') + ' text=' + JSON.stringify(text))
        return
      }
      if (early) this.resetFallback() // 偷跑命中：这一段已经用掉了，别再收一次
      // v2.8.98：judgeGate 也是 await，期间 KWS 命中会自己开窗执行同一条指令。
      // 这里再执行一遍 = 同一句话切两次歌；已被指令窗接管就交出去。
      if (this.waking || this.mode !== 'idle') return
      // v2.8.92 审查 P2-3：reportWake 是这一段唯一的去重开关，返回值必须看。
      // 偷跑分支已经 emit 过时，150ms 重试/收句走到这里不能再执行第二遍指令。
      if (!this.reportWake(segStartAt)) return
      this.emit('voice:recognized', { text, intent, source: 'asr' })
    } catch (err) {
      this.log('[voice] fallback 识别失败: ' + ((err && err.message) || err))
    } finally {
      this.fbBusy = false
    }
  }

  /**
   * v2.8.92：唤醒声纹 shadow（v2.8.91 的 ownerOk 从拦截改为只记日志）。
   * 真机实测本人分数 0.09~0.45，单档案（安静口令）+ 单阈值在远场/放歌场景
   * 区分度不够，硬拦=本人喊不应。开窗本身无副作用，这里恒放行、日志攒数据。
   */
  async ownerOk(merged) {
    // v2.8.100：回退为纯 shadow（只记日志，恒放行）。
    // 与 onWake 同一实测依据：唤醒点这段 0.4~1.0s 远场音频里声纹无可分性
    // （本人 0.1317 vs 非本人 0.1085，完全重叠）。fallback 路径用的音频更短，
    // 不可能比 onWake 可靠——它当闸门只会把本人真喊也挡掉。
    // 拦截统一交给指令执行闸门（judgeGate，那一点音频长、人声占比高）。
    if (!this.speaker || !this.speaker.hasProfile()) return true
    try {
      const sc = await this.speaker.score(merged, SAMPLE_RATE)
      this.log('[voice] fb 开窗 speaker score=' + (sc == null ? 'n/a' : sc.toFixed(4)) +
        ' → 放行（shadow）')
    } catch { /* 声纹失败放行 */ }
    return true
  }

  /** 原始闸门分数（judgeGate 内部用；保留给诊断路径） */
  async gateScore(samples) {
    if (!this.speaker || !this.speaker.hasProfile()) return null
    return this.speaker.score(samples, SAMPLE_RATE)
  }

  /**
   * v2.8.92：执行闸门分数（fallback 直接执行与指令窗共用）。
   * null=无档案/不可用（放行）。拦截线 = threshold - SPK_GATE_DELTA = 0.25：
   * 真机数据里纯背景/音乐落在 0.09~0.2 一档，本人 0.2 以上——0.25 能挡住
   * 明显不是人声的，同时放行本人大部分指令句（指令句比唤醒瞬间人声占比高）。
   * v2.8.95：灰区分级——score 落在 [拦截线, 拦截线+SPK_GREY_BAND) 灰区时，
   * 只放行「同音归一后的精确命中」（how=exact/exact1）；window/model 等低置信
   * 证据必须 score 高于灰区上沿才放行。返回 { pass, grey, score }。
   */
  async judgeGate(samples, intent) {
    if (!this.speaker || !this.speaker.hasProfile()) return { pass: true, grey: false, score: null }
    const sc = await this.gateScore(samples)
    if (sc == null) return { pass: true, grey: false, score: null }
    const floor = this.speaker.threshold - SPK_GATE_DELTA
    const greyHigh = floor + SPK_GREY_BAND
    if (sc < floor) return { pass: false, grey: false, score: sc }
    if (sc < greyHigh) {
      const how = intent && intent.how
      const exact = how === 'exact' || how === 'exact1'
      return { pass: exact, grey: true, score: sc }
    }
    return { pass: true, grey: false, score: sc }
  }

  /**
   * v2.8.95：本地误判流水（userData/voice-log.jsonl，不联网不随包分发）。
   * 每条指令识别结果落一行：raw / intent / how / speaker score / mode / 时间。
   * 与待办「观察 score 分布再校准」配套：攒两周真实分布后重新定 SPK_GATE_DELTA。
   */
  logDecision(entry) {
    try {
      const fs = require('fs')
      const path = require('path')
      const dir = this.app && this.app.getPath ? this.app.getPath('userData') : null
      if (!dir) return
      const line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, entry)) + '\n'
      fs.appendFileSync(path.join(dir, 'voice-log.jsonl'), line)
      // 超过 2000 行滚动清旧（只留最近 1000 行），防无限膨胀
      const file = path.join(dir, 'voice-log.jsonl')
      const st = fs.statSync(file)
      if (st.size > 512 * 1024) {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
        fs.writeFileSync(file, lines.slice(-1000).join('\n') + '\n')
      }
    } catch { /* 日志失败不影响主流程 */ }
  }

  /** 同一段里偷跑已经报过一次唤醒，收句时别再报第二遍。
   * v2.8.97：keyword 带出真实命中的唤醒词（小猪/猪猪…），日志与挂件提示不再一律写「猪」。 */
  reportWake(segStartAt, text) {
    if (!!segStartAt && this.fbWokeSeg === segStartAt) return false
    this.fbWokeSeg = segStartAt
    let keyword = ''
    try {
      keyword = text ? wakeWordOf(text) : ''
    } catch { keyword = '' }
    this.emit('voice:wake', { keyword: keyword || '小猪', source: 'asr' })
    return true
  }

  mergeChunks(chunks) {
    let total = 0
    for (const c of chunks) total += c.length
    const merged = new Float32Array(total)
    let at = 0
    for (const c of chunks) { merged.set(c, at); at += c.length }
    return merged
  }

  /**
   * v2.8.76 硬门 → v2.8.89 软前端：先高通去低频，再按噪声底给连续增益。
   * 信噪比不够 / 整段太轻时直接跳过，不把人声砍掉。
   */
  applyGate(wav) {
    if (!wav || !wav.length) return wav
    let peak = 0
    for (let i = 0; i < wav.length; i++) {
      const a = wav[i] < 0 ? -wav[i] : wav[i]
      if (a > peak) peak = a
    }
    const floor = this.vad.noiseFloor || 0.006
    if (peak < Math.max(0.06, floor * 4)) {
      this.log('[voice] gate skip snr peak=' + peak.toFixed(3) + ' floor=' + floor.toFixed(3))
      return wav
    }
    const r = VOICE_FILTER.prepareCommandAudio(wav, floor)
    this.log('[voice] soft gate keep=' + Math.round(r.ratio * 100) + '% gain=' + r.avgGain.toFixed(2))
    return r.samples
  }

  /** 串行跑 ASR：兜底与指令窗共用同一条识别器，别并发 */
  decodeSamples(samples) {
    const run = this.asrChain.then(async () => {
      if (!this.asr) return ''
      const stream = this.asr.createStream()
      stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples })
      const result = this.asr.decodeAsync
        ? await this.asr.decodeAsync(stream)
        : (this.asr.decode(stream), this.asr.getResult(stream))
      return (result && result.text) || ''
    })
    this.asrChain = run.then(() => {}, () => {})
    return run
  }

  /** 换一条干净的 KWS 流（旧流跑久了会漏检，见 onWake 注释里的实测） */
  rotateKws() {
    if (!this.kws) return
    try {
      // 每条流先垫自己的错位量（第一条是 0），等于把分帧整体后移，错开取签
      const streams = []
      for (const stagger of KWS_STAGGERS) {
        const st = this.kws.createStream()
        if (stagger) st.acceptWaveform({ sampleRate: SAMPLE_RATE, samples: new Float32Array(stagger) })
        streams.push(st)
      }
      this.kwsStreams = streams
      this.kwsStream = streams[0]
    } catch { /* 模型刚重建时忽略 */ }
  }

  async onWake(keyword) {
    // v2.8.97：KWS 命中先过 ASR 复核——单说一声「猪」被小模型幻觉成「小猪」是最主要的
    // 误唤醒来源（实测 2/10），复核只看「命中瞬间最近 1.2 秒」这一点音频，
    // 认出句首是 小猪/猪猪 才继续；认不出就静默丢掉并放开 KWS。
    if (this.waking) return
    this.waking = true
    let confirmed = false
    let confirmText = ''
    try {
      const win = this.mergeChunks(this.confirmBuf)
      if (win && win.length >= SAMPLE_RATE * 0.4 && this.asr) {
        confirmText = await this.decodeSamples(win)
        confirmed = !!confirmText && hasWakeIn(confirmText)
      } else {
        // ASR 没就绪（模型还在加载）：不因复核缺失而喊不应，直接放行
        confirmed = true
      }
    } catch {
      confirmed = true
    }
    // v2.8.100：复核从「闸门」降级为「只记日志」。
    // 2026-12-12 真机日志实测（voice-log.jsonl 108 条 wake-blocked + 7 条 wake-reject）：
    //   复核把**用户真实喊的「小猪/猪猪」**判成「没没有/出租/这种/蜘蛛」，7/7 全灭；
    //   根因是复核只截「命中瞬间最近 1.2s」，缺左上下文 + 远场噪声，Paraformer 必然吐碎片。
    // KWS 词表已收敛为两音节（单字「猪」不在表内），复核的原始价值（挡单音幻觉）已由
    // 词表本身承担；再拿它当硬闸门只会把真喊全歼。故：认不出也放行，只落盘观察。
    if (!confirmed) {
      this.logDecision({ mode: 'wake', raw: keyword, action: 'wake-unconfirmed',
        how: 'asr-confirm', speaker: null, gate: 'pass', confirm: confirmText })
      this.log('[voice] wake 复核未通过（放行观察） kws=' + JSON.stringify(keyword) +
        ' asr=' + JSON.stringify(confirmText))
    } else if (confirmText) {
      this.log('[voice] wake 复核通过 asr=' + JSON.stringify(confirmText))
    }
    // v2.8.100：唤醒点声纹从「低分硬拦」回退为纯 shadow（只记日志，恒放行）。
    // 实测依据（2026-12-12，test/_probe/spk-selfsim.mjs + spk-sep.mjs）：
    //   同一人两段真机录音 cosine 仅 0.15（TTS 长音频对照 0.70~0.95，模型本身正常）；
    //   唤醒点本人 score 0.0911~0.2147（均值 0.1317），非本人 TTS 0.0777~0.1447（均值 0.1085）
    //   —— 两组分布完全重叠，拦截线 0.25 把本人 100% 拦死，零区分度。
    // 唤醒点只有 0.4~1.0s 远场音频且以风扇噪声为主，embedding 被噪声主导，任何阈值都分不开。
    // 声纹只保留在指令执行闸门（那一点音频更长、人声占比高，实测成功指令 0.481/0.517）。
    // v2.8.100：评分不参与判定，就不许它占用唤醒时延。CAMPPlus 一次推理约 200ms，
    // 同步 await 会把「说完→开窗」从 170ms 拖到 410ms（voice-latency 实测）。
    // 改成后台记账：开窗立刻走，分数回来再落盘。
    if (this.speaker && this.speaker.hasProfile()) {
      try {
        const merged = this.mergeChunks(this.speakerBuf)
        Promise.resolve()
          .then(() => this.speaker.score(merged, SAMPLE_RATE))
          .then((sc) => {
            this.logDecision({ mode: 'wake', raw: keyword, action: 'wake-shadow',
              how: 'kws', speaker: sc, gate: 'pass' })
            this.log('[voice] wake speaker score=' + (sc == null ? 'n/a' : sc.toFixed(4)) +
              ' → 开窗（shadow）')
          })
          .catch(() => { /* 声纹失败不影响开窗 */ })
      } catch { /* 同步异常也不影响开窗 */ }
    }
    // v2.8.71：唤醒命中后必须换一条**新的** KWS 流。
    // 同一条流命中过一次之后，后续整段音频全部漏检；只有 createStream() 换新流才 4/4 全中。
    this.rotateKws()
    this.waking = false
    this.beginCommand('wake')
    this.emit('voice:wake', { keyword })
  }

  beginCommand(mode, ms = CMD_WINDOW_MS) {
    this.cancelCommand()
    this.mode = mode
    // 带上唤醒瞬间的前 0.4 秒：宁可多一段「猪」，也别从词中间开始截
    this.cmdChunks = this.preRoll.slice()
    this.cmdSamples = this.preRollSamples
    // v2.8.97：复核缓冲只服务「唤醒那一刻」，进指令窗就清空，免得下一条指令的
    // 复核拿到上一句的旧音频（否则「下一首」之后的野音频会被当成唤醒证据）
    this.confirmBuf = []
    this.confirmBufSamples = 0
    this.finishing = false
    this.speculating = false
    this.preDecoded = null
    this.vad.reset()
    this.resetFallback()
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
    this.speculating = false
    this.preDecoded = null
    if (this.vad) this.vad.reset()
    if (this.mode !== 'idle') {
      this.mode = 'idle'
      this.lastCommandAt = Date.now()
      this.status('ready')
    }
  }

  /**
   * 试识别：静默 250ms 时先把当前缓冲丢给 ASR，只认「精确命中」的指令（不含模糊/滑窗），
   * 命中就直接收工执行；没命中什么都不做，等 450ms 的正常收工。
   */
  async trySpeculate() {
    if (this.speculating || this.finishing || this.mode === 'idle') return
    if (this.cmdSamples < SAMPLE_RATE * 0.25) return
    this.speculating = true
    const mode = this.mode
    try {
      const merged = this.applyGate(this.mergeChunks(this.cmdChunks))
      const text = await this.decodeSamples(merged)
      if (!text || this.mode === 'idle' || this.mode !== mode) return
      // v2.8.98：指令窗内的话语本来就是「唤醒之后说的话」，给贴边判定放宽唤醒残渣
      const intent = this.resolveIntent(text, { afterWake: true })
      // v2.8.100：window 命中也要能提前收工。
      // 窗内音频开头带着唤醒词残渣（「小猪下一首」常被整成「松下一首」/「宝珠下一首」），
      // strictHit 对 afterWake 的 window 分支已经收紧到「dist===0 且 rightSlack===0 且 len>=3」，
      // 与 exact 同强度；旧版只认 exact，导致这种真机最常见形态的偷跑白跑，
      // 只能干等 VAD 静默 512ms（实测说完 413ms 才执行，差 13ms 就红）。
      const exact = intent.how === 'exact' || intent.how === 'exact1' || intent.how === 'window'
      if (!exact) return
      if (!intent.action || intent.action === 'unknown' || intent.action === 'empty') return
      this.preDecoded = { text, intent }
      this.log('[voice] 提前命中 "' + text + '" → ' + intent.action)
      this.finishCommand(true)
    } catch { /* 试识别失败就当没发生，走正常收工 */ }
    finally { this.speculating = false }
  }

  async finishCommand(fromSpeculate = false) {
    // VAD 收工与兜底定时器、以及 cancelCommand 都可能撞在一起：
    // 旧版这里不清 clearTimeout，端点提前收工后定时器还会再跑一次，白白多发一条「没听清」。
    if (this.finishing) return
    this.finishing = true
    if (this.cmdTimer) { clearTimeout(this.cmdTimer); this.cmdTimer = null }
    const mode = this.mode
    const chunks = this.cmdChunks
    const samples = this.cmdSamples
    const pre = this.preDecoded
    this.preDecoded = null
    this.mode = 'idle'
    this.cmdChunks = []
    this.cmdSamples = 0
    this.vad.reset()
    this.lastCommandAt = Date.now()

    if (!this.ready || !this.asr || samples < SAMPLE_RATE * 0.3) {
      this.finishing = false
    this.speculating = false
    this.preDecoded = null
      this.emit('voice:recognized', { text: '', intent: { action: 'empty' }, source: mode })
      this.status('ready')
      return
    }
    try {
      // 试识别已经出结果时直接用，不必再跑一遍 ASR
      let text = pre ? pre.text : ''
      let merged = null
      if (!pre) {
        // 走串行队列：兜底与指令窗共用同一个识别器；识别前先过噪声闸门
        merged = this.applyGate(this.mergeChunks(chunks))
        text = await this.decodeSamples(merged)
      }
      const intent = pre ? pre.intent : this.resolveIntent(text, { afterWake: true })
      this.log('[voice] ' + mode + ' → ' + JSON.stringify(text))
      // v2.8.91：指令窗执行闸门。误唤醒（噪声/歌词 KWS 误中）后开窗，
      // 窗内的环境音/别人说话被识别成「下一首/暂停」会直接执行——用户主诉的
      // 「没人喊猪、后续指令也误判」就是这条链。有效意图在执行前必须再过一次
      // 声纹闸门：非本人/纯背景音不执行也不提示。
      // v2.8.92：拦截线放宽到 threshold-0.35=0.25（本人真实链路 0.2~0.45，
      // 纯背景 0.09~0.2，见 SPK_GATE_DELTA 注释）；唤醒声纹已 shadow，这是唯一的声纹拦截。
      if (this.speaker && this.speaker.hasProfile() &&
          intent.action !== 'empty' && intent.action !== 'unknown' && intent.action !== 'error') {
        // v2.8.95：judgeGate 统一分级（拦截线 0.25 + 灰区只放 exact）+ 误判流水落盘
        const gate = await this.judgeGate(merged || this.mergeChunks(chunks), intent)
        this.logDecision({
          mode, raw: text, action: intent.action, how: intent.how,
          speaker: gate.score, gate: gate.pass ? (gate.grey ? 'grey-pass' : 'pass') : 'reject'
        })
        if (!gate.pass) {
          this.log('[voice] ' + mode + ' 指令被声纹拒识 score=' +
            (gate.score == null ? 'n/a' : gate.score.toFixed(4)) +
            (gate.grey ? ' (灰区·低置信证据)' : '') + ' text=' + JSON.stringify(text))
          this.finishing = false
          this.speculating = false
          this.preDecoded = null
          this.rotateKws()
          this.status('ready')
          return
        }
        if (gate.score != null) {
          this.log('[voice] window speaker score=' + gate.score.toFixed(4) +
            (gate.grey ? ' pass(灰区·精确命中)' : ' pass'))
        }
      } else if (intent.action !== 'empty' && intent.action !== 'unknown' && intent.action !== 'error') {
        // 无声纹档案时也落一条流水（gate=off），保持误判数据完整
        this.logDecision({ mode, raw: text, action: intent.action, how: intent.how, speaker: null, gate: 'off' })
      }
      this.emit('voice:recognized', { text, intent, source: mode })
    } catch (err) {
      this.log('[voice] ASR 失败: ' + ((err && err.message) || err))
      this.emit('voice:recognized', { text: '', intent: { action: 'error' }, source: mode })
    }
    this.finishing = false
    this.speculating = false
    this.preDecoded = null
    // v2.8.72：一条指令收完就换干净流，下一次唤醒不用背着上一句的残留
    this.rotateKws()
    this.status('ready')
  }
}

module.exports = { VoiceEngine, assetsDir, SAMPLE_RATE }
