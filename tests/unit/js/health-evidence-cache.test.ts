/**
 * Issue #102：/status 与 /doctor 的本地证据加载器。
 *
 * 实机 netstat/tasklist 是百毫秒级子进程（异步化后仍不该每个请求各扫一遍）：
 *   · 并发请求必须合并成一次 in-flight 扫描（single-flight）；
 *   · 2000 ms TTL 内复用同一份现场；
 *   · probeFixture 的诱饵回放永远绕过缓存，保证回放新鲜。
 */
import { describe, expect, it } from 'vitest'
import {
  EVIDENCE_CACHE_TTL_MS,
  createEvidenceLoader,
  createHealthRoutes,
} from '../../../runtime/http/routes/health.js'
import type { CollectOptions, LocalEvidence } from '../../../runtime/core/local-evidence.js'

function evidenceOf(tag: string): LocalEvidence {
  return {
    ok: true,
    degraded: false,
    error: null,
    sessions: [],
    local_processes: [],
    ports: [],
    ports_evidence: {},
    false_positives: [],
    fixture: null,
    scanned_at: tag,
    platform: 'test',
    source: 'test',
    note: '',
  } as unknown as LocalEvidence
}

describe('evidence loader (Issue #102)', () => {
  it('merges concurrent loads into one in-flight scan', async () => {
    let scans = 0
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const loader = createEvidenceLoader({
      collect: async () => {
        scans += 1
        await gate
        return evidenceOf('scan-' + String(scans))
      },
    })
    const pending = [
      loader.load({ gatewayPort: 39877 }),
      loader.load({ gatewayPort: 39877 }),
      loader.load({ gatewayPort: 39877 }),
    ]
    expect(scans).toBe(1)
    release()
    const rows = await Promise.all(pending)
    expect(scans).toBe(1)
    expect(rows[1]).toBe(rows[0])
    expect(rows[2]).toBe(rows[0])
  })

  it('reuses the scan inside the 2000ms TTL and rescans after it', async () => {
    let clock = 1_000
    let scans = 0
    const loader = createEvidenceLoader({
      collect: async () => {
        scans += 1
        return evidenceOf('scan-' + String(scans))
      },
      now: () => clock,
    })
    const first = await loader.load({ gatewayPort: 39877 })
    clock += EVIDENCE_CACHE_TTL_MS - 1
    const reused = await loader.load({ gatewayPort: 39877 })
    expect(scans).toBe(1)
    expect(reused).toBe(first)
    clock += 1
    const rescanned = await loader.load({ gatewayPort: 39877 })
    expect(scans).toBe(2)
    expect(rescanned).not.toBe(first)
    expect(rescanned.scanned_at).toBe('scan-2')
  })

  it('keys the cache by gateway/worker port so another port scans again', async () => {
    let scans = 0
    const loader = createEvidenceLoader({
      collect: async () => {
        scans += 1
        return evidenceOf('scan-' + String(scans))
      },
    })
    await loader.load({ gatewayPort: 39877, workerPort: 9879 })
    await loader.load({ gatewayPort: 39877, workerPort: 9879 })
    expect(scans).toBe(1)
    await loader.load({ gatewayPort: 39878, workerPort: 9879 })
    await loader.load({ gatewayPort: 39877, workerPort: 9880 })
    expect(scans).toBe(3)
  })

  it('never caches probeFixture replays', async () => {
    let scans = 0
    const loader = createEvidenceLoader({
      collect: async (opts: CollectOptions) => {
        scans += 1
        return evidenceOf(String(opts.probeFixture) + '#' + String(scans))
      },
    })
    const first = await loader.load({ gatewayPort: 39877, probeFixture: 'decoy.json' })
    const second = await loader.load({ gatewayPort: 39877, probeFixture: 'decoy.json' })
    expect(scans).toBe(2)
    expect(second).not.toBe(first)
    expect(second.scanned_at).toBe('decoy.json#2')
  })

  it('shares one scan across concurrent /status requests and bypasses it for probeFixture', async () => {
    let scans = 0
    const bodies: Array<Record<string, unknown>> = []
    const json = (_res: unknown, _code: number, body: unknown): void => {
      bodies.push(body as Record<string, unknown>)
    }
    const E = {
      PORT: 39877,
      engine: {
        addon: { instances: [] },
        status: async () => ({}),
        metrics: () => ({}),
        doctor: async () => ({ ok: false, kind: 'no-addon' }),
      },
      addon: { instances: [] },
      sessionRegistry: { list: () => [] },
      json,
      leaseView: () => ({}),
      reqCounts: new Map(),
      rttView: () => ({}),
      stats: { startedAt: Date.now() },
      engineProvenance: () => ({}),
    }
    const routes = createHealthRoutes(E as never, {
      collect: async () => {
        scans += 1
        return evidenceOf('scan-' + String(scans))
      },
    })
    const live = new URL('http://127.0.0.1:39877/status?evidence=1&evidenceOnly=1')
    await Promise.all([
      routes.status({} as never, {} as never, live, ''),
      routes.status({} as never, {} as never, live, ''),
    ])
    expect(scans).toBe(1)
    expect(bodies).toHaveLength(2)
    const first = bodies[0].local_evidence as Record<string, unknown>
    const second = bodies[1].local_evidence as Record<string, unknown>
    expect(first.scanned_at).toBe('scan-1')
    expect(second.scanned_at).toBe('scan-1')

    const fixture = new URL(
      'http://127.0.0.1:39877/status?evidenceOnly=1&probeFixture=C%3A%2Ftmp%2Fdecoy.json',
    )
    await routes.status({} as never, {} as never, fixture, '')
    expect(scans).toBe(2)
    const replayed = bodies[2].local_evidence as Record<string, unknown>
    expect(replayed.scanned_at).toBe('scan-2')
  })
})
