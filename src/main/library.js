'use strict'
/**
 * 音乐库：目录扫描 → 元数据解析 → 封面/歌词定位 → 增量缓存。
 * 扫描结果以 fileId(路径哈希) 为键，写进 library.json；二次启动只解析变更文件。
 */
const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const crypto = require('crypto')
const { pinyin } = require('pinyin-pro')

const AUDIO_EXT = new Set([
  '.flac', '.mp3', '.m4a', '.aac', '.wav', '.ogg', '.opus', '.ape', '.wma', '.aiff', '.aif', '.dsf', '.dff', '.mka'
])
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.bmp']

/** 解析规则版本：标题/歌手兜底逻辑变化时递增，旧 library.json 会被视为过期重新解析 */
// v4：新增拼音检索字段 py/pyf
// v5：内嵌封面改内存（cover='@embedded'）、内嵌歌词、ReplayGain、DSD 标记
const PARSE_VERSION = 5

/**
 * 为搜索预先算好拼音：全拼（zhoujielun）与首字母（zjl）。
 * 中文曲库输首字母找歌是刚需，运行时逐首算会卡，所以在解析阶段一次性算好存进 library.json。
 * pinyin-pro 对非中文原样返回，英文歌名不受影响。
 */
function buildPinyinSearch(texts) {
  const parts = []
  const firsts = []
  for (const t of texts) {
    const s = String(t || '').trim()
    if (!s) continue
    try {
      const arr = pinyin(s, { toneType: 'none', type: 'array' })
      parts.push(arr.join('').toLowerCase())
      firsts.push(arr.map((x) => (x ? x[0] : '')).join('').toLowerCase())
    } catch {
      parts.push(s.toLowerCase())
      firsts.push(s.toLowerCase())
    }
  }
  return { py: parts.join(' '), pyf: firsts.join(' ') }
}

function fileId(filePath) {
  return crypto.createHash('md5').update(filePath.toLowerCase()).digest('hex')
}

function extOf(p) {
  return path.extname(p).toLowerCase()
}

const round1 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 10) / 10 : null)
const round3 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 1000) / 1000 : null)

/** ReplayGain 的 {dB, ratio} → 分贝值。只有 ratio 时按 20*log10 换算 */
function rgDb(obj) {
  if (!obj) return null
  if (typeof obj.dB === 'number' && isFinite(obj.dB)) return round1(obj.dB)
  if (typeof obj.ratio === 'number' && obj.ratio > 0) return round1(20 * Math.log10(obj.ratio))
  return null
}

/**
 * 递归收集音频文件（跳过隐藏目录与常见垃圾目录）。
 *
 * 读不出内容的目录会追加进 errors —— 调用方**必须**把它当作「本次不可达」，
 * 否则清理阶段会把里面的曲目当成已删除，整批写回 library.json（不可恢复的数据丢失）。
 * 典型触发：权限变动、网络盘半离线、路径超长、EBUSY。
 *
 * @param {string} dir
 * @param {number} [depth]
 * @param {string[]} [errors] 收集失败的目录
 * @returns {Promise<string[]>} 音频文件绝对路径
 */
async function collectFiles(dir, depth = 0, errors = []) {
  if (depth > 12) {
    // 超深层级不再往下走：记一条，避免上层把整棵深目录当作「已清空」
    if (depth === 13) errors.push(dir)
    return []
  }
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch (err) {
    errors.push(dir)
    return []
  }
  const out = []
  for (const ent of entries) {
    const full = path.join(dir, ent.name)
    if (ent.isSymbolicLink()) continue
    if (ent.isDirectory()) {
      if (/^\$RECYCLE|^System Volume Information|^\./i.test(ent.name)) continue
      // v3.3.20：不能用 spread 展开（`push(...arr)`）。大目录下数组元素多过引擎的
      // 实参上限会抛 RangeError: Maximum call stack size exceeded，整次扫描直接失败。
      const sub = await collectFiles(full, depth + 1, errors)
      for (const f of sub) out.push(f)
    } else if (ent.isFile() && AUDIO_EXT.has(extOf(ent.name))) {
      out.push(full)
    }
  }
  return out
}

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.bmp': 'image/bmp'
}

/**
 * 扫描期间的「目录 → 文件名列表」缓存。
 *
 * findCover 对每首歌都要 readdir 同一目录（一张专辑 20 首 = 20 次），
 * 全库首扫时目录遍历次数约等于曲目数。缓存只在 scan 生命周期内有效，
 * 扫描外调用（getCover 等）直接走实时 readdir，保证拿到最新状态。
 */
let dirNameCache = null

async function listDirNames(dir) {
  if (dirNameCache && dirNameCache.has(dir)) return dirNameCache.get(dir)
  let names = []
  try {
    names = await fsp.readdir(dir)
  } catch {
    names = []
  }
  if (dirNameCache) dirNameCache.set(dir, names)
  return names
}

/**
 * 找封面：同名图片 > 目录内 <歌手>__ARTIST.jpg > <专辑>__ALBUM.jpg > cover/folder
 */
async function findCover(audioPath, meta) {
  const dir = path.dirname(audioPath)
  const base = path.basename(audioPath, path.extname(audioPath))
  const names = await listDirNames(dir)
  if (!names.length) return null
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]))
  const pick = (candidate) => {
    const hit = lower.get(candidate.toLowerCase())
    return hit ? path.join(dir, hit) : null
  }

  for (const ext of IMAGE_EXT) {
    const hit = pick(base + ext)
    if (hit) return hit
  }
  if (meta) {
    const safe = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_')
    const artist = meta.artist || ''
    const album = meta.album || ''
    if (album) {
      for (const ext of IMAGE_EXT) {
        const hit = pick(`${safe(album)}__ALBUM${ext}`) || pick(`${safe(album)}${ext}`)
        if (hit) return hit
      }
    }
    if (artist) {
      for (const ext of IMAGE_EXT) {
        const hit = pick(`${safe(artist)}__ARTIST${ext}`)
        if (hit) return hit
      }
    }
  }
  for (const n of ['cover', 'folder', 'front', 'album']) {
    for (const ext of IMAGE_EXT) {
      const hit = pick(n + ext)
      if (hit) return hit
    }
  }
  return null
}

function findLyric(audioPath) {
  const base = audioPath.slice(0, audioPath.length - path.extname(audioPath).length)
  for (const ext of ['.lrc', '.LRC', '.Lrc']) {
    const p = base + ext
    if (fs.existsSync(p)) return p
  }
  return null
}

/** 内嵌封面的标记值（v2.0）。曲目里 cover 为它时，封面走 lxcover:// 协议按需从音频文件里取，
 *  不再往 data\covers 写文件——上千首就是上千个小文件，扫描 I/O 和目录遍历都被拖慢。 */
const COVER_EMBEDDED = '@embedded'

/**
 * 内嵌封面内存缓存（key → {buf, mime, at}），带字节上限的 LRU。
 * v3.3.22：key 从曲目 id 改为「专辑 key」（无专辑信息则退回单曲 key）——
 * 同一张专辑几十首共用一张封面，按专辑缓存一次解析、一份内存。
 * v3.3.22：扫描期不再把封面塞进缓存（那时全量入内存会把 160MB LRU 填满）；
 * 只标记 meta.cover = COVER_EMBEDDED，首次通过 lxcover:// 请求时由 getCover() 现场解析并回填。
 */
const COVER_CACHE = new Map()
const COVER_CACHE_MAX_BYTES = 160 * 1024 * 1024
/** 单张内嵌封面进内存的上限：超过就不缓存（见 coverCacheSet 注释） */
const COVER_ENTRY_MAX_BYTES = 4 * 1024 * 1024
let coverCacheBytes = 0

function coverCacheSet(id, buf, mime) {
  if (!id || !buf || !buf.length) return
  // v3.3.20：单张封面也设上限。以前只有总量上限、且 `size > 1` 才淘汰 ——
  // 一张 8MB 的「封面」（其实是内嵌的大图/整轨扫描件）进来后自己就超限，
  // 但因为 size 已经等于 1，循环立即退出，它永远留在内存里。
  // 超限就干脆不缓存，getCover() 每次现场解析（慢一点，但不会吃内存）。
  if (buf.length > COVER_ENTRY_MAX_BYTES) return
  const prev = COVER_CACHE.get(id)
  if (prev) coverCacheBytes -= prev.buf.length
  const entry = { buf, mime: mime || 'image/jpeg', at: Date.now() }
  COVER_CACHE.delete(id)          // 重新插入以体现"最近使用"
  COVER_CACHE.set(id, entry)
  coverCacheBytes += buf.length
  // 超限就从头淘汰（Map 保持插入顺序，最旧的在前）；允许淘汰到空，
  // 否则「单条就超总量上限」时永远清不掉
  while (coverCacheBytes > COVER_CACHE_MAX_BYTES && COVER_CACHE.size > 0) {
    const [oldId, old] = COVER_CACHE.entries().next().value
    COVER_CACHE.delete(oldId)
    coverCacheBytes -= old.buf.length
  }
}

function coverCacheGet(id) {
  const e = COVER_CACHE.get(id)
  if (!e) return null
  COVER_CACHE.delete(id)
  COVER_CACHE.set(id, e)          // 命中即刷新 LRU 顺序
  return e
}

/** v3.3.23：封面缓存 key（专辑级共享；散曲退回单曲 key）。
 *  getCover 与后台预热 startCoverWarmup 必须用同一个函数，保证 key 一致。 */
function coverKeyOf(t) {
  return (t.album || t.albumArtist) ? `${t.albumArtist || ''}|${t.album || ''}` : `id:${t.id}`
}

/** 内嵌图片 → {buf, mime}；music-metadata 的 picture.format 是 image/jpeg 这类 MIME */
function pictureToBuf(picture) {
  if (!picture || !picture.data) return null
  const buf = Buffer.isBuffer(picture.data) ? picture.data : Buffer.from(picture.data)
  if (!buf.length) return null
  let mime = String(picture.format || 'image/jpeg')
  if (!/^image\//.test(mime)) mime = 'image/' + mime.replace('jpg', 'jpeg')
  return { buf, mime }
}

/**
 * 内嵌歌词（v2.0）：music-metadata 的 common.lyrics，可能是纯文本数组，也可能是
 * 「{ text }」或「{ syncText:[{text,timestamp}] }」对象数组（ID3 USLT / FLAC LYRICS）。
 * 统一还原成 LRC 文本；同步歌词优先（它自带时间轴）。
 */
function lyricsToLrc(common) {
  const raw = common && common.lyrics
  if (!raw || !raw.length) return null
  const cands = Array.isArray(raw) ? raw : [raw]
  const norm = (s) => String(s || '').replace(/\r\n/g, '\n').trim()
  // ① 带时间轴的
  for (const c of cands) {
    if (!c) continue
    const sync = c.syncText || c.syncedLyrics || c.sync
    if (Array.isArray(sync) && sync.length) {
      const lines = sync
        .map((s) => {
          const t = s.timestamp != null ? s.timestamp : s.time
          const text = s.text != null ? s.text : ''
          if (t == null) return text
          const ms = Number(t)
          if (!isFinite(ms)) return text
          const mm = String(Math.floor(ms / 60000)).padStart(2, '0')
          const ss = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')
          const cs = String(Math.floor((ms % 1000) / 10)).padStart(2, '0')
          return `[${mm}:${ss}.${cs}]${text}`
        })
        .filter((l) => l && l.trim())
      if (lines.length) return lines.join('\n')
    }
  }
  // ② 纯文本（可能本身就是 LRC）
  for (const c of cands) {
    const text = norm(typeof c === 'string' ? c : (c && (c.text || c.lyrics)))
    if (text) return text
  }
  return null
}

/** 懒加载 music-metadata（只有需要读内嵌歌词时才用） */
let MM_PROMISE = null
function getMM () {
  if (!MM_PROMISE) MM_PROMISE = import('music-metadata')
  return MM_PROMISE
}

/**
 * v2.8.4 / v3.3.4：运行时读内嵌歌词。
 *
 * 以前只有扫描时才解析标签，于是「用 Mp3tag 之类改完 FLAC 内嵌 LYRICS 后」
 * 播放器永远读不到新词——它只认外置 .lrc。这里给主进程一个按需读取的入口，
 * 配合 mtime 比较就能做到「改哪边都生效」。
 */
async function readEmbeddedLyric (filePath) {
  if (!filePath) return null
  try {
    const mm = await getMM()
    const parsed = await mm.parseFile(filePath, { duration: false, skipCovers: true })
    return lyricsToLrc(parsed.common || {})
  } catch (err) {
    return null
  }
}

/** 把内嵌歌词落到 data\lyrics\<id>.lrc，让下游（lyric:read / LRC 解析）完全不用改。
 *  只在「没有同名 .lrc」且「标签里确实有歌词」时才写，数量受真实数据限制。 */
async function writeEmbeddedLyric(text, lyricDir, id) {
  try {
    await fsp.mkdir(lyricDir, { recursive: true })
    const out = path.join(lyricDir, id + '.lrc')
    const old = await fsp.readFile(out, 'utf8').catch(() => null)
    if (old === text) return out
    // v2.8.55：先写 .tmp 再 rename —— 直接覆盖时进程中途被杀会留下半截 .lrc，
    // 下次启动读到的是截断歌词，比没有歌词更难排查。
    const tmp = out + '.tmp'
    await fsp.writeFile(tmp, text, 'utf8')
    await fsp.rename(tmp, out)
    return out
  } catch (err) {
    console.error('[lyric] 内嵌歌词写入失败:', err.message)
    return null
  }
}

/** 把曲目里的封面字段解析成可读的绝对路径。
 *  兼容三种形态：①相对 coverDir 的文件名（旧格式）②旧的绝对路径 ③旧绝对路径但文件已不在
 *  （程序文件夹搬过家）——此时按文件名到当前 coverDir 里找，找到就用新的。 */
function resolveCoverPath(cover, coverDir) {
  if (!cover) return null
  if (!path.isAbsolute(cover)) return path.join(coverDir, cover)
  if (fs.existsSync(cover)) return cover
  const inCurrent = path.join(coverDir, path.basename(cover))
  return fs.existsSync(inCurrent) ? inCurrent : cover
}

/**
 * 把「按字节数硬截断」的位置回退到完整的 UTF-8 序列边界。
 *
 * 8KB 截断正好切在汉字中间时，前 8KB 解码会带一个 U+FFFD，
 * decodeLrcBuffer 因此误判成 GBK，把 [ti:]/[ar:] 整段解成乱码
 * （乱码仍能被正则匹配到，于是错误标题/歌手被写进曲目）。
 */
function safeUtf8Cut(buf, n) {
  let i = n
  for (let back = 0; back < 4 && i > 0; back++) {
    const b = buf[i - 1]
    if ((b & 0xc0) !== 0x80) {
      // i-1 是序列首字节：算出它需要几字节，装不下就整段丢掉
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
      return (i - 1) + need <= n ? n : i - 1
    }
    i--
  }
  return n
}

/** 文件是否存在（异步，扫描热路径用） */
async function fileExists(p) {
  if (!p) return false
  try { await fsp.access(p); return true } catch (e) { return false }
}

/** 读 LRC 头部标签（ti/ar/al），只读前 8KB；失败返回 null */
async function readLrcMeta(lyricPath) {
  if (!lyricPath) return null
  try {
    // 第四轮 §4.2 #8：全库扫描热路径改异步 —— 同步 openSync/readSync/closeSync
    // 会在 mapLimit(...,4) 的 async worker 里直接阻塞事件循环（几千首时界面明显卡）
    const fh = await fsp.open(lyricPath, 'r')
    let n = 0
    const buf = Buffer.alloc(8192)
    try {
      const r = await fh.read(buf, 0, buf.length, 0)
      n = r.bytesRead
    } finally {
      try { await fh.close() } catch (e) { /* 已关 */ }
    }
    const head = decodeLrcBuffer(buf.subarray(0, safeUtf8Cut(buf, n)))
    const pick = (tag) => {
      const m = new RegExp('\\[' + tag + ':([^\\]]*)\\]', 'i').exec(head)
      return m && m[1] ? m[1].trim() : null
    }
    const meta = { ti: pick('ti'), ar: pick('ar'), al: pick('al') }
    return meta.ti || meta.ar ? meta : null
  } catch {
    return null
  }
}

/** LRC 编码可能是 UTF-8 也可能是 GBK，先按 UTF-8 解，出现替换字符再退 GBK */
function decodeLrcBuffer(buf) {
  const utf8 = buf.toString('utf8')
  if (!utf8.includes('\uFFFD')) return utf8
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return utf8
  }
}

/** 归一化用于模糊比对：去空白、去括号内容、小写 */
function normName(s) {
  if (!s) return ''
  return String(s)
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[\s\-_'’·.,，。]/g, '')
    .toLowerCase()
}

/**
 * 文件名清洗（v2.8.80）：
 *   · 去掉音轨号（`01.` `03 -` `[04]`）、去掉 `[320k]`/`(无损)`/`[HQ]` 这类格式噪音；
 *   · 把各种破折号（– — － ― −）统一成 '-'。
 * 真机曲库里「01. 晴天 - 周杰伦」「夜曲 - 周杰伦 [320K]」都不少见，
 * 不洗的话音轨号会跑到歌名里、格式标记会跑到歌手名里。
 */
const FORMAT_JUNK_RE = /[\[(（【]\s*(?:\d{2,3}\s*k|320k|128k|192k|flac|ape|wav|dsd|hq|sq|mp3|m4a|aac|无损|高音质|高清|母带|试听|完整版)\s*[\])）】]/gi

function cleanFileBase(name) {
  let s = String(name || '')
  s = s.replace(FORMAT_JUNK_RE, ' ')
  s = s.replace(/[–—－―−]/g, '-')
  s = s.replace(/\s+/g, ' ').trim()
  // 前导音轨号：`01.` `07、` `04:` / `03 - ` / `[04] `（后面必须还有内容才剥）
  s = s.replace(/^\s*\d{1,3}\s*[.、,，:：]\s*/, '')
  s = s.replace(/^\s*\d{1,3}\s*[-_]\s+(?=\S)/, '')
  s = s.replace(/^\s*[\[【(（]\d{1,3}[\]】)）]\s*/, '')
  return s.trim()
}

/**
 * 从文件名拆「A - B」。只认 ' - '（两侧带空格），无空格单连字符交给
 * resolveNameSegments 用 LRC 的 [ar:] 佐证后再决定，避免拆坏歌名。
 */
function splitFileNameSegments(nameBase) {
  const base = cleanFileBase(nameBase)
  const idx = base.lastIndexOf(' - ')
  if (idx > 0) {
    return [base.slice(0, idx).trim(), base.slice(idx + 3).trim()]
  }
  return [nameBase.trim(), null]
}

/**
 * 结合 LRC 头部，决定「歌名 / 歌手」，并处理「歌手 - 歌名」的反向命名。
 * 返回 { title, artist }（可能为 null，交给上层兜底）。
 */
function resolveNameSegments(nameBase, lrcMeta) {
  const base = cleanFileBase(nameBase)
  let [a, b] = splitFileNameSegments(base)
  // 无 ' - ' 时，用 LRC 的 [ar:] 佐证「歌手-歌名」这种紧凑写法
  if (!b) {
    const idx = base.lastIndexOf('-')
    if (idx > 0 && idx < base.length - 1) {
      const x = base.slice(0, idx).trim()
      const y = base.slice(idx + 1).trim()
      if (x && y && lrcMeta && lrcMeta.ar) {
        if (normName(x) === normName(lrcMeta.ar) && normName(x) !== normName(y)) {
          a = x
          b = y
        }
      }
    }
  }
  if (!b) return { title: a || null, artist: null }

  let title = a
  let artist = b
  const lrcTitle = (lrcMeta && lrcMeta.ti) || null
  const lrcArtist = (lrcMeta && lrcMeta.ar) || null
  const nA = normName(a)
  const nB = normName(b)
  const aIsArtist = lrcArtist && nA === normName(lrcArtist)
  const bIsArtist = lrcArtist && nB === normName(lrcArtist)
  const t = normName(lrcTitle)
  const aIsTitle = !!(t && nA.includes(t))
  const bIsTitle = !!(t && nB.includes(t))

  // 明确 A 是歌手 → 交换；明确 B 是歌名 → 交换
  if (aIsArtist && !bIsArtist) {
    title = b
    artist = a
  } else if (bIsTitle && !aIsTitle) {
    title = b
    artist = a
  }
  return { title: title || null, artist: artist || null }
}

/** 解析单个文件的全部信息 */
/**
 * 读取音频标签：common 字段 + 内嵌封面 + 内嵌歌词 + ReplayGain。
 *
 * 标签解析失败不算致命 —— 返回 mmError 让上层用文件名兜底建条目
 * （坏标签/损坏文件仍然要出现在曲库里，否则用户根本看不到「为什么少了这首歌」）。
 *
 * @param {string} filePath
 * @param {object} mm music-metadata 模块
 * @param {string} id 曲目 id（v3.3.22 起只用于日志/兜底，封面缓存 key 由 getCover 按专辑生成）
 * @returns {Promise<{meta:object|null, mmError:string|null, embeddedLyric:string|null, rg:object|null}>}
 */
async function readAudioMeta(filePath, mm, id) {
  let meta = null
  let mmError = null
  let embeddedLyric = null
  let rg = null
  try {
    const parsed = await mm.parseFile(filePath, { duration: true, skipCovers: false })
    const c = parsed.common || {}
    const fmt = parsed.format || {}
    meta = {
      title: (c.title || '').trim() || null,
      artist: (Array.isArray(c.artists) ? c.artists.join(' / ') : c.artist) || null,
      artists: Array.isArray(c.artists) ? c.artists : c.artist ? [c.artist] : [],
      album: (c.album || '').trim() || null,
      albumArtist: c.albumartist || null,
      year: c.year || null,
      trackNo: c.track && c.track.no ? c.track.no : null,
      discNo: c.disk && c.disk.no ? c.disk.no : null,
      genre: Array.isArray(c.genre) ? c.genre : [],
      duration: fmt.duration || 0,
      bitrate: fmt.bitrate || 0,
      sampleRate: fmt.sampleRate || 0,
      bitsPerSample: fmt.bitsPerSample || 0,
      codec: fmt.codec || null,
      lossless: !!fmt.lossless
    }
    // 内嵌封面（v2.0）：不落盘。v3.3.22 起扫描期也不进内存 LRU（全量入内存会填满
    // 160MB 上限且扫描峰值高），只标记 COVER_EMBEDDED，首次按需由 getCover() 解析回填。
    meta.cover = c.picture && c.picture.length ? COVER_EMBEDDED : null
    // 内嵌歌词：没有同名 .lrc 时才用（外置文件优先，方便随时改）
    embeddedLyric = lyricsToLrc(c)
    // ReplayGain 标签（v2.0）：有标签就不用再跑一遍整库响度分析
    const rgT = rgDb(c.replaygain_track_gain)
    if (rgT != null) {
      rg = {
        rgTrackDb: rgT,
        rgAlbumDb: rgDb(c.replaygain_album_gain),
        rgPeak: round3(c.replaygain_track_peak ? c.replaygain_track_peak.ratio : null)
      }
    }
  } catch (err) {
    mmError = err.message
  }
  return { meta, mmError, embeddedLyric, rg }
}

/**
 * 定标题与歌手。优先级：标签 → LRC 的 [ti:]/[ar:] → 文件名分段 → 「未知歌手」。
 * 歌名会去掉末尾的影视插曲括号（如「某某 (《某剧》主题曲)」）。
 *
 * @returns {{title:string, artist:string, nameArtist:string}}
 *          nameArtist 供上层在标签没有 artists 数组时兜底
 */
function resolveTitleArtist(meta, nameBase, lrcMeta) {
  const named = resolveNameSegments(nameBase, lrcMeta)
  let nameTitle = named.title
  let nameArtist = named.artist
  if (lrcMeta) {
    if (!(meta && meta.title) && lrcMeta.ti) {
      nameTitle = lrcMeta.ti.replace(/\s*[（(][^（()）]*[）)]\s*$/, '').trim() || nameTitle
    }
    if (!(meta && meta.artist) && lrcMeta.ar) nameArtist = lrcMeta.ar
  }
  return {
    title: (meta && meta.title) || nameTitle,
    artist: (meta && meta.artist) || nameArtist || '未知歌手',
    nameArtist
  }
}

/**
 * 解析单个音频文件 → 曲目记录。
 * 只做「读」：封面/歌词的定位、标签缺失时的兜底都在这里完成，写盘由 scan 负责。
 */
async function parseTrack(filePath, mm, coverDir, lyricDir, knownStat) {
  const id = fileId(filePath)
  // scan 已经在 worker 里 stat 过一次；传进来避免同一文件一次扫描内重复 IO
  const st = knownStat || await fsp.stat(filePath)
  const { meta, mmError, embeddedLyric, rg } = await readAudioMeta(filePath, mm, id)

  const nameBase = path.basename(filePath, path.extname(filePath))
  const cover = (meta && meta.cover) || (await findCover(filePath, meta))
  let lyric = findLyric(filePath)
  if (!lyric && embeddedLyric && lyricDir) {
    lyric = await writeEmbeddedLyric(embeddedLyric, lyricDir, id)
  }
  const lrcMeta = await readLrcMeta(lyric)

  const names = resolveTitleArtist(meta, nameBase, lrcMeta)
  const album = (meta && meta.album) || ''
  const pys = buildPinyinSearch([names.title, names.artist, album])
  const ext = extOf(filePath).slice(1)   // 去点，如 'flac'（codec 兜底与 isDsd 判定都用它）

  return {
    id,
    path: filePath,
    fileName: path.basename(filePath),
    size: st.size,
    mtime: st.mtimeMs,
    // 入库时间（v1.9）：「最近添加」视图按它倒序。首次解析记当前时间，
    // 之后无论重建缓存还是重新解析都由 scan() 沿用旧值（见 scan 内的 addedAt 处理）
    addedAt: Date.now(),
    title: names.title,
    artist: names.artist,
    artists: (meta && meta.artists) || (names.nameArtist ? [names.nameArtist] : []),
    album,
    albumArtist: (meta && meta.albumArtist) || '',
    year: (meta && meta.year) || null,
    trackNo: (meta && meta.trackNo) || null,
    discNo: (meta && meta.discNo) || null,
    genre: (meta && meta.genre) || [],
    duration: (meta && meta.duration) || 0,
    bitrate: (meta && meta.bitrate) || 0,
    sampleRate: (meta && meta.sampleRate) || 0,
    bitsPerSample: (meta && meta.bitsPerSample) || 0,
    codec: (meta && meta.codec) || ext.toUpperCase(),
    lossless: !!(meta && meta.lossless),
    cover,
    lyric,
    ext,
    // DSD（v2.0）：dsf/dff 在普通输出（Chromium）里根本解不了，必须走独占；界面据此标注
    isDsd: /^(dsf|dff)$/i.test(ext),
    // ReplayGain 标签（v2.0）：有值就优先用，省掉一次整库响度分析
    rgTrackDb: (rg && rg.rgTrackDb) ?? null,
    rgAlbumDb: (rg && rg.rgAlbumDb) ?? null,
    rgPeak: (rg && rg.rgPeak) ?? null,
    py: pys.py,
    pyf: pys.pyf,
    parseError: mmError
  }
}

/** 并发受限的 map */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    while (true) {
      const i = cursor++
      if (i >= items.length) return
      try {
        results[i] = await fn(items[i], i)
      } catch (err) {
        // v3.3.13：单个文件解析异常不能让整轮扫描的落盘被跳过
        console.error('[library] 解析任务异常:', err && err.message)
        results[i] = null
      }
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 语音点歌：把识别出来的句子对到曲库里（v2.8.80）。
 *
 * 为什么不用渲染层的 includes：ASR 出来的中文常带错字（「稻香」→「道想」），逐字比对必死。
 * 这里把查询也转成拼音，跟扫描时存好的 `py`/`pyf` 比 —— 同音不同字照样能中，
 * 这是「说歌名点歌」准不准的关键。打分从高到低：同名 > 前缀 > 包含 > 全拼相等 > 拼音包含 >
 * 首字母 > 歌手 > 歌手拼音 > 编辑距离 1。
 */

/** 去掉语气词与「来一首」这类前缀，留着会污染匹配 */
function normalizeSongQuery(q) {
  let s = String(q || '').toLowerCase().trim()
  s = s.replace(/^(我想听|我要听|给我放|帮忙放|来一首|来首|点歌|放一下|放首|播放)/, '')
  s = s.replace(/[吧啊呀哦呢嘛啦呗咯~～!！。，,、?？\s]/g, '')
  // 《稻香》→稻香、「晴天」→晴天：括号与引号一律去掉
  s = s.replace(/[《》「」『』（）()【】\[\]"'“”‘’]/g, '')
  s = s.replace(/(这首歌|那首歌|这首|那首|歌曲|的歌曲)$/, '')
  s = s.replace(/^的+/, '')
  return s
}

function pyOf(text) {
  try {
    const arr = pinyin(String(text || ''), { toneType: 'none', type: 'array' })
    return { py: arr.join('').toLowerCase(), pyf: arr.map((x) => (x ? x[0] : '')).join('').toLowerCase() }
  } catch {
    const s = String(text || '').toLowerCase()
    return { py: s, pyf: s }
  }
}

const normForSong = (s) => String(s || '').toLowerCase().replace(/[\s'"“”‘’《》（）()【】\[\]]/g, '')

/**
 * 给单首曲目打分，0 表示不匹配。
 * @returns {number}
 */
function songScore(track, q, qpy) {
  const title = normForSong(track.title || track.fileName)
  const artist = normForSong(track.artist)
  const pyParts = String(track.py || '').split(' ')
  const pyfParts = String(track.pyf || '').split(' ')
  const tpy = pyParts[0] || ''
  const tpyf = pyfParts[0] || ''
  const apy = pyParts[1] || ''
  const apyf = pyfParts[1] || ''

  if (!title) return 0
  if (title === q) return 100
  if (title.startsWith(q)) return 94 - Math.min(6, title.length - q.length)
  if (title.includes(q)) return 88 - Math.min(6, title.length - q.length)
  if (qpy.py && tpy && tpy === qpy.py) return 90
  if (qpy.py && tpy && qpy.py.length >= 2 && tpy.includes(qpy.py)) return 84
  // 英文/混排时扫描存下来的 py 是「按空格分段」的（如 "leona lewis"），
  // 查询去掉空格后要能对上整串；只在 ≥4 个字母时启用，免得两个字母乱串
  if (qpy.py.length >= 4) {
    const flat = String(track.py || '').replace(/\s+/g, '')
    if (flat.includes(qpy.py)) return 82
  }
  // 首字母只认「前缀」且至少 3 个字母：以前用 includes，搜「稻香(dx)」会把
  // 「断了的弦(dldx)」也算上，2 个字母的缩写误伤面太大。
  if (qpy.pyf.length >= 3 && tpyf && tpyf.startsWith(qpy.pyf)) return 76
  if (artist && artist === q) return 74
  if (artist && artist.includes(q)) return 70
  if (qpy.py && apy && qpy.py.length >= 2 && apy === qpy.py) return 68
  if (qpy.py && apy && qpy.py.length >= 2 && apy.includes(qpy.py)) return 66
  if (qpy.pyf.length >= 3 && apyf && apyf.startsWith(qpy.pyf)) return 72
  if (q.length >= 2 && levenshtein1(title, q)) return 60
  return 0
}

/** 只判「差一个字」，不做完整距离计算 */
function levenshtein1(a, b) {
  const la = a.length, lb = b.length
  if (Math.abs(la - lb) > 1) return false
  let i = 0, j = 0, diff = 0
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++diff > 1) return false
    if (la > lb) i++
    else if (lb > la) j++
    else { i++; j++ }
  }
  return diff + (la - i) + (lb - j) <= 1
}

/**
 * 在曲库里找最像「这首歌」的几条（按分数降序）。
 * @param {Array} tracks
 * @param {string} query 语音识别出来的原始句子
 * @param {number} limit
 * @returns {Array<{id:string,title:string,artist:string,score:number}>}
 */
function findSong(tracks, query, limit = 3) {
  const q = normalizeSongQuery(query)
  if (!q || !Array.isArray(tracks) || !tracks.length) return []
  const qpy = pyOf(q)
  const out = []
  for (const t of tracks) {
    const score = songScore(t, q, qpy)
    if (score > 0) out.push({ id: t.id, title: t.title, artist: t.artist, score })
  }
  out.sort((a, b) => b.score - a.score || String(a.title).length - String(b.title).length)
  return out.slice(0, limit)
}

class Library {
  constructor({ cacheFile, coverDir, lyricDir }) {
    this.cacheFile = cacheFile
    this.coverDir = coverDir
    // 内嵌歌词落盘目录（v2.0）：只给「标签里有歌词、但没有同名 .lrc」的曲目用
    this.lyricDir = lyricDir || path.join(path.dirname(cacheFile), 'lyrics')
    // 解析失败清单（v1.8）：独立于 library.json 存，因为「连元数据都读不出来」的文件
    // 根本进不了曲库，以前只在扫描返回值里留前 10 个文件名，重启即丢。
    this.failuresFile = path.join(path.dirname(cacheFile), 'parse-failures.json')
    this.failures = new Map()
    this.tracks = new Map()
    this.mm = null
    this.scanning = false
    // v3.3.13：getCover 的 in-flight 去重表，构造函数里就初始化，
    // 避免 run 同步抛错时 finally 的 delete 因 Map 未就绪而失效
    this._coverInFlight = new Map()
    // v3.3.23：封面后台预热的状态句柄
    this._coverWarmupAbort = true
    this._coverWarmupTimer = null
    // v2.8.55：延时 promise 的结算函数。停止预热时提前调用，
    // 否则 clearTimeout 之后 await 永不返回，run() 连同 ids 闭包一直挂着。
    this._coverWarmupResolve = null
  }

  /** 记一条失败（幂等）：同一文件重复失败只刷新时间与原因，保留首次出现时间 */
  recordFailure(filePath, error, stage = 'parse', size = 0) {
    const id = fileId(filePath)
    const prev = this.failures.get(id)
    this.failures.set(id, {
      id,
      path: filePath,
      fileName: path.basename(filePath),
      ext: extOf(filePath).slice(1),
      size: size || (prev && prev.size) || 0,
      stage,                                   // stat | parse（完全读不出） | metadata（能播但无标签）
      error: String(error || '未知错误').slice(0, 300),
      firstAt: (prev && prev.firstAt) || Date.now(),
      at: Date.now()
    })
    return this.failures.get(id)
  }

  clearFailure(filePathOrId) {
    const id = this.failures.has(filePathOrId) ? filePathOrId : fileId(String(filePathOrId || ''))
    return this.failures.delete(id)
  }

  clearAllFailures() {
    const n = this.failures.size
    this.failures.clear()
    // v3.3.18：让正在进行的 persistFailures 放弃 rename，别用旧清单盖掉「已清空」
    this._failuresGen = (this._failuresGen || 0) + 1
    return n
  }

  listFailures() {
    return Array.from(this.failures.values()).sort((a, b) => b.at - a.at)
  }

  async persistFailures() {
    let tmp = null
    const gen = this._failuresGen || 0
    try {
      await fsp.mkdir(path.dirname(this.failuresFile), { recursive: true })
      // v3.3.13：毫秒级 tmp 名会在同毫秒并发写时撞名（扫描结束 / 清空失败记录），
      // 第二次 rename 会 ENOENT 被吞导致写丢一次；加随机后缀保证唯一
      tmp = this.failuresFile + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex')
      await fsp.writeFile(tmp, JSON.stringify({ v: 1, failures: this.listFailures() }), 'utf8')
      // 扫描结束的落盘与「清空失败记录」并发时，旧那份不能覆盖新状态
      if ((this._failuresGen || 0) !== gen) {
        await fsp.unlink(tmp).catch(() => {})
        return
      }
      await fsp.rename(tmp, this.failuresFile)
    } catch (err) {
      console.error('[library] 失败清单写入失败:', err.message)
      // rename 失败时清掉残留 tmp，避免多次失败累积垃圾文件
      if (tmp) await fsp.unlink(tmp).catch(() => {})
    }
  }

  async init() {
    // music-metadata v11 是纯 ESM，CJS 里用动态 import
    this.mm = await import('music-metadata')
    try {
      const rawF = await fsp.readFile(this.failuresFile, 'utf8')
      const parsedF = JSON.parse(rawF)
      for (const f of parsedF.failures || []) {
        if (f && f.path) this.failures.set(f.id || fileId(f.path), f)
      }
    } catch {
      /* 首次运行没有失败清单 */
    }
    try {
      const raw = await fsp.readFile(this.cacheFile, 'utf8')
      const parsed = JSON.parse(raw)
      // 解析器版本变了就丢弃旧缓存，让所有曲目重新解析（标题/歌手规则更新）。
      // 注意别在这里 return —— 下面还有「旧封面缓存清理」，早退会把它一起跳过
      if (parsed.version !== PARSE_VERSION) {
        this.tracks.clear()
      } else {
        for (const t of parsed.tracks || []) {
          // 这里不再校验 path 是否存在：移动硬盘/网络盘离线时启动，会把整库过滤成空。
          // 真正的增删以 scan() 为准（它会先确认目录可达）。
          if (!t || !t.id) continue
          // 旧缓存里 cover 是绝对路径，程序文件夹搬过家会全失效；能按文件名在本机 covers 里找到的，就地归一化成相对名。
          // 注意：与音频同目录的封面图也是绝对路径，但它们不在 coverDir 里，必须原样保留。
          if (t.cover && path.isAbsolute(t.cover) && !fs.existsSync(t.cover)) {
            const inCurrent = path.join(this.coverDir, path.basename(t.cover))
            if (fs.existsSync(inCurrent)) t.cover = path.basename(inCurrent)
          }
          this.tracks.set(t.id, t)
        }
      }
    } catch {
      /* 首次运行无缓存 */
    }
    // v1.9：老缓存没有 addedAt。用文件 mtime 兜底——同一个文件夹拷进来的歌
    // mtime 通常就接近入库那一刻，比一律填 now() 更接近事实（否则全库都成"刚刚添加"）
    // v2.0：老缓存的 cover 是 covers 目录里的文件名，统一改成内嵌标记，改走 lxcover:// 协议；
    //       旧封面文件随后由 cleanupLegacyCovers() 清掉（它们只是缓存，能从音频里重新解出来）
    let migratedCovers = 0
    for (const t of this.tracks.values()) {
      if (!t.addedAt) t.addedAt = Math.round(t.mtime || Date.now())
      else t.addedAt = Math.round(t.addedAt)   // fs 的 mtimeMs 带小数，统一取整
      if (t.cover && !path.isAbsolute(t.cover) && t.cover !== COVER_EMBEDDED) {
        t.cover = COVER_EMBEDDED
        migratedCovers++
      }
    }
    // 无条件清扫一次：解析版本升级后可能已经是"全部 @embedded 但磁盘上还留着旧文件"
    // 的状态，靠 migratedCovers 判断会漏掉那一次（cleanupLegacyCovers 内部有守卫）
    this.cleanupLegacyCovers()
  }

  /** 清掉旧版在 data\covers 里留下的封面文件（只删 <32位hash>.<图片扩展名> 这种名字，
   *  绝不碰用户自己的图片）。内嵌封面现在走内存 + lxcover://，磁盘上不该再有这些垃圾。 */
  cleanupLegacyCovers() {
    // 只要还有曲目引用「coverDir 里的文件名」，就说明迁移没完成，一律不删
    for (const t of this.tracks.values()) {
      if (t.cover && !path.isAbsolute(t.cover) && t.cover !== COVER_EMBEDDED) return
    }
    let n = 0
    try {
      for (const f of fs.readdirSync(this.coverDir)) {
        if (!/^[0-9a-f]{32}\.(jpe?g|png|webp|bmp|gif)$/i.test(f)) continue
        try { fs.unlinkSync(path.join(this.coverDir, f)); n++ } catch {}
      }
    } catch { /* 目录不存在就算了 */ }
    if (n) console.warn('[cover] 已清理旧封面缓存 ' + n + ' 个')
  }

  /** 取内嵌封面（v2.0）：命中内存 LRU 直接返回，否则现场解析文件并回填缓存。
   *  v3.3.22：缓存 key 改为专辑级（同专辑几十首共用一份解析结果与内存）；
   *  in-flight 去重同样按专辑 key —— 封面墙首屏并发同专辑请求只解析一次。
   *  返回 {buf, mime} 或 null。 */
  async getCover(id) {
    const t = this.tracks.get(id)
    if (!t || t.cover !== COVER_EMBEDDED || !t.path) return null
    // 专辑 key：专辑名/专辑歌手任一存在就用组合（同一张专辑的曲目都带同样标签）；
    // 什么都没有的散曲退回单曲 key，行为与旧版一致
    const key = coverKeyOf(t)
    const hit = coverCacheGet(key)
    if (hit) return hit
    // v3.3.9：封面墙首屏会并发请求同一 id —— 加 in-flight 去重，
    // 以前每个请求都完整 parseFile 一遍（要读整个音频文件）
    // v3.3.13：_coverInFlight 必须在 run 之前就绪（构造函数里也已初始化），
    // 否则 parseFile 同步抛错时 finally 的 delete 被 undefined 守卫吞掉，
    // 已完成的 run 随后被 set 进 Map 且永不删除，封面再也显示不出来
    if (!this._coverInFlight) this._coverInFlight = new Map()
    if (this._coverInFlight.has(key)) return this._coverInFlight.get(key)
    let settled = false
    const run = (async () => {
      try {
        const parsed = await this.mm.parseFile(t.path, { duration: false, skipCovers: false })
        const pic = parsed.common && parsed.common.picture && parsed.common.picture[0]
        const pb = pictureToBuf(pic)
        if (!pb) return null
        coverCacheSet(key, pb.buf, pb.mime)
        return pb
      } catch (err) {
        return null
      } finally {
        settled = true
        this._coverInFlight.delete(key)
      }
    })()
    this._coverInFlight.set(key, run)
    // parseFile 同步抛错时 IIFE 会同步走完，finally 的 delete 跑在 set 之前（删空），
    // 这里补删一次，确保已 resolve(null) 的 run 不会被永久缓存
    if (settled) this._coverInFlight.delete(key)
    return run
  }

  /** v3.3.23：封面后台预热。扫描完成/启动加载后调用——把有内嵌封面的曲目按专辑 key
   *  去重，串行 + 节流地走 getCover()（自动命中已有缓存、复用 in-flight 去重），
   *  让首次打开封面墙/专辑视图基本全命中，不再每专辑现场解析。
   *  串行 + 每张间隔 DELAY 让出事件循环，不抢扫描/播放的 IO 与 CPU；
   *  LRU 上限兜底内存；退出链必须调 stopCoverWarmup() 中止循环。 */
  startCoverWarmup() {
    this.stopCoverWarmup()
    const seen = new Set()
    const ids = []
    for (const t of this.tracks.values()) {
      if (t.cover !== COVER_EMBEDDED || !t.path) continue
      const key = coverKeyOf(t)
      if (seen.has(key)) continue
      seen.add(key)
      ids.push(t.id)
    }
    if (!ids.length) return
    this._coverWarmupAbort = false
    const DELAY = 200
    const run = async () => {
      for (const id of ids) {
        if (this._coverWarmupAbort) return
        try { await this.getCover(id) } catch (err) { /* 预热失败不影响使用，真要显示时会再试 */ }
        if (this._coverWarmupAbort) return
        await new Promise((r) => {
          this._coverWarmupResolve = () => {
            this._coverWarmupTimer = null
            this._coverWarmupResolve = null
            r()
          }
          this._coverWarmupTimer = setTimeout(() => {
            const done = this._coverWarmupResolve
            if (done) done()
          }, DELAY)
        })
      }
    }
    run()
  }

  stopCoverWarmup() {
    this._coverWarmupAbort = true
    if (this._coverWarmupTimer) { clearTimeout(this._coverWarmupTimer); this._coverWarmupTimer = null }
    // v2.8.55：把挂在 DELAY 上的那一次 await 提前结算（否则协程泄漏）
    const done = this._coverWarmupResolve
    this._coverWarmupResolve = null
    if (done) done()
  }

  list() {
    return Array.from(this.tracks.values())
  }

  /** 语音点歌用：在整库里找最像的几条（拼音 + 错字容忍） */
  findSong(query, limit = 3) {
    return findSong(this.list(), query, limit)
  }

  get(id) {
    return this.tracks.get(id) || null
  }

  async persist() {
    let tmp = null
    try {
      await fsp.mkdir(path.dirname(this.cacheFile), { recursive: true })
      // v3.3.13：毫秒级 tmp 名会在同毫秒并发写时撞名，加随机后缀保证唯一
      tmp = this.cacheFile + '.tmp-' + process.pid + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex')
      // v2.8.7：写完先 fsync 再 rename。原子写（tmp+rename）只防「写一半」，
      // 不防「rename 生效了但内容还在页缓存里没落盘」的断电丢数据
      const fh = await fsp.open(tmp, 'w')
      try {
        await fh.writeFile(JSON.stringify({ version: PARSE_VERSION, tracks: this.list() }), 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      await fsp.rename(tmp, this.cacheFile)
    } catch (err) {
      console.error('[library] 缓存写入失败:', err.message)
      // rename 抛错时 tmp 会残留，多次失败累积垃圾；这里主动清掉
      if (tmp) await fsp.unlink(tmp).catch(() => {})
    }
  }

  /**
   * 扫描：dirs 为目录数组。onProgress({phase, done, total, track})
   * 增量：mtime+size 未变则复用缓存记录（但每次仍校验封面/歌词是否存在）
   */
  async scan(dirs, onProgress = () => {}) {
    if (this.scanning) return { skipped: true, added: 0, updated: 0, removed: 0, failed: 0, total: this.tracks.size }
    this.scanning = true
    const started = Date.now()
    // 本次扫描期间复用目录列表（见 listDirNames），扫描结束即失效
    dirNameCache = new Map()
    try {
      onProgress({ phase: 'collect', done: 0, total: 0 })
      const all = []
      const missingRoots = []      // 本次不可访问的根目录（拔盘 / 网络盘离线 / 权限变动）
      const scanDirs = (Array.isArray(dirs) ? dirs : []).filter(Boolean)
      // 没有任何有效目录时绝不能进清理阶段：seen 会是空集，清理会把整个曲库删掉并写回
      // （触发场景：用户把音乐文件夹列表清空后点扫描 / 设置读回空数组）
      if (!scanDirs.length) {
        return {
          skipped: true, reason: 'no-dirs',
          added: 0, updated: 0, removed: 0, failed: 0, total: this.tracks.size
        }
      }
      // v2.8.55：清理阶段只删「本次扫描范围内」的曲目。
      // 以前 seen 只含本次扫到的文件，子集扫描（例如将来给某个目录做「单独重扫」）
      // 会把其它根的曲目当成已删除，清空并写回 library.json —— 数据丢失。
      const scopeRoots = scanDirs
        .map((d) => { try { return path.resolve(d).toLowerCase() } catch { return '' } })
        .filter(Boolean)
      const inScope = (p) => {
        const s = String(p || '')
        if (!s) return false
        const low = s.toLowerCase()
        return scopeRoots.some((r) => low === r || low.startsWith(r.endsWith(path.sep) ? r : r + path.sep))
      }
      for (const dir of scanDirs) {
        let ok = false
        try {
          const st = await fsp.stat(dir)
          ok = st.isDirectory()
        } catch {
          ok = false
        }
        if (!ok) {
          missingRoots.push(dir)
          continue
        }
        // 子目录读不进去时 collectFiles 会回传路径，这里并入 missingRoots：
        // 只要有一个目录不可达，就整体跳过清理（宁可留脏数据，也不能误删曲目）
        // v3.3.20：同上，避免 `push(...大数组)` 的 RangeError
        const files = await collectFiles(dir, 0, missingRoots)
        for (const f of files) all.push(f)
      }
      // 大小写去重：一次建 Map，O(n)。旧写法对每个唯一路径都遍历整个数组（O(n²)），
      // 千首以上会明显拖慢收集阶段。
      const unique = Array.from(
        new Map(all.map((f) => [f.toLowerCase(), f])).values()
      )

      const seen = new Set()
      const failedFiles = []
      let done = 0
      let added = 0
      let updated = 0
      let dirty = false   // v2.8.7：零变更就不写盘（几千首的全量 JSON 不便宜）
      const total = unique.length

      const results = await mapLimit(unique, 4, async (filePath) => {
        const id = fileId(filePath)
        seen.add(id)
        let st
        try {
          st = await fsp.stat(filePath)
        } catch (err) {
          // 收集阶段还在、解析时读不到（被占用 / 权限 / 刚被删）
          // v2.8.7：文件确实已经没了（ENOENT）就从 seen 里拿掉，别挡住后面的清理阶段
          if (err.code === 'ENOENT') seen.delete(id)
          else this.recordFailure(filePath, '读取文件信息失败：' + err.message, 'stat')
          done++
          return
        }
        const cached = this.tracks.get(id)
        let track
        if (cached && cached.size === st.size && Math.abs(cached.mtime - st.mtimeMs) < 1) {
          // 复用元数据，但修正可能新增/删除的封面与歌词
          // 歌词：外置 .lrc 优先；没有就沿用缓存里的（可能是内嵌歌词生成的那份），
          // 但文件已不存在时要清掉，否则点开歌词会读到空
          const lyric = findLyric(filePath) || (cached.lyric && await fileExists(cached.lyric) ? cached.lyric : null)
          let cover = cached.cover
          // 内嵌封面是个标记，没有实体文件可 stat —— 别拿它去 existsSync，
          // 否则每次扫描都会把标记覆盖成 findCover() 的结果（内嵌封面就此丢失）
          if (cover && cover !== COVER_EMBEDDED) {
            const absCover = resolveCoverPath(cover, this.coverDir)
            if (!absCover || !(await fileExists(absCover))) cover = await findCover(filePath, cached)
          } else if (!cover) {
            // v2.8.7：首扫时目录里还没有封面文件（cover=null）的，事后往目录里
            // 放了 cover.jpg 也要能拾到 —— 以前整个分支被跳过，永远拿不到新封面
            cover = await findCover(filePath, cached)
          }
          if (lyric !== cached.lyric || cover !== cached.cover) dirty = true
          track = { ...cached, lyric, cover }
          if (!track.addedAt) track.addedAt = cached.mtime || Date.now()
        } else {
          try {
            track = await parseTrack(filePath, this.mm, this.coverDir, this.lyricDir, st)
            // 入库时间只认第一次：重新解析（改了标签、换了封面、PARSE_VERSION 升级）
            // 不等于"新添加"，否则整库都会跳到"最近添加"最前面
            track.addedAt = (cached && cached.addedAt) || track.addedAt
            if (cached) updated++
            else added++
          } catch (err) {
            console.error('[library] 解析失败:', filePath, err.message)
            // 保留旧缓存（若存在），只记名字让上层提示；直接丢弃会让用户
            // 完全不知道「为什么少了几首歌」
            failedFiles.push(path.basename(filePath))
            // v1.8：失败明细单独落盘，诊断面板要能看到完整路径与原因
            this.recordFailure(filePath, err.message, 'parse', st.size)
            done++
            onProgress({ phase: 'parse', done, total, track: null })
            return
          }
        }
        // 元数据能解析但标签读不出来（music-metadata 抛错但有文件名兜底）也算失败，
        // 区别是它仍能播放，所以 stage 记 metadata；解析正常则清掉历史失败记录
        if (track.parseError) this.recordFailure(filePath, track.parseError, 'metadata', st.size)
        // 连时长都读不出来，基本就是这个文件坏了 / 格式不受支持（能"解析成功"但 duration=0）
        else if (!(track.duration > 0)) {
          this.recordFailure(filePath, '无法读取音频时长（文件可能损坏或格式不受支持）', 'duration', st.size)
        } else this.failures.delete(id)
        this.tracks.set(id, track)
        done++
        onProgress({ phase: 'parse', done, total, track })
      })
      // v3.3.13：接住 mapLimit 的返回值。worker 已被隔离（异常项 results[i]=null），
      // 但异常可能发生在 seen.add(id) 之后、tracks.set / done++ 之前 —— 不补记会让
      // 文件既进不了库、也没有任何失败提示，进度还卡住。这里补一条失败记录并推进进度。
      for (let i = 0; i < results.length; i++) {
        if (results[i] !== null) continue
        const filePath = unique[i]
        this.recordFailure(filePath, '扫描任务异常（已隔离）', 'parse')
        done++
        onProgress({ phase: 'parse', done, total, track: null })
      }

      // 清理已不存在的文件
      // 有根目录本次不可访问时一律跳过：否则拔掉移动硬盘 / 网络盘离线后扫描一次，
      // 就会把这些目录下的曲目全部删除并写回 library.json（数据丢失）
      let removed = 0
      if (missingRoots.length) {
        console.warn('[library] 有目录不可访问，跳过清理:', missingRoots.join(' | '))
      } else {
        for (const id of Array.from(this.tracks.keys())) {
          if (!seen.has(id)) {
            const old = this.tracks.get(id)
            // 本次没扫到的根目录下的曲目一并不动（子集扫描不能连带清理别的根）
            if (!old || !inScope(old.path)) continue
            // 内嵌歌词是程序生成的文件，曲目被移除时一起清掉，别在 data\lyrics 里留孤儿
            if (old.lyric && this.lyricDir && path.dirname(old.lyric) === this.lyricDir) {
              try { fs.unlinkSync(old.lyric) } catch {}
            }
            this.tracks.delete(id)
            removed++
            dirty = true
          }
        }
        // 失败记录同样要清理：文件已被删掉的条目留着就是脏数据（目录不可达时一并跳过）
        for (const [id, f] of Array.from(this.failures)) {
          if (!seen.has(id) && inScope(f.path) && !(await fileExists(f.path))) this.failures.delete(id)
        }
      }

      // v2.8.7：零变更直接跳过写盘（原来每次扫描都全量重写 library.json）
      if (dirty || added || updated || removed) await this.persist()
      await this.persistFailures()
      return {
        added, updated, removed, total: this.tracks.size,
        // v3.3.78：监视扫描降到 1.2 秒一次之后，「扫了但什么都没变」会变得很常见。
        // 把「曲库内容是否真的变了」明说出来，渲染层才敢跳过整份 listTracks 刷新
        // （dirty 覆盖「只有封面/歌词字段变了、曲目数没变」的情况）。
        changed: !!(dirty || added || updated || removed),
        failed: failedFiles.length,
        failedFiles: failedFiles.slice(0, 10),
        // v1.8：失败清单完整条数（failedFiles 只给前 10 个名字，诊断面板另有完整数据）
        failures: this.failures.size,
        missingRoots,
        elapsed: Date.now() - started
      }
    } finally {
      this.scanning = false
      dirNameCache = null
    }
  }

  /**
   * v3.3.77（P2-3）：设置里移除音乐目录后，把不在任何现存根下的曲目清掉。
   * scan 的清理阶段只处理「本次扫过、但文件没了」的曲目（inScope），被移除的
   * 根目录整棵都不会再被扫到，曲目就永久留在库里 —— 能看见、点了却播不了。
   * 由 settings:patch 在目录变化时调用；roots 为空时直接返回（防清空整库）。
   */
  async pruneOutsideRoots(dirs) {
    const roots = (Array.isArray(dirs) ? dirs : [])
      .filter((d) => typeof d === 'string' && d.trim())
      .map((d) => {
        const r = path.resolve(d).toLowerCase()
        return r.endsWith(path.sep) ? r : r + path.sep
      })
    if (!roots.length) return 0
    let removed = 0
    for (const [id, t] of Array.from(this.tracks.entries())) {
      const lp = String(t.path || '').toLowerCase()
      if (roots.some((r) => lp.startsWith(r))) continue
      if (t.lyric && this.lyricDir && path.dirname(t.lyric) === this.lyricDir) {
        try { fs.unlinkSync(t.lyric) } catch {}
      }
      this.tracks.delete(id)
      this.failures.delete(id)
      removed++
    }
    if (removed > 0) await this.persist()
    return removed
  }
}

module.exports = {
  Library, fileId, AUDIO_EXT, MIME_BY_EXT, resolveCoverPath, COVER_EMBEDDED, readEmbeddedLyric,
  __test: { splitFileNameSegments, resolveNameSegments, normName, cleanFileBase, readLrcMeta, parseTrack, findSong, normalizeSongQuery, songScore }
}
