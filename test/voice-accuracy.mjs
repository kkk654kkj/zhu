#!/usr/bin/env node
/**
 * v2.8.88：语音命令准确率回归。
 * ① 严格模式：歌词/闲聊里的模糊滑窗不再触发动作；
 * ② 点歌二次核对：查库命中则规整到库内标题，查不到就不执行；
 * ③ 指令窗 ducking：状态带 duck，主窗口临时压低播放音量。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const REPO = process.env.LX_REPO || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8')
let passed = 0
function ok(name, cond, extra = '') {
  assert.ok(cond, name + (extra ? '  ' + extra : ''))
  passed++
  console.log('  ✓ ' + name + (extra ? '  ' + extra : ''))
}

const { parseVoiceCommand } = require(path.join(REPO, 'src/main/voice-intent.js'))
const { VoiceEngine } = require(path.join(REPO, 'src/main/voice-engine.js'))

console.log('voice-accuracy: 严格命令闸门')
ok('歌词混句不切歌', parseVoiceCommand('想听一首歌', { strict: true }).action === 'unknown')
ok('唱一首+歌名不误判下一首', parseVoiceCommand('唱一首晴天', { strict: true }).action === 'unknown')
ok('长句滑窗不误判下一首', parseVoiceCommand('这个歌词有一首', { strict: true }).action === 'unknown')
ok('同音归一后仍可切歌', parseVoiceCommand('嗯那个切歌吧', { strict: true }).action === 'next')
ok('单字同音仍可切歌', parseVoiceCommand('切个', { strict: true }).action === 'next')
ok('旧模式保持宽松（不影响旧用例）', parseVoiceCommand('想听一首歌').action === 'next')
ok('点歌槽位允许前面语气词', parseVoiceCommand('那个我想听晴天', { strict: true }).query === '晴天')

console.log('voice-accuracy: 曲库二次核对')
const found = [{ id: 't1', title: '晴天', artist: '周杰伦' }]
const engine = new VoiceEngine({ findSong: () => found })
ok('命中则规整到库内标题', (() => {
  const i = engine.resolveIntent('我想听情天')
  return i.action === 'playSong' && i.query === '晴天' && i.match && i.match.artist === '周杰伦'
})())
const empty = new VoiceEngine({ findSong: () => [] })
ok('查不到歌名就不执行', empty.resolveIntent('播放不存在的歌').action === 'unknown')
const pending = new VoiceEngine({ findSong: () => null })
ok('曲库未就绪不拦住点歌', pending.resolveIntent('播放晴天').action === 'playSong')

console.log('voice-accuracy: 指令窗 ducking')
const events = []
const duckEngine = new VoiceEngine({ emit: (ch, p) => events.push([ch, p]) })
duckEngine.beginCommand('wake')
ok('listening 状态带 duck=true', events.some(([ch, p]) => ch === 'voice:status' && p.state === 'listening' && p.duck === true))
duckEngine.cancelCommand()
ok('收工后 duck=false', events.some(([ch, p]) => ch === 'voice:status' && p.state === 'ready' && p.duck === false))

console.log('voice-accuracy: 接线静态检查')
const app = read('src/renderer/js/app.js')
const widget = read('src/renderer/js/voice-widget.js')
const main = read('src/main/main.js')
const ve = read('src/main/voice-engine.js')
ok('控制器暴露 duck', /LxVoiceController = \{[\s\S]{0,200}?duck:\s*duckPlayback/.test(app))
ok('duck 用 silent 音量避免写盘', /setVolume\(v,\s*true\)/.test(app) && /setVolume\(b\.volume,\s*true\)/.test(app))
ok('挂件按状态切换 duck', /setDucking\(s\.state === 'listening' && s\.duck !== false\)/.test(widget))
ok('指令窗开浏览器降噪', /applyConstraints\(\{\s*noiseSuppression:\s*on\s*\}\)/.test(widget))
ok('识别结束立刻恢复', /onVoiceRecognized\(function \(p\) \{[\s\S]{0,120}?setDucking\(false\)/.test(widget))
ok('主进程把 findSong 交给引擎', /findSong:\s*\(q\) =>[\s\S]{0,120}?library\.findSong/.test(main))
ok('引擎使用严格解析', /parseVoiceCommand\(text, \{ strict: true(, afterWake: !!opts\.afterWake)? \}\)/.test(ve))
ok('引擎用曲库核对点歌', /this\.findSong\(query\)/.test(ve))

console.log('全部通过（' + passed + ' 项）')
