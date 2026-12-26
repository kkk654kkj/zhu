#!/usr/bin/env node
'use strict'
/** v2.8.86：桌面挂件信息展示 + 关闭状态同步回归。 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sanitizePlayback } from '../src/main/voice-playback.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')
let pass = 0
let fail = 0
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ✗ ' + name) }
}

console.log('\n[1] 播放快照白名单')
const sample = sanitizePlayback({
  track: {
    id: 't1', title: '歌曲', artist: '歌手', album: '专辑', cover: 'lxcover://local/t1',
    online: false, format: 'FLAC', sampleRate: 44100, bitsPerSample: 16,
    audio: 'D:/private/secret.flac', path: 'D:/private/secret.flac'
  },
  playing: true, loading: false, currentTime: 12.5, duration: 200,
  output: '独占输出', error: ''
})
ok('保留展示字段', sample.track.title === '歌曲' && sample.track.artist === '歌手' && sample.track.album === '专辑')
ok('保留封面协议与音质', sample.track.cover === 'lxcover://local/t1' && sample.track.sampleRate === 44100 && sample.track.bitsPerSample === 16)
ok('不泄露音频路径', !('audio' in sample.track) && !('path' in sample.track))
ok('播放字段正确', sample.playing === true && sample.currentTime === 12.5 && sample.duration === 200 && sample.output === '独占输出')
ok('拒绝危险封面协议', sanitizePlayback({ track: { cover: 'javascript:alert(1)' } }).track.cover === '')
ok('空曲目是可展示的空数据', sanitizePlayback({ track: null }).track === null)
ok('非法载荷不污染缓存', sanitizePlayback(null) === null && sanitizePlayback('bad') === null)
ok('负数与 NaN 归一为零', sanitizePlayback({ currentTime: -1, duration: NaN }).currentTime === 0)

console.log('\n[2] 关闭状态同步链')
const main = read('src/main/main.js')
const vw = read('src/main/voice-window.js')
const preload = read('src/main/preload.js')
const app = read('src/renderer/js/app.js')
const widget = read('src/renderer/js/voice-widget.js')
ok('浮窗状态回调已注入', /VOICEW\.initVoiceWindow\(\{/.test(main) && /function initVoiceWindow\(options\)/.test(vw))
ok('关闭后持久化 floating=false 并立即刷盘', /if \(!open && !quitting && store\)/.test(main) && /voice: \{ floating: false \}/.test(main) && /store\.flush\(\)/.test(main))
ok('关闭后立即推送主窗口', /sendToRenderer\('voice:floating', \{ open: !!open \}\)/.test(main))
ok('系统关闭与面板关闭共用 closed 回调', /notifyState\(false\)/.test(vw) && /win\.on\('closed'/.test(vw))
ok('重开不误写关闭', /if \(reopen\) \{ reopen = false; createVoiceWindow\(isTestHidden\); notifyState\(true\); return \}/.test(vw))
ok('preload 暴露状态事件', /onVoiceFloating: \(cb\) => on\('voice:floating', cb\)/.test(preload))
ok('主窗口同步内存设置', /state\.settings\.voice = \{ \.\.\.\(state\.settings\.voice \|\| \{\}\), floating: open \}/.test(app))
ok('挂件面板同步勾选状态', /api\.onVoiceFloating/.test(widget) && /state\.floating = !!\(p && p\.open\)/.test(widget))
ok('主窗口关闭时一并收掉浮窗（否则只能从托盘退出）', /quitting = true\s*\n\s*DLYW\.closeLyricWindow\(\)[\s\S]{0,400}?VOICEW\.closeVoiceWindow\(\)/.test(main))

console.log('\n[3] 信息展示与实时更新')
const html = read('src/renderer/voice-widget.html')
const css = read('src/renderer/css/voice-widget.css')
ok('迷你窗口小球避开底部进度条', /body\.mini #voiceDock \{[^}]*top: 42px !important;[^}]*bottom: auto !important;/.test(css))
ok('完整窗口位置在首次恢复前初始化', widget.indexOf("var DOCK_KEY = 'lx.voiceDockPos'") >= 0 &&
  widget.indexOf("var DOCK_KEY = 'lx.voiceDockPos'") < widget.indexOf('    dockRestore()'))
ok('迷你窗口拖动不改写完整窗口位置', /if \(document\.body\.classList\.contains\('mini'\)\) return\s+var left = st\.left/.test(widget))
const vp = read('src/main/voice-playback.js')
ok('详情卡字段齐备', ['voiceTitle', 'voiceArtist', 'voiceAlbum', 'voiceCover', 'voicePlayState', 'voiceProgress', 'voiceTime', 'voiceDuration', 'voiceSource', 'voiceOutput', 'voiceError'].every((id) => html.includes('id="' + id + '"')))
ok('空数据提示明确', widget.includes('暂未播放') && widget.includes('从曲库选择一首歌') && widget.includes('暂无封面'))
ok('异常提示明确', widget.includes('播放失败：') && widget.includes('封面加载失败'))
ok('语音状态分级', ['off', 'ready', 'listening', 'loading', 'error'].every((kind) => widget.includes("'" + kind + "'")))
ok('点击小球展开详情而非误触发说话', /setFloatView\(floatView === 'detail' \? null : 'detail'\)/.test(widget) && /voiceDetailTalk/.test(widget))
ok('展开/收起同步窗口尺寸', /voiceResizeFloat/.test(widget) && /function resizeVoiceWindow\(expanded\)/.test(vw) && /voice-float-expanded/.test(css))
ok('主窗口播放事件推送快照', /player\.on\('track-change'/.test(app) && /pushVoicePlayback\(true\)/.test(app) && /player\.on\('time'/.test(app) && /pushVoicePlayback\(false\)/.test(app))
ok('暂停/加载/错误均实时推送', /player\.on\('state-change'/.test(app) && /player\.on\('loading-change'/.test(app) && /player\.on\('error'/.test(app) && /state\.voicePlaybackError/.test(app))
ok('进度节流 250ms', /now - lastVoicePlaybackAt < 250/.test(app))
ok('主进程过滤并转发浮窗', /VOICEP\.sanitizePlayback\(payload\)/.test(main) && /VOICEW\.sendToVoiceWindow\('voice:playback', voicePlayback\)/.test(main))
ok('浮窗加载完成补发当前快照', /did-finish-load/.test(vw) && /getPlayback\(\)/.test(vw))
ok('白名单模块独立可测', /module\.exports = \{ sanitizePlayback \}/.test(vp))

console.log('\n[4] 浮窗外框无滚动条（v2.8.87）')
const floatBlock = css.slice(css.indexOf('html.voice-float, body.voice-float'), css.indexOf('.voice-float .voice-orb {'))
ok('浮窗根元素禁止滚动', /overflow:\s*hidden/.test(floatBlock) && !/overflow:\s*visible/.test(floatBlock))
ok('滚动条双保险隐藏', /::-webkit-scrollbar[\s\S]*display:\s*none/.test(css))
ok('小球层收缩宽度避免右溢出', /\.voice-float \.voice-dock \{[\s\S]*?width:\s*max-content/.test(css))
ok('小球态气泡贴窗底而非右移出窗', /\.voice-float \.voice-bubble \{[\s\S]*?position:\s*fixed[\s\S]*?left:\s*6px/.test(css))
ok('浮窗铺满真实视口（不再写死 132）', /html\.voice-float, body\.voice-float \{[\s\S]*?width:\s*100%[\s\S]*?height:\s*100%/.test(css))
ok('展开/收起按显式状态判断', /if \(open === expandedNow\) return true/.test(vw) && /smallSize = \{ width: b\.width, height: b\.height \}/.test(vw))
ok('展开/收起以小球屏幕坐标为锚点（旧公式会瞬移）', /const ORB_SIZE = 92/.test(vw) && /const orbX = open \? bounds\.x \+ SMALL_INSET/.test(vw) && !/bounds\.width - 38/.test(vw))
ok('详情卡 border-box 且收窄 right', /\.voice-detail \{[\s\S]*?right:\s*118px[\s\S]*?box-sizing:\s*border-box/.test(css))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
