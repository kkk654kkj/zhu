#!/usr/bin/env node
'use strict'
/**
 * 语音点歌匹配单测 · v2.8.80
 *
 * 用户反馈「本地歌曲名字获取准确率低」。查下来：旧实现是
 *   `tracks.findIndex(t => t.title.toLowerCase().includes(query))`
 * —— ASR 出来一个同音错字（「稻香」→「道想」）就整句匹配不上，而且取第一条命中、不看相近程度。
 *
 * 现在改成主进程 `library.findSong()` 打分：同字 > 前缀 > 包含 > 全拼 > 首字母 > 歌手 > 差一字，
 * 查询也转拼音，所以同音不同字照样能中。
 *
 * 用法：node test/song-find.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { __test } = require(path.join(ROOT, 'src/main/library.js'))
const { pinyin } = require(path.join(ROOT, 'node_modules/pinyin-pro'))
const { findSong, normalizeSongQuery } = __test

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

/** 按扫描器的方式造 py/pyf（标题 歌手 专辑，用空格分段） */
function mk(title, artist, album = '') {
  const toPy = (t) => {
    const arr = pinyin(String(t || ''), { toneType: 'none', type: 'array' })
    return { py: arr.join('').toLowerCase(), pyf: arr.map((x) => (x ? x[0] : '')).join('').toLowerCase() }
  }
  const parts = [title, artist, album].map(toPy)
  return {
    id: 'id-' + title,
    title,
    artist,
    album,
    fileName: title + ' - ' + artist + '.flac',
    py: parts.map((p) => p.py).join(' '),
    pyf: parts.map((p) => p.pyf).join(' ')
  }
}

const lib = [
  mk('稻香', '周杰伦', '魔杰座'),
  mk('夜曲', '周杰伦', '十一月的萧邦'),
  mk('晴天', '周杰伦', '叶惠美'),
  mk('雨天', '孙燕姿', '风筝'),
  mk('一路向北', '周杰伦', 'J III'),
  mk('半岛铁盒', '周杰伦', '八度空间'),
  mk('下雨天', '南拳妈妈', '优の良曲'),
  mk('Perfect', 'Ed Sheeran', '÷'),
  mk('Bleeding Love', 'Leona Lewis', 'Spirit'),
  mk('无名的人', '毛不易', '小王')
]

const top = (q) => {
  const r = findSong(lib, q, 1)
  return r.length ? r[0].title : null
}

ok('原样歌名', top('稻香') === '稻香')
ok('同音错字（道想 → 稻香）', top('道想') === '稻香', String(top('道想')))
ok('拼音全拼（daoxiang）', top('daoxiang') === '稻香')
ok('首字母（dx 两字母不算，避免误伤）', top('dx') === null)
ok('三字母首字母（zjl → 周杰伦任意一首）', ['夜曲', '晴天', '稻香', '一路向北', '半岛铁盒'].includes(top('zjl')), String(top('zjl')))
ok('带语气词（夜曲吧）', top('夜曲吧') === '夜曲')
ok('带前缀（来一首夜曲）', top('来一首夜曲') === '夜曲')
ok('带前缀+语气词（给我放晴天啊）', top('给我放晴天啊') === '晴天')
ok('短标题不被长标题抢（晴天 ≠ 雨天）', top('晴天') === '晴天')
ok('英文歌名', top('Perfect') === 'Perfect')
ok('英文歌手（leona lewis）', top('leona lewis') === 'Bleeding Love')
ok('拼音点英文歌手（leonalewis）', top('leonalewis') === 'Bleeding Love', String(top('leonalewis')))
ok('歌手名点歌（周杰伦）', ['夜曲', '晴天', '稻香'].includes(top('周杰伦')), String(top('周杰伦')))
ok('不存在的歌返回空', findSong(lib, '这歌根本不存在', 3).length === 0)
ok('空查询返回空', findSong(lib, '   ', 3).length === 0)
ok('normalizeSongQuery 去前缀与语气词', normalizeSongQuery('来一首《稻香》吧') === '稻香',
  normalizeSongQuery('来一首《稻香》吧'))

// 排序：完全同名的要排第一
{
  const r = findSong(lib, '夜曲', 3)
  ok('完全同名排第一', r.length > 0 && r[0].title === '夜曲', r.map((x) => x.title + '(' + x.score + ')').join(' '))
}

// ---- 文件名兜底：音轨号 / 格式噪音 / 破折号 ----
const { splitFileNameSegments, cleanFileBase } = __test
const nameCases = [
  ['01. 晴天 - 周杰伦', '晴天', '周杰伦'],
  ['07、下雨天 - 南拳妈妈', '下雨天', '南拳妈妈'],
  ['[04] 稻香 - 周杰伦', '稻香', '周杰伦'],
  ['夜曲 - 周杰伦 [320K]', '夜曲', '周杰伦'],
  ['周杰伦 – 一路向北', '周杰伦', '一路向北'],
  ['半岛铁盒', '半岛铁盒', null]
]
for (const [input, a, b] of nameCases) {
  const r = splitFileNameSegments(input)
  ok('文件名拆分：' + input, r[0] === a && r[1] === b, JSON.stringify(r))
}
ok('音轨号不会被当成歌名（2019 原样保留）', cleanFileBase('2019') === '2019')
ok('格式噪音清掉（[HQ] / (无损)）', cleanFileBase('夜曲 [HQ] (无损)') === '夜曲')

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
