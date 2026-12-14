#!/usr/bin/env node
'use strict'
/**
 * 文件名清洗回归（v3.3.83）：音轨号 / 格式噪音 / 破折号变体
 *
 * 背景：本地版 v2.8.80 就给 `library.js` 加了 `cleanFileBase`，联网版一直没同步。
 * 后果在联网版比本地版更严重 —— 它拿 title/artist 去远端搜索，
 * 「夜曲 - 周杰伦 [320K]」入库成 title=夜曲 / artist=周杰伦 [320K]，
 * 在线搜索命中率直接掉，本地曲库右键「找在线版」也会搜不到。
 *
 * 钉住的语义（对着没有 cleanFileBase 的旧代码应当全红）：
 *   ① 前导音轨号三种写法都要剥（`01.` / `07、` / `[04] `）
 *   ② 格式标记整段去掉（`[320K]` `(无损)` `[HQ]` `[FLAC]`）
 *   ③ 破折号变体（– — － ― −）统一成 '-'，否则 'A – B' 拆不出 B
 *   ④ 纯数字歌名（`2019`）不能被当成音轨号剥掉
 *   ⑤ resolveNameSegments 也走清洗后的串（拆段与 LRC 佐证都用 base）
 *
 * 用法：node test/name-clean.mjs        （退出码 0 = 全过）
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { __test } = require(path.join(ROOT, 'src/main/library.js'))

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

const { cleanFileBase, splitFileNameSegments, resolveNameSegments } = __test

// ① cleanFileBase 必须存在（旧代码此处直接 undefined）
ok('library.__test 导出 cleanFileBase（旧代码没有这个函数）',
  typeof cleanFileBase === 'function', typeof cleanFileBase)

if (typeof cleanFileBase === 'function') {
  // ② 前导音轨号
  const trackNoCases = [
    ['01. 晴天', '晴天'],
    ['07、下雨天', '下雨天'],
    ['04: 稻香', '稻香'],
    ['[04] 稻香', '稻香'],
    ['03 - 夜曲', '夜曲'],
    ['（12）晴天', '晴天']
  ]
  for (const [input, want] of trackNoCases) {
    ok('音轨号剥掉：' + input, cleanFileBase(input) === want, cleanFileBase(input))
  }

  // ③ 格式标记
  const junkCases = [
    ['夜曲 [320K]', '夜曲'],
    ['夜曲 (无损)', '夜曲'],
    ['夜曲 [HQ] (无损)', '夜曲'],
    ['晴天 [FLAC]', '晴天'],
    ['稻香 (高音质)', '稻香'],
    ['晴天 [128k]', '晴天']
  ]
  for (const [input, want] of junkCases) {
    ok('格式噪音清掉：' + input, cleanFileBase(input) === want, cleanFileBase(input))
  }

  // ④ 破折号归一
  const dashCases = ['A – B', 'A — B', 'A － B', 'A ― B', 'A − B']
  for (const input of dashCases) {
    ok('破折号归一：' + input, cleanFileBase(input) === 'A - B', cleanFileBase(input))
  }

  // ⑤ 纯数字不能被当音轨号
  ok('纯数字歌名 2019 原样保留', cleanFileBase('2019') === '2019', cleanFileBase('2019'))
  ok('空值不抛错', cleanFileBase('') === '' && cleanFileBase(null) === '', JSON.stringify(cleanFileBase(null)))
}

// ⑥ 拆段：清洗后才拆，音轨号不进歌名、格式标记不进歌手
const segCases = [
  ['01. 晴天 - 周杰伦', '晴天', '周杰伦'],
  ['07、下雨天 - 南拳妈妈', '下雨天', '南拳妈妈'],
  ['[04] 稻香 - 周杰伦', '稻香', '周杰伦'],
  ['夜曲 - 周杰伦 [320K]', '夜曲', '周杰伦'],
  ['周杰伦 – 一路向北', '周杰伦', '一路向北'],
  ['半岛铁盒', '半岛铁盒', null]
]
for (const [input, a, b] of segCases) {
  const r = splitFileNameSegments(input)
  ok('文件名拆分：' + input, r[0] === a && r[1] === b, JSON.stringify(r))
}

// ⑦ resolveNameSegments 走清洗后的 base：音轨号不得留在 title
{
  const r = resolveNameSegments('01. 晴天 - 周杰伦', null)
  ok('resolveNameSegments 走清洗串（title 无音轨号）',
    r.title === '晴天' && r.artist === '周杰伦', JSON.stringify(r))
}
{
  // LRC [ar:] 佐证的反向命名也要在清洗后的串上判断
  const r = resolveNameSegments('03 - 周杰伦-夜曲', { ar: '周杰伦' })
  ok('无空格连字符 + LRC 佐证：清洗后仍能认出反向命名',
    r.title === '夜曲' && r.artist === '周杰伦', JSON.stringify(r))
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
