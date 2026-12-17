'use strict'
/**
 * v2.8.107（本地版）/ v3.3.86（联网版）：拖动期间主进程优先级闸门。
 *
 * 背景（真机 2560×1440@240Hz、125% 缩放、语音常开）：
 *   - 渲染层每 ~43ms 通过 voice:feed 送一块 683 样本 PCM；
 *   - 主进程同步 sherpa 解码 ~22ms/块，实测 3 秒里 2015ms 花在主进程
 *     （单核 67%，空闲对照仅 31ms/3s）；
 *   - 窗口拖动同样是 win:drag-move IPC → 主进程 → SetWindowPos(SWP_NOSIZE)。
 *   两条路径抢同一个主进程事件循环，语音解码把拖动 IPC 顶掉 → 掉帧。
 *
 * 修法（限流/节流已两次被否，这里不碰拖动下发节奏、不回 setBounds）：
 *   拖动窗口期间不解码，只把 PCM 暂存到有上限的队列；松手后每个宏任务
 *   补喂一块（setTimeout(step,0)），解码仍在，但不再和 SetWindowPos 抢帧。
 *   队列只留最近 maxBuffered 块，长时间拖动也不会无限占内存（老块丢弃）。
 *
 * 纯逻辑模块，不依赖 Electron，便于 test/drag-voice-gate.mjs 直接单测。
 */
class DragVoiceGate {
  constructor(maxBuffered = 24) {
    this.maxBuffered = maxBuffered
    this.dragging = false
    this.buf = []
    this.deferred = 0
    this.dropped = 0
    this.flushed = 0
  }

  /** 拖动开始：进入让位模式 */
  begin() { this.dragging = true }

  /** 拖动结束：退出让位模式（队列留给 flush） */
  end() { this.dragging = false }

  /** 是否应把当前块暂存（而不是立即解码） */
  shouldDefer() { return this.dragging }

  /**
   * 收一块音频。
   * @returns 非拖动状态原样返回 payload（调用方立即解码）；拖动状态返回 null（已暂存）
   */
  offer(payload) {
    if (!this.dragging || !payload) return payload || null
    this.deferred++
    if (this.buf.length >= this.maxBuffered) {
      this.buf.shift()   // 只留最近的一段，长拖动不无限增长
      this.dropped++
    }
    this.buf.push(payload)
    return null
  }

  /** 取出一块待补喂的音频；没有则返回 null */
  take() { return this.buf.length ? this.buf.shift() : null }

  get pending() { return this.buf.length }

  /** 异常/窗口销毁时清空，避免陈旧音频补喂 */
  reset() {
    this.dragging = false
    this.buf.length = 0
  }
}

module.exports = { DragVoiceGate }
