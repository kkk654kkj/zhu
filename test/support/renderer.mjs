import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'

// 只加载渲染层脚本，手动驱动媒体事件和计时器。没有 Electron、磁盘写入或网络请求。
export function renderer(...extra) {
  const noop = () => {}
  const timers = new Map()
  let seq = 0
  function schedule(fn, ms) { timers.set(++seq, { fn, ms }); return seq }
  function tick(ms) {
    for (const [id, timer] of [...timers]) {
      if (timer.ms <= ms && timers.delete(id)) timer.fn()
    }
  }
  const element = () => {
    const el = new EventEmitter()
    return Object.assign(el, {
      addEventListener: el.on, getBoundingClientRect: () => ({ left: 0, width: 100 }),
      setPointerCapture: noop, releasePointerCapture: noop, focus() { document.activeElement = el },
      select: noop, value: '', tagName: 'INPUT', classList: { contains: () => false }
    })
  }
  const els = new Map()
  const get = id => {
    if (!els.has(id)) els.set(id, element())
    return els.get(id)
  }
  const document = Object.assign(element(), { readyState: 'loading', getElementById: get, querySelectorAll: () => [] })
  document.activeElement = { tagName: 'BODY' }
  const api = new Proxy({}, { get: (t, k) => t[k] ?? (async () => null) })
  const window = Object.assign(element(), { api })
  const media = Object.assign(element(), {
    paused: true, ended: false, currentTime: 0, duration: 0, src: '',
    play() { this.paused = false; this.emit('play'); return Promise.resolve() },
    pause() { if (!this.paused) { this.paused = true; this.emit('pause') } },
    load() { this.currentTime = 0; this.duration = 0; this.ended = false },
    removeAttribute(key) { this[key] = '' }
  })
  const UI = new Proxy({}, { get: (t, k) => t[k] ?? noop })
  const env = vm.createContext({
    document, window, media, UI, Emitter: EventEmitter, URLSearchParams, performance,
    console: {
      warn: noop, log: noop,
      error(tag, ...args) {
        if (tag !== '[player] 音频错误:') throw new Error([tag, ...args].join(' '))
      }
    },
    setTimeout: schedule, clearTimeout: id => timers.delete(id),
    setInterval: schedule, clearInterval: id => timers.delete(id),
    Online: { playingId: null, markPlaying: noop }, toggleFavoriteCurrent: noop,
    updateHifiBadge: noop, paintExclusiveVolume: noop,
    resetAb: noop, updateMediaSession: noop, applyTrackGain: noop, updateNavCounts: noop,
    restoreResumePos: noop, rememberResume: noop, saveSettings: noop, pushDesktopLyric: noop,
    syncMediaSessionState: noop, keepAliveMediaSession: noop, updateMediaPosition: noop,
    enforceAbLoop: noop, pushVoicePlayback: noop, RESUME_MIN_DURATION: 600
  })
  for (const file of ['util', 'player', 'app', 'shortcuts', 'scan', ...extra]) {
    const src = readFileSync(new URL('../../src/renderer/js/' + file + '.js', import.meta.url), 'utf8')
    vm.runInContext(src, env, { filename: file + '.js' })
  }
  const { state, player } = vm.runInContext(`
    audio = media
    player = new Player(audio, { fadeMs: 0 })
    toast = loadLyric = renderView = () => {}
    state.ab = { a: null }
    bindPlayer()
    ;({ state, player })
  `, env)
  return { state, player, media, UI, api, get, window, document, env, tick, run: code => vm.runInContext(code, env) }
}

export const track = id => ({ id, title: id, audio: 'local://' + id })
