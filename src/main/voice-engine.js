'use strict'
/**
 * 离线语音引擎（master 本地版专用）· v2.8.101 单模型流式
 *
 * 设计要点：
 *  - 模型与原生 addon 全部本地，运行时零网络；加载失败只发状态，不让主进程崩。
 *  - **一个大模型同时干两件事**：流式 Zipformer transducer（int8，148MB）常驻喂音频，
 *    立刻吐出增量文本；文本里出现「小猪 / 猪猪」两音节形态就是唤醒，唤醒后同一句
 *    继续吐字就是指令。不再有「KWS 关键词 + 离线 Paraformer 复核/识别」双模型链路。
 *
 * 为什么换掉 KWS（v2.8.101 实测依据，2026-12-12）：
 *  ① 3.3M KWS 的误报与召回共用一个旋钮，压住误报必然牺牲召回：
 *     18.3 分钟真实负例长流（3 首音乐 + 9 段含 zhu 音的正常话 + 4 段同类加噪 + 180 秒风扇底噪）
 *     下 score=1.58/thr=0.12 → 9.86 次/小时误唤醒；score=3.0/thr=0.35 → 0 次/小时，
 *     但干净正例召回从 22/22 掉到 8/22（喊十次只应四次）。同一语料流式 ASR 误唤醒 0.00 次/小时。
 *  ② KWS 的失误形态是**不可复核的**：把「猪切割」报成「小猪」、把单字「猪」报成「猪猪」，
 *     而 ASR 复核恰恰分不开单音节与两音节（5 段单字猪全被识别成「猪猪」），
 *     真机上又把用户真喊的「猪猪」读成「出租/注重/蜘蛛」杀掉 7 次 —— 复核只能当观察，不能当闸门。
 *  ③ 词表/声调变体毫无优化空间：四套词表（含声调变体）在同一 49 正 40 负语料上召回与误报完全一致。
 *
 * 流式指标（同机实测）：召回 15/15、负例误唤醒 0/20、18.25 分钟长负例 0.00 次/小时、
 * 13.15ms/100ms 音频块（7.6 倍实时余量）。代价：内存 +239MB、常驻 CPU 约 14% 单核，
 * 因此空闲时做**能量门控**：低于噪声底的块不进模型（省 CPU，也避免纯噪声被幻觉成词），
 * 实测解码块降到 47%，CPU 均值 6.5%。
 *
 * 指令窗不再「到点才识别」：文本一出现精确命中就开始计静音，静默 150ms 就执行；
 * 整窗时长只是兜底上限。
 */
const path = require('path')
const { parseVoiceCommand, wakeWordOf, normalize } = require('./voice-intent')
const VOICE_VAD = require('./voice-vad')
const { VadTracker, SAMPLE_RATE } = VOICE_VAD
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

const PRE_ROLL_SAMPLES = SAMPLE_RATE * 0.4
/* v2.8.101 能量门控。
 * 门控关着（静音）时块不进模型，但保留最近 0.3 秒：一旦判定起音，就把这 0.3 秒补在
 * 前面一起喂进去，避免把「猪」的声母切掉（旧版兜底的预卷也是这个道理）。
 * 空闲解码累计超过 8 秒、或文本已经很长（音乐歌词幻觉）时，趁静音把流重置一次，
 * 防止文本无限增长和上下文漂移。 */
const GATE_KEEP_SAMPLES = SAMPLE_RATE * 0.3
const IDLE_RESET_SAMPLES = SAMPLE_RATE * 8
const IDLE_RESET_TEXT = 16
// 文本命中指令后再等这么久静音就执行（VAD 自己还要到 450ms 才收工，这里不重复等）
const CMD_SETTLE_MS = 150
// 识别器滞后音频约 200~400ms：VAD 判「说完」后再留这么久排空，避免拿半句执行
const DRAIN_MS = 260
/* 唤醒门控的尾音保留：话音停下后继续喂这么久，让流式模型吐出最后一个字 */
const GATE_HOLD_MS = 700
/* v2.8.103 唤醒后宽限续听：
 * 真机日志（用户实测）显示喊完「小猪/猪猪」后仅 0.5~1.0s 就收工，text 只有唤醒词——
 * 流式模型出字固有滞后 0.5~0.85s，而 VAD 把「唤醒词后的自然停顿」当句尾（450ms 静音）
 * 提前收工，指令字还在模型管道里没吐出窗口就关了。表现为「识别时间过短、灵敏性过高、
 * 读不到指令」。修法：唤醒态且尚未解析出实质指令时，VAD 报 end/timeout 不收工，重置端点
 * 继续听；宽限 4000ms 到点仍无指令才承认「没听清」。点挂件/已拿到指令的路径不受影响。 */
const WAKE_ECHO_GRACE_MS = 4000

/* 唤醒形态（文本层，两音节，单字不算）：
 *   小猪 / 小朱 / 晓珠 …（小 + zhu 族）
 *   猪猪 / 朱珠 / 珠竹 …（zhu 族两连）
 * 字表取**声学上真的会写成 zhu 的那几个**，不收 主/住/逐/祝/煮：
 * 流式识别很准，把这些放进来会与「主要」「逐渐」「祝福」撞车（旧版 KWS 词表正是踩这个坑）。 */
const WAKE_XIAO = '小晓筱'
const WAKE_ZHU = '猪朱诸珠竹茱'
/* v2.8.101b：真机「猪猪」被这个模型稳定写成「周周」——
 * test/fixtures/voice-zhuzhu-cut.wav 全程只吐「周周切」「周周切割」，
 * 用不上 周 就等于用户喊「猪猪」时整个漏检（实测 2/3 真机唤醒样本靠 小猪 才中）。
 * 周/洲/舟 与 zhu 同声母不同韵（zhōu），单字出现时不可能是唤醒词，
 * 只有连读两次才算；再挡掉「这周周末 / 上周周末」这类常见连读后缀。
 * 排除词按真机语料取：末（周末）、期（周期）、围、到、长、边、转、年、报、五、六、日。 */
const WAKE_ZHOU = '周洲舟'
const WAKE_ZHU_RE = new RegExp('[' + WAKE_XIAO + '][' + WAKE_ZHU + ']|[' + WAKE_ZHU + '][' + WAKE_ZHU + ']')
/* 周族（zhōu）是**同音干扰族**，处置比猪族严：
 *  ① 只认句首 —— 真机「猪猪」被写成「周周切」「周周切割」「周竹小猪下一首」都在句首；
 *     「这周周末」「第三周期」这类周族在句中，句首限定天然挡掉。
 *  ② 后面必须跟出真指令才算 —— 「周周都来开会。」这种正常话在流式里有一瞬间就是
 *     光秃秃的「周周」，光看前缀必然误唤醒（实测 neg/zhouzhou_r0.wav 连红两轮）。
 *     真人喊「猪猪」后面总带「切歌 / 下一首 / 暂停」，等它吐出来再开窗，
 *     代价只是多等 100~200ms，而误唤醒是用户最痛的问题。 */
const WAKE_ZHOU_RE = new RegExp('^(?:那个|嗯|啊|哎|来|我)?(?:[' + WAKE_XIAO + '][' + WAKE_ZHOU + ']|' +
  '[' + WAKE_ZHOU + '][' + WAKE_ZHOU + '])(?![末期围到长边转年报五六日])')

/**
 * 文本里有没有两音节唤醒形态。
 * @returns {{kind:'zhu'|'zhou', text:string}|null} zhu=猪族（直接唤醒），zhou=周族（要再验指令）
 */
function wakeShapeIn(text) {
  const s = String(text || '').replace(/\s+/g, '')
  if (!s) return null
  if (WAKE_ZHU_RE.test(s)) return { kind: 'zhu', text: s }
  if (WAKE_ZHOU_RE.test(s)) return { kind: 'zhou', text: s }
  return null
}

/* v2.8.75：软件增益（AGC）。
 * 笔记本内置麦在 0.5~1m 外常常只有 RMS 0.01~0.03，识别会明显变差。
 * 这里按「最近一段时间的最大音量」把信号抬到约 0.12 的目标电平，只在确实小的时候抬，
 * 抬升上限 ×12，慢速平滑（避免忽大忽小），并且抬完做硬限幅防破音。 */
const AGC_TARGET = 0.12
const AGC_MAX = 12
// 抬升后峰值不许超过这个（留 5% 余量给后面的限幅）
const AGC_PEAK_CEIL = 0.95
const AGC_MIN_LEVEL = 0.008
const AGC_DECAY = 0.99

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
    // v2.8.101：单模型流式（唤醒 + 指令共用同一条流）
    this.rec = null
    this.stream = null
    this.streamText = ''
    this.streamFed = 0
    this.gateKeep = []
    this.gateKeepSamples = 0
    this.pending = null
    this.pendingText = ''
    this.cmdSilent = 0
    this.cmdStable = 0
    this.vadDone = null
    this.zhouHintText = ''
    this.gateHoldUntil = 0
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
    this.vad = new VadTracker({ endSilenceMs: 450 })
    this.wakeGraceSamples = 0 // v2.8.103：唤醒态无实质指令时的续听宽限累计采样数
    this.lastCommandAt = 0
    this.fbWokeSeg = 0
    this.micStat = { sum: 0, n: 0, max: 0, at: 0 }
    // v2.8.74：唤醒瞬间的前 0.4 秒音频。指令窗从这里起算，避免从词中间开始截，
    // 真机日志里出现过「什么了好贝」这种把声母切掉后的乱码。
    this.preRoll = []
    this.preRollSamples = 0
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
   * v2.8.98：opts.afterWake —— 调用方已确认这句是「唤醒后的指令」（指令窗内），
   * 此时给 strictHit 放宽句首残留 1→3 字。真机实测窗内常出现「导朱侠一首」
   * 「小猪侠一首」，唤醒残渣占掉贴边余量后旧规则整条拒识，表现为「喊了、也应了、
   * 但没执行」。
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

  /**
   * v2.8.101：灵敏度只剩一个含义——唤醒能量门控的相对门限。
   * 档位越高，越愿意把「比噪声底高一点」的声音送进模型（更容易喊应，也更容易被杂音勾醒）。
   * 旧版这里是 KWS 的 boost/阈值曲线，随双模型链路一起作废。
   * base = 噪声底 × (2.55 - 0.25×档位)：5 档 1.30、3 档 1.80、1 档 2.30。
   */
  wakeThreshold() {
    const level = Math.min(5, Math.max(1, Number(this.sensitivity) || 3))
    const floor = this.vad.noiseFloor || 0.006
    // v2.8.101b：**必须封顶**。噪声底在放歌/风扇下会顶到 floorMax=0.05，
    // 「×1.3」就变成 0.065，比远场人声的 RMS（实测 0.02~0.06）还高 ——
    // 门控会把真喊整段挡在模型外面（test/_probe/dbg-xzn.mjs 复现：
    // thr=0.0650 而语音峰值只有 0.0596，喊「小猪下一首」全程不唤醒）。
    // 封顶 0.025 后，人声一律进模型；噪声进不进模型由文本判定兜住（误唤醒实测 0/45）。
    const thr = floor * (2.55 - level * 0.25)
    return Math.min(0.025, Math.max(0.005, thr))
  }

  async ensureReady() {
    if (this.ready) return true
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        this.status('loading')
        // 原生 addon 只在实际启用时加载：不启用语音的用户零开销、零风险
        this.sherpa = require('sherpa-onnx-node')
        const dir = path.join(assetsDir(this.app), 'asr-stream')
        /* v2.8.101：流式 transducer。
         * modelingUnit=bpe + bpeVocab 指向模型自带的 bpe.model（SentencePiece 二进制）——
         * 流式识别器接受二进制词表；离线 XASR 那条链路要求文本「token score」格式，
         * 两者不同，别混用（2026-12-12 实测踩过）。
         * 关闭端点检测（enableEndpoint:0）：收工时机由本地 VAD 决定，模型只负责吐字。 */
        const cfg = {
          featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
          modelConfig: {
            transducer: {
              encoder: path.join(dir, 'encoder.int8.onnx'),
              decoder: path.join(dir, 'decoder.onnx'),
              joiner: path.join(dir, 'joiner.int8.onnx')
            },
            tokens: path.join(dir, 'tokens.txt'),
            modelingUnit: 'bpe',
            bpeVocab: path.join(dir, 'bpe.model'),
            numThreads: 2,
            provider: 'cpu',
            debug: 0
          },
          decodingMethod: 'greedy_search',
          enableEndpoint: 0
        }
        this.rec = new this.sherpa.OnlineRecognizer(cfg)
        this.resetStream()
        this.error = null
        this.ready = true
        this.log('[voice] 模型加载完成（流式 Zipformer transducer int8，唤醒+指令单模型，纯离线）')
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
    this.resetStream()
    this.status('off')
  }

  setWakeEnabled(on) {
    this.wakeEnabled = !!on
    if (!this.wakeEnabled) this.resetStream()
    this.status(this.enabled ? 'ready' : 'off')
  }

  setSensitivity(level) {
    // v2.8.101：灵敏度只影响能量门限，不必重建模型（旧版重建 KWS 要 300ms+）
    this.sensitivity = Math.min(5, Math.max(1, Number(level) || 3))
    this.status(this.enabled ? 'ready' : 'off')
  }

  /** 渲染层送来的 16kHz 单声道 PCM */
  feed(input, sampleRate = SAMPLE_RATE) {
    if (!this.enabled || !this.ready) return
    let samples = input instanceof Float32Array ? input : new Float32Array(input || [])
    if (!samples.length) return
    samples = this.applyGain(samples)
    this.pushSpeakerBuf(samples)
    if (this.mode !== 'idle') {
      this.feedCommand(samples, sampleRate)
      return
    }
    if (!this.wakeEnabled) return
    const idleRms = this.vad.observeIdle(samples)
    this.noteMic(idleRms)
    if (Date.now() - this.lastCommandAt < WAKE_LOCKOUT_MS) return
    this.pushPreRoll(samples)
    this.feedIdle(samples, sampleRate, idleRms)
  }

  /* ---------------- v2.8.101 流式识别 ---------------- */

  /** 换一条干净的流（命中唤醒 / 一条指令收工之后都要换，旧流带着上下文会漂） */
  resetStream() {
    this.streamText = ''
    this.streamFed = 0
    this.pending = null
    this.zhouHintText = ''
    if (!this.rec) { this.stream = null; return }
    try {
      this.stream = this.rec.createStream()
    } catch (err) {
      this.stream = null
      this.log('[voice] 创建流失败: ' + ((err && err.message) || err))
    }
  }

  /** 把一块音频推进流、解码到不再 ready，返回累计文本 */
  pushStream(samples, sampleRate) {
    if (!this.rec || !this.stream || !samples || !samples.length) return this.streamText
    try {
      this.stream.acceptWaveform({
        sampleRate: Number(sampleRate) || SAMPLE_RATE,
        samples
      })
      this.streamFed += samples.length
      let guard = 0
      while (this.rec.isReady(this.stream) && guard++ < 64) this.rec.decode(this.stream)
      const r = this.rec.getResult(this.stream)
      const t = (r && r.text) || ''
      if (t) this.streamText = t
      return this.streamText
    } catch (err) {
      this.log('[voice] 流式解码失败: ' + ((err && err.message) || err))
      return this.streamText
    }
  }

  /** 门控关着时保留最近 0.3 秒，等起音一起补喂，避免切掉声母 */
  keepGate(samples) {
    this.gateKeep.push(samples)
    this.gateKeepSamples += samples.length
    while (this.gateKeepSamples > GATE_KEEP_SAMPLES && this.gateKeep.length > 1) {
      const d = this.gateKeep.shift()
      this.gateKeepSamples -= d.length
    }
  }

  flushGate() {
    if (!this.gateKeep.length) return null
    const out = this.mergeChunks(this.gateKeep)
    this.gateKeep = []
    this.gateKeepSamples = 0
    return out
  }

  /** 空闲态：门控 → 喂流 → 检出两音节唤醒形态就开窗 */
  feedIdle(samples, sampleRate, rms) {
    const loud = rms >= this.wakeThreshold()
    // v2.8.101b：**必须留 hangover（尾音）**。流式 transducer 要看到话音结束后的
    // 一小段才能把最后一个字吐出来；纯数字静音的夹具话音一停 RMS 就归 0，门控立刻关门，
    // 模型永远拿不到尾巴 → 全程一个字都不出（实测 5 个 TTS 正例全灭）。
    // 真机有底噪，底噪本身就当尾巴喂进去了，所以只有夹具暴露这个问题。
    const holding = Date.now() < this.gateHoldUntil
    if (!loud && !holding) {
      this.keepGate(samples)
      // 静音里顺手把跑偏的流重置：文本攒太长（歌词幻觉）或解码累计够久就换一条
      if (this.streamText && (this.streamText.length > IDLE_RESET_TEXT ||
          this.streamFed > IDLE_RESET_SAMPLES)) {
        this.resetStream()
      }
      return
    }
    if (loud) this.gateHoldUntil = Date.now() + GATE_HOLD_MS
    const pre = this.flushGate()
    if (pre) this.pushStream(pre, SAMPLE_RATE)
    const text = this.pushStream(samples, sampleRate)
    if (this.mode !== 'idle' || !text) return
    const wake = wakeShapeIn(text)
    if (!wake) {
      // 放歌时门控常开，文本也会越攒越长（歌词幻觉）——趁这次没有唤醒形态就换流，
      // 免得旧文本一直挂着，下一次真的喊它反而被判成「已经喊过」
      if (text.length > IDLE_RESET_TEXT || this.streamFed > IDLE_RESET_SAMPLES) this.resetStream()
      return
    }
    if (wake.kind === 'zhu') { this.onWake(text); return }
    // 周族：等指令吐出来再开窗（见 WAKE_ZHOU_RE 注释）
    if (text !== this.zhouHintText) {
      this.zhouHintText = text
      const probe = this.resolveIntent(text, { afterWake: true })
      const okAction = probe.action && probe.action !== 'unknown' && probe.action !== 'empty'
      // 逗号/句号紧跟唤醒词也算说完（「周周，下一首」的分段停顿）
      const paused = /^[^，。、,.!？?]{0,5}[，。、,.!？?]/.test(text)
      if (!okAction && !paused) return
    } else return
    this.onWake(text)
  }

  /**
   * 指令态：喂流拿文本 → 认出可执行指令 → 静音够久就收工。
   *
   * v2.8.101b：收工判定全部改成**按采样数**（不再用 Date.now）。
   * 旧版用墙钟，受喂音节奏、AGC 底噪与识别器吐字滞后三重干扰，
   * 实测「小猪下一首」要 700~970ms 才执行（目标 400ms 以内）。按采样数算：
   *   · cmdSilent：距离上一次「算说话」的采样数，≥ CMD_SETTLE_MS 就算说完；
   *   · cmdStable：距离上一次文本变化，≥ DRAIN_MS 才算这句话吐完
   *     （识别器要看到 ~0.3 秒尾巴才会给出最后一个字，实测 clip 补 0.3s 静音
   *      才从「小朱下一」变「小朱下一首」）。
   */
  feedCommand(samples, sampleRate) {
    this.cmdChunks.push(samples)
    this.cmdSamples += samples.length
    while (this.cmdSamples > MAX_BUFFER_SAMPLES && this.cmdChunks.length > 1) {
      const dropped = this.cmdChunks.shift()
      this.cmdSamples -= dropped ? dropped.length : 0
    }
    const n = samples.length || 0
    const rms = VOICE_VAD.rms(samples)
    // 「还在说话」只用 VAD 的指令窗门限（噪声底×2.2，底噪往下跟得很快）。
    // 别叠绝对门或本窗峰值比例：AGC 会把底噪一起抬起来，那样每块都算说话，
    // 收工永远等不到（实测 970ms 才好）。
    if (rms >= this.vad.thresholdForCommand()) this.cmdSilent = 0
    else this.cmdSilent += n
    this.cmdStable += n
    const verdict = this.vad.observeCommand(samples, sampleRate)
    if (verdict === 'end' || verdict === 'timeout') this.vadDone = verdict
    const text = this.pushStream(samples, sampleRate)
    if (text && text !== this.pendingText) {
      this.pendingText = text
      this.cmdStable = 0
      // 文本一直被识别器改写，每变一次重算：旧候选可能已经不成立
      const intent = this.resolveIntent(text, { afterWake: true })
      const strong = intent.how === 'exact' || intent.how === 'exact1' || intent.how === 'window'
      const effective = strong && intent.action && intent.action !== 'unknown' && intent.action !== 'empty'
      this.pending = effective ? { text, intent } : null
    }
    const settle = Math.round(CMD_SETTLE_MS * SAMPLE_RATE / 1000)
    const drain = Math.round(DRAIN_MS * SAMPLE_RATE / 1000)
    const grace = Math.round(WAKE_ECHO_GRACE_MS * SAMPLE_RATE / 1000)
    /* v2.8.103：唤醒态且还没解析出实质指令时累计宽限音频（点挂件 / 已有指令不走这条） */
    const noCommand = this.mode === 'wake' && !this.pending
    if (noCommand) this.wakeGraceSamples += n
    /* 已经认出可执行指令 + 静音够 150ms：立刻收工，**不再等排空**。
     * 排空只用于「靠 VAD 判说完、但还没认出指令」那条路。理由是实测：
     * 识别器要把最后一个字吐出来，得再吃约 0.5 秒尾巴（原始识别器逐块喂
     * 「小猪下一首」到「小朱下一」已过话音 0.5s，到「小朱下一首」要到 0.7s）。
     * 而「小朱下一」已经能解出 next，等下去只是白等 0.2~0.3 秒。 */
    if (this.pending && this.cmdSilent >= settle) {
      this.finishCommand(true)
      return
    }
    /* v2.8.103 唤醒后宽限续听：text 还只有唤醒词（模型滞后）就被 VAD 判说完 → 旧版立刻收工，
     * 读不到随后才吐出的指令字。宽限内重置端点继续听；到点仍无指令才承认「没听清」。 */
    if (noCommand && this.wakeGraceSamples < grace) {
      if (this.vadDone) { this.vad.reset(); this.vadDone = null }
      return
    }
    if (this.vadDone === 'timeout') this.finishCommand()
    else if (this.vadDone && this.cmdStable >= drain) this.finishCommand()
    else if (noCommand && this.wakeGraceSamples >= grace) this.finishCommand()
  }
  /* ---------------- 软件增益（v2.8.75） ---------------- */

  /** 按最近的最大音量把话抬到目标电平；只在偏小时抬，最多 ×12 */
  applyGain(samples) {
    let g = this.updateGain(samples)
    if (g <= 1.001) return samples
    // v2.8.101b：**按本块峰值再收一道**。AGC 在静音里会把增益一路顶到 ×12，
    // 说话的第一个块如果直接用 ×12 会被削平（实测 ×0.3 / ×0.05 的 fixture 全部读成
    // 「周周导周」这种垃圾文本）。这里用本块真实峰值算一个「不许削顶」的上限，
    // 让首块就能落在安全区，而不必等 AGC 慢慢降下来。
    let peak = 0
    for (let i = 0; i < samples.length; i++) {
      const a = samples[i] < 0 ? -samples[i] : samples[i]
      if (a > peak) peak = a
    }
    if (peak > 1e-4) g = Math.min(g, AGC_PEAK_CEIL / peak)
    if (g <= 1.001) return samples
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i] * g
      out[i] = v > 1 ? 1 : (v < -1 ? -1 : v)
    }
    return out
  }

  /**
   * v2.8.101b：增益目标改成按**最近峰值**算，不再按均值 RMS。
   *
   * 旧版用均值当电平基准，房间底噪 0.012 时 target 直接顶到 10 倍 —— 话音还没来，
   * 增益先跑到 ×10，第一个字必然削平（实测 ×0.3/×0.05 的 TTS 正例全读成「周周导周」）。
   * 「按最近的最大音量抬到 0.12」本来就是注释里写的意图，峰值才是那个「最大音量」：
   * 安静房间 0.5 峰值的正常说话 → target 0.24 → 增益 1（不再平白放大噪声）；
   * 远场小声 0.025 峰值 → target 4.8 → 抬到 0.12。抬完再由峰值守卫兜住不许接近满幅。
   */
  updateGain(samples) {
    let peak = 0
    for (let i = 0; i < samples.length; i++) {
      const a = samples[i] < 0 ? -samples[i] : samples[i]
      if (a > peak) peak = a
    }
    // 峰值保持 + 慢衰减：跟着「最近最大声的那一下」，不跟着平均值
    this.gainPeak = Math.max(peak, (this.gainPeak || 0) * AGC_DECAY)
    if (this.gainPeak < 1e-4) return this.gain
    const level = Math.max(this.gainPeak, AGC_MIN_LEVEL)
    let target = Math.min(AGC_MAX, Math.max(1, AGC_TARGET / level))
    // 峰值守卫：抬完不许接近满幅（AGC_PEAK_CEIL 留 5% 余量给硬限幅）
    target = Math.min(target, AGC_PEAK_CEIL / this.gainPeak)
    if (target < 1) target = 1
    // 平滑：升得快一点（约 4 块到位），降得慢（避免背景一响就掉增益）
    const k = target > this.gain ? 0.25 : 0.05
    this.gain += (target - this.gain) * k
    if (this.gain < 1) this.gain = 1
    if (this.gain > AGC_MAX) this.gain = AGC_MAX
    return this.gain
  }

  /* ---------------- 唤醒前预卷（v2.8.74） ---------------- */

  /**
   * v2.8.92：缓冲从 1.5s 缩到 1.0s。唤醒时缓冲里唤醒词只占尾部 ~0.2-0.3s，
   * 1.5s 意味着 80% 是背景（音乐/环境），CAMPPlus 的 embedding 被背景严重稀释
   * ——这是 v2.8.91 真机本人分数掉到 0.09~0.45 的主因之一。1.0s 仍覆盖
   * 唤醒词全长，人声占比明显提高。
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
      ' floor=' + this.vad.noiseFloor.toFixed(4) + ' thr=' + this.wakeThreshold().toFixed(4) +
      ' mode=' + this.mode)
    st.sum = 0; st.n = 0; st.max = 0; st.at = Date.now()
  }

  /**
   * v2.8.92：唤醒声纹 shadow（只记日志，恒放行）。
   * 真机实测本人唤醒点分数 0.09~0.21，非本人 TTS 0.08~0.14，两组完全重叠；
   * 同一人两段真机唤醒音频 cosine 只有 0.15（TTS 长音频对照 0.70~0.95，模型本身正常）
   * —— 唤醒点只有 0.4~1.0s 远场音频且被风扇噪声主导，任何阈值都分不开。
   * 声纹只保留在指令执行闸门（那一点音频更长、人声占比高，实测成功指令 0.48/0.52）。
   */
  async ownerOk(merged) {
    if (!this.speaker || !this.speaker.hasProfile()) return true
    try {
      const sc = await this.speaker.score(merged, SAMPLE_RATE)
      this.log('[voice] wake speaker score=' + (sc == null ? 'n/a' : sc.toFixed(4)) +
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
   * v2.8.92：执行闸门分数（指令窗共用）。
   * null=无档案/不可用（放行）。拦截线 = threshold - SPK_GATE_DELTA = 0.25。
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
   * 每条识别结果落一行：raw / intent / how / speaker score / mode / 时间。
   */
  logDecision(entry) {
    try {
      const fs = require('fs')
      const path = require('path')
      const dir = this.app && this.app.getPath ? this.app.getPath('userData') : null
      if (!dir) return
      const line = JSON.stringify(Object.assign({ ts: new Date().toISOString() }, entry)) + '\n'
      fs.appendFileSync(path.join(dir, 'voice-log.jsonl'), line)
      // 超过 512KB 滚动清旧（只留最近 1000 行），防无限膨胀
      const file = path.join(dir, 'voice-log.jsonl')
      const st = fs.statSync(file)
      if (st.size > 512 * 1024) {
        const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
        fs.writeFileSync(file, lines.slice(-1000).join('\n') + '\n')
      }
    } catch { /* 日志失败不影响主流程 */ }
  }

  /** keyword 带出真实命中的唤醒词（小猪/猪猪…），日志与挂件提示不再一律写「猪」 */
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

  /**
   * v2.8.101：唤醒命中。
   * 文本里已经出现两音节唤醒形态 —— 不再有 KWS 幻觉复核，也不再拿声纹拦住本人
   * （旧版这两道闸门把真机 120 条日志里的 115 条真喊全丢了）。
   * 同一个流继续用：紧接着说的指令就落在 streamText 里，由 feedCommand 判。
   */
  onWake(text) {
    if (this.mode !== 'idle') return
    let keyword = ''
    try { keyword = wakeWordOf(text) || '' } catch { keyword = '' }
    this.log('[voice] wake "' + String(text || '') + '" keyword=' + JSON.stringify(keyword))
    this.logDecision({ mode: 'wake', raw: text, action: 'wake', how: 'asr', keyword: keyword,
      speaker: null, gate: 'pass' })
    // 声纹只记账不参与判定，也不能占唤醒时延（CAMPPlus 一次约 200ms）
    if (this.speaker && this.speaker.hasProfile()) {
      try {
        const merged = this.mergeChunks(this.speakerBuf)
        Promise.resolve()
          .then(() => this.speaker.score(merged, SAMPLE_RATE))
          .then((sc) => {
            this.log('[voice] wake speaker score=' + (sc == null ? 'n/a' : sc.toFixed(4)) +
              ' → 开窗（shadow）')
          })
          .catch(() => { /* 声纹失败不影响开窗 */ })
      } catch { /* 同步异常也不影响开窗 */ }
    }
    this.beginCommand('wake', CMD_WINDOW_MS, { keepStream: true })
    this.emit('voice:wake', { keyword: keyword || '小猪', source: 'asr' })
  }

  /**
   * 开指令窗。keepStream=true 表示沿用当前流（唤醒与指令在同一句里，文本已经攒着前半句）；
   * 点挂件是独立一句，必须换新流。
   */
  beginCommand(mode, ms = CMD_WINDOW_MS, opts = {}) {
    if (this.cmdTimer) { clearTimeout(this.cmdTimer); this.cmdTimer = null }
    // 带上唤醒瞬间的前 0.4 秒：宁可多一段「猪」，也别从词中间开始截（声纹闸门要这段）
    this.cmdChunks = this.preRoll.slice()
    this.cmdSamples = this.preRollSamples
    this.pending = null
    this.pendingText = ''
    this.cmdSilent = 0
    this.cmdStable = 0
    this.vadDone = null
    this.wakeGraceSamples = 0 // v2.8.103：每条指令独立计宽限
    this.finishing = false
    this.vad.reset()
    if (!opts.keepStream) this.resetStream()
    this.mode = mode
    this.status('listening', { source: mode })
    // 整窗只是兜底：正常情况下文本一命中就等 150ms 静音收工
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
    this.pending = null
    this.pendingText = ''
    this.cmdSilent = 0
    this.cmdStable = 0
    this.vadDone = null
    if (this.vad) this.vad.reset()
    if (this.mode !== 'idle') {
      this.mode = 'idle'
      this.lastCommandAt = Date.now()
      this.resetStream()
      this.status('ready')
    }
  }

  /**
   * 收工：用当前流已经吐出的文本判指令（不必再跑一遍识别），过声纹闸门后执行。
   */
  async finishCommand(fromPending = false) {
    // VAD 收工与定时器、以及 cancelCommand 都可能撞在一起
    if (this.finishing) return
    this.finishing = true
    if (this.cmdTimer) { clearTimeout(this.cmdTimer); this.cmdTimer = null }
    const mode = this.mode
    const chunks = this.cmdChunks
    const samples = this.cmdSamples
    const text = this.streamText
    const pend = this.pending
    this.mode = 'idle'
    this.cmdChunks = []
    this.cmdSamples = 0
    this.pending = null
    this.pendingText = ''
    this.cmdSilent = 0
    this.cmdStable = 0
    this.vadDone = null
    if (this.vad) this.vad.reset()
    this.lastCommandAt = Date.now()

    if (!this.ready || samples < SAMPLE_RATE * 0.2 || !text) {
      this.resetStream()
      this.finishing = false
      this.emit('voice:recognized', { text: text || '', intent: { action: 'empty' }, source: mode })
      this.status('ready')
      return
    }
    try {
      // 文本是识别器持续改写的结果，用收工这一刻的最终态判；
      // 命中候选若与最终文本一致就直接用，省一次解析
      const intent = (pend && pend.text === text) ? pend.intent : this.resolveIntent(text, { afterWake: true })
      this.log('[voice] ' + mode + (fromPending ? '(settle) ' : ' ') + '→ ' + JSON.stringify(text))
      const valid = intent.action !== 'empty' && intent.action !== 'unknown' && intent.action !== 'error'
      // v2.8.91：指令窗执行闸门。窗内环境音/别人说话被识别成「下一首/暂停」会直接执行——
      // 有效意图在执行前必须过一次声纹闸门：非本人/纯背景不执行也不提示。
      // 这是全链路唯一的声纹拦截点（唤醒点只记账）。
      if (valid && this.speaker && this.speaker.hasProfile()) {
        const merged = this.applyGate(this.mergeChunks(chunks))
        const gate = await this.judgeGate(merged, intent)
        this.logDecision({
          mode, raw: text, action: intent.action, how: intent.how,
          speaker: gate.score, gate: gate.pass ? (gate.grey ? 'grey-pass' : 'pass') : 'reject'
        })
        if (!gate.pass) {
          this.log('[voice] ' + mode + ' 指令被声纹拒识 score=' +
            (gate.score == null ? 'n/a' : gate.score.toFixed(4)) +
            (gate.grey ? ' (灰区·低置信证据)' : '') + ' text=' + JSON.stringify(text))
          this.resetStream()
          this.finishing = false
          this.status('ready')
          return
        }
        if (gate.score != null) {
          this.log('[voice] window speaker score=' + gate.score.toFixed(4) +
            (gate.grey ? ' pass(灰区·精确命中)' : ' pass'))
        }
      } else if (valid) {
        // 无声纹档案时也落一条流水（gate=off），保持误判数据完整
        this.logDecision({ mode, raw: text, action: intent.action, how: intent.how, speaker: null, gate: 'off' })
      }
      this.emit('voice:recognized', { text, intent, source: mode })
    } catch (err) {
      this.log('[voice] 识别失败: ' + ((err && err.message) || err))
      this.emit('voice:recognized', { text: '', intent: { action: 'error' }, source: mode })
    }
    this.resetStream()
    this.finishing = false
    this.status('ready')
  }
}

module.exports = { VoiceEngine, assetsDir, SAMPLE_RATE, wakeShapeIn }
