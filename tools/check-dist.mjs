// 换装后的完整性校验：node tools/check-dist.mjs "D:/猪专属播放器"
// 为什么要它：electron-packager 产物里没有 启动播放器.vbs / icon.ico / 使用说明.txt，
// 换装时忘了从旧目录搬回来，桌面快捷方式就会报「无法找到脚本文件」。
import fs from 'node:fs'
import path from 'node:path'

const dir = process.argv[2]
if (!dir) {
  console.error('用法: node tools/check-dist.mjs <成品目录>')
  process.exit(2)
}

// v3.3.68：联网版自 v3.3.67 起只保留「猪专属播放器联网版.exe」；
// 本地版仍是「猪专属播放器.exe」。两者取其一即可，不能写死旧名让联网版换装假失败。
const exeNames = ['猪专属播放器.exe', '猪专属播放器联网版.exe']
const must = ['resources/app.asar', 'engine/mpv.exe', '启动播放器.vbs', 'icon.ico']
const soft = ['data/settings.json', '使用说明.txt']

// v2.8.65：bad 原先在 hasExe 之后声明，缺 exe 时 TDZ 直接崩，体检反而没结论
let bad = 0
const hasExe = exeNames.some((n) => {
  try { return fs.statSync(path.join(dir, n)).size > 0 } catch { return false }
})
console.log((hasExe ? '✓ ' : '✗ ') + '主程序 exe（' + exeNames.join(' / ') + '）')
if (!hasExe) bad++

const MAX_ASAR_JSON = 64 * 1024 * 1024   // 损坏的 asar 头可能给出巨量长度，必须封顶再 Buffer.alloc

for (const f of must) {
  let ok = false
  try { ok = fs.statSync(path.join(dir, f)).size > 0 } catch { ok = false }
  console.log((ok ? '✓ ' : '✗ ') + f)
  if (!ok) bad++
}
for (const f of soft) {
  const ok = fs.existsSync(path.join(dir, f))
  console.log((ok ? '· ' : '· ') + f + (ok ? '' : '（可选，缺失）'))
}

// v2.8.102：换装时拦住「带着关机设置出厂」的副本。
// 事故：11-18 13:42、12-12 11:48 两次自己关机，都是 data/settings.json 里被
// test/smoke.mjs 钉成 powerAfterQueue=shutdown，用户正常听歌、队列播完就关机。
// 这里把它当成硬伤：关机/休眠是会替用户动手的动作，出厂前必须为 off。
// 'quit'（播完关播放器）不算 —— 它不会动系统。
const settingsPath = path.join(dir, 'data/settings.json')
const RISKY = ['shutdown', 'hibernate']
try {
  if (!fs.existsSync(settingsPath)) throw Object.assign(new Error('missing'), { code: 'MISSING' })
  // PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM，JSON.parse 直接抛
  const raw = fs.readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')
  const st = JSON.parse(raw)
  const pv = (st.settings && st.settings.powerAfterQueue) || 'off'
  const ok = !RISKY.includes(pv)
  console.log((ok ? '✓ ' : '✗ ') + '播放结束后 powerAfterQueue = ' + pv +
    (ok ? '' : '（危险：队列播完会自动关机/休眠，先改成 off 再出厂）'))
  if (!ok) bad++
} catch (e) {
  if (e.code === 'MISSING') console.log('· 播放结束后（无 data/settings.json，首次启动会用默认 off）')
  else {
    // 配置坏了同样是硬伤 —— 旧代码在这里静默返回 undefined，等于放行
    console.log('✗ 播放结束后：data/settings.json 读不出来（' + e.message + '）')
    bad++
  }
}
// v2.8.65/v2.8.101：语音版必须把模型与原生 addon 放在 app.asar.unpacked
// v2.8.101 换成单模型流式 transducer（KWS 与离线 Paraformer 已删）
const voiceBase = path.join(dir, 'resources/app.asar.unpacked/src/assets/voice')
const voiceStream = path.join(voiceBase, 'asr-stream/encoder.int8.onnx')
if (fs.existsSync(voiceStream)) {
  console.log('✓ 离线流式语音模型（app.asar.unpacked/asr-stream）')
  for (const f of ['decoder.onnx', 'joiner.int8.onnx', 'tokens.txt', 'bpe.model']) {
    const ok = fs.existsSync(path.join(voiceBase, 'asr-stream', f))
    console.log((ok ? '  ✓ ' : '  ✗ ') + 'asr-stream/' + f)
    if (!ok) bad++
  }
} else {
  console.log('· 离线语音模型（未随此版本分发）')
}

// 从 app.asar 里读真实版本号，避免「换装换了个旧包」这种低级事故
let fd = null
try {
  fd = fs.openSync(path.join(dir, 'resources/app.asar'), 'r')
  const head = Buffer.alloc(16)
  fs.readSync(fd, head, 0, 16, 0)
  const jsonLen = head.readUInt32LE(12)
  if (!(jsonLen > 0) || jsonLen > MAX_ASAR_JSON) {
    throw new Error('asar 头部 JSON 长度异常: ' + jsonLen)
  }
  const buf = Buffer.alloc(jsonLen)
  fs.readSync(fd, buf, 0, jsonLen, 16)
  const hdr = JSON.parse(buf.toString('utf8'))
  const base = 8 + head.readUInt32LE(4)
  // 抽查关键文件确实在包里（残缺包 / 换错包能提前发现）
  const hasAsarFile = (parts) => {
    let cur = hdr.files
    for (let i = 0; i < parts.length; i++) {
      if (!cur || !cur[parts[i]]) return false
      cur = i === parts.length - 1 ? true : cur[parts[i]].files
    }
    return true
  }
  if (!hasAsarFile(['src', 'main', 'main.js'])) throw new Error('asar 内缺 src/main/main.js')
  const e = hdr.files['package.json']
  if (!e || !(e.size > 0) || e.size > MAX_ASAR_JSON) throw new Error('asar 内 package.json 条目异常')
  const body = Buffer.alloc(e.size)
  fs.readSync(fd, body, 0, e.size, base + Number(e.offset))
  const ver = JSON.parse(body.toString('utf8')).version
  console.log('版本: ' + ver)
  // 换装换错旧包要真报错：以前只打印版本号，install-one.sh 的体检照样放行
  const expect = process.argv[3] || ''
  if (expect && ver !== expect) {
    console.error('版本不符：期望 ' + expect + '，实际 ' + ver)
    bad++
  }
} catch (err) {
  console.log('版本: 读取失败 ' + err.message)
  bad++
} finally {
  if (fd != null) { try { fs.closeSync(fd) } catch {} }
}

process.exit(bad ? 1 : 0)
