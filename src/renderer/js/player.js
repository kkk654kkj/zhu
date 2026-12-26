'use strict'
/**
 * 播放器内核：队列、播放模式、淡入淡出、音量、进度。
 * 事件：track-change / state-change / time / mode-change / queue-change / ended
 */

class Player extends Emitter {
  constructor(audio, opts = {}) {
    super()
    this.audio = audio
    this.tracks = []            // 当前队列（ClientTrack 数组）
    this.index = -1             // 队列内索引
    this.mode = 'list'          // list(列表循环) | single(单曲) | shuffle(随机) | order(顺序)
    this.fadeMs = opts.fadeMs ?? 350
    this.volume = opts.volume ?? 0.8
    this.muted = opts.muted ?? false
    this._fadeTimer = null
    this._fadeTimeout = null     // 淡出结束后执行 pause 的延时器（必须可取消，否则连点会自停）
    this._fadeDir = null         // 'in' | 'out'，淡入时目标跟随 this.volume
    // 后端出错会自行暂停，不能拿 audio.paused 判断用户想不想继续播放。
    this.wantsPlayback = false
    this.playbackRevision = 0
    this._failed = false
    this._shufflePool = []
    this._pendingSeek = null
    this._endingHandled = false
    this._loadedTrack = null     // 上一次真正 load 进 audio 的曲目（用于切歌时上报播放位置）
    // v3.3.71（T02-04）：加载态。换曲时置真，由真实事件（元数据 / 可播 / 出错 / 主进程
    // now-playing）收掉 —— 不再用一个固定延时去猜「大概该好了」。
    this.loading = false

    // v2.8.49 / v3.3.57：加载看门狗。上游响应头已发、正文却不来时，<audio>
    // 既不触发 error 也不 reject play()，底栏会永久停在「播放态 + 0:00 / --:--」。
    // 只要 20 秒内没有任何缓冲数据 / 元数据，就明确报错交给既有跳曲链。
    // progress / loadedmetadata / canplay 都会续期或收掉它，慢速但真在传的流不会被误杀。
    this._loadTimer = null
    this._loadReady = false
    this._clearLoadWatchdog = () => {
      if (this._loadTimer) clearTimeout(this._loadTimer)
      this._loadTimer = null
    }
    this._armLoadWatchdog = () => {
      if (this._loadReady) return
      this._clearLoadWatchdog()
      this._loadTimer = setTimeout(() => {
        this._loadTimer = null
        if (this._loadReady || !audio.src) return
        this._failLoad(new Error('音频加载超时（上游无数据）'))
      }, 20000)
    }

    audio.preload = 'auto'
    audio.volume = this.muted ? 0 : this.volume

    audio.addEventListener('timeupdate', () => {
      this.emit('time', audio.currentTime, audio.duration || 0)
    })
    audio.addEventListener('durationchange', () => {
      this.emit('time', audio.currentTime, audio.duration || 0)
    })
    audio.addEventListener('loadedmetadata', () => {
      this._loadReady = true
      this._setLoading(false)
      this._clearLoadWatchdog()
      if (this._pendingSeek != null) {
        try { audio.currentTime = this._pendingSeek } catch {}
        this._pendingSeek = null
      }
      this.emit('time', audio.currentTime, audio.duration || 0)
    })
    audio.addEventListener('canplay', () => {
      this._loadReady = true
      this._setLoading(false)
      this._clearLoadWatchdog()
    })
    audio.addEventListener('progress', () => {
      if (!this._loadReady && !this._failed) this._armLoadWatchdog()
    })
    audio.addEventListener('play', () => this.emit('state-change', true))
    audio.addEventListener('pause', () => this.emit('state-change', false))
    audio.addEventListener('ended', () => this._onEnded())
    audio.addEventListener('error', () => {
      const err = audio.error
      console.error('[player] 音频错误:', err && err.code, err && err.message)
      this._failLoad(err)
    })
  }

  _failLoad(err) {
    if (this._failed || !this.current) return
    this._failed = true
    this._clearLoadWatchdog()
    this._setLoading(false)
    this.emit('error', err)
  }

  get current() {
    return this.index >= 0 ? this.tracks[this.index] || null : null
  }

  // 媒体尚未就绪时，后端位置仍为零。保存会话和切歌应使用等待生效的跳转位置。
  get position() {
    return this._pendingSeek ?? (this.audio.currentTime || 0)
  }

  get isPlaying() {
    return !this.audio.paused && !this.audio.ended
  }

  /* ---------- 队列 ---------- */

  /**
   * 设置队列并开始播放
   * @param {Array} tracks
   * @param {number} startIndex
   * @param {boolean} autoplay
   * @param {boolean} force 同一 id 也强制重新加载（在线换源：id 不变、地址变了）
   */
  setQueue(tracks, startIndex = 0, autoplay = true, force = false) {
    const prevId = this.current ? this.current.id : null
    this.tracks = tracks.slice()

    const target = this.tracks.length
      ? Math.max(0, Math.min(startIndex, this.tracks.length - 1))
      : -1
    const targetId = target >= 0 ? this.tracks[target].id : null

    this.index = target
    this._buildShufflePool()
    this.emit('queue-change', this.tracks, this.index)

    if (target < 0) { this.stop(); return }
    // v3.3.66：只比 id 会把「同一首歌换了地址」当成同一首直接早退
    // （在线换源兜底就是这么被吞掉的：新地址从未 load，只对死链再 play 一次）
    if (!force && targetId === prevId && this.audio.src) {
      // 目标就是当前这首：不重新加载，只在需要时恢复播放
      if (autoplay && (this.audio.paused || this._fadeTimeout || this._failed)) this.play()
      return
    }
    this._loadCurrent(autoplay)
  }

  addToQueue(track, { next = false } = {}) {
    if (!track) return
    if (next && this.index >= 0) {
      this.tracks.splice(this.index + 1, 0, track)
      // 原有洗牌顺序不变，显式指定的“下一首”也要在随机模式生效。
      this._shufflePool = this._shufflePool.map(i => i > this.index ? i + 1 : i)
      this._shufflePool.splice(this._shufflePool.indexOf(this.index) + 1, 0, this.index + 1)
      this.emit('queue-change', this.tracks, this.index)
    } else {
      this.tracks.push(track)
      // v3.3.9：队尾追加不重建洗牌池 —— 以前任何加歌都整轮重洗，
      // 随机模式同一「轮」里听过的歌可能再出现
      this._shufflePool.push(this.tracks.length - 1)
      this.emit('queue-change', this.tracks, this.index)
    }
  }

  removeFromQueue(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.tracks.length) return
    const wasCurrent = index === this.index
    this.tracks.splice(index, 1)
    if (index < this.index) this.index--
    else if (wasCurrent) this.index = Math.min(this.index, this.tracks.length - 1)
    if (wasCurrent) this._buildShufflePool()
    else this._shufflePool = this._shufflePool.filter(i => i !== index).map(i => i > index ? i - 1 : i)
    this.emit('queue-change', this.tracks, this.index)
    if (wasCurrent) {
      if (this.index >= 0) this._loadCurrent(this.wantsPlayback && this.isPlaying)
      else this.stop()
    }
  }

  /** 队列内拖拽排序：移动一项，并让 index 继续指向"正在播的那首" */
  moveInQueue(from, to) {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return
    const len = this.tracks.length
    if (from < 0 || to < 0 || from >= len || to >= len) return
    // 多次加入同一曲目时，对象引用也相同。按移动区间平移下标，保留当前行和随机顺序。
    const moved = i => {
      if (i === from) return to
      if (from < i && i <= to) return i - 1
      if (to <= i && i < from) return i + 1
      return i
    }
    const [item] = this.tracks.splice(from, 1)
    this.tracks.splice(to, 0, item)
    this.index = moved(this.index)
    this._shufflePool = this._shufflePool.map(moved)
    this.emit('queue-change', this.tracks, this.index)
  }

  clearQueue() {
    this.stop()
    this.tracks = []
    this.index = -1
    this._buildShufflePool()
    this.emit('queue-change', this.tracks, this.index)
  }

  /** 加载态的唯一写入口：变化才发事件，界面不必轮询也不用固定延时兜底 */
  _setLoading(v) {
    const next = !!v
    if (this.loading === next) return
    this.loading = next
    this.emit('loading-change', next)
  }

  _buildShufflePool(start = this.index) {
    this._shufflePool = this.tracks.map((_, i) => i)
    for (let i = this._shufflePool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[this._shufflePool[i], this._shufflePool[j]] = [this._shufflePool[j], this._shufflePool[i]]
    }
    // 新队列以当前曲为首项。整轮结束再重洗时，只避免首尾连续播放同一条。
    const pool = this._shufflePool
    let first = pool.indexOf(start)
    if (first < 0 && pool.length > 1 && pool[0] === this.index) {
      first = 1 + Math.floor(Math.random() * (pool.length - 1))
    }
    if (first > 0) [pool[0], pool[first]] = [pool[first], pool[0]]
  }

  /* ---------- 播放控制 ---------- */

  /**
   * 播放一首，可指定它在队列里的位置。
   *
   * v3.3.74（R02-05b）：以前一律按 id 定位 —— 队列里同一首出现两次时（重复添加、
   * 收藏里同一 id 的两个副本）点第二条永远跳回第一条播。现在三层定位：
   * 显式 startIndex（调用方知道位置）→ 对象引用（track 就是队列里那个对象）
   * → id（旧调用点的兜底，只有一份时结果不变）。
   * 本函数当前无显式调用点（牌面 R02-05b 的 grep 清单：仅定义），改签名不影响现有链路。
   */
  playTrack(track, queue, startIndex) {
    if (!track) return
    const explicit = Number.isInteger(startIndex) && startIndex >= 0
    const locate = (arr) => {
      if (!Array.isArray(arr) || !arr.length) return -1
      if (explicit && startIndex < arr.length) {
        const hit = arr[startIndex]
        if (hit && (hit === track || String(hit.id) === String(track.id))) return startIndex
      }
      const byRef = arr.indexOf(track)
      if (byRef >= 0) return byRef
      return arr.findIndex((t) => t && String(t.id) === String(track.id))
    }
    if (queue && queue.length) {
      const idx = locate(queue)
      this.setQueue(queue, idx >= 0 ? idx : 0, true)
      return
    }
    // 给了位置就按位置播：队里第 2 个副本正在播时，点第 1 个要真的换过去
    if (!explicit && this.current && String(this.current.id) === String(track.id)) {
      this.play()
      return
    }
    const idx = locate(this.tracks)
    if (idx < 0) {
      this.addToQueue(track)
      this.index = this.tracks.length - 1
      this._loadCurrent(true)
      return
    }
    // 显式指到「正停在这一条上」就不重载，与 setQueue 的同 id 早退口径一致
    if (explicit && this.index === idx) { this.play(); return }
    this.index = idx
    this._loadCurrent(true)
  }

  _loadCurrent(autoplay = true) {
    const track = this.current
    if (!track) { this.stop(); return }
    this._clearLoadWatchdog()
    this._clearFade()
    this.playbackRevision++
    this.wantsPlayback = autoplay
    this._failed = false
    this._loadReady = false
    this._setLoading(true)
    // 切走之前把上一首的播放位置报出去（长音轨断点续播要靠它）
    if (this._loadedTrack && this._loadedTrack.id !== track.id) {
      this.emit('track-leave', this._loadedTrack, this.position)
    }
    this._loadedTrack = track
    this._endingHandled = false
    // v3.3.13：跨 load 复位 700ms 抑制窗，短曲目 / 快速切歌的曲末不被误吞
    this._lastEndedAt = 0
    this._pendingSeek = null
    // v3.3.71（T02-03）：在线曲地址为空 = 本地代理还没拿到端口。
    // 以前照旧赋给 <audio>，相对 /stream 在 file:// 页面下变成 file:///stream，
    // 报 ERR_FILE_NOT_FOUND 被错误链当成坏链换源，连着几首全部「失败」。
    // 这里明确报一个可识别的错误，交给 app.js 提示并停住，不进跳曲链。
    if (!track.audio) {
      const err = new Error(track.online ? '在线地址未就绪（本地代理端口未绑定）' : '曲目地址为空（文件可能已被移动或删除）')
      // v3.3.71 修：只有在线曲才是「代理端口没就绪」，才该停住等重试。
      // 本地文件地址为空（盘掉线 / 文件被删）仍走原有失败链：计数 → 自动跳下一首，
      // 否则一张专辑里缺一个文件就会整队停在这里。
      if (track.online) err.code = 'NO_PROXY'
      // v3.3.73（A02）：以前这里只报错、不动上一首 —— audio 里还是上一首的 src、上一首
      // 也还在响。后果：① 用户再点播放，play() 看到 src 非空直接把上一首放出来（界面显示
      // 这首、耳朵听另一首）；② 下次切歌时 track-leave 拿上一首的 currentTime 记到这首
      // 头上，长音轨的断点被写错。先收干净再报错。
      this._loadedTrack = null
      try { this.audio.pause() } catch (e) { /* 忽略 */ }
      try { this.audio.removeAttribute('src') } catch (e) { /* 忽略 */ }
      try { this.audio.load() } catch (e) { /* 忽略 */ }
      this._clearLoadWatchdog()
      this._setLoading(false)
      this.emit('track-change', track)
      this._failLoad(err)
      return
    }
    this.audio.src = track.audio
    this.audio.load()
    this._armLoadWatchdog()
    this.emit('track-change', track)
    if (autoplay) this.play()
    else this.audio.pause()
  }

  play() {
    if (!this.current) {
      if (this.tracks.length) { this.index = 0; this._loadCurrent(true) }
      return
    }
    // 第四轮 §4.6(e)：停止后 current 还在、src 已被清掉。以前直接 audio.play()，
    // 界面显示「播放中」却没有声音、进度按插值空走（假播放）。这里重新加载当前曲。
    if (!this.audio.src || this._failed) { this._loadCurrent(true); return }
    // v3.3.73（A02）：当前曲压根没有地址（在线代理未就绪 / 文件已不在）时，audio 里可能
    // 还留着上一首的 src —— 直接 play() 会把上一首放出来。走一次 _loadCurrent 让它报错。
    if (!this.current.audio) { this._loadCurrent(true); return }
    this.wantsPlayback = true
    const revision = ++this.playbackRevision
    const p = this.audio.play()
    if (p && p.catch) p.catch((err) => {
      if (revision !== this.playbackRevision) return
      // 自动播放策略拒绝（NotAllowedError）不是文件坏了，别触发自动跳曲
      if (!err || err.name === 'AbortError') return
      if (err.name === 'NotAllowedError') {
        this.wantsPlayback = false
        this._clearLoadWatchdog()
        this._setLoading(false)
        return
      }
      console.warn('[player] play 失败:', err.message)
      // v3.3.18：直链失效 / 格式不支持时以前只打一行 warn，app.js 的 error
      // 处理完全收不到 —— 界面停在「播放中」却没声音，也不会自动跳曲
      this._failLoad(err)
    })
    this._fadeIn()
  }

  pause() {
    this.wantsPlayback = false
    this.playbackRevision++
    this._fadeOut(() => this.audio.pause())
  }

  toggle() {
    if (this.isPlaying && !this._fadeTimeout) this.pause()
    else this.play()
  }

  /**
   * 停止播放并释放当前音源。
   *
   * 第四轮 §4.6 补出的四个确切危害，这里一并处理：
   *  (a) 清 src 之前必须先取 currentTime —— 否则长音轨的断点被归零写盘；
   *  (b) 只能 emit 一次 track-leave，且要立刻把 _loadedTrack 置空 ——
   *      否则 _loadCurrent 会再发一次 pos=0，resume.js 会把断点当成「刚开头」删掉（数据删除）；
   *  (c) _endingHandled / _pendingSeek / _lastEndedAt 必须复位，否则下次曲末被误吞；
   *  (d) MpvAudio.removeAttribute 推进 load 代次时也要同步 _endedEpoch（见 mpvaudio.js）。
   */
  stop() {
    this._clearLoadWatchdog()
    this.wantsPlayback = false
    this.playbackRevision++
    this._loadReady = false
    this._setLoading(false)
    this._clearFade()
    const prev = this._loadedTrack
    let pos = 0
    try { pos = Number(this.position) || 0 } catch (e) { pos = 0 }
    this.audio.pause()
    if (prev) {
      this._loadedTrack = null
      this.emit('track-leave', prev, pos)
    }
    this.audio.removeAttribute('src')
    try { this.audio.load() } catch {}
    this._endingHandled = false
    this._pendingSeek = null
    this._lastEndedAt = 0
    this.emit('state-change', false)
  }

  /**
   * 「往后一首」的公共骨架：index 前进一位并处理越界。
   * 两种落点策略覆盖了 next() 与 skipToNext() 的全部差异。
   *
   * @param {object} opts
   * @param {boolean} opts.stopAtEnd 越界时是否停在最后一首并停播（顺序模式）
   * @param {() => void} [opts.onWrap] 绕回第 0 首时的回调（列表循环的 queue-end 在这里发）
   * @returns {boolean} false = 已停播，调用方不要再 load
   */
  _advance({ stopAtEnd, onWrap }) {
    this.index += 1
    if (this.index < this.tracks.length) return true
    if (stopAtEnd) {
      this.index = this.tracks.length - 1
      this.stop()
      return false
    }
    this.index = 0
    if (onWrap) onWrap()
    return true
  }

  next(auto = false, fromError = false) {
    if (!this.tracks.length) return
    if (this.mode === 'single' && auto) {
      // v2.8.52 / v3.3.61：独占下 mpv 曲末会 end-file(eof) 卸载文件进 idle。
      // 先 seek(0) 会把 MpvAudio._ended 复位，紧接着 play() 就退化成「对 idle
      // 的 mpv 发 pause=false」，文件永远载不回来 → 界面播放中但永久无声。
      // ended 态必须直接 play()，让独占后端走重新 load() 的分支。
      if (this.audio.ended) this.play()
      else { this.seek(0); this.play() }
      return
    }
    if (this.mode === 'shuffle') {
      this.index = this._nextShuffleIndex(1)
      // v3.3.63：随机模式放完一轮也必须算「整队播完」—— 以前只有 list 绕回与 order 停在
      // 末曲才会 emit('queue-end')，随机模式下「播放结束后关机」永远等不到，挂着睡觉
      // 指望自动关机的用户会一直放到天亮。prev() 不消费这个标记，不会被误触发。
      if (this._shuffleWrapped && auto && !fromError) this.emit('queue-end')
    } else {
      // 列表循环绕过一圈也算"播完一轮"——「播放结束后关机」要的就是这个时刻；
      // 但坏盘连续跳曲（fromError）绕回不算，别误触发关机。next(true) 行为不变。
      const ok = this._advance({
        stopAtEnd: this.mode !== 'list',
        onWrap: () => { if (auto && !fromError) this.emit('queue-end') }
      })
      if (!ok) return
    }
    this._loadCurrent(true)
  }

  /**
   * v3.3.13：播放失败自动跳曲（app.js 调用）。
   * 强制 index+1：忽略单曲循环、不 emit('queue-end')（坏盘不能误触发关机）；
   * 越界时 list / shuffle 绕回 0，order 停在末尾并停播。
   */
  skipToNext() {
    if (!this.tracks.length) return
    if (!this._advance({ stopAtEnd: this.mode === 'order' })) return
    this._loadCurrent(true)
  }

  prev() {
    if (!this.tracks.length) return
    // 播放超过 3 秒时，"上一首"回到本曲开头
    if (this.audio.currentTime > 3) { this.seek(0); return }
    if (this.mode === 'shuffle') {
      this.index = this._nextShuffleIndex(-1)
    } else {
      this.index = this.index - 1
      if (this.index < 0) this.index = this.tracks.length - 1
    }
    this._loadCurrent(true)
  }

  _nextShuffleIndex(dir) {
    if (!this._shufflePool.length) this._buildShufflePool()
    // v3.3.63：把「这一轮洗牌是否绕回」记在实例上，供 next() 判 queue-end。
    // 不改返回值，prev() 与其它调用点行为不变。
    this._shuffleWrapped = false
    const pos = this._shufflePool.indexOf(this.index)
    let p = pos + dir
    if (p < 0) p = this._shufflePool.length - 1
    if (p >= this._shufflePool.length) {
      this._buildShufflePool(-1)
      p = 0
      this._shuffleWrapped = true
    }
    const target = this._shufflePool[p]
    return target >= 0 && target < this.tracks.length ? target : 0
  }

  _onEnded() {
    // 主动暂停（含淡出中）、停止或加载失败后，迟到的曲终不能启动下一首或触发关机。
    if (!this.wantsPlayback || this._failed) return
    // v3.3.13：mpv 曲末双事件；mpvaudio 有 700ms 窗，这里再兜一层
    if (this._endingHandled || Date.now() - (this._lastEndedAt || 0) < 700) return
    this._lastEndedAt = Date.now()
    this._endingHandled = true
    this.emit('ended', this.current)
    if (this.mode === 'single') {
      // v3.3.9：必须把 _endingHandled 复位 —— 以前只有第一遍能触发 ended，
      // 第二遍播完事件被吞，单曲循环卡在曲末（不循环、不切歌）
      this._endingHandled = false
      // v2.8.52 / v3.3.61：同上，曲末不能先 seek(0) 再 play()。
      if (this.audio.ended) this.play()
      else { this.seek(0); this.play() }
      return
    }
    if (this.mode === 'order' && this.index >= this.tracks.length - 1) {
      // v3.3.13：停在最后一首也要复位守卫，否则手动重播播完会被吞
      this._endingHandled = false
      this.wantsPlayback = false
      this.emit('state-change', false)
      // v2.1：整队播完（顺序模式停在最后一首）——主进程据此决定要不要关机/休眠
      this.emit('queue-end')
      return
    }
    this.next(true)
  }

  /* ---------- 进度 ---------- */

  seek(sec) {
    const dur = this.audio.duration || 0
    if (!Number.isFinite(sec)) sec = 0
    if (!dur) { this._pendingSeek = Math.max(0, sec); return }
    this._pendingSeek = null
    this.audio.currentTime = Math.max(0, Math.min(sec, dur - 0.05))
    this.emit('time', this.audio.currentTime, dur)
  }

  seekRatio(r) {
    const dur = this.audio.duration || 0
    if (!dur) return
    this.seek(dur * Math.max(0, Math.min(1, r)))
  }

  /* ---------- 音量 / 淡入淡出 ---------- */

  setVolume(v, silent = false) {
    if (!Number.isFinite(v)) v = this.volume
    this.volume = Math.max(0, Math.min(1, v))
    // 淡入/淡出进行中都不要直写 audio.volume：渐变 tick 会按自己的曲线覆盖直写
    // （淡入期直写表现为「拖音量弹回去」，淡出期直写表现为「音量先跳新值再被拉回 0」）
    // v3.3.9：把淡出也纳入
    if (!this.muted && !this._fadeDir) this.audio.volume = this.volume
    if (!silent) this.emit('vol-change', this.volume, this.muted)
  }

  setMuted(m) {
    this.muted = !!m
    this.audio.volume = this.muted ? 0 : this.volume
    this.emit('vol-change', this.volume, this.muted)
  }

  setFadeMs(ms) {
    this.fadeMs = Math.max(0, Math.min(3000, ms | 0))
  }

  _clearFade() {
    if (this._fadeTimer) {
      clearInterval(this._fadeTimer)
      this._fadeTimer = null
    }
    if (this._fadeTimeout) {
      clearTimeout(this._fadeTimeout)
      this._fadeTimeout = null
    }
    this._fadeDir = null
  }

  _fadeTo(target, dir = 'in') {
    this._clearFade()
    const dur = this.fadeMs
    if (!dur) { this.audio.volume = target; return }
    if (Math.abs(this.audio.volume - target) < 0.005) { this.audio.volume = target; return }
    this._fadeDir = dir
    const stepMs = 20
    const steps = Math.max(1, Math.round(dur / stepMs))
    let i = 0
    this._fadeTimer = setInterval(() => {
      i++
      // 目标动态取值：淡入时跟随 this.volume，所以拖动音量滑块能即时生效，
      // 不会被闭包里那份旧 target 覆盖（旧实现会在 350ms 内把滑块拉回去）
      const goal = this._fadeDir === 'in' && !this.muted ? this.volume : 0
      const remain = Math.max(1, steps - i + 1)
      const next = this.audio.volume + (goal - this.audio.volume) / remain
      this.audio.volume = Math.max(0, Math.min(1, next))
      // 这里只能收掉自己的 interval。
      // 早先调的是 _clearFade()，它顺手把 _fadeOut 排好的"淡完就暂停"定时器也清了：
      // 淡出 350ms 的 interval 在 360ms 收尾，而暂停定时器排在 380ms，
      // 于是一定先被取消 —— 共享输出下按暂停只会静音，歌其实还在跑。
      // （独占输出 fadeMs=0 走的是直接暂停的短路，所以这个问题一直没暴露。）
      if (i >= steps) {
        clearInterval(this._fadeTimer)
        this._fadeTimer = null
        this._fadeDir = null
      }
    }, stepMs)
  }

  _fadeIn() {
    // 独占输出（mpv）：任何软件音量渐变都会破坏位完美，直接跳过
    // v3.3.9：早退分支也要清 _fadeTimeout —— 暂停→静音→播放的序列里，
    // 残留的「淡完即暂停」定时器会在 fadeMs+30ms 后把刚点的播放按下去
    if (this.audio.noFade || this.muted) { this._clearFade(); return }
    if (!this._fadeTimeout) this.audio.volume = 0
    this._fadeTo(this.volume, 'in')
  }

  _fadeOut(done) {
    // v3.3.13：早退也要清淡入定时器，否则淡出期间残留的渐变会继续改音量
    if (this.audio.noFade || this.muted || !this.fadeMs) { this._clearFade(); done && done(); return }
    const from = this.audio.volume
    if (from <= 0.01) { this._clearFade(); done && done(); return }
    this._fadeTo(0, 'out')
    // 延时器必须存下来：用户点暂停后 350ms 内又点播放时，_fadeIn() 会调 _clearFade()
    // 把它取消掉，否则会出现「点了播放，过一会儿自己停了」
    this._fadeTimeout = setTimeout(() => {
      this._fadeTimeout = null
      done && done()
    }, this.fadeMs + 30)
  }

  setMode(mode) {
    this.mode = mode
    if (mode === 'shuffle') this._buildShufflePool()
    this.emit('mode-change', mode)
  }

  cycleMode() {
    const order = ['list', 'single', 'shuffle', 'order']
    const i = order.indexOf(this.mode)
    this.setMode(order[(i + 1) % order.length])
    return this.mode
  }
}

const MODE_LABEL = {
  list: '列表循环',
  single: '单曲循环',
  shuffle: '随机播放',
  order: '顺序播放'
}
const MODE_ICON = {
  list: 'i-list',
  single: 'i-repeat-one',
  shuffle: 'i-shuffle',
  order: 'i-repeat'
}
