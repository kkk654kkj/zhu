// v2.8.65 离线语音指令解析回归：纯函数，不启 GUI、不加载模型。
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const { parseVoiceCommand, stripWake, normalize } = require('../src/main/voice-intent.js')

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
  ['嗯嗯啊啊', 'unknown']
]
for (const [text, action] of cases) {
  assert.equal(parseVoiceCommand(text).action, action, text)
}
assert.equal(stripWake(normalize('小猪小猪，切歌')), '切歌')
assert.equal(parseVoiceCommand('猪，音量调到三十').value, 0.3)
assert.equal(parseVoiceCommand('猪，播放周杰伦的晴天').query, '周杰伦晴天')

console.log('voice-intent: ' + cases.length + ' cases passed')
