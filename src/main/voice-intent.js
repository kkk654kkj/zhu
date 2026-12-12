'use strict'
/**
 * 语音指令解析（纯函数，无 Electron / 模型依赖）。
 * 完全离线：不做语义理解，只做「唤醒词剥离 + 同音归一 + 关键词优先级 + 近似匹配 + 槽位提取」。
 * 优先级从窄到宽，避免「不要暂停」被当成「暂停」。
 *
 * v2.8.73：用户要「极度灵敏、多一个字少一个字都行」——
 *   ① 唤醒词同音家族扩到 朱 / 珠 / 诸（ASR 常把「猪」写成这几个）；
 *   ② 常用五个动作（下一首 / 上一首 / 切歌 / 继续播放 / 暂停播放）改成「词表 + 编辑距离」两级：
 *      先精确，再容忍 1 个字的增删改（levenshtein），所以「下首」「切各」「继续播」都能中；
 *   ③ 词表只覆盖这几个高频动作，其余（音量/模式/收藏/点歌）仍走精确规则，免得乱认。
 *
 * v2.8.95：同音表拆两级。旧版把「七个→切歌」「上移/上衣→上一」「阴凉→音量」
 * 这些**有正常含义的词**做全局替换，任何含「七个亿」「阴凉处」的正常话都会被
 * 改写成指令候选 → 滑窗误命中。现在：
 *   - SAFE_HOMOPHONES：只在指令语境下合法的乱码同音（切割→切歌），保留全局归一；
 *   - AMBIGUOUS_HOMOPHONES：有正常含义的同音（七个、上移、阴凉…），只在
 *     matchAction / matchActionInText 比对候选时临时归一（normalizeForCommand），
 *     全局 normalize 不再碰它们。唤醒判断（hasWakeWord 等）也不归一歧义词。
 */

const DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9
}

/**
 * 唤醒词（长词在前，避免「小猪」吃掉「小猪小猪」）；含 ASR 常见同音写法。
 * 只用于 stripWake 剥文本前缀，不代表唤醒判定口径。
 * v2.8.97：唤醒判定收紧到「至少两个字」（见 WAKE_REQUIRED_RE），
 * 本表保留单字项仅为「指令前夹了一声猪」的文本清洗，不再参与唤醒判定。
 */
const WAKE_WORDS = [
  '小猪小猪小猪', '小猪小猪', '猪猪猪', '小猪', '小朱', '小珠',
  '猪猪', '朱朱', '珠珠', '竹竹', '猪', '朱', '珠', '诸', '竹'
]

/** 猪系字（窄族）：拼音层不可用时的兜底字表 */
const ZHU_NARROW = '猪朱珠诸竹'
/** 猪系字（宽族）：v2.8.97 起仅作拼音层不可用时的兜底 */
const ZHU_WIDE = '猪朱珠诸竹主住逐祝煮'

/**
 * v2.8.97：唤醒判定的拼音层。
 *
 * 为什么不再枚举汉字：ASR 把「猪」写歪的方式是**同音字**——pinyin-pro 逐字取音实测
 * 有 136 个汉字读 zhu（猪朱珠诸竹主住逐祝煮注蛀柱驻烛筑著株蛛铸…），手写 10 个字
 * 永远追不上识别器的自由发挥。改判拼音后「小猪」「猪猪」这两个**发音**才是口径，
 * 写法随便（小朱/小珠/小竹/晓猪/朱朱/珠珠…全部命中），且不需要维护字表。
 *
 * 口径（用户要求）：至少两个音节——「小 + zhu」或「zhu + zhu」。单音节 zhu 一律不算唤醒。
 */
const PINYIN = (() => {
  try {
    return require('pinyin-pro')
  } catch {
    return null
  }
})()

/** 单字 → 无声调拼音（含缓存；整句逐字取音，比整串取音更稳，避免多音字/非汉字串错位） */
const SYL_CACHE = new Map()
function syllableOf(ch) {
  if (SYL_CACHE.has(ch)) return SYL_CACHE.get(ch)
  let syl = ''
  if (PINYIN) {
    try {
      const arr = PINYIN.pinyin(ch, { toneType: 'none', type: 'array', nonZh: 'consecutive' })
      syl = arr.length === 1 ? String(arr[0]).toLowerCase() : ''
    } catch {
      syl = ''
    }
  }
  SYL_CACHE.set(ch, syl)
  return syl
}

/**
 * v2.8.97b：猪系**音节**族。判定唤醒时不能只认 `zhu` 一个字面音节——
 * TTS 与真机实测里「猪猪」常被写成「猪洲 / 猪肘」（zhou）、「猪猪切割」这种连读还会出「猪洲切割」。
 * 只收「声母 zh + 韵母 u/ou/uo」这一族，不扩到 zu/chu（会把「祝福」「住处」都算进来）。
 * 关键性质：单说一声「猪」被写歪的样本（朱签 / 朱钱 / 朱琴 / 朱清 / 朱强 / 朱秋月 / 朱蹄）
 * 第二个音节全在这族之外，所以放宽只会救回真·两音节，不会放过单音节。
 */
const ZHU_SYL_RE = /^zh(u|ou|uo)$/

function isZhuSyl(syl) {
  return !!syl && ZHU_SYL_RE.test(syl)
}

/**
 * 单字是否属于「猪」音族（拼音优先，字表兜底）。
 * 残渣清理必须与唤醒判定同口径：wakeShapeAt 认 zh(u|ou|uo)，
 * 字表 ZHU_WIDE 里没有 周/洲/舟/肘/烛，两者不一致会漏剥（v2.8.100 修复）。
 */
function isZhuChar(ch) {
  if (!ch) return false
  const syl = syllableOf(ch)
  if (syl) return isZhuSyl(syl)
  return new RegExp('[' + ZHU_WIDE + ']').test(ch)
}

/** 句首第 i 个音节起是不是「小猪 / 猪猪」这种两音节唤醒形态 */
function wakeShapeAt(s, i) {
  if (!s || i < 0 || i + 1 >= s.length) return 0
  const a = syllableOf(s[i])
  const b = syllableOf(s[i + 1])
  if (a === 'xiao' && isZhuSyl(b)) return 2
  if (isZhuSyl(a) && isZhuSyl(b)) return 3
  return 0
}

/**
 * v2.8.97：唤醒必须「至少两个音节」——「小猪」或「猪猪」。
 *   ① 拼音优先（SENG：主路径）：「xiao+zhu」「zhu+zhu」，写法不限（小朱/小竹/晓猪/朱朱…）；
 *   ② pinyin-pro 加载失败时退回字表 WAKE_REQUIRED_RE（窄族），保证不因依赖缺失喊不应。
 * 单音节 zhu 一律不算唤醒（用户口径）。副作用：「竹林深处」「朱丽叶」「祝你好运」
 * 「猪会计」这类单字起头的正常话不再被当成在喊它。
 */
const WAKE_REQUIRED_RE = new RegExp('^(?:小[' + ZHU_NARROW + ']|[' + ZHU_NARROW + ']{2})')
const WAKE_LOOSE_RE = new RegExp('(?:小[' + ZHU_WIDE + ']|[' + ZHU_WIDE + ']{2})')


/**
 * 中文 ASR 同音误识归一表。
 * 只映射「明显同音、且不可能有别的合法含义」的组合，避免把正常说话误判成指令。
 * 每条按出现顺序执行；长词在前。
 */
const HOMOPHONES = [
  // 切歌家族（真机实测：切歌 → 切割 / 七个）。注意「七个」有正常含义，
  // v2.8.95 起移入 AMBIGUOUS_HOMOPHONES，只在指令比对时归一，全局替换不再做。
  [/切割|切哥|切戈|切各|切个|七割/g, '切歌'],
  [/换手歌|换收歌|换首哥|换守歌/g, '换首歌'],
  [/条过|跳锅|挑过/g, '跳过'],
  // 上下曲
  // v2.8.98：ASR 对「X一首」的「首」自由发挥——真机/TTS 实测样本里出现过
  // 下一肘 / 下一轴 / 上一搜… 这些组合没有正常词义，属 SAFE 级同音，可以全局归一。
  // 「下一手 / 上一瘦」保留在 AMBIGUOUS（「下一手棋」「上一瘦了五斤」都成立）。
  [/上一(?:收|守|寿|搜|轴|肘)/g, '上一首'],
  [/下一(?:收|守|寿|搜|轴|肘)/g, '下一首'],
  [/上一取|上一区|上一趋/g, '上一曲'],
  [/下一取|下一区|下一趋/g, '下一曲'],
  // 播放 / 暂停 / 停止
  [/波放|播方|播防|播房|拨放/g, '播放'],
  [/暂庭|战停|暂订|战厅|赞停|暂亭/g, '暂停'],
  [/停只|亭止|停指/g, '停止'],
  [/继需|继旭/g, '继续'],
  [/继续波放|继续播方|继续放|接着放|接着播|继续播/g, '继续播放'],
  // 音量 / 静音
  [/声因/g, '声音'],
  [/净音|静因|净因|静阴/g, '静音'],
  // 模式
  [/谁机|随几/g, '随机'],
  [/顺旭/g, '顺序'],
  [/列标/g, '列表'],
  // 收藏 / 快进快退 / 点歌
  [/手藏|收臧|收仓/g, '收藏'],
  [/块进|快近/g, '快进'],
  [/块退|快推/g, '快退'],
  [/点哥|点个歌|点割/g, '点歌'],
  [/来一手|来收|来受/g, '来一首']
]

/**
 * v2.8.95：歧义同音——源词本身有正常含义，全局替换会把正常话改成指令。
 * （「七个亿」→「切歌亿」、「上移窗口」→「上一窗口」、「阴凉处」→「音量处」）
 * 只在 matchAction / matchActionInText 比对指令候选时经 normalizeForCommand 临时归一。
 */
const AMBIGUOUS_HOMOPHONES = [
  [/七个|七哥|七各/g, '切歌'],
  // v2.8.97：TTS 语料实测（test/_probe/tts）——语速偏慢时「切歌」被认成「企业哥」：
  // 「猪猪企业哥」不归一则判不出 next。三字组合无正常词义，只在指令比对时展开。
  // v2.8.100：白噪 0.02 下实测又出现「杰割 / 邪歌 / 鞋哥 / 邪戈」（猪猪切歌 → 猪猪鞋哥、
  // 猪中鞋歌、猪猪邪歌）。都是「切歌」被远场噪声带偏的两字形态，无正常词义，只在指令比对时展开。
  [/企业哥|企也哥|杰哥|杰歌|鞋歌|杰割|邪歌|鞋哥|邪戈|鞋割/g, '切歌'],
  // v2.8.100：噪声下「猪猪」被读成 注重 / 猪中 / 出住 / 出租 / 朱重（zhong/chu 混同），
  // 后接切歌族首字时整段剥掉，让「注重切歌 / 猪中鞋歌」回到「切歌」。
  // lookahead 限定后接切歌族首字，避免「注重安全」这类正常话被削。
  [/^(?:注重|猪中|中|出住|出租|朱重|助重|注种|猪种)(?=[切鞋杰邪])/g, ''],
  [/换手歌|换收歌|换首哥|换守歌/g, '换首歌'],
  [/上衣|上移|上义|上亿/g, '上一'],
  // v2.8.98：真机「小猪下一首」的「下」被认成 侠/掐/甲/夏/吓（导朱侠一首 / 小猪侠一手），
  // 以及「首」被认成 手/收/守/瘦/受/寿/搜/轴/肘（下一手 / 上一瘦）。
  // 两类都有正常话（「大侠一手好剑」「下一手棋」「上一瘦了五斤」），只管指令比对；
  // 归属靠 strictHit 的贴边闸门——归一后指令词必须贴句尾（rightSlack==0）才认。
  [/[侠掐甲夏吓虾]一[首手收守瘦受寿搜轴肘]/g, '下一首'],
  // v2.8.100：ASR 把句尾「首」整个吞掉，只剩「下」的音（流式 transducer 实测：
  // 小猪下一首 → 小猪侠义 / 小朱夏一）。句尾锚定 `$` 才不会把「大侠一手好剑」这类
  // 句中组合带进来；且 only-in-window（afterWake 要求 rightSlack===0）双保险。
  [/[侠掐甲夏吓虾][一以义意已]$/g, '下一首'],
  [/下一[手瘦受]/g, '下一首'],
  [/上一[手瘦受]/g, '上一首'],
  [/音亮|音良|因量|阴凉/g, '音量'],
  [/单区|单取|单去/g, '单曲']
]

function normalize(text) {
  let s = String(text || '')
    .replace(/[，。！？、,.!?\s~～\-—…：:；;]/g, '')
    .replace(/[「」『』“”"']/g, '')
  for (const [re, to] of HOMOPHONES) s = s.replace(re, to)
  return s
}

/**
 * v2.8.95：指令比对专用归一——在 normalize 之上追加歧义同音表。
 * 只在 matchAction / matchActionInText 找候选时用；全局 normalize / 唤醒判断不碰。
 */
function normalizeForCommand(text) {
  let s = normalize(text)
  for (const [re, to] of AMBIGUOUS_HOMOPHONES) s = s.replace(re, to)
  return s
}

/** 唤醒词可能留在识别文本开头，先剥掉（长的在前） */
function stripWake(text) {
  // 循环剥：口语里会出现「嗯，小猪小猪，下一首」这种叠了礼貌词又叠了唤醒词的
  let s = text
  for (let i = 0; i < 3; i++) {
    const before = s
    s = s.replace(/^(给我|帮我|请|麻烦|那个|嗯|啊|哎)/, '')
    for (const w of WAKE_WORDS) {
      if (s.startsWith(w)) { s = s.slice(w.length); break }
    }
    // v2.8.97：字表没覆盖的拼音同音写法（晓猪/小蛛/朱朱…）在拼音层剥掉，
    // 否则「晓猪下一首」的唤醒残余会挤占指令窗的贴边余量。
    if (s === before && wakeShapeAt(s, 0)) s = s.slice(2)
    if (s === before) break
  }
  return s
}

/** 短句专用更宽的家族（拼音层不可用时的兜底）：单说一声「猪」常被 ASR 认成 主/住/逐/祝/煮 */
const WAKE_LOOSE = /猪|朱|珠|诸|竹|主|住|逐|祝|煮/

/**
 * v2.8.99：指令窗内的唤醒残渣清理（只在 opts.afterWake 时启用）。
 * 实测（Paraformer 于「猪猪小猪下一首 / 吃完猪猪切歌」）：
 *   我猪猪早猪下一首 / 我猪猪到猪下一首 / 吃完了猪猪切歌 / 我吃完了猪猪杰哥
 * 句首先有口语前缀，再叠两遍唤醒残渣（第二遍常被听歪成 早猪 / 到猪），
 * stripWake 只剥句首 → 指令词被挤到 pos=7，strictHit 的贴边闸门整条拒识。
 * 唤醒此刻已由 KWS 确认，这里把「第一个两音节唤醒形态」之前的字一律当残渣丢弃。
 */
function stripWakeAgain(s) {
  let t = s
  for (let k = 0; k < 3; k++) {
    const before = t
    t = t.replace(/^(给我|帮我|请|麻烦|那个|嗯|啊|哎)/, '')
    // v2.8.100 修复：这里必须与 hasWakeWord 同口径走**拼音层**。
    // 旧版用字表 ZHU_WIDE（不含 周/洲/肘/烛），而 wakeShapeAt 认 zh(u|ou|uo)——
    // 流式/离线 ASR 把「猪猪」写成「周周」时，唤醒判定通过、残渣剥不掉，
    // 整句「周周小朱下一首」被当成 body，指令词 pos=4 超贴边余量 → 喊了没反应。
    if (wakeShapeAt(t, 0)) { t = t.slice(2); continue }
    if (!PINYIN) {
      if (new RegExp('^小[' + ZHU_WIDE + ']').test(t)) { t = t.slice(2); continue }
      if (new RegExp('^[' + ZHU_WIDE + ']{2}').test(t)) { t = t.slice(2); continue }
    }
    if (t === before) break
  }
  // 仍贴着句首 1 字内的猪家族单字：唤醒被听成「早猪 / 到猪 / 猪」时的尾巴
  const top = Math.min(1, t.length - 1)
  for (let i = 0; i <= top; i++) {
    if (isZhuChar(t[i])) { t = t.slice(i + 1); break }
  }
  return t
}

function stripWakeResidue(text) {
  const s = stripPolite(text)
  if (!s) return s
  if (wakeHeadOf(s) > 0) return stripWakeAgain(s)
  // 句首找不到唤醒形态：允许最多 4 个字的口语前缀（我 / 吃完了 / 那个我）
  const maxLead = Math.min(4, s.length - 2)
  for (let i = 1; i <= maxLead; i++) {
    if (!wakeShapeAt(s, i)) continue
    return stripWakeAgain(s.slice(i + 2))
  }
  return stripWake(s)
}

/** 只在「判断这句话是不是在喊它」时用：礼貌前缀剥掉后，句首必须是唤醒词。
 * v2.8.91 修复误唤醒：旧版用「前 4 个字里出现 猪/朱/珠/诸/竹」判定，
 * 歌词/台词里的「竹林深处」「朱丽叶」等都会被当成在喊它 → 误唤醒 → 开窗 → 后续环境音被误执行。
 * 现在只认句首（礼貌词「嗯/那个/给我」等已剥），「嗯猪下一首」仍中，「竹林深处」不再中。 */
function stripPolite(s) {
  for (let i = 0; i < 3; i++) {
    const before = s
    s = s.replace(/^(给我|帮我|请|麻烦|那个|嗯|啊|哎)/, '')
    if (s === before) break
  }
  return s
}

/**
 * 句首是否出现「小猪 / 猪猪」这种两音节唤醒形态（拼音层，写法不限）。
 * 返回命中的字数（2=小猪族、3=猪猪族、0=没喊）。
 */
function wakeHeadOf(s) {
  const shape = wakeShapeAt(s, 0)
  if (shape) return shape
  // pinyin-pro 缺失时的字表兜底（不因依赖问题喊不应）
  if (!PINYIN && s) {
    if (new RegExp('^小[' + ZHU_NARROW + ']').test(s)) return 2
    if (new RegExp('^[' + ZHU_NARROW + ']{2}').test(s)) return 3
  }
  return 0
}

function hasWakeWord(text) {
  const s = stripPolite(normalize(text))
  if (!s) return false
  return wakeHeadOf(s) > 0
}

/**
 * v2.8.97：loose 收窄——仍是「两音节唤醒形态」，但允许唤醒词前多一个语气/杂音字
 * （ASR 常把「嗯小猪」「我小猪」的首字认成别的）。用途只剩：短句开窗兜底。
 *
 * 与旧版的差别：旧版是「句首是宽族单字就算」，所以「主静音」（= 单说一个猪 + 静音）
 * 会开窗；用户口径要求至少「小猪 / 猪猪」，这类单音节一律不再算。
 */
function hasWakeLoose(text) {
  const s = stripPolite(normalize(text))
  if (!s || s.length < 2 || s.length > 5) return false
  const maxLead = Math.min(2, s.length - 2)
  for (let i = 0; i <= maxLead; i++) {
    if (wakeShapeAt(s, i)) return true
  }
  if (!PINYIN) {
    if (new RegExp('(?:小[' + ZHU_WIDE + ']|[' + ZHU_WIDE + ']{2})').test(s)) return true
  }
  return false
}

/** 命中的唤醒词原文（给事件/日志用）：截取唤醒形态那两个音节所在的字 */
function wakeWordOf(text) {
  const s = stripPolite(normalize(text))
  if (!s) return ''
  // v2.8.99：与 hasWakeIn 同口径（前 4 字内），否则「吃完了猪猪切歌」认得喊却报不出唤醒词
  const idx = wakeIndexIn(s, 4)
  return idx >= 0 ? s.slice(idx, idx + 2) : ''
}

/**
 * v2.8.99：整句任意位置的唤醒形态（只给 KWS 哑火时的整句兜底路径用）。
 * 实测：KWS 漏检时整句识别常带口语前缀，唤醒被推到第二个字往后
 * （我猪猪早猪下一首 / 吃完了猪猪切歌），strict 的句首判定会 miss → 喊了没反应。
 * 口径仍是「至少两个音节」（小+zhu 或 zhu+zhu），单字「猪」一律不认。
 * @returns {number} 命中位置，-1=没喊
 */
function wakeIndexIn(s, maxLead = 4) {
  if (!s) return -1
  const top = Math.min(maxLead, s.length - 2)
  for (let i = 0; i <= top; i++) {
    if (wakeShapeAt(s, i)) return i
  }
  return -1
}

/** 兜底路径专用：句首或前 4 字内任意位置出现两音节唤醒形态即算喊了 */
function hasWakeIn(text) {
  const s = stripPolite(normalize(text))
  if (!s || s.length < 2) return false
  if (wakeIndexIn(s) >= 0) return true
  if (!PINYIN) {
    return new RegExp('(?:小[' + ZHU_WIDE + ']|[' + ZHU_WIDE + ']{2})').test(s)
  }
  return false
}

function numberFrom(text) {
  const s = String(text)
  const m = s.match(/(\d{1,3})/)
  if (m) return Math.min(100, Math.max(0, Number(m[1])))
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
 * 高频动作词表。literal 用于精确命中；fuzzy 用于「差一个字」的近似命中。
 * 顺序即优先级：停止要排在暂停/播放前面（「停止播放」不能被当成「播放」）。
 */
const ACTIONS = [
  {
    action: 'next',
    literal: ['下一首', '下一曲', '下一集', '下一个', '下一支', '下首', '下曲', '下个',
      '换首歌', '换一首', '换歌', '切歌', '切一首', '切下一首', '跳过', '下一'],
    fuzzy: ['下一首', '切歌', '换一首']
  },
  {
    action: 'prev',
    literal: ['上一首', '上一曲', '上一集', '上一个', '上一支', '上首', '上曲', '上个',
      '前一首', '前曲', '回上一首', '退一首', '上一'],
    fuzzy: ['上一首']
  },
  {
    action: 'stop',
    literal: ['停止播放', '停止', '停播', '别放了'],
    fuzzy: ['停止播放']
  },
  {
    action: 'pause',
    literal: ['暂停播放', '暂停一下', '暂停', '停一下', '停一停', '停下', '先停', '别放', '停'],
    fuzzy: ['暂停']
  },
  {
    action: 'play',
    literal: ['继续播放', '继续听', '继续', '接着播', '接着放', '开始播放'],
    // 「播放 / 放 / 开始 / 接着」只在整句就是它们时才算，否则「播放晴天」会被当成播放而不是点歌
    wholeOnly: ['播放', '放', '开始', '接着', '播'],
    fuzzy: ['继续播放']
  }
]

/**
 * 多个候选打平时怎么选：
 *  - 只有 next / prev 打平（「想一首」「唱一首」这种）：看句子里有没有「上」——
 *    上一首 / 下一首 的差别就在这一个字上，ASR 一般不会把「下」认成「上」。
 *  - 其他打平（真的分不清）：返回 null，宁可不动。
 */
function pickCandidate(cands, text) {
  if (!cands || !cands.length) return null
  let best = null
  for (const c of cands) {
    if (!best || c.d < best.d || (c.d === best.d && (c.len || 0) > (best.len || 0))) best = c
  }
  const tied = cands.filter((c) => c.d === best.d)
  const actions = new Set(tied.map((c) => c.action))
  if (actions.size === 1) return best
  if (actions.size === 2 && actions.has('next') && actions.has('prev')) {
    return { action: /上/.test(text) ? 'prev' : 'next', how: best.how }
  }
  return null
}

/** 去掉句尾语气词，便于「暂停吧 / 下一首啊」也能近似命中。
 *  v2.8.100：加「儿」——噪声下实测「猪猪切各儿」（切各→切歌 归一后剩「切歌儿」），
 *  儿化尾音属口语残留，剥掉才能贴边命中。 */
function trimTail(s) {
  return String(s).replace(/[吧啊呀哦呢嘛啦呗咯儿]+$/, '').replace(/[了的]+$/, '')
}

function levenshtein(a, b) {
  if (a === b) return 0
  const m = a.length, n = b.length
  if (!m) return n
  if (!n) return m
  let prev = new Array(n + 1)
  let cur = new Array(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j
  for (let i = 1; i <= m; i++) {
    cur[0] = i
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    const t = prev; prev = cur; cur = t
  }
  return prev[n]
}

/**
 * 词表匹配：先精确（含单字），再近似（只容忍 1 个字）。
 * @returns {{action:string, how:string}|null}
 */
function matchAction(body) {
  // v2.8.95：比对时才归一歧义同音（七个→切歌等），调用方传入的 body 保持原文
  const s = trimTail(normalizeForCommand(body))
  if (!s) return null
  // ① 精确：长词优先；单字只在整句就是它时才算
  let best = null
  for (const a of ACTIONS) {
    for (const w of a.wholeOnly || []) {
      if (s === w) { best = { action: a.action, how: 'exact1', len: w.length }; break }
    }
    if (best && best.how === 'exact1') break
    for (const w of a.literal) {
      if (s.includes(w)) {
        if (!best || w.length > (best.len || 0)) best = { action: a.action, how: 'exact', len: w.length }
      }
    }
  }
  if (best) return best

  // ② 近似：整句与候选词编辑距离 ≤1（「下一受吧」「继续播」「切个」这类差一个字的）
  const cands = []
  for (const a of ACTIONS) {
    for (const w of a.fuzzy) {
      const d = levenshtein(s, w)
      if (d <= 1) cands.push({ action: a.action, how: 'fuzzy', d, len: w.length })
    }
  }
  const picked = pickCandidate(cands, s)
  return picked ? { action: picked.action, how: picked.how } : null
}

/**
 * 「只认指令词」：在一整句里滑窗找最像命令的那一段，其余的词全当杂音。
 * 例：`嗯那个下一首吧` → next；`不好意思切歌` → next；`我特奥特特特奥特具` → null。
 * 只容忍 1 个字的差；长句（>8 字）里要求窗口至少 3 个字，避免被 2 个字的巧合糊到。
 * @returns {{action:string, how:string, win:string}|null}
 */
function matchActionInText(rawBody) {
  if (!rawBody) return null
  // v2.8.95：滑窗前先做指令级归一（歧义同音在这里才展开成指令词）
  const s = normalizeForCommand(rawBody)
  if (!s) return null
  const allow2 = s.length <= 8
  let best = null
  const maxLen = Math.min(6, s.length)
  for (let len = 2; len <= maxLen; len++) {
    if (len === 2 && !allow2) continue
    for (let i = 0; i + len <= s.length; i++) {
      const win = s.slice(i, i + len)
      for (const a of ACTIONS) {
        for (const w of a.fuzzy) {
          if (Math.abs(w.length - win.length) > 1) continue
          const d = levenshtein(win, w)
          if (d > 1) continue
          // score 里加上右余量奖励贴边窗口，否则句中巧合与句首指令同分时选不准
          const rightSlack = s.length - (i + len)
          const score = d * 10 + (s.length - win.length) + rightSlack
          if (!best || score < best.score) {
            best = { action: a.action, how: 'window', score, win, dist: d, pos: i, rightSlack, slack: s.length - win.length, len: w.length, cands: [{ action: a.action, how: 'window', d: score, dist: d }] }
          } else if (score === best.score) {
            best.cands.push({ action: a.action, how: 'window', d: score, dist: d })
            if (best.action !== a.action) best.tied = true
          }
        }
      }
    }
  }
  if (!best) return null
  if (best.tied) {
    const picked = pickCandidate(best.cands || [], s)
    if (!picked) return null
    return { action: picked.action, how: picked.how, win: best.win, dist: best.dist, pos: best.pos, rightSlack: best.rightSlack, slack: best.slack }
  }
  return { action: best.action, how: best.how, win: best.win, dist: best.dist, pos: best.pos, rightSlack: best.rightSlack, slack: best.slack }
}

/**
 * v2.8.88：严格模式给「唤醒后真要执行」用。
 * 旧规则的编辑距离/滑窗太宽，放歌时歌词混进一句就能误命中「下一首 / 暂停」。
 * 这里只放宽经过实测的同音家族（已由 HOMOPHONES 归一），对「差一个字 + 长句滑窗」一律拒绝。
 * v2.8.95：滑窗收紧——
 *   ① dist=0 的精确窗口也要求 slack<=2（指令词必须贴近句首/句尾），句中夹「下一首/暂停」
 *      的歌词、聊天不再命中；
 *   ② 2 字窗口只认整句就是它（len>=3 才允许 slack）；
 *   ③ dist=1 的近似窗口要求句首或句尾贴边（pos==0 或 pos+len==s.length）。
 * v2.8.95b：exact 也要限位——歧义同音归一（七个亿→切歌亿）后 includes 会拿到
 * 「假 exact」，句中包含指令词的歌词/聊天（「这首歌的下一首歌词」）同样不该执行。
 * 规则与滑窗同构：指令词必须贴边（pos<=1 或 rightSlack==0 或 slack<=1），
 * 2 字指令词只认整句（exact1）或贴边 slack==0。
 */
function strictHit(hit, body, opts = {}) {
  if (!hit) return null
  // v2.8.98：指令窗内（afterWake）允许指令词前面残留最多 3 个「唤醒词被听歪」的字。
  // 真机实测：窗内同一句常被整成「导朱侠一首」（小猪下一首 的 小→导、猪→朱、下→侠），
  // 唤醒已由 KWS 确认，残渣却把指令词挤到 pos=2 / slack=2 —— 旧规则一律拒，等于喊了也没反应。
  // 贴边约束照旧保留（指令词仍必须在句尾或无右余量），只是句首垃圾从 1 字放宽到 3 字。
  const headSlack = opts.afterWake ? 3 : 1
  if (hit.how === 'exact' || hit.how === 'exact1') {
    if (hit.how === 'exact1') return hit // 整句就是指令词（含单字），最高置信
    // v2.8.95b：句尾语气词先剥掉再算贴边（matchAction 内部用 trimTail 归一过，
    // 这里保持同一口径，否则「切歌吧」会因尾巴多一个「吧」被误判句中夹带）
    const s = trimTail(normalizeForCommand(body))
    const w = hit.win || hit.word || null
    // matchAction 的 exact 没有 win：用 literal 词反查位置
    let pos = 0, rightSlack = 0, slack = s.length - (hit.len || 0)
    if (w && hit.len) {
      const i = s.indexOf(w)
      if (i >= 0) { pos = i; rightSlack = s.length - (i + w.length) }
    } else if (hit.len) {
      // 找不到具体词时退化为贴边判定：长度吃掉大半句才算
      if (slack <= 0) return hit
      // 句中夹带（歌词/聊天「这首歌的下一首歌词」）→ 拒，与滑窗规则同构：
      // slack>0 且整句不是指令词本身，一律不算 exact
      return null
    }
    const len = hit.len || 0
    // v2.8.98b：headSlack 只放宽**句首**残留，绝不放宽句尾。
    // 放宽 slack 会放过「大侠一手好剑」（→ 大下一首好剑，pos=1 rightSlack=2），
    // 真机正例却都是「唤醒残渣在前、指令词收尾」（导朱侠一首 → 导朱下一首，rightSlack=0）。
    // 所以：窗内必须 rightSlack===0；空闲沿用旧的 ≤1 尾巴余量。
    const tailSlack = opts.afterWake ? 0 : 1
    if (len >= 3 && pos <= headSlack && rightSlack <= tailSlack) return hit
    if (len === 2 && slack === 0) return hit // 2 字指令只认整句，否则「下一站/下一步」全中
    return null
  }
  // 同音家族已由 HOMOPHONES 归一成 exact；剩下的「差一个字」一律不猜，歌词/闲聊最容易在这里误中。
  if (hit.how === 'fuzzy') return null
  if (hit.how === 'window') {
    const win = hit.win || ''
    const len = win.length
    const dist = hit.dist == null ? 1 : hit.dist
    const slack = hit.slack == null ? 0 : hit.slack
    // v2.8.95：pos = win 在归一句中的起点（matchActionInText 现在直接带出）
    const pos = hit.pos == null ? 0 : hit.pos
    const rightSlack = hit.rightSlack == null ? Math.max(0, slack) : hit.rightSlack
    if (dist === 0) {
      if (len >= 3 && slack <= headSlack && (!opts.afterWake || rightSlack === 0)) return hit
      if (len === 2 && slack === 0) return hit // 2 字指令只有整句才算
      return null
    }
    if (dist === 1 && len >= 3 && slack <= headSlack) {
      // v2.8.98b：窗内的近似窗口一律不认（只认同音表归一后的精确命中）。
      // 实测「剪下一段」「去哪里下一站」都是 dist=1 的巧合窗口，窗内放开就是误切歌；
      // 真机正例（导朱侠一首 / 宝珠下一首…）全走 HOMOPHONES 归一后的 exact，不需要这条。
      if (opts.afterWake) return null
      // 近似命中必须贴边：句首（pos<=headSlack，容忍残留杂字）或句尾（rightSlack===0）。
      // v2.8.95b：句首贴边也要 rightSlack===0——「上移窗口」归一成「上一窗口」，
      // 窗口「上一窗」贴句首但后面跟「口」，是正常话；真指令剥唤醒后窗口右边没字。
      if (pos <= headSlack && rightSlack === 0) return hit
    }
    return null
  }
  return hit
}

/** 严格模式从整句里找点歌槽位：允许前面最多 3 个语气/礼貌字，但必须给出歌名。 */
function extractSongQueryStrict(body) {
  const s = String(body || '')
  const m = s.match(/^(播放|来一首|来首|点歌|放一下|放首|我想听|我要听)(.+)$/)
  if (m && m[2].length >= 2) return m[2]
  const m2 = s.match(/^(.{1,3}?)(播放|来一首|来首|点歌|我想听|我要听)(.{1,})$/)
  // 「继续播放」是动作词，不是点歌；只剩一个字也不可能是歌名。
  if (m2 && !/继续|接着/.test(m2[1]) && m2[3].length >= 2) return m2[3]
  return ''
}

/**
 * @param {string} text 识别出的原始文本
 * @param {{strict?:boolean}} [opts] strict=true 时只接受高置信动作，避免杂音带偏
 * @returns {{action:string, value?:any, query?:string, raw:string, how?:string}}
 */
function parseVoiceCommand(text, opts = {}) {
  const raw = String(text || '')
  const base = stripWake(normalize(raw))
  const body = opts.afterWake ? stripWakeResidue(normalize(raw)) : base

  if (!body) return { action: 'empty', raw }

  // 否定优先：「不要暂停 / 别切歌 / 不静音」不当成正向指令
  const neg = body.match(/^(不要|别|不用|不想|不)/)
  if (neg) {
    // 只看「否定词后面紧跟的那几个字」：「别切歌」是禁止，「不好意思切歌」是真指令
    const rest = body.slice(neg[1].length)
    if (/^(暂停|停)/.test(rest)) return { action: 'play', raw }
    if (/^(静音|声音)/.test(rest)) return { action: 'unmute', raw }
    if (/^(切|换|跳|上一|下一|继续|播放)/.test(rest)) return { action: 'unknown', raw }
  }

  if (/(取消静音|解除静音|恢复声音)/.test(body)) return { action: 'unmute', raw }
  if (/(静音|闭嘴|别出声)/.test(body)) return { action: 'mute', raw }

  const vol = numberFrom(body)
  // v2.8.95：音量语义判定用指令级归一（音亮/阴凉→音量只在比对时展开，不能全局替换，
  // 否则「阴凉处」这种正常话会被误改成音量指令），与 matchAction 的归一范围保持一致。
  const cmdBody = normalizeForCommand(body)
  if (/(音量|声音)/.test(cmdBody)) {
    if (/(调到|设为|设置成|到)/.test(cmdBody) && vol != null) {
      return { action: 'volume', value: vol / 100, raw }
    }
    if (/(调大|增大|提高|大声|高一点|大一点|加)/.test(cmdBody)) {
      return { action: 'volumeUp', value: vol == null ? 0.1 : Math.min(0.3, vol / 100), raw }
    }
    if (/(调小|减小|降低|小声|低一点|小一点|减)/.test(cmdBody)) {
      return { action: 'volumeDown', value: vol == null ? 0.1 : Math.min(0.3, vol / 100), raw }
    }
  }

  for (const [re, mode] of MODE_WORDS) {
    // v2.8.95：模式判定同样用指令级归一（单区→单曲），原文 body 不动
    if (re.test(cmdBody) && /(模式|播放|循环|随机|单曲|顺序|列表)/.test(cmdBody)) {
      return { action: 'mode', value: mode, raw }
    }
  }

  if (/(收藏|喜欢|红心)/.test(body)) {
    if (/(取消|去掉|移除|不喜欢)/.test(body)) return { action: 'unfavorite', raw }
    return { action: 'favorite', raw }
  }

  if (/(快进|前进|往后)/.test(body)) return { action: 'seek', value: 10, raw }
  if (/(快退|后退|往前)/.test(body)) return { action: 'seek', value: -10, raw }

  // 点歌必须先于通用「播放」词表，否则「播放晴天」会被当成继续播放
  const playMatch = opts.strict
    ? (extractSongQueryStrict(body) ? { 2: extractSongQueryStrict(body) } : null)
    : body.match(/^(播放|来一首|来首|点歌|放一下|放首|我想听|我要听)(.*)$/)
  if (playMatch && playMatch[2]) {
    const query = String(playMatch[2]).replace(/的|_/g, '').trim()
    if (query) return { action: 'playSong', query, raw }
  }
  if (/^(关闭语音|退出语音|语音关)$/.test(body)) return { action: 'voiceOff', raw }

  // 高频动作：先整句词表 + 近似，再退到「句子里找命令词」（其余词当杂音）
  const hit = opts.strict ? strictHit(matchAction(body), body, opts) : matchAction(body)
  if (hit) return { action: hit.action, raw, how: hit.how }
  const windowHit = opts.strict ? strictHit(matchActionInText(body), body, opts) : matchActionInText(body)
  if (windowHit) return { action: windowHit.action, raw, how: windowHit.how, win: windowHit.win }

  return { action: 'unknown', raw }
}

module.exports = { parseVoiceCommand, normalize, stripWake, stripPolite, hasWakeWord, hasWakeIn, hasWakeLoose, wakeIndexIn, wakeWordOf, syllableOf, stripWakeResidue, levenshtein, matchAction, matchActionInText, strictHit }
