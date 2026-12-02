#!/usr/bin/env node
'use strict'
/**
 * R03-01：语音浮窗「关闭后无法再次开启」修复（v2.8.85）
 *
 * 背景：本地版语音悬浮挂件开启后，用户在桌面关掉浮窗（系统关窗 / Alt+F4 /
 * 面板「收起浮窗」），之后再点开关就再也开不出来——直到重启应用。
 * 根因两处：
 *   ① voice-window.js：closeVoiceWindow() 置 closing=true，closed 回调只清
 *      win、从不复位 closing；createVoiceWindow 开头 `if (closing) 早退`，
 *      于是关过一次之后 closing 卡 true，再开永远建不出窗口（重启才恢复）。
 *   ② main.js voice:patch：floating 翻 true 时直接 createVoiceWindow，没先收
 *      旧窗——旧窗还活着时复用旧 BrowserWindow，showInactive 不触发重显。
 *
 * 为什么是静态断言：voice-window.js 依赖 Electron BrowserWindow/screen，
 * 无法在纯 node 里起窗口；而修复是纯结构约束（复位 closing / 先关后建），
 * 正则足够证伪——把修复那几行拿掉本测试必红。
 *
 * 用法：node test/voice-reopen.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

const vw = fs.readFileSync(path.join(ROOT, 'src/main/voice-window.js'), 'utf8')
const main = fs.readFileSync(path.join(ROOT, 'src/main/main.js'), 'utf8')

console.log('\n[1] voice-window.js：closed 回调复位 closing（旧代码没有 → 必须红）')
{
  const iClosed = vw.indexOf('win.on(\'closed\'')
  ok('closed 回调存在', iClosed >= 0)
  const seg = vw.slice(iClosed, iClosed + 700)
  ok('closed 回调里复位 closing', /closing = false/.test(seg), 'found=' + /closing = false/.test(seg))
  ok('复位在 reopen 重建之前（先复位再重建，避免重建被自己的 closing 拦掉）',
    seg.indexOf('closing = false') > 0 && seg.indexOf('closing = false') < seg.indexOf('createVoiceWindow(isTestHidden)'),
    `reset@${seg.indexOf('closing = false')} reopen@${seg.indexOf('createVoiceWindow(isTestHidden)')}`)
}
console.log('\n[2] voice-window.js：reopen 重建链保留')
ok('closed 回调保留 reopen 重建', /if \(reopen\) \{ reopen = false; createVoiceWindow\(isTestHidden\)(?:; notifyState\(true\); return)? \}/.test(vw))
ok('createVoiceWindow 保留 closing 早退（防关窗途中重复建窗）', /if \(closing\) \{ reopen = true; return null \}/.test(vw))

console.log('\n[3] main.js：voice:patch floating 开浮窗前先收旧窗')
{
  const iPatch = main.indexOf("ipcMain.handle('voice:patch'")
  ok('voice:patch handler 存在', iPatch >= 0)
  const seg = main.slice(iPatch, iPatch + 1200)
  const m = seg.match(/if \(nextVoice\.floating\) \{([\s\S]*?)\}\s*\n\s*else VOICEW\.closeVoiceWindow\(\)/)
  ok('floating 分支存在', !!m)
  if (m) {
    const body = m[1]
    ok('开浮窗前先 closeVoiceWindow()（旧代码没有 → 必须红）', /VOICEW\.closeVoiceWindow\(\)/.test(body))
    ok('close 在 createVoiceWindow 之前', body.indexOf('VOICEW.closeVoiceWindow()') < body.indexOf('VOICEW.createVoiceWindow(TEST_HIDDEN)'),
      `close@${body.indexOf('VOICEW.closeVoiceWindow()')} create@${body.indexOf('VOICEW.createVoiceWindow(TEST_HIDDEN)')}`)
  }
}

console.log('\n[4] 不该顺手改坏别的')
ok('closeVoiceWindow 仍置 closing=true（关窗语义保留）', /closing = true\s*\n\s*win\.close\(\)/.test(vw))
ok('createVoiceWindow 成功路径仍复位 closing', /win\.on\('closed'[\s\S]{0,900}?closing = false[\s\S]{0,200}?\}\)\s*\n\s*closing = false/.test(vw) || /\}\)\s*\n\s*closing = false\s*\n\s*if \(isTestHidden\(\)\)/.test(vw))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
