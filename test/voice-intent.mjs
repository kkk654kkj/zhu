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

console.log('voice-intent: ' + cases.length + ' cases passed')
