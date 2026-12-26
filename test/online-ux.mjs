import test from 'node:test'
import assert from 'node:assert/strict'
import { renderer, track } from './support/renderer.mjs'

const song = id => ({ id, title: id, source: 'test', artist: 'A' })
function setup() {
  const r = renderer('online', 'daily')
  const { Online, Daily } = r.run('({ Online, Daily })')
  r.state.view = 'online'
  Online.render = () => {}
  Online.rememberTrack = async () => true
  Online.proxyBase = 'http://localhost.invalid'
  Online._ready = true
  r.api.onlinePlayable = async () => ({ ok: true })
  const input = r.get('opInput')
  return { ...r, Online, Daily, input }
}

test('并行进入在线页时都等初始化完成，失败后可以重试', async () => {
  const { Online } = setup()
  Online._ready = false
  const gate = Promise.withResolvers()
  let calls = 0
  Online._initOnce = () => { calls++; return gate.promise }
  const a = Online.init()
  const b = Online.init()
  gate.reject(new Error('offline'))
  const results = await Promise.allSettled([a, b])
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected'])
  assert.equal(calls, 1)
  Online._initOnce = async () => { calls++ }
  await Online.init()
  assert.equal(calls, 2)
  assert.equal(Online._ready, true)
})

test('链接解析迟到，无论成功与否都不能覆盖较新的搜索或自动播放', async () => {
  for (const link of [null, { song: song('old') }]) {
    const { api, Online, input, player } = setup()
    const gate = Promise.withResolvers()
    api.onlineResolveLink = () => gate.promise
    api.onlineSearch = async ({ keyword }) => ({ list: [song(keyword)] })
    input.value = '1234567890123456789'
    const pending = Online.search(true)
    input.value = 'new'
    await Online.search(true)
    gate.resolve(link)
    await pending
    assert.equal(Online.list[0].id, 'new')
    assert.equal(player.current, null)
    assert.equal(Online.loading, false)
  }
})

test('翻页换词从第一页查，不混入旧结果。请求失败保留上次页码和关键词', async () => {
  const { api, Online, input, get } = setup()
  let sent
  api.onlineSearch = async opts => { sent = opts; return { list: [song(opts.keyword)] } }
  Online.list = [song('old')]
  Online.page = 3
  Online.keyword = 'old'
  Online.hasMore = true
  input.value = 'new'
  await Online.search(false)
  assert.equal(sent.page, 1)
  assert.deepEqual(Array.from(Online.list, s => s.id), ['new'])
  Online.page = 2
  input.value = 'other'
  api.onlineSearch = async () => { throw new Error('offline') }
  await Online.search(true)
  assert.equal(Online.keyword, 'new')
  assert.equal(Online.page, 2)
  assert.match(get('opStatus').innerHTML, /上一次/)
  assert.equal(get('opMore').hidden, true)
})

test('搜索框按中文输入法确认或长按回车不会重复搜索，Ctrl+F 定位本页', () => {
  const { env, window, document, input, Online } = setup()
  env.bindGlobalKeys()
  window.emit('keydown', { ctrlKey: true, key: 'f', preventDefault() {} })
  assert.equal(document.activeElement, input)
  let calls = 0
  Online.search = () => { calls++ }
  Online.bind()
  for (const flag of [{ isComposing: true }, { repeat: true }, {}]) {
    input.emit('keydown', { key: 'Enter', preventDefault() {}, ...flag })
  }
  assert.equal(calls, 1)
})

test('每日推荐与搜索共用点播顺序，后点的歌即使解析较慢也获胜', async () => {
  for (const last of ['daily', 'search', 'all']) {
    const { Daily, Online, api, player } = setup()
    const gate = Promise.withResolvers()
    const started = Promise.withResolvers()
    const old = last === 'search' ? 'daily' : 'search'
    api.onlinePlayable = async s => {
      if (s.id !== old) return { ok: true }
      started.resolve()
      return gate.promise
    }
    Daily.list = [{ kind: 'online', song: song('daily') }]
    Online.list = [song('search')]
    const first = old === 'daily' ? Daily.playAt(0) : Online.playAt(0)
    await started.promise
    const second = last === 'daily' ? Daily.playAt(0) : last === 'all' ? Daily.playAll() : Online.playAt(0)
    gate.resolve({ ok: true })
    await Promise.all([first, second])
    assert.equal(player.current.online.id, last === 'search' ? 'search' : 'daily')
  }
})

test('每日推荐点播与播放全部并发时，以最后一次选择为准', async () => {
  const { Daily, Online, player } = setup()
  const gate = Promise.withResolvers()
  let count = 0
  Online.ensureBase = () => ++count === 1 ? gate.promise : Promise.resolve()
  Daily.list = ['one', 'two'].map(id => ({ kind: 'online', song: song(id) }))
  const first = Daily.playAll()
  await Promise.resolve()
  await Daily.playAt(1)
  gate.resolve()
  await first
  assert.equal(player.current.online.id, 'two')
})

test('等待期间改播本地歌曲、清空或暂停，都不能被在线结果抢回', async () => {
  for (const action of ['local', 'clear', 'pause']) {
    const { Online, api, player, state } = setup()
    const gate = Promise.withResolvers()
    player.setQueue([track('a')])
    api.onlinePlayable = () => gate.promise
    const pending = Online.play(song('old'))
    state.view = 'all'
    state.visible = [track('local')]
    if (action === 'local') player.setQueue(state.visible)
    if (action === 'clear') player.clearQueue()
    if (action === 'pause') player.pause()
    gate.resolve({ ok: true })
    await pending
    assert.equal(player.current?.id, action === 'local' ? 'local' : action === 'pause' ? 'a' : undefined)
    assert.equal(state.visible[0].id, 'local')
  }
})

test('等待代理时发起新搜索，不得用旧点播覆盖新状态栏或当前视图', async () => {
  const { Online, api, input, state, get, player } = setup()
  const gate = Promise.withResolvers()
  const started = Promise.withResolvers()
  Online.ensureBase = () => { started.resolve(); return gate.promise }
  const pending = Online.play(song('old'))
  await started.promise
  input.value = 'new'
  api.onlineSearch = async () => ({ list: [song('new')] })
  await Online.search(true)
  const status = get('opStatus').innerHTML
  gate.resolve()
  await pending
  assert.equal(get('opStatus').innerHTML, status)
  assert.equal(state.visible.length, 0)
  assert.equal(player.current.online.id, 'old')
})

test('换源只替换当前行，用户暂停或同一行重载后旧换源失效', async () => {
  for (const action of ['normal', 'pause', 'reload']) {
    const { Online, env, player } = setup()
    const cur = Online.toTrack(song('old'))
    cur.onlineMeta = { title: 'old' }
    player.setQueue([cur, track('b'), cur], 2)
    const gate = Promise.withResolvers()
    Online.recoverFromSources = () => gate.promise
    const pending = env.recoverOnlineTrack(cur)
    if (action === 'pause') player.pause()
    if (action === 'reload') player.setQueue(player.tracks, 2, true, true)
    gate.resolve(song('new'))
    await pending
    assert.equal(player.index, 2)
    assert.equal(player.tracks[0], cur)
    assert.equal(player.current.online.id, action === 'normal' ? 'new' : 'old')
    assert.equal(player.isPlaying, action !== 'pause')
  }
})

test('在线解析被本地操作取消后，不留下永久“正在解析”提示', async () => {
  const { api, Online, get, player } = setup()
  const gate = Promise.withResolvers()
  api.onlinePlayable = () => gate.promise
  const pending = Online.play(song('old'))
  player.setQueue([track('local')])
  gate.resolve({ ok: true })
  await pending
  assert.doesNotMatch(get('opStatus').innerHTML, /正在解析/)
})

test('链接等待期间手动点播仍优先，普通链接成功时能正常播放', async () => {
  for (const interrupt of [false, true]) {
    const { input, api, Online, player } = setup()
    const gate = Promise.withResolvers()
    api.onlineResolveLink = () => gate.promise
    input.value = '1234567890123456789'
    const pending = Online.search(true)
    if (interrupt) player.setQueue([track('local')])
    gate.resolve({ song: song('link') })
    await pending
    assert.equal(player.current.id, interrupt ? 'local' : 'on:test:link')
  }
})

test('换一批不会混入正在解析的老队列，也不覆盖本地视图', async () => {
  const { state, Daily, player } = setup()
  Daily.list = ['first', 'second'].map(id => ({ kind: 'online', song: song(id) }))
  const pending = Daily.playAt(0)
  Daily.token++
  Daily.list = [{ kind: 'online', song: song('other') }]
  state.view = 'all'
  state.visible = [track('local')]
  await pending
  assert.deepEqual(Array.from(player.tracks, t => t.online.id), ['first', 'second'])
  assert.equal(state.visible[0].id, 'local')
})

test('翻页失败可重试同一页，重叠结果只展示一条', async () => {
  const { input, Online, api, get } = setup()
  input.value = Online.keyword = 'word'
  Online.list = [song('1')]
  Online.page = 1
  Online.hasMore = true
  const pages = []
  api.onlineSearch = async ({ page }) => {
    pages.push(page)
    if (pages.length === 1) throw new Error('offline')
    return { list: [song('1'), song('2'), song('2')] }
  }
  await Online.search(false)
  assert.equal(get('opMore').hidden, false)
  await Online.search(false)
  assert.deepEqual(pages, [2, 2])
  assert.deepEqual(Array.from(Online.list, s => s.id), ['1', '2'])
})
