/** tui/register/lifecycle：页脚状态"持续轮询"接缝。 */
import { STATE_POLL_MS } from '../constants.js'
import { footerField } from '../footer.js'
import { getJson } from '../http.js'
import { wired } from '../state.js'
import type { TuiContext, TuiHostOptions, TuiServices } from '../types.js'

/** 注册一个"宿主 effect 生命周期内按固定间隔跑、不重入"的轮询；返回的清理函数由 c.effect 管理。 */
export function every(c: TuiServices, ms: number, fn: () => Promise<void>, label: string): void {
  c.effect(() => {
    let busy = false
    const run = () => {
      if (busy) return
      busy = true
      fn()
        .catch(() => {})
        .finally(() => {
          busy = false
        })
    }
    const t = setInterval(run, ms)
    if (t && typeof t.unref === 'function') t.unref()
    run()
    return () => clearInterval(t)
  }, label)
}

/** ② 页脚字段（tuiStatus.setField 是 dsh-TUI 较新的接缝：旧版只有 set()，这里不退化成整行状态） */
export function registerStatusSurface(host: TuiContext, opts: TuiHostOptions, tag: string): void {
  host.inject(['tuiStatus'], (c) => {
    const status = c.tuiStatus
    if (!status || typeof status.setField !== 'function') return
    wired.status = true
    let last = ''
    let clear: unknown
    let misses = 0
    every(
      c,
      STATE_POLL_MS,
      async () => {
        const st = await getJson(opts.port, '/host/state')
        // 偶发一次没取到（后端正忙 / 刚重启）不立刻改成「后端未运行」；连续两次才算
        misses = st ? 0 : misses + 1
        if (!st && misses < 2 && last) return
        const f = footerField(st, opts.holder, opts.port)
        const key = f.text + '|' + f.tone + '|' + f.detail
        if (key === last) return
        last = key
        // setField 每次都回一个只清「这一次写入」的 disposer：留最新那个，卸载时用它清
        clear = status.setField('blender', f.text, {
          slot: 'right-head',
          tone: f.tone,
          maxCells: 24,
          minColumns: 60,
          detail: f.detail,
        })
      },
      tag + 'footer field',
    )
    c.effect(
      () => () => {
        wired.status = false
        try {
          if (typeof clear === 'function') clear()
        } catch {
          /* 宿主随 activation 清理 */
        }
      },
      tag + 'footer field clear',
    )
  })
}
