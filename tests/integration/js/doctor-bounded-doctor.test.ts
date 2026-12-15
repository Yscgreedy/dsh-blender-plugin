/**
 * 集成回归（验收）：addon 已连接 Gateway 但不回包（半开）时，/doctor 必须在预算内
 * 给出指向 addon 的结构化诊断（addon-unresponsive / addon timeout），而不是 host 先
 * abort 或统一报 backend_unreachable。
 *
 * 与 doctor-bounded.test.ts 同源，独立成文件的原因见那一页的文件头：两条半开用例各自
 * 需要一套「首调即计时」的冷 Gateway，不能共用同一个后端进程，拆成两个文件后由 vitest
 * 并行执行，仍逐条从各自请求发起处计时。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { startInProcessBackend } from '../../helpers/backend'
import { startFakeWsAddon } from '../../helpers/fake-ws-addon.mjs'
import { pkgPath } from '../../helpers/pkg'

// 3.1 预算：addon 单次 status 探测 ≤2500ms，端到端 /doctor ≤3000ms
// （config/availability.json 的 transport/addon 预算）。本机实测冷/热 /doctor 2523/2530ms；
// 这里先预热一次再计时，并断言一次调用只发一个探测请求（3.7：不做嵌套重试）。
const BUDGET_MS = 3_000
// 本用例只量 addon 半开探测与路由预算；本地进程/端口扫描走固定 fixture 回放，
// 避免 Windows 上 netstat/tasklist 的机器相关耗时混入 transport/addon 预算（扫描本身有独立单测）。
const DOCTOR_URL =
  '/doctor?probeFixture=' +
  encodeURIComponent(pkgPath('tests', 'fixtures', 'session', 'p6_decoy_ports.json'))
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  while (closers.length) {
    const close = closers.pop()!
    try {
      await close()
    } catch {
      /* best effort teardown */
    }
  }
})

/** 握手后对任何请求都不回写：模拟 addon 线程卡死/主线程忙到不响应。 */
function halfOpenBehavior() {
  return { action: 'hang' }
}

describe('half-open addon: bounded status/doctor with honest diagnosis', () => {
  it('answers /doctor in bounded time with a diagnosis that points at the addon, not a missing backend', async () => {
    const backend = await startInProcessBackend()
    closers.push(() => backend.stop())
    const addon = await startFakeWsAddon({
      gatewayPort: backend.port,
      behavior: halfOpenBehavior,
    })
    closers.push(() => addon.close())
    await addon.ready

    // 冷启动首调：改造前启动探测让 doctor 首调多付 ~3s，这里记录冷热差防回归。
    const tCold = Date.now()
    const cold = await backend.get(DOCTOR_URL)
    const coldMs = Date.now() - tCold
    console.log('[doctor-bounded] cold GET /doctor = ' + String(coldMs) + 'ms')
    expect(cold.status).toBe(200)

    // 预热：首调含启动队列/首次 diagnose，计时只量稳态。
    await backend.get(DOCTOR_URL)

    const probesBefore = (addon.requests as Array<{ type: string }>).filter(
      (r) => r.type === 'execute_code',
    ).length
    const t0 = Date.now()
    const doctor = await backend.get(DOCTOR_URL)
    const doctorMs = Date.now() - t0
    const probesAfter = (addon.requests as Array<{ type: string }>).filter(
      (r) => r.type === 'execute_code',
    ).length
    console.log('[doctor-bounded] GET /doctor = ' + String(doctorMs) + 'ms')

    expect(doctor.status).toBe(200)
    expect(doctorMs).toBeLessThan(BUDGET_MS)
    // 启动探测不再占串行队列头：改造前冷热差 ~3s，现在应接近 0。
    expect(coldMs - doctorMs).toBeLessThan(2_000)
    expect(doctor.json.ok).toBe(false)
    const addonDiagnosis = doctor.json.addon as Record<string, unknown>
    expect(addonDiagnosis.tcp).toBe(true)
    expect(addonDiagnosis.connected).toBe(true)
    expect(addonDiagnosis.stage).toBe('addon')
    expect(addonDiagnosis.kind).not.toBe('blender-unreachable')
    expect(addonDiagnosis.kind).toBe('addon-unresponsive')
    expect(String(addonDiagnosis.error)).toContain('addon timeout')
    expect(Number(addonDiagnosis.timeout_ms)).toBeGreaterThan(0)
    expect(Number(addonDiagnosis.timeout_ms)).toBeLessThanOrEqual(5000)
    expect(String(addonDiagnosis.fix)).toContain('Blender')
    expect(String(addonDiagnosis.fix)).toContain('DSH Blender Bridge')
    expect(String(doctor.json.error)).toContain('addon timeout')
    // 3.7：/doctor 复用 /status 的同源 readiness，一次有界探测后直接给 addon 归因，不 ping 重试。
    expect(probesAfter - probesBefore).toBe(1)
  }, 60_000)
})
