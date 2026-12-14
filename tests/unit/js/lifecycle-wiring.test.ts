import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 进程生命周期接线两块碎片合并（一个文件装载，用例名与断言逐条保留）：
 *   · lifecycle-ports-wiring.test.ts   → describe('http lifecycle port wiring')
 *   · lifecycle-watchdog-unref.test.ts → describe('registerLifecycle watchdog wiring')
 *
 * 两块的替身对象互不重叠（前者 ports/config，后者 watchdog/reload/backend），
 * 合并后仍是**文件级** vi.mock；config 用 importOriginal 展开，只覆盖用例关心的字段，
 * 免得 runtime/http/lifecycle 的其它 CFG 字段被替身吃掉。
 */
const h = vi.hoisted(() => ({
  holderResponsive: vi.fn(async () => false),
  killHolders: vi.fn(() => [4242]),
  bootstrap: vi.fn(),
  watchdog: vi.fn(() => () => {}),
  reloadOnce: vi.fn(async () => ({})),
  killChildHandle: vi.fn(() => true),
}))

vi.mock('../../../runtime/ports.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../runtime/ports.js')>()
  return { ...actual, holderResponsive: h.holderResponsive, killHolders: h.killHolders }
})
vi.mock('../../../runtime/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../runtime/config.js')>()
  return {
    ...actual,
    CFG: { ...actual.CFG, workDirWsl: 'D:/tmp/f4-wiring' },
    detectBlenderNow: () => ({ exe: null, from: 'test' }),
  }
})
vi.mock('../../../src/host/backend/watchdog.js', () => ({
  startGatewayBootstrap: h.bootstrap,
  startGatewayWatchdog: h.watchdog,
}))
vi.mock('../../../src/host/reload/index.js', () => ({ reloadOnce: h.reloadOnce }))
vi.mock('../../../src/host/backend/index.js', () => ({ killChildHandle: h.killChildHandle }))

import { startServer } from '../../../runtime/http/lifecycle.js'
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
  vi.restoreAllMocks()
})

describe('http lifecycle port wiring', () => {
  it('reclaims EADDRINUSE through the shared holder primitives', async () => {
    const handlers: Record<string, (...args: unknown[]) => unknown> = {}
    const server = {
      on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
        handlers[event] = handler
      }),
      listen: vi.fn(),
      close: vi.fn(),
    }
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    vi.spyOn(process, 'on').mockImplementation((() => process) as never)

    startServer({
      server: server as never,
      engine: { stop: vi.fn() },
      port: 19877,
      host: '127.0.0.1',
      routes: ['/health'],
    })
    expect(server.listen).toHaveBeenCalledTimes(1)

    await handlers.error({ code: 'EADDRINUSE' })

    expect(h.holderResponsive).toHaveBeenCalledWith(19877)
    expect(h.killHolders).toHaveBeenNthCalledWith(1, 19877, 'SIGTERM')
    expect(h.killHolders).toHaveBeenNthCalledWith(2, 19877, 'SIGKILL')
    expect(server.listen).toHaveBeenCalledTimes(2)
    expect(exit).not.toHaveBeenCalled()
  }, 10000)
})

/**
 * 一次性 DSH CLI（`dsh <profile> --help`、`dsh headless …`）跑完必须能自己退出。
 *
 * 现场：插件在 `registerLifecycle` 里挂 15 s watchdog 的 setInterval，没 unref 时宿主
 * 事件循环永远有活跃 handle —— 命令结果都打印完了，进程却不退，只能人工 Ctrl+C 或超时杀掉。
 * 这里钉住接线：registerLifecycle 必须把 `{ unrefTimer: true }` 传给 startGatewayWatchdog。
 */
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
