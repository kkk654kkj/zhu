/* v2.8.65 离线语音挂件：主界面内嵌 + 桌面悬浮共用一份逻辑。
 * 只在主窗口采集麦克风；浮窗只显示状态与识别结果，避免两路抢占设备。 */
;(function () {
  'use strict'
  var api = window.api
  if (!api || !api.voiceState) return

  // 延迟判定：LxVoiceController 在 app.js 的 boot() 里异步创建，脚本加载时往往还不存在。
  // v2.8.66 真机复现：widget 初始化时 isMain=false，导致识别成功但从不执行指令。
  function isMain() { return !!window.LxVoiceController }
  var $ = function (id) { return document.getElementById(id) }
  var orb = $('voiceOrb')
  var bubble = $('voiceBubble')
  var panel = $('voicePanel')
  var detail = $('voiceDetail')
  var dock = $('voiceDock') || document.querySelector('.voice-dock')
  var isFloat = document.documentElement.classList.contains('voice-float')
  var floatView = null
  var playback = null
  var coverSrc = ''
  var micStream = null
  var audioCtx = null
  var processor = null
  var bubbleTimer = null
  var sensTimer = null
  var ducking = false
  var micNsOn = false
  var state = { enabled: false, wakeEnabled: true, sensitivity: 3, floating: false, ready: false }

  function say(text, ms) {
    if (!bubble) return
    bubble.textContent = String(text || '')
    bubble.hidden = false
    clearTimeout(bubbleTimer)
    bubbleTimer = setTimeout(function () { bubble.hidden = true }, ms || 2800)
  }

  /** ScriptProcessor 给的是设备采样率，离线模型要 16kHz 单声道 */
  function downsample(input, srcRate) {
    if (!input || !input.length) return new Float32Array(0)
    var rate = Number(srcRate) || 16000
    if (rate === 16000) return new Float32Array(input)
    var ratio = rate / 16000
    var len = Math.floor(input.length / ratio)
    var out = new Float32Array(len)
    for (var i = 0; i < len; i++) {
      var sum = 0
      for (var j = 0; j < ratio; j++) sum += input[Math.floor(i * ratio + j)] || 0
      out[i] = sum / ratio
    }
    return out
  }

  function stopMic() {
    try { if (processor) { processor.disconnect(); processor.onaudioprocess = null } } catch (_) {}
    try { if (micStream) micStream.getTracks().forEach(function (t) { t.stop() }) } catch (_) {}
    try { if (audioCtx) audioCtx.close() } catch (_) {}
    processor = null
    micStream = null
    audioCtx = null
    micNsOn = false
  }

  /**
   * v2.8.88：唤醒期关降噪（轻声单字不能被当底噪吃掉），指令窗期开降噪
   * （歌词/键盘声已经不需要靠声母细节去触发唤醒，干净音频对 ASR 更重要）。
   */
  function setMicNoiseSuppression(on) {
    on = !!on
    if (on === micNsOn) return
    micNsOn = on
    if (!micStream) return
    try {
      const track = micStream.getAudioTracks && micStream.getAudioTracks()[0]
      if (track && track.applyConstraints) {
        track.applyConstraints({ noiseSuppression: on }).catch(function () {})
      }
    } catch (_) {}
  }

  /** 只在主窗口压播放音量；浮窗没有 player，状态到了也不做。 */
  function setDucking(on) {
    on = !!on
    if (!isMain() || on === ducking) return
    ducking = on
    setMicNoiseSuppression(on)
    try {
      if (window.LxVoiceController && typeof window.LxVoiceController.duck === 'function') {
        window.LxVoiceController.duck(on)
      }
    } catch (_) {}
  }

  function startMic() {
    if (!isMain() || micStream || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return
    // 测试实例（LX_TEST_MUTE/LX_TEST_HIDDEN）不碰麦克风，避免占用用户设备
    if (api.appInfo) {
      api.appInfo().then(function (info) {
        if (info && (info.testMute || info.testHidden)) return
        doStartMic()
      }).catch(function () {})
    } else doStartMic()
  }

  function doStartMic() {
    // v2.8.71：关掉 noiseSuppression。浏览器默认的降噪会把「轻声说的单字『猪』」当底噪吃掉，
    // 这是唤醒词不灵的主要来源之一；回声消除保留（避免音乐串进麦克风自我唤醒），
    // 自动增益打开，远一点、小一点的声音也能抬起来。
    navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1
      }
    }).then(function (stream) {
      micStream = stream
      setMicNoiseSuppression(ducking)
      var AC = window.AudioContext || window.webkitAudioContext
      audioCtx = new AC()
      var src = audioCtx.createMediaStreamSource(stream)
      // v2.8.78：块从 4096 降到 2048（@48k ≈ 43ms）——唤醒与端点判定的时间颗粒度减半，
      // 主观延迟少一截；IPC 次数翻倍但每块很小，实测无压力
      processor = audioCtx.createScriptProcessor(2048, 1, 1)
      processor.onaudioprocess = function (e) {
        var pcm = downsample(e.inputBuffer.getChannelData(0), audioCtx.sampleRate)
        if (pcm.length) api.voiceFeed(pcm, 16000)
      }
      src.connect(processor)
      processor.connect(audioCtx.destination)
    }).catch(function (err) {
      say('麦克风不可用：' + ((err && err.message) || '未知错误'))
    })
  }

  // v2.8.72：面板上直接写版本号——换装后没重启的话，这里还是旧版本，一眼能看出来
  function showVersion() {
    var el = $('voiceVer')
    if (!el || !api.appInfo) return
    api.appInfo().then(function (info) {
      if (info && info.version) el.textContent = 'v' + info.version
    }).catch(function () {})
  }

  function setFloatView(view) {
    if (!isFloat) return
    floatView = view === 'panel' || view === 'detail' ? view : null
    if (panel) panel.hidden = floatView !== 'panel'
    if (detail) detail.hidden = floatView !== 'detail'
    document.documentElement.classList.toggle('voice-float-expanded', !!floatView)
    if (api.voiceResizeFloat) api.voiceResizeFloat(!!floatView).catch(function () {})
  }

  function fmtTime(sec) {
    var n = Number(sec)
    if (!Number.isFinite(n) || n < 0) return '0:00'
    n = Math.floor(n)
    return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0')
  }

  function setText(id, value) {
    var el = $(id)
    if (el) el.textContent = String(value == null ? '' : value)
  }

  function renderPlayback(data) {
    playback = data && typeof data === 'object' ? data : null
    if (!detail) return
    var track = playback && playback.track
    var hasData = !!(playback && playback.hasData)
    var title = track && track.title ? track.title : (track ? '未命名曲目' : '')
    var artist = track && track.artist ? track.artist : '未知歌手'
    var album = track && track.album ? track.album : '未知专辑'
    var error = playback && playback.error ? playback.error : ''
    var playState = !hasData ? '正在读取播放信息…'
      : (!track ? '等待播放' : (error ? '播放失败' : (playback.loading ? '正在加载…' : (playback.playing ? '正在播放' : '已暂停'))))
    setText('voiceTitle', title || (!hasData ? '正在读取播放信息…' : '暂未播放'))
    setText('voiceArtist', track ? artist : (!hasData ? '请稍候' : '从曲库选择一首歌'))
    setText('voiceAlbum', track ? album : '')
    setText('voicePlayState', playState)
    setText('voiceSource', track ? (track.online ? '在线音源' : '本地音乐') : '暂无音源')
    setText('voiceOutput', playback && playback.output ? playback.output : '输出状态未知')
    var cur = playback ? Number(playback.currentTime) || 0 : 0
    var dur = playback ? Number(playback.duration) || 0 : 0
    var ratio = dur > 0 ? Math.max(0, Math.min(100, cur / dur * 100)) : 0
    setText('voiceTime', fmtTime(cur))
    setText('voiceDuration', dur > 0 ? fmtTime(dur) : '--:--')
    var fill = $('voiceProgressFill')
    if (fill) fill.style.width = ratio.toFixed(2) + '%'
    var progress = $('voiceProgress')
    if (progress) progress.setAttribute('aria-valuenow', String(Math.round(ratio)))
    var errEl = $('voiceError')
    if (errEl) { errEl.hidden = !error; errEl.textContent = error ? '播放失败：' + error : '' }

    var cover = $('voiceCover')
    var empty = $('voiceCoverEmpty')
    var nextCover = track && track.cover ? track.cover : ''
    if (cover && empty) {
      if (nextCover !== coverSrc) {
        coverSrc = nextCover
        cover.hidden = true
        empty.hidden = false
        empty.textContent = nextCover ? '封面加载中…' : '暂无封面'
        if (nextCover) {
          cover.onload = function () { if (coverSrc === nextCover) { cover.hidden = false; empty.hidden = true } }
          cover.onerror = function () { if (coverSrc === nextCover) { cover.hidden = true; empty.hidden = false; empty.textContent = '封面加载失败' } }
          cover.src = nextCover
        } else cover.removeAttribute('src')
      } else if (!nextCover) empty.textContent = '暂无封面'
    }
  }

  function syncVoiceStatus(s) {
    var kind = !state.enabled ? 'off' : (s && s.state === 'error' ? 'error' : ((!state.ready && (s && s.state === 'loading')) ? 'loading' : ((s && s.state === 'listening') ? 'listening' : 'ready')))
    var label = kind === 'off' ? '语音已关闭' : (kind === 'error' ? '语音模型异常' : (kind === 'loading' ? '语音模型加载中' : (kind === 'listening' ? '正在聆听' : '待唤醒 · 说「猪」')))
    var dot = $('voiceOrbState')
    if (dot) { dot.hidden = false; dot.dataset.kind = kind; dot.title = label }
    var status = $('voiceDetailState')
    if (status) { status.dataset.kind = kind; status.textContent = label }
    var talk = $('voiceDetailTalk')
    if (talk) {
      talk.disabled = kind === 'off' || kind === 'error' || kind === 'loading'
      talk.title = talk.disabled ? label : '点击说话'
    }
    if (orb) orb.setAttribute('aria-label', isFloat ? '点击展开歌曲与语音详情' : label)
  }

  function syncPanel() {
    var en = $('voiceEnabled')
    var wake = $('voiceWake')
    var float = $('voiceFloating')
    var sens = $('voiceSensitivity')
    if (en) en.checked = !!state.enabled
    if (wake) wake.checked = !!state.wakeEnabled
    if (float) float.checked = !!state.floating
    if (sens) sens.value = String(state.sensitivity || 3)
  }

  function patch(key, value) {
    var p = {}
    p[key] = value
    api.voicePatch(p).then(function (next) {
      if (next) { Object.assign(state, next); syncPanel() }
    }).catch(function () {})
  }

  function bindPanel() {
    var en = $('voiceEnabled')
    var wake = $('voiceWake')
    var float = $('voiceFloating')
    var sens = $('voiceSensitivity')
    if (en) en.addEventListener('change', function () { patch('enabled', en.checked) })
    if (wake) wake.addEventListener('change', function () { patch('wakeEnabled', wake.checked) })
    if (float) float.addEventListener('change', function () { patch('floating', float.checked) })
    if (sens) sens.addEventListener('input', function () {
      clearTimeout(sensTimer)
      sensTimer = setTimeout(function () { patch('sensitivity', Number(sens.value)) }, 220)
    })
    var close = $('voicePanelClose')
    if (close) close.addEventListener('click', function () {
      if (isFloat) setFloatView(null)
      else if (panel) panel.hidden = true
    })
    var detailClose = $('voiceDetailClose')
    if (detailClose) detailClose.addEventListener('click', function () { setFloatView(null) })
    var detailTalk = $('voiceDetailTalk')
    if (detailTalk) detailTalk.addEventListener('click', function () {
      api.voiceClickTalk().catch(function () {})
      say('在听，请说指令…', 8000)
    })
    var dockResetBtn = $('voiceDockReset')
    if (dockResetBtn) dockResetBtn.addEventListener('click', function () {
      if (window.LxVoiceDockReset) window.LxVoiceDockReset()
      say('小球位置已复位', 1500)
    })
    var floatClose = $('voiceFloatClose')
    if (floatClose) floatClose.addEventListener('click', function () {
      api.voiceCloseFloating().catch(function () {})
    })
  }

  function execute(intent) {
    var c = window.LxVoiceController
    if (!c || !intent) return
    var label = ''
    switch (intent.action) {
      case 'next': c.next(); label = '已切歌'; break
      case 'prev': c.prev(); label = '上一首'; break
      case 'toggle': c.toggle(); label = '已切换播放'; break
      case 'play': c.play(); label = '已播放'; break
      case 'pause': c.pause(); label = '已暂停'; break
      case 'stop': c.stop(); label = '已停止'; break
      case 'volume': c.volume(intent.value); label = '音量 ' + Math.round(intent.value * 100); break
      case 'volumeUp': c.volumeStep(intent.value || 0.1); label = '音量调高'; break
      case 'volumeDown': c.volumeStep(-(intent.value || 0.1)); label = '音量调低'; break
      case 'mute': c.mute(); label = '已静音'; break
      case 'unmute': c.unmute(); label = '已取消静音'; break
      case 'mode': c.mode(intent.value); label = '模式已切换'; break
      case 'seek': c.seek(intent.value); label = intent.value > 0 ? '快进 10 秒' : '快退 10 秒'; break
      case 'favorite': c.favorite(); label = '已收藏'; break
      case 'unfavorite': c.unfavorite(); label = '已取消收藏'; break
      case 'playSong': {
        // v2.8.80：主进程按拼音找歌，是异步的
        var r = c.playSong(intent.query)
        if (r && typeof r.then === 'function') {
          r.then(function (ok) {
            say(ok ? '正在播放：' + intent.query : '本地曲库没找到：' + intent.query)
          }).catch(function () { say('点歌失败') })
          return
        }
        label = r ? '正在播放：' + intent.query : '本地曲库没找到：' + intent.query
        break
      }
      case 'voiceOff': patch('enabled', false); label = '语音已关闭'; break
      case 'empty': label = '没听清，再说一次'; break
      case 'error': label = '识别失败'; break
      // v2.8.76：没匹配到指令词就当杂音——不把识别到的乱码念回来
      case 'unknown': label = '没听清，再说一次'; break
      default: return
    }
    say(label)
  }

  function init() {
    if (!orb) return
    bindPanel()
    showVersion()
    if (dock) dock.hidden = false
    var DOCK_KEY = 'lx.voiceDockPos'
    dockRestore()
    window.addEventListener('resize', dockRestore)

    // ---- v2.8.81/2.8.83：按下压扁、松手回弹；按住小球可拖动 ----
    // 浮窗：拖的是整个窗口（走 IPC 改窗口坐标）。
    // 主界面：拖的是小球本身（固定定位改成 left/top，位置存 localStorage，重开还在）。
    var dragState = null
    var suppressClick = false

    function dockClamp(left, top) {
      var w = dock ? dock.offsetWidth : 56
      var h = dock ? dock.offsetHeight : 56
      var maxL = Math.max(4, window.innerWidth - w - 4)
      var maxT = Math.max(4, window.innerHeight - h - 4)
      return { left: Math.min(maxL, Math.max(4, Math.round(left))), top: Math.min(maxT, Math.max(4, Math.round(top))) }
    }

    function dockApply(pos, save) {
      if (!dock) return
      dock.style.left = pos.left + 'px'
      dock.style.top = pos.top + 'px'
      dock.style.bottom = 'auto'
      dock.style.right = 'auto'
      if (save) { try { localStorage.setItem(DOCK_KEY, JSON.stringify(pos)) } catch (_) {} }
    }

    function dockRestore() {
      if (!dock || isFloat || document.body.classList.contains('mini')) return
      try {
        var raw = localStorage.getItem(DOCK_KEY)
        if (!raw) return
        var p = JSON.parse(raw)
        if (p && typeof p.left === 'number' && typeof p.top === 'number') dockApply(dockClamp(p.left, p.top), false)
      } catch (_) {}
    }

    function dockReset() {
      if (!dock || isFloat) return
      dock.style.left = ''
      dock.style.top = ''
      dock.style.bottom = ''
      dock.style.right = ''
      try { localStorage.removeItem(DOCK_KEY) } catch (_) {}
    }
    window.LxVoiceDockReset = dockReset

    orb.addEventListener('pointerdown', function (e) {
      if (e && e.button !== 0) return
      orb.classList.add('is-pressed')
      orb.classList.remove('is-pop')
      var rect = dock ? dock.getBoundingClientRect() : null
      dragState = {
        x: e.screenX,
        y: e.screenY,
        sx: e.screenX,
        sy: e.screenY,
        left: rect ? rect.left : 0,
        top: rect ? rect.top : 0,
        w: rect ? rect.width : 56,
        h: rect ? rect.height : 56,
        moved: 0,
        dx: 0,
        dy: 0,
        raf: 0,
        pending: null,
        limit: null
      }
      // v2.8.87：主界面拖动把边界一次算好，拖动期间只写 transform，不再每帧读 offsetWidth/innerWidth
      if (!isFloat && rect) {
        var maxL = Math.max(4, window.innerWidth - rect.width - 4)
        var maxT = Math.max(4, window.innerHeight - rect.height - 4)
        dragState.limit = {
          minX: 4 - rect.left,
          maxX: maxL - rect.left,
          minY: 4 - rect.top,
          maxY: maxT - rect.top
        }
      }
      // 浮窗拖动交给主进程记忆「光标—窗口原点」的差值，避免逐帧累加偏差
      if (isFloat) api.voiceDragStart(e.screenX, e.screenY).catch(function () {})
      try { orb.setPointerCapture(e.pointerId) } catch (_) {}
    })

    /** 主界面拖动的位移（夹在窗口内），拖动与松手共用同一套算法 */
    function dragDelta(st, px, py) {
      var dx = px - st.sx
      var dy = py - st.sy
      if (st.limit) {
        dx = Math.min(st.limit.maxX, Math.max(st.limit.minX, dx))
        dy = Math.min(st.limit.maxY, Math.max(st.limit.minY, dy))
      }
      return { dx: dx, dy: dy }
    }

    /** 指针事件可能 200~1000Hz，合并到一帧只处理一次，避免主进程/布局被刷爆 */
    function flushDrag() {
      var st = dragState
      if (!st) return
      st.raf = 0
      var p = st.pending
      if (!p) return
      st.pending = null
      if (isFloat) {
        // 传绝对坐标：主进程按按下点反推窗口原点，125% 缩放下也不会越拖越偏、越拖越大
        api.voiceDragMove(p.x, p.y).catch(function () {})
        return
      }
      if (document.body.classList.contains('mini')) return
      var d = dragDelta(st, p.x, p.y)
      st.dx = d.dx
      st.dy = d.dy
      if (dock) dock.style.transform = 'translate3d(' + d.dx + 'px,' + d.dy + 'px,0)'
    }

    orb.addEventListener('pointermove', function (e) {
      if (!dragState) return
      var dx = e.screenX - dragState.x
      var dy = e.screenY - dragState.y
      if (!dx && !dy) return
      dragState.moved += Math.abs(dx) + Math.abs(dy)
      dragState.x = e.screenX
      dragState.y = e.screenY
      if (dragState.moved > 4 && !orb.classList.contains('is-dragging')) {
        orb.classList.add('is-dragging')
        orb.classList.remove('is-pressed')
        if (!isFloat && dock) dock.style.willChange = 'transform'
      }
      if (!orb.classList.contains('is-dragging')) return
      dragState.pending = { x: e.screenX, y: e.screenY }
      if (!dragState.raf) dragState.raf = requestAnimationFrame(flushDrag)
    })

    function endPress(e) {
      var dragged = orb.classList.contains('is-dragging')
      var st = dragState
      orb.classList.remove('is-pressed')
      orb.classList.remove('is-dragging')
      dragState = null
      if (st && st.raf) { cancelAnimationFrame(st.raf); st.raf = 0 }
      // 最后一帧可能还没跑：松手前把最新指针位置补上，避免停在上一帧的位置
      if (st && st.pending) {
        if (isFloat) api.voiceDragMove(st.pending.x, st.pending.y).catch(function () {})
        else {
          var last = dragDelta(st, st.pending.x, st.pending.y)
          st.dx = last.dx
          st.dy = last.dy
        }
        st.pending = null
      }
      if (isFloat) api.voiceDragEnd().catch(function () {})
      if (e) { try { orb.releasePointerCapture(e.pointerId) } catch (_) {} }
      if (dragged) {
        suppressClick = true // 拖完不要当点击（否则会误触发「在听」）
        if (!isFloat && dock && st) {
          // 拖动期间只动了 transform，松手才落到 left/top 并存盘
          dock.style.willChange = ''
          dock.style.transform = ''
          // 迷你窗口固定小球位置，拖动仍抑制误点，但不覆盖完整窗口的坐标。
          if (document.body.classList.contains('mini')) return
          var left = st.left + (st.dx || 0)
          var top = st.top + (st.dy || 0)
          // 贴边吸附：离左/右边缘 24px 以内就吸过去，避免半个球挂在窗口外
          var edge = 24
          if (left < edge) left = 4
          else if (left + st.w > window.innerWidth - edge) left = window.innerWidth - st.w - 4
          dockApply(dockClamp(left, top), true)
        }
        return
      }
      orb.classList.add('is-pop')
      setTimeout(function () { orb.classList.remove('is-pop') }, 460)
    }

    orb.addEventListener('pointerup', function (e) { endPress(e) })
    orb.addEventListener('pointercancel', function (e) { endPress(e) })

    orb.addEventListener('click', function () {
      if (suppressClick) { suppressClick = false; return }
      if (isFloat) {
        setFloatView(floatView === 'detail' ? null : 'detail')
        return
      }
      if (panel) panel.hidden = true
      api.voiceClickTalk().catch(function () {})
      say('在听，请说指令…', 8000)
    })
    orb.addEventListener('contextmenu', function (e) {
      e.preventDefault()
      if (isFloat) setFloatView(floatView === 'panel' ? null : 'panel')
      else if (panel) panel.hidden = !panel.hidden
    })
    document.addEventListener('keydown', function (e) {
      if (isFloat && e.key === 'Escape' && floatView) setFloatView(null)
    })

    if (api.onVoiceFloating) api.onVoiceFloating(function (p) {
      state.floating = !!(p && p.open)
      syncPanel()
    })
    if (api.onVoicePlayback) api.onVoicePlayback(renderPlayback)

    api.onVoiceStatus(function (s) {
      if (!s) return
      Object.assign(state, s)
      orb.classList.toggle('listening', s.state === 'listening')
      orb.classList.toggle('error', s.state === 'error')
      syncPanel()
      syncVoiceStatus(s)
      setDucking(s.state === 'listening' && s.duck !== false)
      if (s.state === 'listening') say('在听，请说指令…', 2500) // v2.8.103：缩短空窗提示
      else if (s.state === 'error') say('语音模型加载失败：' + (s.error || '未知错误'), 6000)
      else if (s.state === 'ready' || s.state === 'off') {
        if (s.enabled) startMic()
        else stopMic()
      }
    })
    api.onVoiceWake(function (p) {
      orb.classList.add('listening')
      say('听到「' + ((p && p.keyword) || '唤醒词') + '」，请说指令…', 2500) // v2.8.103
    })
    api.onVoiceRecognized(function (p) {
      orb.classList.remove('listening')
      setDucking(false)
      if (!p) return
      // v2.8.103：失败提示短且文案正确（旧版把唤醒词当结果念成「听到：小猪」并停留 2.8s，
      // 主观形成「空窗」，挡着二次唤醒）
      var failed = !p.intent || p.intent.action === 'empty' || p.intent.action === 'unknown' || p.intent.action === 'error'
      say(failed ? '没听清，再说一次' : (p.text ? '听到：' + p.text : '好的'), failed ? 1600 : 2200)
      if (isMain() && p.intent) execute(p.intent)
    })

    api.voiceState().then(function (s) {
      if (!s) return
      Object.assign(state, s)
      syncPanel()
      syncVoiceStatus(s)
      renderPlayback(playback)
      if (s.enabled && s.ready) startMic()
    }).catch(function () {})

    // boot() 建 player 是异步的；挂件脚本可能早于 LxVoiceController 就绪。
    // 轮询到它出现再采麦克风，避免「点了说话但一直没声音」。
    var waitController = setInterval(function () {
      if (isMain() && state.enabled && state.ready) {
        startMic()
        clearInterval(waitController)
      }
    }, 400)
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
