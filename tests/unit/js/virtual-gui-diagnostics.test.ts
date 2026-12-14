import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { isolateConsentDir } from '../../helpers/consent-dir'
import { buildDisplayCapabilities } from '../../../runtime/display/prerequisites.js'
import { DisplayProviderError } from '../../../runtime/display/errors.js'
import { SessionRegistry } from '../../../runtime/core/sessions/registry.js'
import { resolveVirtualGuiHandshakeTimeoutMs } from '../../../runtime/core/sessions/virtual-gui.js'
import { pinPoolQuotaLimitsForTest } from '../../../runtime/core/sessions/pool-quota.js'
import type { VirtualGuiLimits } from '../../../runtime/display/limits.js'
import type { DisplayProvider } from '../../../runtime/display/types.js'
import type { CallerIdentity } from '../../../runtime/core/sessions/types.js'

const WIN_CHECKS = { 'win-hidden-desktop-helper': true, blender: true }
const MAIN: CallerIdentity = { hostId: 'h', dshSessionId: 's', agentId: 'a', role: 'main' }

function readyCap() {
  return buildDisplayCapabilities({
    platform: 'win32',
    configured: 'on',
    checks: WIN_CHECKS,
    providerImplemented: true,
  })
}

function limits(): VirtualGuiLimits {
  return {
    limit: 4,
    configured: 4,
    low_resource: false,
    reason: 'configured',
    total_mem_bytes: 0,
    free_mem_bytes: 0,
  }
}

/** 只钉配额：诊断用例不该因为操作者机器上的实例池配置而变红。 */
function pinQuota(): void {
  pinPoolQuotaLimitsForTest({
    virtualGui: { limit: 4, source: 'test:pin' },
    headless: { limit: 0, source: 'test:pin' },
  })
}

function makeRegistry(provider: DisplayProvider | null, wait = async () => true) {
  return new SessionRegistry(() => [], {
    display: readyCap,
    selectProvider: () => provider,
    waitForInstance: wait,
    limits,
  })
}

async function start(reg: SessionRegistry, caller: CallerIdentity = MAIN) {
  const consent = reg.issueConsent(caller)
  if (!consent.ok) throw new Error('consent failed')
  return reg.start(caller, { consentToken: consent.consentToken })
}

/** 一个只会失败/只会等待的 provider：诊断字段就是给这些路径用的。 */
function providerOf(over: Partial<DisplayProvider>): DisplayProvider {
  return {
    kind: 'fake',
    capabilities: readyCap,
    async start() {
      throw new Error('provider.start not stubbed')
    },
    async stop() {},
    async health() {
      return { ok: true, detail: 'fake' }
    },
    ...over,
  }
}

let consentSandbox: ReturnType<typeof isolateConsentDir> | null = null
beforeAll(() => {
  consentSandbox = isolateConsentDir('dsh-consent-diagnostics-')
  pinQuota()
})
afterAll(() => {
  consentSandbox?.dispose()
  consentSandbox = null
  pinPoolQuotaLimitsForTest(null)
})
afterEach(() => pinQuota())

describe('Case 08 diagnostics: helper ACL failure', () => {
  it('keeps the provider code and adds helper facts plus an actionable ACL hint', async () => {
    const provider = providerOf({
      async start() {
        throw new DisplayProviderError(
          'config',
          'helper_spawn_failed',
          'cannot start the hidden-desktop helper: spawn EACCES',
          'run the helper manually with --self-test',
          {},
        )
      },
    })
    const reg = makeRegistry(provider)
    const result = await start(reg)
    expect(result.ok).toBe(false)
    if (result.ok) return
    // 既有语义不动：stage / code / fix 仍是 provider 给的那一套。
    expect(result.stage).toBe('config')
    expect(result.code).toBe('helper_spawn_failed')
    expect(result.fix).toBe('run the helper manually with --self-test')
    expect(result.evidence).toMatchObject({
      provider_code: 'helper_spawn_failed',
      errno: 'EACCES',
      // capability 侧的 provider 名（不是测试替身的 kind）—— 现场要靠它判断走的是哪条实现。
      provider: 'win-hidden-desktop',
      platform: 'win32',
    })
    // 新增：helper 解析到哪、在不在、能不能执行。
    const helper = result.evidence.helper as Record<string, unknown>
    expect(helper).toBeTypeOf('object')
    expect(helper).toHaveProperty('path')
    expect(helper).toHaveProperty('source')
    expect(helper).toHaveProperty('exists')
    expect(helper).toHaveProperty('executable')
    expect(Array.isArray(helper.checked)).toBe(true)
    expect(String(result.evidence.acl_hint)).toContain('icacls')
    expect(String(result.evidence.acl_hint)).toContain('EACCES')
  })

  it('does not invent an ACL hint for an unrelated provider failure', async () => {
    const provider = providerOf({
      async start() {
        throw new DisplayProviderError('spawn', 'helper_exited', 'helper exited (1)', 'retry', {
          exitCode: 1,
        })
      },
    })
    const reg = makeRegistry(provider)
    const result = await start(reg)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.evidence).toMatchObject({ provider_code: 'helper_exited', errno: null })
    expect(result.evidence.acl_hint).toBeNull()
    // provider 自己的 evidence 仍然在（诊断是叠加，不是替换）。
    expect(result.evidence.exitCode).toBe(1)
  })
})

describe('Case 08 diagnostics: the startup handshake never lands', () => {
  it('adds the handshake budget, the wait and the provider identity without changing stage/code', async () => {
    const provider = providerOf({
      async start() {
        return { id: 'display_1', display: 'dsh-vgui-diag', pid: 424242, provider: 'fake' }
      },
    })
    const reg = makeRegistry(provider, async () => false)
    const startedAt = Date.now()
    const result = await start(reg)
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.stage).toBe('handshake')
    expect(result.code).toBe('addon_handshake_timeout')
    const handshake = result.evidence.handshake as Record<string, unknown>
    expect(handshake).toMatchObject({
      budget_ms: resolveVirtualGuiHandshakeTimeoutMs(),
      provider: 'fake',
      display: 'dsh-vgui-diag',
      pid: 424242,
    })
    expect(Number(handshake.waited_ms)).toBeGreaterThanOrEqual(0)
    expect(Number(handshake.waited_ms)).toBeLessThanOrEqual(Number(handshake.budget_ms))
    expect(Number(handshake.remaining_ms)).toBeGreaterThanOrEqual(0)
    // 原有的实例字段（instanceId / display / pid / timeoutMs）一字不改。
    expect(result.evidence).toMatchObject({ display: 'dsh-vgui-diag', pid: 424242 })
    expect(String(result.root_cause)).toContain('did not connect')
  })
})
