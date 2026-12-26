import test from 'node:test'
import assert from 'node:assert/strict'
import { renderer, track } from './support/renderer.mjs'

const list = () => ['a', 'b', 'c', 'd'].map(track)

test('随机模式从选中的歌开始，每轮不重不漏，只有整轮结束才通知', () => {
  for (const random of [0, 0.4, 0.99]) {
    for (let start = 0; start < 4; start++) {
      const { player, run } = renderer()
      run('Math.random = () => ' + random)
      player.setMode('shuffle')
      player.setQueue(list(), start)
      let ends = 0
      player.on('queue-end', () => ends++)
      assert.equal(player.index, start)
      for (let round = 0; round < 4; round++) {
        const seen = new Set()
        for (let i = 0; i < 4; i++) {
          const before = player.index
          seen.add(before)
          player.next(true)
          assert.notEqual(player.index, before)
          assert.equal(ends, round + Number(i === 3))
        }
        assert.equal(seen.size, 4)
      }
    }
  }
})

test('随机模式下“下一首播放”紧随当前曲，手动切歌和失败跳曲不通知整队结束', () => {
  const { player, run } = renderer()
  run('Math.random = () => 0.2')
  player.setQueue(list(), 1)
  player.setMode('shuffle')
  let ends = 0
  player.on('queue-end', () => ends++)
  player.addToQueue(track('insert'), { next: true })
  player.next()
  assert.equal(player.current.id, 'insert')
  for (let i = 0; i < 10; i++) { player.next(); player.skipToNext() }
  assert.equal(ends, 0)
})

test('重复入队同一个对象，拖动后仍指向原来播放的那一行', () => {
  const { player } = renderer()
  const [a, b, c] = list()
  player.setQueue([a, b, a, c], 2)
  player.moveInQueue(3, 1)
  assert.equal(player.index, 3)
  player.moveInQueue(3, 1)
  assert.equal(player.index, 1)
  assert.equal(player.current, a)
})

test('恢复会话时按过滤前位置区分重复项，旧会话不会把进度套到邻曲', () => {
  for (const [queueIds, index, currentId, expected, pos] of [
    [['gone', 'a', 'b', 'a'], 3, 'a', 2, 45],
    [['gone', 'b', 'c'], 1, undefined, 0, 45],
    [['a', 'gone', 'c'], 1, undefined, 0, 0],
    [['a', 'c'], 8, 'c', 1, 45],
    [['a', 'c'], 0, 'gone', 0, 0]
  ]) {
    const { state, env, player, media } = renderer()
    state.byId = new Map(list().map(t => [t.id, t]))
    env.restoreSession({ queueIds, index, currentId, currentTime: 45 })
    media.emit('loadedmetadata')
    assert.equal(player.index, expected)
    assert.equal(media.currentTime, pos)
    assert.equal(media.paused, true)
  }
})

test('恢复进度只属于本次加载，手动跳转优先，同名下一条不继承旧进度', () => {
  for (const change of [true, false]) {
    const { state, env, player, media } = renderer()
    state.byId.set('a', track('a'))
    env.restoreSession({ queueIds: ['a', 'a'], index: 0, currentId: 'a', currentTime: 45 })
    if (change) player.next()
    else player.seek(12)
    media.emit('loadedmetadata')
    assert.equal(media.currentTime, change ? 0 : 12)
  }
})

test('主动播放遇空地址会跳过，暂停恢复队列不自动播放，连续三次失败停住', () => {
  const bad = id => ({ id, audio: '' })
  for (const autoplay of [true, false]) {
    const { player, tick } = renderer()
    player.setQueue([bad('gone'), track('good')], 0, autoplay)
    tick(500)
    assert.equal(player.index, Number(autoplay))
    assert.equal(player.isPlaying, autoplay)
  }
  const { player, tick } = renderer()
  player.setQueue([bad('a'), bad('b'), bad('c'), track('good')])
  for (let i = 0; i < 4; i++) tick(500)
  assert.equal(player.index, 2)
  assert.equal(player.isPlaying, false)
})

test('错误导致后端暂停仍会跳过，用户主动暂停和独占设备错误均不跳', () => {
  for (const action of ['backend', 'pause', 'exclusive']) {
    const { player, state, media, tick } = renderer()
    state.exclusive = action === 'exclusive'
    player.setQueue(list())
    media.paused = true
    media.emit('error', new Error('load'))
    media.emit('pause')
    if (action === 'pause') player.pause()
    tick(500)
    assert.equal(player.index, action === 'backend' ? 1 : 0)
  }
})

test('旧 play() 延迟失败不能打断新歌，当前播放失败只处理一次并关闭加载提示', async () => {
  const { player, state, media, tick } = renderer()
  const pending = Promise.withResolvers()
  const play = media.play
  media.play = () => pending.promise
  player.setQueue(list())
  media.play = play
  player.next()
  pending.reject(new Error('旧文件失败'))
  await Promise.resolve()
  tick(500)
  assert.equal(player.index, 1)
  assert.equal(state.consecutiveFails, 0)
  media.play = () => Promise.reject(new Error('当前文件失败'))
  player.next()
  await Promise.resolve()
  assert.equal(player.loading, false)
  media.emit('error', new Error('重复通知'))
  assert.equal(state.consecutiveFails, 1)
  tick(500)
  assert.equal(player.index, 3)
})

test('加载超时关闭提示，暂停时不会被定时器唤醒', () => {
  const { player, media, tick } = renderer()
  player.setQueue(list())
  player.pause()
  tick(20000)
  tick(500)
  assert.equal(player.loading, false)
  assert.equal(player.index, 0)
  assert.equal(media.paused, true)
})

test('淡出未完成时再次切换能撤销暂停，连按不会卡在静音', () => {
  const { player, media, tick } = renderer()
  player.setQueue(list())
  player.setFadeMs(300)
  player.toggle()
  player.toggle()
  tick(350)
  assert.equal(media.paused, false)
  assert.ok(media.volume > 0)
})

test('进度预览在播放更新时保持，忽略其他指针，丢失捕获后不提交', () => {
  const { player, media, UI, env, get } = renderer()
  const bar = get('progressBar')
  let shown
  UI.setProgress = sec => { shown = sec }
  env.bindProgressBar(bar)
  player.setQueue(list())
  media.duration = 100
  media.currentTime = 5
  const pointer = { button: 0, pointerId: 4, clientX: 65 }
  bar.emit('pointerdown', pointer)
  assert.equal(shown, 65)
  media.emit('timeupdate')
  assert.equal(shown, 65)
  bar.emit('pointerup', { ...pointer, pointerId: 7 })
  assert.equal(media.currentTime, 5)
  bar.emit('lostpointercapture', pointer)
  assert.equal(shown, 5)
  bar.emit('pointerup', pointer)
  assert.equal(media.currentTime, 5)
  bar.emit('pointerdown', pointer)
  bar.emit('pointerup', pointer)
  assert.equal(media.currentTime, 65)
})

test('进度拖动时换歌，松手不改变新歌进度', () => {
  const { player, media, env, get } = renderer()
  const bar = get('mvBar')
  env.bindProgressBar(bar)
  player.setQueue(list())
  media.duration = 100
  const pointer = { button: 0, pointerId: 1, clientX: 60 }
  bar.emit('pointerdown', pointer)
  player.next()
  media.duration = 200
  bar.emit('pointerup', pointer)
  assert.equal(media.currentTime, 0)
})

test('组合键、输入法及控件已处理的按键不触发单键快捷操作', () => {
  const { player, window, env } = renderer()
  env.bindGlobalKeys()
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'isComposing', 'defaultPrevented']) {
    window.emit('keydown', { code: 'KeyM', key: 'm', [modifier]: true })
    assert.equal(player.muted, false)
  }
  window.emit('keydown', { code: 'KeyM', key: 'm' })
  assert.equal(player.muted, true)
})

test('只有加入队列、还没有当前曲时，播放键优先播放队列', () => {
  const { state, player, env, get } = renderer()
  state.visible = list()
  player.addToQueue(track('queued'))
  env.bindTransportUi()
  get('btnPlay').emit('click')
  assert.equal(player.current.id, 'queued')
  assert.equal(player.tracks.length, 1)
})

test('扫描后保留重复曲目的实际位置，刷新曲名，不打断播放', async () => {
  for (const manual of [true, false]) {
    const { state, player, media, env, api } = renderer('desktop-lyric', 'queue-tools')
    const [a, b, c] = list()
    player.setQueue([a, b, c, b], 3)
    media.currentTime = 28
    state.settings.musicDirs = ['virtual']
    api.scan = async () => ({ removed: 1, total: 2 })
    api.listTracks = async () => [{ ...b, title: 'updated' }, c]
    if (manual) await env.doScan()
    else await env.onScanDone({ changed: true })
    assert.equal(player.tracks.length, 3)
    assert.equal(player.index, 2)
    assert.equal(player.current.title, 'updated')
    assert.equal(media.currentTime, 28)
    assert.equal(player.isPlaying, true)
  }
})

test('后台扫描没有移除歌曲时也会更新队列，目录不可用时保留未确认的曲目', async () => {
  const { player, env, api } = renderer('desktop-lyric', 'queue-tools')
  player.setQueue(list(), 1)
  api.listTracks = async () => list().map(t => ({ ...t, title: 'updated' }))
  await env.onScanDone({ changed: true })
  assert.equal(player.current.title, 'updated')
  api.listTracks = async () => []
  await env.onScanDone({ changed: true, missingRoots: ['offline'] })
  assert.equal(player.tracks.length, 4)
  assert.equal(player.isPlaying, true)
})

test('当前曲确实已不在库中时定位到后继并暂停，空队列同步重置界面和会话', async () => {
  const { state, player, env, api } = renderer('desktop-lyric', 'queue-tools')
  const [a, b, c, d] = list()
  let session
  api.setSession = async value => { session = value }
  player.setQueue([a, b, c, d], 1)
  api.listTracks = async () => [c, d]
  await env.onScanDone({ changed: true })
  assert.equal(player.current, c)
  assert.equal(player.isPlaying, false)
  api.listTracks = async () => []
  await env.onScanDone({ changed: true })
  assert.equal(player.tracks.length, 0)
  assert.equal(state.currentId, null)
  assert.equal(session.queueIds.length, 0)
  assert.equal(session.index, -1)
})

test('长音轨恢复过程中切歌、保存或停止，都不把未生效的断点改成零', () => {
  for (const action of ['next', 'stop']) {
    const { state, player, api, env } = renderer('resume')
    const a = { ...track('long'), duration: 1800 }
    state.byId.set(a.id, a)
    state.resumePos[a.id] = 420
    let session
    api.setSession = async value => { session = value }
    player.setQueue([a, track('short')])
    env.saveSession()
    assert.equal(session.currentTime, 420)
    player[action]()
    assert.equal(state.resumePos[a.id], 420)
  }
})

test('已收到时长但元数据尚未到达时，手动拖进度也优先于启动恢复', () => {
  const { state, env, player, media } = renderer()
  state.byId.set('a', track('a'))
  env.restoreSession({ queueIds: ['a'], currentId: 'a', index: 0, currentTime: 40 })
  media.duration = 150
  media.emit('durationchange')
  player.seek(21)
  media.emit('loadedmetadata')
  assert.equal(media.currentTime, 21)
})

test('暂停后重新点播放能重试失败曲目，旧跳曲定时器失效', () => {
  const { player, media, tick } = renderer()
  player.setQueue(list())
  media.emit('error', new Error('failed'))
  player.pause()
  player.play()
  media.emit('loadedmetadata')
  tick(500)
  assert.equal(player.index, 0)
  assert.equal(player.isPlaying, true)
  assert.equal(player.loading, false)
})

test('单曲随机每轮只通知一次，拖动和移除条目不会破坏正在播放的顺序', () => {
  const { player } = renderer()
  let ends = 0
  player.on('queue-end', () => ends++)
  player.setMode('shuffle')
  player.setQueue([track('only')])
  player.next(true)
  assert.equal(ends, 1)
  player.setQueue(list())
  player.next(true)
  const [a, b, c, d] = player._shufflePool.map(i => player.tracks[i])
  player.moveInQueue(2, 0)
  player.removeFromQueue(player.tracks.indexOf(a))
  assert.equal(player.current, b)
  player.next(true)
  assert.equal(player.current, c)
  player.next(true)
  assert.equal(player.current, d)
  assert.equal(ends, 1)
  player.next(true)
  assert.equal(ends, 2)
})

test('曲尾淡出时主动暂停，迟到的曲终不能切歌、循环或发送整队结束通知', () => {
  for (const mode of ['list', 'shuffle', 'single', 'order']) {
    const { player, media, tick } = renderer()
    let ends = 0
    player.on('queue-end', () => ends++)
    player.setQueue(list(), 3)
    player.setMode(mode)
    player.setFadeMs(350)
    player.pause()
    media.ended = true
    media.paused = true
    media.emit('ended')
    tick(400)
    assert.equal(player.index, 3)
    assert.equal(media.paused, true)
    assert.equal(ends, 0)
  }
})

test('真实 MpvAudio 适配器配合模拟 IPC，恢复不抢播，自然曲末可切歌且顺序模式正常收尾', async () => {
  const { run, state, env, api } = renderer('mpvaudio')
  let fire
  const seeks = []
  api.onMpvEvent = cb => { fire = cb; return () => {} }
  api.mpvSeek = async pos => { seeks.push(pos) }
  const { player, audio } = run(`
    audio = new MpvAudio()
    player = new Player(audio)
    bindPlayer()
    ;({ player, audio })
  `)
  let ends = 0
  player.on('queue-end', () => ends++)
  state.exclusive = true
  state.byId = new Map(list().map(t => [t.id, t]))
  env.restoreSession({ queueIds: ['a', 'b'], index: 0, currentTime: 60, mode: 'order' })
  fire({ type: 'duration', duration: 170 })
  fire({ type: 'loaded' })
  assert.deepEqual(seeks, [60])
  assert.equal(player.isPlaying, false)
  player.play()
  fire({ type: 'eof' })
  assert.equal(player.current.id, 'b')
  assert.equal(ends, 0)
  fire({ type: 'loaded' })
  fire({ type: 'eof' })
  await Promise.resolve()
  assert.equal(ends, 1)
  assert.equal(player.isPlaying, false)
  audio.dispose()
})
