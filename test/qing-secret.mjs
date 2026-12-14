#!/usr/bin/env node
'use strict'
/**
 * 青听签名密钥来源回归（v3.3.83，修 A01）
 *
 * 事故：`src/main/online.js` 里曾有一行
 *   const QING_SECRET = 'qm-gw-…（32 位 hex）'
 * 而 `git ls-remote https://github.com/kkk654kkj/zhu.git` 不需要任何凭据就能通 ——
 * 等于把上游网关的签名密钥随源码、随 asar 一起发出去。谁 clone 下来都能拿它
 * 领票、刷别人的共用额度。密钥这样扩散过就只当已泄露。
 *
 * 现在的契约：
 *   ① 源码里不得再出现那把密钥（也不得有同形状的 hex 明文常量）
 *   ② 密钥只从 `LX_QING_SECRET` 环境变量或 `data/qing-secret.txt` 取
 *   ③ 两处都没有 → `secret()` 返回 ''、`headers()` 返回 null，调用方必须能短路
 *   ④ 没密钥时 `qingSelfTest()` 要直说「未配置密钥」，不许报成「线路不通」
 *      （报成线路问题会把人骗去查网络）
 *
 * 对着旧代码：①④ 直接红，②③ 因 `__qingTest` 不存在而红。
 *
 * 用法：node test/qing-secret.mjs        （退出码 0 = 全过）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src/main/online.js')

let pass = 0
let fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓ ' + name + (extra ? '  [' + extra + ']' : '')) }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : '')) }
}

/* ---------------- ① 静态：源码里不许再有明文密钥 ---------------- */
const src = fs.readFileSync(SRC, 'utf8')
ok('源码里没有那把已知的青听密钥（qm-gw-…）', !/qm-gw-[0-9a-f]{16,}/i.test(src))
ok('源码里没有 QING_SECRET 这个明文常量名', !/\bQING_SECRET\b/.test(src))
ok('没有其它「40+ 位 hex 赋给密钥类变量」的写法',
  !/(?:secret|secretKey|apiKey|apikey|signKey)\s*[:=]\s*['"][0-9a-fA-F]{40,}['"]/i.test(src))

/* ---------------- ② 子进程探针（模块级缓存，必须换进程测） ---------------- */
function probe (extraEnv, body) {
  const code = `
    const o = require(${JSON.stringify(SRC)})
    ;(async () => {
      const t = o.__qingTest
      if (!t) { console.log('NO_SEAM'); return }
      ${body}
    })().catch((e) => console.log('ERR ' + e.message))
  `
  const env = { ...process.env, ...extraEnv }
  delete env.LX_QING_SECRET
  for (const k of Object.keys(extraEnv)) env[k] = extraEnv[k]
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000
  })
  return String(r.stdout || '').trim()
}

const NO_KEY = JSON.stringify({
  secret: 't.secret()',
  h: "t.headers('POST', 'https://gw.example/v1/gateway/ticket', '{}', '', null)",
  self: 'await o.qingSelfTest()'
})
const noKeyOut = probe({}, `
  const s = t.secret()
  const h = t.headers('POST', 'https://gw.example/v1/gateway/ticket', '{}', '', null)
  const self = await o.qingSelfTest()
  console.log(JSON.stringify({ s, h, self: self && self.error }))
`)
if (noKeyOut === 'NO_SEAM') {
  ok('online.js 暴露 __qingTest 测试接缝（旧代码没有）', false, 'NO_SEAM')
} else {
  // 探针本身不许静默失败：require 抛错 / 语法错误时 stdout 是空串，
  // 以前这条会被下面的 `!!j` 兜住，看起来像「接缝存在」—— 必须显式判空。
  ok('online.js 暴露 __qingTest 测试接缝', noKeyOut !== '' && !/^ERR\b/.test(noKeyOut),
    noKeyOut === '' ? '(空输出：require 或语法失败)' : noKeyOut.slice(0, 120))
  let j = null
  try { j = JSON.parse(noKeyOut) } catch (err) { /* 保持 null */ }
  ok('探针有输出', !!j, noKeyOut.slice(0, 120))
  if (j) {
    ok('无密钥时 secret() 返回空串', j.s === '', JSON.stringify(j.s))
    ok('无密钥时 headers() 返回 null（调用方据此短路，不发请求）', j.h === null, JSON.stringify(j.h))
    ok('无密钥时 qingSelfTest 说的是「未配置密钥」而不是线路不通',
      typeof j.self === 'string' && /密钥/.test(j.self), String(j.self).slice(0, 80))
    ok('…且不再谎报「领不到票（线路不通）」', !/线路不通/.test(String(j.self)), String(j.self).slice(0, 80))
  }
}

const withKeyOut = probe({ LX_QING_SECRET: 'unit-test-secret-0123456789' }, `
  const s = t.secret()
  const h = t.headers('POST', 'https://gw.example/v1/music/resolve-url', '{"a":1}', '', null)
  console.log(JSON.stringify({ s, keys: h ? Object.keys(h).sort() : null, sign: h && h['X-Qing-Sign'], auth: h && h.Authorization }))
`)
{
  let j = null
  try { j = JSON.parse(withKeyOut) } catch (err) { /* 保持 null */ }
  ok('设了 LX_QING_SECRET 后 secret() 取到它', !!j && j.s === 'unit-test-secret-0123456789',
    j ? JSON.stringify(j.s) : withKeyOut.slice(0, 120))
  ok('headers() 六个签名头齐全',
    !!j && Array.isArray(j.keys) && j.keys.length === 6 &&
    j.keys.join(',') === ['X-Qing-App-Id', 'X-Qing-App-Version', 'X-Qing-Device-Id',
      'X-Qing-Nonce', 'X-Qing-Sign', 'X-Qing-Ts'].join(','),
    j ? JSON.stringify(j.keys) : '')
  ok('X-Qing-Sign 是 64 位 hex 的 HMAC-SHA256',
    !!j && typeof j.sign === 'string' && /^[0-9a-f]{64}$/.test(j.sign),
    j ? String(j.sign).slice(0, 16) + '…' : '')
  ok('无票据时不带 Authorization 头', !!j && j.auth === undefined, j ? JSON.stringify(j.auth) : '')
}

/* ---------------- ③ data/qing-secret.txt 兜底（临时目录里验） ---------------- */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-qing-secret-'))
  // 直接验 qingSecretPaths 的候选列表形状即可 —— 真实文件读取要求 userData 存在，
  // 单测不该往用户 userData 写任何东西。
  const out = probe({}, `
    const ps = t.paths()
    console.log(JSON.stringify({ n: ps.length, isArr: Array.isArray(ps), allTxt: ps.every((p) => /qing-secret\\.txt$/.test(p)) }))
  `)
  let j = null
  try { j = JSON.parse(out) } catch (err) { /* 保持 null */ }
  ok('候选密钥文件路径都是 qing-secret.txt（不写用户目录）',
    !!j && j.isArr === true && j.allTxt === true && j.n >= 1, out.slice(0, 160))
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (err) { /* 忽略 */ }
}

console.log(fail ? `\n${pass} 通过 / ${fail} 失败` : `\n全部通过（${pass} 项）`)
process.exit(fail ? 1 : 0)
