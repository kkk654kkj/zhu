// v2.8.65 离线语音指令解析回归：纯函数，不启 GUI、不加载模型。
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const { parseVoiceCommand, stripWake, normalize, hasWakeWord, levenshtein } = require('../src/main/voice-intent.js')

const cases = [
  ['猪，给我切歌', 'next'],
  // 真机录音实测：说「猪，切歌」，Paraformer 出「猪切割」
  ['猪切割', 'next'],
  ['猪切哥', 'next'],
  // 用户反馈「切歌」还会被识别成「七个」；同音家族一起归一
  ['猪七个', 'next'],
  ['猪七哥', 'next'],
  ['猪七割', 'next'],
  // v2.8.70：全部指令的同音家族
  ['猪下一手', 'next'],
  ['猪上一手', 'prev'],
  ['猪暂订', 'pause'],
  ['猪波放', 'play'],
  ['猪停只播放', 'stop'],
  ['猪音亮调到三十', 'volume'],
  ['猪净音', 'mute'],
  ['猪谁机播放', 'mode'],
  ['猪单区循环', 'mode'],
  ['猪手藏', 'favorite'],
  ['猪块进', 'seek'],
  ['猪点哥晴天', 'playSong'],
  ['小猪小猪下一瘦', 'next'],
  ['小猪小猪，下一首', 'next'],
  ['猪 上一曲', 'prev'],
  ['猪，暂停', 'pause'],
  ['小猪，继续播放', 'play'],
  ['猪，音量调到 30', 'volume'],
  ['猪，声音大一点', 'volumeUp'],
  ['猪，声音小一点', 'volumeDown'],
  ['猪，静音', 'mute'],
  ['猪，取消静音', 'unmute'],
  ['猪，随机播放', 'mode'],
  ['猪，单曲循环', 'mode'],
  ['猪，收藏', 'favorite'],
  ['猪，快进', 'seek'],
  ['猪，播放晴天', 'playSong'],
  ['不要暂停', 'play'],
  ['嗯嗯啊啊', 'unknown'],
  // v2.8.73：唤醒词同音（朱 / 珠 / 诸）+ 叠唤醒 + 礼貌词
  ['朱下一首', 'next'],
  ['珠，上一首', 'prev'],
  ['嗯，小猪小猪，下一首', 'next'],
  ['小猪小猪小猪切歌', 'next'],
  // v2.8.73：常用动作「多一个字少一个字」也要认
  ['猪，下首', 'next'],
  ['猪，切各', 'next'],
  ['猪，切个', 'next'],
  ['猪，上首', 'prev'],
  ['猪，前一首', 'prev'],
  ['猪，换一首', 'next'],
  ['猪，继续播', 'play'],
  ['猪，接着放', 'play'],
  ['猪，暂停吧', 'pause'],
  ['猪，暂停播放', 'pause'],
  ['猪，下一首吧', 'next'],
  ['猪，继续播发', 'play'],
  ['猪，暂停昂', 'pause'],
  // v2.8.76：句子里只认指令词，其余当杂音（真机日志里的乱码必须一律判不出）
  ['猪，嗯那个下一首吧', 'next'],
  ['猪不好意思切歌', 'next'],
  ['猪想一首', 'next'],
  ['猪唱一首', 'next'],
  ['猪上衣绳子', 'prev'],
  ['猪你们的我我们的们的永间', 'unknown'],
  ['猪我特奥特特特奥特具', 'unknown'],
  ['猪什么了好贝', 'unknown'],
  ['猪不好意思啊不需谢谢谢的好好意的好好好意思谢的谢谢谢谢', 'unknown'],
  ['猪别切歌', 'unknown'],
  ['猪不要暂停', 'play'],
  ['猪不要静音', 'unmute']
]
for (const [text, action] of cases) {
  assert.equal(parseVoiceCommand(text).action, action, text)
}
assert.equal(stripWake(normalize('小猪小猪，切歌')), '切歌')
assert.equal(parseVoiceCommand('猪，音量调到三十').value, 0.3)
// v2.8.73：唤醒判断（整句识别兜底靠它）与单字唤醒只算「唤醒」不算指令
assert.equal(parseVoiceCommand('猪').action, 'empty')
assert.equal(parseVoiceCommand('小朱小朱').action, 'empty')
// v2.8.97：唤醒必须至少两个音节——单字「猪」不再算唤醒（用户口径：至少 小猪 / 猪猪 才呼出）
assert.equal(hasWakeWord('猪'), false)
assert.equal(hasWakeWord('小猪'), true)
assert.equal(hasWakeWord('猪猪'), true)
assert.equal(levenshtein('下一首', '上一首'), 1)
assert.equal(parseVoiceCommand('猪，播放周杰伦的晴天').query, '周杰伦晴天')

// v2.8.91：误唤醒修复——句首唤醒判定（剥礼貌前缀后匹配）
// v2.8.97：唤醒词收紧到「至少两个音节」，单音节「猪/朱/珠/诸/竹」不再单独算唤醒
const { hasWakeLoose, stripPolite, wakeWordOf } = require('../src/main/voice-intent.js')
// v2.8.97：拼音层唤醒——口径是「发音」，不是写法。
// 「小猪 / 猪猪」两个音节即算，不管 ASR 写成哪些同音字（pinyin-pro 实测 136 个字读 zhu）。
const PINYIN_WAKE = [
  '小猪', '小朱', '小珠', '小诸', '小竹', '小主', '小住', '小祝', '小煮', '小株', '小蛛', '小注', '小柱',
  '猪猪', '朱朱', '珠珠', '竹竹', '主主', '祝祝', '朱珠', '猪朱', '小猪小猪', '小猪猪', '猪猪猪', '小朱小朱',
  '晓猪', '筱竹', '小猪，下一首', '猪猪切歌', '嗯，小猪小猪，下一首', '那个小猪切歌', '小猪会计'
]
for (const t of PINYIN_WAKE) {
  assert.equal(hasWakeWord(t), true, '拼音唤醒应命中: ' + t)
}
// 单音节 zhu 一律不算唤醒（用户口径：至少「小猪」「猪猪」这种才呼出）
const SINGLE_SYL = ['猪', '朱', '珠', '诸', '竹', '主', '住', '逐', '祝', '煮', '注', '蛀', '柱', '驻', '烛',
  '猪，下一首', '朱下一首', '竹，暂停', '主静音', '猪静音', '祝好']
for (const t of SINGLE_SYL) {
  assert.equal(hasWakeWord(t), false, '单音节不应唤醒: ' + t)
}
// 单字起头的正常话（v2.8.97 判定层直接挡掉，不依赖引擎层丢弃兜底）
const NOT_WAKE = ['竹林深处', '朱丽叶', '主持人宣布结果', '今天天气不错', '逐步推进', '祝你好运',
  '珠江', '珠海', '猪肉', '柱子', '铸造', '嘱咐', '瞩目', '著作', '注射', '蛀牙', '烛光', '浑浊']
for (const t of NOT_WAKE) {
  assert.equal(hasWakeWord(t), false, '正常话不应唤醒: ' + t)
}
// 唤醒词文本提取（事件/日志用，取真实命中的两个字）
assert.equal(wakeWordOf('小猪，下一首'), '小猪')
assert.equal(wakeWordOf('猪猪切歌'), '猪猪')
assert.equal(wakeWordOf('晓猪下一首'), '晓猪')
assert.equal(wakeWordOf('猪，下一首'), '')
// loose（v2.8.97 收窄）：也要求「两音节唤醒形态」，只额外允许前面多一个杂音字。
// 单音节 zhu（含真机把「猪静音」写成「主静音」）不再开窗——用户口径是必须有小猪/猪猪。
assert.equal(hasWakeLoose('猪猪'), true)
assert.equal(hasWakeLoose('小猪'), true)
assert.equal(hasWakeLoose('晓猪'), true)        // 写法不限（拼音层）
assert.equal(hasWakeLoose('那小猪'), true)       // 允许前导 1 个杂音字
assert.equal(hasWakeLoose('主静音'), false)      // 单音节：不再开窗
assert.equal(hasWakeLoose('猪'), false)
assert.equal(hasWakeLoose('祝好'), false)
assert.equal(hasWakeLoose('逐步推进'), false)
assert.equal(hasWakeLoose('祝你好运'), false)
assert.equal(hasWakeLoose('竹林深处'), false)
assert.equal(hasWakeLoose('他叫朱丽叶'), false)
assert.equal(hasWakeLoose('今天天气不错'), false)
// v2.8.99：兜底路径的「整句任意位置」唤醒判定（KWS 哑火时口语前缀会把唤醒词推到句中）。
// 实测失败样本：我猪猪早猪下一首 / 吃完了猪猪切哥 —— 句首判定 miss，用户喊了没反应。
const { hasWakeIn, wakeIndexIn, stripWakeResidue } = require('../src/main/voice-intent.js')
assert.equal(hasWakeIn('我猪猪早猪下一首'), true)
assert.equal(hasWakeIn('吃完了猪猪切哥'), true)
assert.equal(hasWakeIn('小猪下一首'), true)
assert.equal(hasWakeIn('猪猪切歌'), true)
assert.equal(wakeIndexIn('我猪猪早猪下一首'), 1)
assert.equal(wakeIndexIn('猪猪切歌'), 0)
assert.equal(wakeIndexIn('猪'), -1)
// 单音节仍然不认（哪怕带前缀）
assert.equal(hasWakeIn('猪'), false)
assert.equal(hasWakeIn('那我猪呢'), false)
assert.equal(hasWakeIn('主静音'), false)
assert.equal(hasWakeIn('竹林深处'), false)
assert.equal(hasWakeIn('今天天气不错'), false)
assert.equal(hasWakeIn('祝你好运'), false)
// 残渣剥离：整句里带口语前缀时也能取出指令体
assert.equal(stripWakeResidue('我猪猪早猪下一首'), '下一首')
// 礼貌前缀剥离（新导出）
assert.equal(stripPolite('嗯猪下一首'), '猪下一首')
assert.equal(stripPolite('那个那个猪'), '猪')

// v2.8.95：负样例回归——歧义同音不再全局替换，正常话不得误判成指令
// （「七个亿 / 阴凉处 / 逐步推进 / 祝你好运 / 竹林深处 / 句中含指令词」全族）
const negativeCases = [
  ['猪七个亿', 'unknown'],        // 旧版会归一成「切歌亿」→ 误切歌
  ['猪七个亿的收入', 'unknown'],
  ['猪上移窗口', 'unknown'],      // 旧版会归一成「上一窗口」→ 误上一首
  ['猪穿一件上衣', 'unknown'],
  ['猪阴凉处真舒服', 'unknown'],  // 旧版会归一成「音量处」
  ['猪音亮的地方', 'unknown'],    // 「音亮」后无调值动词 → 不是音量指令
  ['猪竹林深处', 'unknown'],      // loose 唤醒固有歧义，指令层必须判不出
  ['猪逐步推进', 'unknown'],
  ['猪祝你好运', 'unknown'],
  ['猪这首歌的下一首歌词', 'unknown'], // 句中含「下一首」二字窗 → strict 滑窗必须判不出
  ['猪他说暂停了', 'unknown']
]
for (const [text, action] of negativeCases) {
  // strict=true：引擎执行层（唤醒后真要执行）走严格解析，负样例按这条口径验收
  const r = parseVoiceCommand(text, { strict: true })
  assert.equal(r.action, action, '负样例: ' + text + ' -> ' + r.action)
}
// 正样例不回归：歧义同音在真指令语境下仍然能认
assert.equal(parseVoiceCommand('猪七个').action, 'next')
assert.equal(parseVoiceCommand('猪上衣').action, 'prev')
assert.equal(parseVoiceCommand('猪阴凉调到三十').action, 'volume')
assert.equal(parseVoiceCommand('猪单区循环').action, 'mode')
assert.equal(parseVoiceCommand('猪音亮调到三十').action, 'volume')

console.log('voice-intent: ' + (cases.length + negativeCases.length) + ' cases passed (含 ' + negativeCases.length + ' 负样例)')
