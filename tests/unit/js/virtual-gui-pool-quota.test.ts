import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isolateConsentDir } from '../../helpers/consent-dir'
import { buildDisplayCapabilities } from '../../../runtime/display/prerequisites.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { InstanceBook } from '../../../runtime/core/sessions/instance-book.js'
import {
  pinPoolQuotaLimitsForTest,
  poolQuota,
  readPoolQuotaLimits,
} from '../../../runtime/core/sessions/pool-quota.js'
import { awaitProcessGone, pidState } from '../../../runtime/core/sessions/orphan-check.js'
import type { VirtualGuiLimits } from '../../../runtime/display/limits.js'
import type { DisplayInstance, DisplayProvider } from '../../../runtime/display/types.js'
import type {
  CallerIdentity,
  SessionCleanup,
  SessionRecord,
  SessionResult,
} from '../../../runtime/core/sessions/types.js'

/**
 * registry.stop / disposeAll 的声明类型还是窄的（registry.ts 598 行 / 预算 600，本切片
 * 不动它的形状），运行期却带回 cleanup / orphans —— 这里按运行期契约断言。
 */
type StopReceipt = SessionResult<{ stopped: boolean; cleanup?: SessionCleanup }>
type DisposeReceipt = { stopped: string[]; failed: string[]; orphans: number[]; clean: boolean }

const WIN_CHECKS = { 'win-hidden-desktop-helper': true, blender: true }
const MAIN = { hostId: 'h', dshSessionId: 's', agentId: 'a', role: 'main' as const }
const OTHER = { hostId: 'h', dshSessionId: 's2', agentId: 'a2', role: 'main' as const }

function readyCap() {
  return buildDisplayCapabilities({
    platform: 'win32',
    configured: 'on',
    checks: WIN_CHECKS,
    providerImplemented: true,
  })
}

function limits(limit: number): VirtualGuiLimits {
  return {
    limit,
    configured: limit,
    low_resource: false,
    reason: 'configured',
    total_mem_bytes: 0,
    free_mem_bytes: 0,
  }
}

interface ProviderSpy {
  provider: DisplayProvider
  started: number
  stopped: number
  /** 挂住 provider.start，用来复现"两个 start 同时在飞"的并发窗口。 */
  hold?: () => Promise<void>
}

function fakeProvider(pid: number | null = 999_999): ProviderSpy {
  const spy: ProviderSpy = { started: 0, stopped: 0 } as ProviderSpy
  spy.provider = {
    kind: 'fake',
    capabilities: readyCap,
    async start(): Promise<DisplayInstance> {
      spy.started += 1
      if (spy.hold) await spy.hold()
      return {
        id: 'display_' + String(spy.started),
        display: 'dsh-vgui-quota',
        pid,
        provider: 'fake',
      }
    },
    async stop(): Promise<void> {
      spy.stopped += 1
    },
    async health() {
      return { ok: true, detail: 'fake' }
    },
  }
  return spy
}

function makeRegistry(opts: { provider?: DisplayProvider | null; max?: number } = {}) {
  return new SessionRegistry(() => [], {
    display: readyCap,
    selectProvider: () => (opts.provider === undefined ? null : opts.provider),
    waitForInstance: async () => true,
    limits: () => limits(opts.max ?? 4),
  })
}

async function startWithConsent(reg: SessionRegistry, caller: CallerIdentity = MAIN) {
  const consent = reg.issueConsent(caller)
  if (!consent.ok) throw new Error('consent failed')
  return reg.start(caller, { consentToken: consent.consentToken })
}

/** 只钉配额：单测不能读操作者机器上的 dsh-blender.config.json。 */
function pinQuota(virtualGui: number, headless = 0): void {
  pinPoolQuotaLimitsForTest({
    virtualGui: { limit: virtualGui, source: 'test:pin' },
    headless: { limit: headless, source: 'test:pin' },
  })
}

let consentSandbox: ReturnType<typeof isolateConsentDir> | null = null
beforeAll(() => {
  consentSandbox = isolateConsentDir('dsh-consent-quota-')
})
afterAll(() => {
  consentSandbox?.dispose()
  consentSandbox = null
})
afterEach(() => {
  pinPoolQuotaLimitsForTest(null)
})

describe('virtual-gui instance pool quota (#31 PR2)', () => {
  it('refuses the second instance at the pool cap with a structured reason and no spawn', async () => {
    pinQuota(1)
    const spy = fakeProvider()
    const reg = makeRegistry({ provider: spy.provider, max: 4 })
    const first = await startWithConsent(reg, MAIN)
    expect(first.ok).toBe(true)
    expect(spy.started).toBe(1)
    const second = await startWithConsent(reg, OTHER)
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.stage).toBe('session')
    expect(second.code).toBe('capacity')
    expect(second.fallback.kind).toBe('degraded')
    expect(second.evidence).toMatchObject({
      reason: 'virtual_gui_quota',
      pool: 'virtual-gui',
      used: 1,
      limit: 1,
      available: 0,
      config_key: 'features.maxVirtualGuiInstances',
    })
    // 拒绝发生在 spawn 之前：池满不会多起一个 Blender，也没有多出第二个会话。
    expect(spy.started).toBe(1)
    expect(reg.virtualGuiCount()).toBe(1)
  })

  it('hands the slot back on stop so the next start is admitted', async () => {
    pinQuota(1)
    const spy = fakeProvider()
    const reg = makeRegistry({ provider: spy.provider, max: 4 })
    const first = await startWithConsent(reg, MAIN)
    expect(first.ok).toBe(true)
    const stopped = (await reg.stop(MAIN)) as StopReceipt
    expect(stopped.ok).toBe(true)
    expect(spy.stopped).toBe(1)
    const second = await startWithConsent(reg, OTHER)
    expect(second.ok).toBe(true)
    expect(spy.started).toBe(2)
  })

  it('reclaims the slot when the instance dies on its own (abnormal exit)', async () => {
    pinQuota(1)
    const spy = fakeProvider()
    const reg = makeRegistry({ provider: spy.provider, max: 4 })
    const first = await startWithConsent(reg, MAIN)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    reg.handleInstanceGone(String(first.session.instanceId))
    expect(reg.virtualGuiCount()).toBe(0)
    // 回收走的是同一条 dispose 路径（provider.stop 只调一次），配额随之归还。
    expect(spy.stopped).toBe(1)
    const second = await startWithConsent(reg, OTHER)
    expect(second.ok).toBe(true)
    expect(spy.started).toBe(2)
  })

  it('counts the in-flight spawn as occupancy so two concurrent starts cannot both pass', async () => {
    pinQuota(1)
    const spy = fakeProvider()
    let release: () => void = () => {}
    spy.hold = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const reg = makeRegistry({ provider: spy.provider, max: 4 })
    const inFlight = startWithConsent(reg, MAIN)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = await startWithConsent(reg, OTHER)
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.evidence.reason).toBe('virtual_gui_quota')
    release()
    const first = await inFlight
    expect(first.ok).toBe(true)
    expect(spy.started).toBe(1)
  })

  it('keeps the machine-side admission reason when the display limit is the tighter one', async () => {
    // 配额 4 / 显示上限 1：先由 display 的 limit 说话，既有语义（reason=limit）不变。
    pinQuota(4)
    const spy = fakeProvider()
    const reg = makeRegistry({ provider: spy.provider, max: 1 })
    expect((await startWithConsent(reg, MAIN)).ok).toBe(true)
    const second = await startWithConsent(reg, OTHER)
    expect(second.ok).toBe(false)
    if (!second.ok) {
      expect(second.evidence.reason).toBe('limit')
      expect(second.evidence.limit_reason).toBe('configured')
    }
  })

  it('reports the pool quota readout from the instance book itself', () => {
    pinQuota(2)
    const sessions = new Map<string, SessionRecord>()
    const book = new InstanceBook({
      sessions,
      listInstances: () => [],
      dispose: () => {},
      limits: () => limits(2),
      waitForInstance: async () => true,
    })
    expect(book.quota()).toMatchObject({ ok: true, used: 0, limit: 2, available: 2 })
    expect(book.count()).toBe(0)
    expect(book.quota()).toEqual(poolQuota('virtual-gui', 0, readPoolQuotaLimits()))
  })
})

describe('teardown process cleanup receipt (#31 PR2)', () => {
  it('reports an uncheckable teardown as unknown, never as clean', async () => {
    pinQuota(2)
    const spy = fakeProvider(null)
    const reg = makeRegistry({ provider: spy.provider, max: 2 })
    const started = await startWithConsent(reg, MAIN)
    expect(started.ok).toBe(true)
    const stopped = (await reg.stop(MAIN)) as StopReceipt
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) return
    expect(stopped.cleanup).toBeDefined()
    expect(stopped.cleanup).toMatchObject({
      pid: null,
      verdict: 'unknown',
      alive: false,
      orphans: [],
    })
    expect(stopped.cleanup?.detail).toContain('no pid')
  })

  it('reports a confirmed exit as clean', async () => {
    pinQuota(2)
    const spy = fakeProvider(999_999)
    const reg = makeRegistry({ provider: spy.provider, max: 2 })
    const started = await startWithConsent(reg, MAIN)
    expect(started.ok).toBe(true)
    const stopped = (await reg.stop(MAIN)) as StopReceipt
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) return
    expect(stopped.cleanup).toMatchObject({ pid: 999_999, verdict: 'clean', orphans: [] })
  })

  it('reports a process that survives the stop as an orphan', async () => {
    pinQuota(2)
    const spy = fakeProvider(process.pid)
    const reg = makeRegistry({ provider: spy.provider, max: 2 })
    const started = await startWithConsent(reg, MAIN)
    expect(started.ok).toBe(true)
    const stopped = (await reg.stop(MAIN)) as StopReceipt
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) return
    expect(stopped.cleanup).toMatchObject({
      pid: process.pid,
      verdict: 'orphaned',
      alive: true,
      orphans: [process.pid],
    })
  })

  it('summarises every teardown at shutdown instead of dropping the verdict', async () => {
    pinQuota(2)
    const spy = fakeProvider(999_999)
    const reg = makeRegistry({ provider: spy.provider, max: 2 })
    expect((await startWithConsent(reg, MAIN)).ok).toBe(true)
    const all = (await reg.disposeAll()) as DisposeReceipt
    expect(all).toMatchObject({ checked: 1, orphans: [], clean: true })
    expect(all.stopped).toHaveLength(1)
  })

  it('detects a live pid and a dead one without guessing', async () => {
    expect(pidState(process.pid)).toBe('alive')
    expect(pidState(999_999)).toBe('gone')
    expect(pidState(null)).toBe('unknown')
    expect(pidState('nope')).toBe('unknown')
    const gone = await awaitProcessGone(999_999, { timeoutMs: 20 })
    expect(gone).toMatchObject({ verdict: 'clean', alive: false, orphans: [] })
    const unknown = await awaitProcessGone(null, { timeoutMs: 20 })
    expect(unknown).toMatchObject({ verdict: 'unknown', orphans: [] })
  })
})
