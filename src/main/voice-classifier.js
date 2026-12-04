'use strict'
/**
 * v2.8.89：离线轻量意图分类器。
 *
 * 只在 strict 规则拒识时兜底；不联网、不上传、不依赖 ONNX。
 * 权重由 tools/train-intent-model.py 从本地词表/同音表/负样例确定性生成。
 */
const path = require('path')

const WAKE = /^(小猪小猪小猪|小猪小猪|猪猪猪|小猪|猪猪|猪|朱|珠|诸|竹)/
const PUNCT = /[，。！？、,.!?\s~～\-—…：:；;「」『』“”"']+/g

let cached

function loadModel() {
  if (cached !== undefined) return cached
  try {
    const p = path.join(__dirname, '..', 'assets', 'voice', 'intent', 'intent-model.json')
    cached = require(p)
  } catch (_) {
    cached = null
  }
  return cached
}

function norm(text) {
  let s = String(text || '').replace(PUNCT, '').toLowerCase()
  for (let i = 0; i < 3; i++) {
    const m = WAKE.exec(s)
    if (!m) break
    s = s.slice(m[0].length)
  }
  return s
}

function features(text) {
  const s = norm(text)
  if (!s) return []
  const out = []
  for (const ch of s) out.push('u:' + ch)
  for (let i = 0; i < s.length - 1; i++) out.push('b:' + s.slice(i, i + 2))
  out.push('len:' + (s.length <= 3 ? '1' : s.length <= 6 ? '2' : '3'))
  return out
}

/** @returns {{action:string, score:number, margin:number, scores:Object}|null} */
function predict(text) {
  const m = loadModel()
  if (!m || !m.labels || !m.vocab) return null
  const f = features(text)
  if (!f.length) return null
  const logs = m.labels.map((_, i) => m.logPrior[i])
  for (const token of f) {
    const idx = m.vocab[token]
    if (idx == null) continue
    for (let i = 0; i < logs.length; i++) logs[i] += m.logProb[i][idx]
  }
  let max = -Infinity
  for (const v of logs) if (v > max) max = v
  const exps = logs.map((v) => Math.exp(v - max))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  const probs = exps.map((v) => v / sum)
  const order = probs.map((p, i) => ({ p, action: m.labels[i] })).sort((a, b) => b.p - a.p)
  const scores = {}
  m.labels.forEach((l, i) => { scores[l] = +probs[i].toFixed(4) })
  return {
    action: order[0].action,
    score: +order[0].p.toFixed(4),
    margin: +((order[0].p - (order[1] ? order[1].p : 0))).toFixed(4),
    scores
  }
}

/** 只有高置信且不是 unknown 才给执行层用 */
function confident(text, minScore = 0.55, minMargin = 0.18) {
  const r = predict(text)
  if (!r) return null
  if (r.action === 'unknown' || r.action === 'empty') return null
  if (r.score < minScore || r.margin < minMargin) return null
  return r
}

module.exports = { predict, confident, norm, features, loadModel }
