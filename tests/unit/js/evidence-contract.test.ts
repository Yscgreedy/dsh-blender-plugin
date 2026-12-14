/**
 * 契约：/status?evidence=1&evidenceOnly=1 的 local_evidence 形状（验收口径 v2），
 * 以及 addon 视图必须取自与 status 同一个 client（E.addon），不能是空壳。
 *
 * 一次 /status 会真跑一遍本机证据扫描（端口 / 进程），所以同一份 client 上只扫一次：
 * 用例 1、2 断言的是**同一个响应体**的不同字段，第 3 条换了 client（无实例）另扫一次。
 */
import { describe, expect, it } from 'vitest'
import { createHealthRoutes } from '../../../runtime/http/routes/health.js'

interface Captured {
  code: number
  body: Record<string, unknown> | null
}

function routesWith(addonClient: unknown, sessions: unknown[] = []) {
  const captured: Captured = { code: 0, body: null }
  const json = (_res: unknown, code: number, body: unknown) => {
    captured.code = code
    captured.body = body as Record<string, unknown>
  }
  const E = {
    PORT: 39877,
    engine: {
      addon: addonClient,
      status: async () => ({}),
      metrics: () => ({}),
      doctor: async () => ({ ok: false, kind: 'no-addon' }),
    },
    addon: addonClient,
    sessionRegistry: { list: () => sessions },
    json,
    leaseView: () => ({}),
    reqCounts: new Map(),
    rttView: () => ({}),
    stats: { startedAt: Date.now() },
    engineProvenance: () => ({}),
  }
  return { routes: createHealthRoutes(E as never), captured }
}

const addonClient = {
  instances: [
    {
      instanceId: 'db7bf4af',
      ready: true,
      kind: 'user-gui',
      version: '2.0.0',
      protocol: 12,
      project: 'untitled',
      capabilities: [],
      connectedAt: Date.now(),
      lastSeen: Date.now(),
      epoch: 1,
    },
  ],
}

async function statusBody(addon: unknown): Promise<Record<string, unknown>> {
  const { routes, captured } = routesWith(addon, [])
  await routes.status(
    {} as never,
    {} as never,
    new URL('http://127.0.0.1:39877/status?evidence=1&evidenceOnly=1'),
    '',
  )
  return captured.body as Record<string, unknown>
}

/** 同一个 client 的响应体只取一次（每条 /status 都会真的扫一遍本机证据）。 */
let connectedBody: Promise<Record<string, unknown>> | null = null
function connectedStatus(): Promise<Record<string, unknown>> {
  if (!connectedBody) connectedBody = statusBody(addonClient)
  return connectedBody
}

describe('evidence contract', () => {
  it('returns sessions/local_processes/ports/ports_evidence with scanned_at', async () => {
    const body = await connectedStatus()
    const evidence = body.local_evidence as Record<string, unknown>
    expect(Array.isArray(evidence.sessions)).toBe(true)
    expect(evidence.sessions).toHaveLength(0)
    expect(Array.isArray(evidence.local_processes)).toBe(true)
    expect(Array.isArray(evidence.ports)).toBe(true)
    expect(evidence.ports).toHaveLength(3)
    for (const row of evidence.ports as Array<Record<string, unknown>>) {
      expect(Array.isArray(row.pids)).toBe(true)
      expect(Array.isArray(row.pids_raw)).toBe(true)
      expect(['fixture', 'live']).toContain(String(row.mode))
    }
    const portsEvidence = evidence.ports_evidence as Record<string, unknown>
    expect(['netstat', 'fixture', 'ps', 'lsof', 'ss', 'unavailable']).toContain(
      String(portsEvidence.source),
    )
    expect(String(portsEvidence.scanned_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(typeof evidence.degraded).toBe('boolean')
  })

  it('takes the addon view from the same client as status', async () => {
    const body = await connectedStatus()
    const addon = body.addon as Record<string, unknown>
    expect(addon.connected).toBe(true)
    expect(addon.ready_instances).toBe(1)
    expect(addon.instanceId).toBe('db7bf4af')
    expect((body.next_actions as string[])[0]).toContain(
      'blender_session action=attach instance_id=db7bf4af',
    )
  })

  it('says addon unknown/absent honestly when no instance exists', async () => {
    const body = await statusBody({ instances: [] })
    const addon = body.addon as Record<string, unknown>
    expect(addon.connected).toBe(false)
    expect(addon.ready_instances).toBe(0)
  })
})
