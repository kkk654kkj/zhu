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
assert.equal(hasWakeWord('猪'), true)
assert.equal(hasWakeWord('朱，下一首'), true)
assert.equal(hasWakeWord('今天天气不错'), false)
assert.equal(levenshtein('下一首', '上一首'), 1)
assert.equal(parseVoiceCommand('猪，播放周杰伦的晴天').query, '周杰伦晴天')

// v2.8.91：误唤醒修复——句首唤醒判定（剥礼貌前缀后 startsWith），不再「前 4 字含猪系字」
const { hasWakeLoose, stripPolite } = require('../src/main/voice-intent.js')
// 正例：真喊它（含礼貌前缀 / 同音写法）
assert.equal(hasWakeWord('猪，下一首'), true)
assert.equal(hasWakeWord('嗯，小猪小猪，下一首'), true)
assert.equal(hasWakeWord('那个小猪切歌'), true)
assert.equal(hasWakeWord('朱下一首'), true)
assert.equal(hasWakeWord('竹，暂停'), true)
assert.equal(hasWakeWord('猪会计'), true)      // findings-15 #13：真喊它只是指令没听清
// 负例：家族字不在句首的正常话——旧版会误唤醒（前 4 字含 猪/朱/珠/诸/竹）
assert.equal(hasWakeWord('主持人宣布结果'), false)
assert.equal(hasWakeWord('今天天气不错'), false)
assert.equal(hasWakeWord('逐步推进'), false)   // 「逐」不在唤醒词表
assert.equal(hasWakeWord('他叫朱丽叶'), false)
assert.equal(hasWakeWord('祝你好运'), false)
// 句首单字唤醒词（「竹，暂停」要能喊应）对「竹林深处」仍命中——
// 判定层挡不住这种固有歧义，由引擎层「意图无效+多字 → 静默丢弃」兜住（见 voice-fallback 回归）
assert.equal(hasWakeWord('竹林深处'), true)
assert.equal(hasWakeWord('朱丽叶'), true)
// loose：本人实测「猪静音」→「主静音」必须救回；正常 3~4 字词不再整句误判
assert.equal(hasWakeLoose('主静音'), true)     // 句首家族字
assert.equal(hasWakeLoose('祝好'), true)       // 1~2 字整句放宽
assert.equal(hasWakeLoose('猪'), true)
// 「逐步推进」「祝你好运」「竹林深处」句首就是家族字——判定层挡不住这种固有歧义，
// 由引擎层兜：loose 命中但解析不出有效指令时不再开窗（见 voice-fallback 回归）
assert.equal(hasWakeLoose('逐步推进'), true)
assert.equal(hasWakeLoose('祝你好运'), true)
assert.equal(hasWakeLoose('竹林深处'), true)
assert.equal(hasWakeLoose('他叫朱丽叶'), false)  // 家族字不在句首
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
