'use strict'
/**
 * 语音指令解析（纯函数，无 Electron / 模型依赖）。
 * 完全离线：不做语义理解，只做「唤醒词剥离 + 关键词优先级 + 槽位提取」。
 * 优先级从窄到宽，避免「不要暂停」被当成「暂停」。
 */

const DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9
}

/**
 * 中文 ASR 同音误识归一表（v2.8.70 扩到全部指令）。
 * 只映射「明显同音、且不可能有别的合法含义」的组合，避免把正常说话误判成指令。
 * 每条按出现顺序执行；长词在前，防止「小猪」吃掉「小猪小猪」。
 */
const HOMOPHONES = [
  // 切歌家族（真机实测：切歌 → 切割 / 七个）
  [/切割|切哥|切戈|七个|七哥|七割/g, '切歌'],
  [/换手歌|换收歌|换首哥/g, '换首歌'],
  [/条过/g, '跳过'],
  // 上下曲
  [/上一瘦|上一受|上一手|上一收/g, '上一首'],
  [/下一瘦|下一受|下一手|下一收/g, '下一首'],
  [/上一取|上一曲/g, '上一曲'],
  [/下一取|下一曲/g, '下一曲'],
  // 播放 / 暂停 / 停止
  [/波放|播方|播防|播房/g, '播放'],
  [/暂庭|战停|暂订|战厅/g, '暂停'],
  [/停只/g, '停止'],
  // 音量 / 静音
  [/音亮|音良|因量/g, '音量'],
  [/声因/g, '声音'],
  [/净音|静因|净因/g, '静音'],
  // 模式
  [/谁机/g, '随机'],
  [/单区|单取/g, '单曲'],
  [/顺旭/g, '顺序'],
  [/列标/g, '列表'],
  // 收藏 / 快进快退 / 点歌
  [/手藏|收臧/g, '收藏'],
  [/块进/g, '快进'],
  [/块退/g, '快退'],
  [/点哥/g, '点歌'],
  [/来一手|来收/g, '来一首']
]

function normalize(text) {
  let s = String(text || '')
    .replace(/[，。！？、,.!?\s~～-]/g, '')
    .replace(/[「」『』“”"']/g, '')
  for (const [re, to] of HOMOPHONES) s = s.replace(re, to)
  return s
}

/** 唤醒词可能留在识别文本开头，先剥掉（长的在前，避免「小猪」吃掉「小猪小猪」） */
function stripWake(text) {
  let s = text
  for (const w of ['小猪小猪', '猪猪同学', '猪猪', '小猪', '猪']) {
    if (s.startsWith(w)) s = s.slice(w.length)
  }
  return s.replace(/^(给我|帮我|请|麻烦)/, '')
}

function numberFrom(text) {
  const s = String(text)
  const m = s.match(/(\d{1,3})/)
  if (m) return Math.min(100, Math.max(0, Number(m[1])))
  // 中文整十：十 / 十五 / 三十 / 四十二
  const cn = s.match(/([二三四五六七八九]?)十([一二三四五六七八九]?)/)
  if (cn) {
    const tens = cn[1] ? DIGITS[cn[1]] : 1
    const ones = cn[2] ? DIGITS[cn[2]] : 0
    return Math.min(100, Math.max(0, tens * 10 + ones))
  }
  let n = ''
  for (const ch of String(text)) {
    if (DIGITS[ch] != null) n += String(DIGITS[ch])
    if (n.length >= 3) break
  }
  if (!n) return null
  return Math.min(100, Math.max(0, Number(n)))
}

const MODE_WORDS = [
  [/(随机| shuffle)/i, 'shuffle'],
  [/(单曲|循环单曲|单曲循环)/, 'single'],
  [/(顺序|依次)/, 'order'],
  [/(列表循环|列表)/, 'list']
]

/**
 * @param {string} text 识别出的原始文本
 * @returns {{action:string, value?:any, query?:string, raw:string}}
 */
function parseVoiceCommand(text) {
  const raw = String(text || '')
  const body = stripWake(normalize(raw))

  if (!body) return { action: 'empty', raw }

  // 否定优先：「不要暂停 / 别切歌 / 不静音」不当成正向指令
  if (/^(不要|别|不用|不)/.test(body)) {
    if (/暂停|停/.test(body)) return { action: 'play', raw }
    if (/静音|声音/.test(body)) return { action: 'unmute', raw }
    return { action: 'unknown', raw }
  }

  if (/(下一首|下一曲|下一集|下一个|切歌|切一首|换个歌|换首歌|跳过)/.test(body)) {
    return { action: 'next', raw }
  }
  if (/(上一首|上一曲|上一集|上一个|回到上一)/.test(body)) {
    return { action: 'prev', raw }
  }
  if (/(暂停|停一下|停下|先停)/.test(body)) return { action: 'pause', raw }
  // 独立成词的「播放」才算继续播放；「停止播放」由上面的 pause/stop 先截断
  if (/(继续播放|继续|开始播放|开始|播放起来|^播放$)/.test(body)) return { action: 'play', raw }
  if (/(停止播放|停播)/.test(body)) return { action: 'stop', raw }

  if (/(取消静音|解除静音|别静音|恢复声音)/.test(body)) return { action: 'unmute', raw }
  if (/(静音|闭嘴|别出声)/.test(body)) return { action: 'mute', raw }

  const vol = numberFrom(body)
  if (/(音量|声音)/.test(body)) {
    if (/(调到|设为|设置成|设为|到)/.test(body) && vol != null) {
      return { action: 'volume', value: vol / 100, raw }
    }
    if (/(调大|增大|提高|大声|高一点|大一点|加)/.test(body)) {
      return { action: 'volumeUp', value: vol == null ? 0.1 : Math.min(0.3, vol / 100), raw }
    }
    if (/(调小|减小|降低|小声|低一点|小一点|减)/.test(body)) {
      return { action: 'volumeDown', value: vol == null ? 0.1 : Math.min(0.3, vol / 100), raw }
    }
  }

  for (const [re, mode] of MODE_WORDS) {
    if (re.test(body) && /(模式|播放|循环|随机|单曲|顺序|列表)/.test(body)) {
      return { action: 'mode', value: mode, raw }
    }
  }

  if (/(收藏|喜欢|红心)/.test(body)) {
    if (/(取消|去掉|移除|不喜欢)/.test(body)) return { action: 'unfavorite', raw }
    return { action: 'favorite', raw }
  }

  if (/(快进|前进|往后)/.test(body)) return { action: 'seek', value: 10, raw }
  if (/(快退|后退|往前)/.test(body)) return { action: 'seek', value: -10, raw }

  // 点歌放最后：前面都没命中才把整句当查询词
  const playMatch = body.match(/^(播放|来一首|来首|点歌|放一下|放首|我想听|我要听)(.*)$/)
  if (playMatch && playMatch[2]) {
    return { action: 'playSong', query: playMatch[2].replace(/的|_/g, ''), raw }
  }
  if (/^(关闭语音|退出语音|语音关)$/.test(body)) return { action: 'voiceOff', raw }

  return { action: 'unknown', raw }
}

module.exports = { parseVoiceCommand, normalize, stripWake }
