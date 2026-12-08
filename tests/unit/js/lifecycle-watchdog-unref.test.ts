import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 一次性 DSH CLI（`dsh <profile> --help`、`dsh headless …`）跑完必须能自己退出。
 *
 * 现场：插件在 `registerLifecycle` 里挂 15 s watchdog 的 setInterval，没 unref 时宿主
 * 事件循环永远有活跃 handle —— 命令结果都打印完了，进程却不退，只能人工 Ctrl+C 或超时杀掉。
 * 这里钉住接线：registerLifecycle 必须把 `{ unrefTimer: true }` 传给 startGatewayWatchdog。
 */
const h = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  watchdog: vi.fn(() => () => {}),
  reloadOnce: vi.fn(async () => ({})),
  killChildHandle: vi.fn(() => true),
}))

vi.mock('../../../src/host/backend/watchdog.js', () => ({
  startGatewayBootstrap: h.bootstrap,
  startGatewayWatchdog: h.watchdog,
}))
vi.mock('../../../src/host/reload/index.js', () => ({ reloadOnce: h.reloadOnce }))
vi.mock('../../../src/host/backend/index.js', () => ({ killChildHandle: h.killChildHandle }))

import { registerLifecycle } from '../../../src/plugin-lifecycle.js'

type Effect = { disposer: () => void; label: string }

/** 最小 HostContext：只记录 ctx.effect(disposer, label)。 */
function fakeContext(effects: Effect[]): {
  effect: (fn: () => (() => void) | void, label?: string) => void
} {
  return {
    effect(fn: () => (() => void) | void, label?: string) {
      const disposer = fn()
      effects.push({
        disposer: typeof disposer === 'function' ? disposer : () => {},
        label: String(label || ''),
      })
    },
  }
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('registerLifecycle watchdog wiring', () => {
  it('asks the shared watchdog to unref its timer so one-shot CLIs can exit', () => {
    const effects: Effect[] = []
    registerLifecycle(fakeContext(effects) as never, 39877, false)
    expect(h.watchdog).toHaveBeenCalledTimes(1)
    expect(h.watchdog).toHaveBeenCalledWith(39877, { unrefTimer: true })
    // bootstrap 仍然照常装配（autoStart 透传，不因 unref 改动而丢掉）
    expect(h.bootstrap).toHaveBeenCalledWith(39877, expect.objectContaining({ autoStart: false }))
  })

  it('still disposes the watchdog and the child handle', () => {
    const effects: Effect[] = []
    registerLifecycle(fakeContext(effects) as never, 39877, true)
    expect(effects.map((e) => e.label)).toEqual([
      'dsh-blender-plugin: watchdog',
      'dsh-blender-plugin: backend',
    ])
    for (const effect of effects) effect.disposer()
    expect(h.killChildHandle).toHaveBeenCalledTimes(1)
  })
})
