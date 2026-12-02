'use strict'

/** 语音挂件只接收展示所需字段，绝不把音频路径或完整曲目对象带进浮窗。 */
function text(value, max = 300) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function number(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function coverUrl(value) {
  const url = text(value, 2048)
  return /^(lxcover:\/\/|lxfile:\/\/|data:image\/|https?:\/\/)/i.test(url) ? url : ''
}

function sanitizePlayback(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const source = input.track && typeof input.track === 'object' ? input.track : null
  return {
    hasData: true,
    track: source ? {
      id: text(source.id, 200),
      title: text(source.title),
      artist: text(source.artist),
      album: text(source.album),
      cover: coverUrl(source.cover),
      online: !!source.online,
      format: text(source.format, 32),
      sampleRate: number(source.sampleRate),
      bitsPerSample: number(source.bitsPerSample)
    } : null,
    playing: !!input.playing,
    loading: !!input.loading,
    currentTime: number(input.currentTime),
    duration: number(input.duration),
    output: text(input.output, 40),
    error: text(input.error, 300)
  }
}

module.exports = { sanitizePlayback }
