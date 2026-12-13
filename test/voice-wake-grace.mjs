#!/usr/bin/env node
'use strict'
/**
 * 唤醒后宽限续听回归 · v2.8.103
 *
 * 真机日志（用户 20:49 实测）症状：喊完「小猪/猪猪」后仅 0.5~1.0s 就收工，
 * 事件 text 始终只有唤醒词、读不到随后才吐出的指令。根因：流式模型出字固有滞后
 * 0.5~0.85s，而旧引擎在「唤醒态 + 无 pending + VAD 报 end」时立即 finishCommand，
 * 指令字还在模型管道里窗口就关了 → 表现为「识别时间过短、灵敏过高、读不到话」。
 *
 * 修法（本测试守的点）：
 *   引擎——唤醒态且无实质指令时，VAD end/timeout 不收工，重置端点继续听，
 *         宽限 WAKE_ECHO_GRACE_MS 到点仍无指令才认「没听清」；认出指令的快路径不受影响。
 *   widget——唤醒/在听提示缩短、失败文案改对且停留变短：旧版把唤醒词念成「听到：小猪」
 *         并停留 2.8s，主观形成「空窗」，挡着二次唤醒。
 *
 * 静态断言守住这些改动点（项目既定风格，对齐 voice-latency / voice-fan-noise 后半段），
 * 不启窗口、不碰麦克风、不出声。用法：node test/voice-wake-grace.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const eng = fs.readFileSync(path.join(ROOT, 'src/main/voice-engine.js'), 'utf8')
const wid = fs.readFileSync(path.join(ROOT, 'src/renderer/js/voice-widget.js'), 'utf8')

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

console.log('[1] 引擎：唤醒后宽限续听')
{
  const m = eng.match(/const WAKE_ECHO_GRACE_MS = (\d+)/)
  const g = m ? +m[1] : 0
  ok('宽限常量存在且落在整窗内的合理区间（2500 ≤ grace < 6000）',
    g >= 2500 && g < 6000, 'grace=' + g + 'ms')
}
ok('只对「唤醒态 + 尚未解析出实质指令」生效',
  /const noCommand = this\.mode === 'wake' && !this\.pending/.test(eng))
ok('宽限内累计已听音频采样',
  /if \(noCommand\) this\.wakeGraceSamples \+= n/.test(eng))
ok('宽限内 VAD 报 end 不收工：重置端点继续听',
  /if \(noCommand && this\.wakeGraceSamples < grace\)/.test(eng) &&
  /this\.vad\.reset\(\); this\.vadDone = null/.test(eng))
ok('宽限耗尽仍无指令才承认「没听清」收工',
  /else if \(noCommand && this\.wakeGraceSamples >= grace\) this\.finishCommand\(\)/.test(eng))
ok('宽限计数在构造与每条指令开局都归零（不跨指令累积）',
  (eng.match(/wakeGraceSamples = 0/g) || []).length >= 2)
ok('快路径未被拖慢：认出指令后按静音 150ms 立即收工',
  /if \(this\.pending && this\.cmdSilent >= settle\)/.test(eng) &&
  /this\.finishCommand\(true\)/.test(eng))

console.log('[2] widget：缩短空窗提示，及时二次唤醒')
ok('唤醒提示缩短到 2500ms',
  /'」，请说指令…', 2500\)/.test(wid))
ok('在听状态提示缩短到 2500ms',
  /s\.state === 'listening'\) say\('在听，请说指令…', 2500\)/.test(wid))
ok('失败识别改判 failed（空/未知/错误都算失败）',
  /var failed = !p\.intent \|\| p\.intent\.action === 'empty'/.test(wid))
ok('失败文案改「没听清，再说一次」，不再把唤醒词念成结果',
  /say\(failed \? '没听清，再说一次'/.test(wid))
ok('失败提示停留缩短到 1600ms（成功 2200ms）',
  /failed \? 1600 : 2200/.test(wid))

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
