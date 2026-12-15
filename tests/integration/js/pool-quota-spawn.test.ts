// 实例池配额与回收的真实进程集成测试（#31 PR2）。
//
// 这里 spawn 的是**真的 OS 进程**（node 假 worker），不是 Blender：
//   · 池的准入判定发生在 spawn 之前，所以"并发分配 / 超限拒绝 / 释放后可再分配"
//     完全可以用真进程证明，不需要 Blender；
//   · "退出零残留"必须是真结论：杀完之后用 orphan-check 再敲一次门，pid 还在就是孤儿；
//   · 真 Blender 的虚拟 GUI 通路在 tests/e2e/virtual_gui_session.mjs（需要 helper +
//     Blender + 桌面），不在这一层重复。因此没有 Blender 的机器上，本文件除最后那条
//     显式 skipIf 的环境自证外**全部照跑**——没有"没有 Blender 就静默通过"的路径。
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isolateConsentDir } from '../../helpers/consent-dir'
import { CFG } from '../../../runtime/config.js'
import { buildDisplayCapabilities } from '../../../runtime/display/prerequisites.js'
import { resolveHiddenDesktopHelper } from '../../../runtime/display/helper-path.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { awaitProcessGone, pidState } from '../../../runtime/core/sessions/orphan-check.js'
import { pinPoolQuotaLimitsForTest, poolQuota } from '../../../runtime/core/sessions/pool-quota.js'
import type { PoolQuotaLimits } from '../../../runtime/core/sessions/pool-quota.js'
import type { VirtualGuiLimits } from '../../../runtime/display/limits.js'
import type { DisplayInstance, DisplayProvider } from '../../../runtime/display/types.js'
import type {
  CallerIdentity,
  SessionCleanup,
  SessionResult,
} from '../../../runtime/core/sessions/types.js'

/**
 * registry.stop / disposeAll 的**声明**类型仍是窄的（registry.ts 现 598 行 / 预算 600，
 * 本切片不动它的形状），但运行期带回 cleanup / orphans：这里按运行期契约断言。
 * 宽类型回流登记在回传的跨流请求里。
 */
type StopReceipt = SessionResult<{ stopped: boolean; cleanup?: SessionCleanup }>
type DisposeReceipt = { stopped: string[]; failed: string[]; orphans: number[]; clean: boolean }

const MAIN: CallerIdentity = { hostId: 'h', dshSessionId: 's', agentId: 'a', role: 'main' }
const OTHER: CallerIdentity = { hostId: 'h', dshSessionId: 's2', agentId: 'a2', role: 'main' }
const SPAWN_TIMEOUT_MS = 10_000

interface FakeWorker {
  pid: number
  child: ChildProcess
  kill: () => void
  exited: Promise<number | null>
}

function spawnWorker(): Promise<FakeWorker> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 500)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('fake worker did not start in time'))
    }, SPAWN_TIMEOUT_MS)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('spawn', () => {
      clearTimeout(timer)
      resolve({
        pid: Number(child.pid),
        child,
        kill: () => {
          child.kill('SIGKILL')
        },
        exited: new Promise<number | null>((done) => {
          child.once('exit', (code) => done(code))
        }),
      })
    })
  })
}

/** 所有真的起过的进程：afterAll 兜底收干净，测试失败也不留垃圾。 */
const spawned: FakeWorker[] = []

async function killAll(workers: FakeWorker[]): Promise<void> {
  for (const worker of workers.splice(0)) {
    if (pidState(worker.pid) === 'alive') worker.kill()
    await worker.exited
  }
}

function quotaLimits(headless: number, virtualGui = 0): PoolQuotaLimits {
  return {
    virtualGui: { limit: virtualGui, source: 'test:pin' },
    headless: { limit: headless, source: 'test:pin' },
  }
}

function limits(max = 4): VirtualGuiLimits {
  return {
    limit: max,
    configured: max,
    low_resource: false,
    reason: 'configured',
    total_mem_bytes: 0,
    free_mem_bytes: 0,
  }
}

function readyCap() {
  return buildDisplayCapabilities({
    platform: 'win32',
    configured: 'on',
    checks: { 'win-hidden-desktop-helper': true, blender: true },
    providerImplemented: true,
  })
}

/** 一个真的起进程、真的杀进程的 provider：池的记账必须落在真实 pid 上。 */
function processProvider(): { provider: DisplayProvider; pids: number[] } {
  const pids: number[] = []
  const provider: DisplayProvider = {
    kind: 'process',
    capabilities: readyCap,
    async start(): Promise<DisplayInstance> {
      const worker = await spawnWorker()
      spawned.push(worker)
      pids.push(worker.pid)
      return {
        id: 'display_' + String(pids.length),
        display: 'dsh-vgui-integration',
        pid: worker.pid,
        provider: 'process',
      }
    },
    async stop(instance): Promise<void> {
      const worker = spawned.find((item) => item.pid === instance.pid)
      if (!worker) return
      if (pidState(worker.pid) === 'alive') worker.kill()
      await worker.exited
    },
    async health() {
      return { ok: true, detail: 'process' }
    },
  }
  return { provider, pids }
}

async function startWithConsent(reg: SessionRegistry, caller: CallerIdentity) {
  const consent = reg.issueConsent(caller)
  if (!consent.ok) throw new Error('consent failed')
  return reg.start(caller, { consentToken: consent.consentToken })
}

let consentSandbox: ReturnType<typeof isolateConsentDir> | null = null
beforeAll(() => {
  consentSandbox = isolateConsentDir('dsh-consent-pool-integration-')
})
afterAll(async () => {
  await killAll(spawned)
  consentSandbox?.dispose()
  consentSandbox = null
  pinPoolQuotaLimitsForTest(null)
})
afterEach(async () => {
  await killAll(spawned)
  pinPoolQuotaLimitsForTest(null)
})

describe('headless worker pool over real processes', () => {
  it('admits up to the pool limit, refuses the rest with headless_quota, and re-allocates after a release', async () => {
    const limitsView = quotaLimits(2)
    const admitted: FakeWorker[] = []
    const refused: string[] = []
    for (let index = 0; index < 4; index += 1) {
      const quota = poolQuota('headless', admitted.length, limitsView)
      if (!quota.ok) {
        refused.push(String(quota.reason))
        continue
      }
      const worker = await spawnWorker()
      spawned.push(worker)
      admitted.push(worker)
      // 每进一个，读数立刻反映真实占用（不是配置回显）。
      expect(poolQuota('headless', admitted.length, limitsView).used).toBe(admitted.length)
    }
    expect(admitted.map((worker) => worker.pid)).toHaveLength(2)
    expect(refused).toEqual(['headless_quota', 'headless_quota'])
    for (const worker of admitted) expect(pidState(worker.pid)).toBe('alive')

    // 释放一个名额：进程必须真的没了，配额随之归还。
    const released = admitted.pop()
    if (!released) throw new Error('no worker to release')
    released.kill()
    await released.exited
    const report = await awaitProcessGone(released.pid, { timeoutMs: 2_000 })
    expect(report).toMatchObject({ verdict: 'clean', alive: false, orphans: [] })
    expect(admitted.length).toBe(1)
    expect(poolQuota('headless', admitted.length, limitsView)).toMatchObject({
      ok: true,
      available: 1,
    })

    const replacement = await spawnWorker()
    spawned.push(replacement)
    expect(pidState(replacement.pid)).toBe('alive')
    expect(poolQuota('headless', admitted.length + 1, limitsView).ok).toBe(false)
  })

  it('leaves zero residue when the whole pool is torn down', async () => {
    const workers: FakeWorker[] = []
    for (let index = 0; index < 3; index += 1) {
      const worker = await spawnWorker()
      spawned.push(worker)
      workers.push(worker)
    }
    const pids = workers.map((worker) => worker.pid)
    await killAll(workers)
    for (const pid of pids) expect(pidState(pid)).toBe('gone')
    for (const pid of pids) {
      const report = await awaitProcessGone(pid, { timeoutMs: 2_000 })
      expect(report).toMatchObject({ verdict: 'clean', orphans: [] })
    }
    // 名单里的进程一个都不剩：零残留是数出来的，不是假定的。
    expect(pids.filter((pid) => pidState(pid) === 'alive')).toEqual([])
  })
})

describe('virtual-gui instance pool over real processes', () => {
  it('caps the pool at maxVirtualGuiInstances and returns the slot after a real teardown', async () => {
    pinPoolQuotaLimitsForTest(quotaLimits(0, 2))
    const { provider, pids } = processProvider()
    const reg = new SessionRegistry(() => [], {
      display: readyCap,
      selectProvider: () => provider,
      waitForInstance: async () => true,
      limits: () => limits(4),
    })
    expect((await startWithConsent(reg, MAIN)).ok).toBe(true)
    expect((await startWithConsent(reg, OTHER)).ok).toBe(true)
    expect(reg.virtualGuiCount()).toBe(2)
    expect(pids).toHaveLength(2)
    for (const pid of pids) expect(pidState(pid)).toBe('alive')

    // 第三个：池满，结构化拒绝，且没有再多起一个进程。
    const third: CallerIdentity = { hostId: 'h', dshSessionId: 's3', agentId: 'a3', role: 'main' }
    const refused = await startWithConsent(reg, third)
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.evidence).toMatchObject({
      reason: 'virtual_gui_quota',
      used: 2,
      limit: 2,
      available: 0,
    })
    expect(pids).toHaveLength(2)

    // 真停一个：cleanup 必须是 clean（进程真的没了），名额随之归还。
    const stopped = (await reg.stop(MAIN)) as StopReceipt
    expect(stopped.ok).toBe(true)
    if (!stopped.ok) return
    expect(stopped.cleanup).toMatchObject({ verdict: 'clean', orphans: [] })
    const freedPid = Number(stopped.cleanup?.pid)
    expect(pidState(freedPid)).toBe('gone')
    expect((await startWithConsent(reg, third)).ok).toBe(true)
    expect(reg.virtualGuiCount()).toBe(2)
  })

  it('reclaims the slot when an instance disappears without a stop', async () => {
    pinPoolQuotaLimitsForTest(quotaLimits(0, 1))
    const { provider, pids } = processProvider()
    const reg = new SessionRegistry(() => [], {
      display: readyCap,
      selectProvider: () => provider,
      waitForInstance: async () => true,
      limits: () => limits(4),
    })
    const first = await startWithConsent(reg, MAIN)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    // 现场形状：addon socket 掉了（instance_gone），会话随之回收、那个 Blender 也被收走。
    reg.handleInstanceGone(String(first.session.instanceId))
    expect(reg.virtualGuiCount()).toBe(0)
    // 回收是异步的：handleInstanceGone 只负责把会话摘掉，子进程由 OS 收尸。
    // 直接断言 pidState 在 Linux 上会与回收线程竞态（CI 实测 'alive'），所以用有界等待断言"最终干净"。
    expect((await awaitProcessGone(pids[0])).verdict).toBe('clean')
    expect((await startWithConsent(reg, OTHER)).ok).toBe(true)
    const all = (await reg.disposeAll()) as DisposeReceipt
    expect(all.clean).toBe(true)
    expect(all.orphans).toEqual([])
    expect((await awaitProcessGone(pids[1])).verdict).toBe('clean')
  })
})

describe('environment gate (a skipped row is degraded, never a pass)', () => {
  // 这一条只是环境自证：没有 Blender 的机器上它被显式 skip（既有的 it.skipIf 机制），
  // 报告里的 skipped 就是 degraded —— 上面的池用例不依赖它，照跑。
  it.skipIf(!CFG.blenderExe)(
    'reports where the real Blender and hidden-desktop helper resolve',
    () => {
      const helper = resolveHiddenDesktopHelper()
      expect(Array.isArray(helper.checked)).toBe(true)
      expect(helper.detail.length).toBeGreaterThan(0)
      expect(fs.existsSync(String(CFG.blenderExe))).toBe(true)
    },
  )
})
