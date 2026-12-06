import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { freePort, startBackend, type Backend } from '../../helpers/backend'

/**
 * 面板可读面（2026-12-05 现场）：「连接 / 通道」读 `/health`，「运行诊断」读 `/status` + `/doctor`。
 * 这三条原先走不带 CORS 头的 `json()`，而 DSH 渲染页对 Gateway 是跨源 —— 同一轮里 `/host/state`
 * 读得到、`/health` 被浏览器拦掉，面板上就是一行 `health：Failed to fetch`。
 *
 * 规则与 `/host/*` 相同（契约 §1.1）：只回显回环来源与 `dsh-app://app`，其它来源不回显；
 * 不带 Origin 的终端 / 宿主调用（看护每 15 s 打一次 `/health`）拿到的响应与以前逐字相同。
 */

let backend: Backend

beforeAll(async () => {
  // addon 钉到没人听的端口：无关的本地 Blender addon 不会把 /status、/doctor 拖成 30 s 等待。
  backend = await startBackend({ addonPort: await freePort() })
})
afterAll(async () => {
  await backend.stop()
})

const PANEL_ORIGIN = 'dsh-app://app'
const LOOPBACK_ORIGIN = 'http://127.0.0.1:3080'
const PANEL_ROUTES = ['/health', '/status', '/doctor']

describe('health routes are readable by the session panel (CORS)', () => {
  it('echo the panel origin on /health, /status and /doctor', async () => {
    for (const origin of [PANEL_ORIGIN, LOOPBACK_ORIGIN]) {
      for (const route of PANEL_ROUTES) {
        const res = await fetch(backend.base + route, { headers: { origin } })
        expect(res.status, route).toBe(200)
        expect(res.headers.get('access-control-allow-origin'), route).toBe(origin)
        expect(String(res.headers.get('vary')), route).toContain('Origin')
      }
    }
  })

  it('keep the body of the three routes unchanged', async () => {
    const health = await backend.get('/health', { origin: PANEL_ORIGIN })
    expect(health.json.ok).toBe(true)
    expect(health.json.backend.pid).toBe(backend.child.pid)

    const status = await backend.get('/status', { origin: PANEL_ORIGIN })
    expect(typeof status.json.ok).toBe('boolean')
    expect(status.json.pluginVersion).toBeTruthy()

    const doctor = await backend.get('/doctor', { origin: PANEL_ORIGIN })
    expect(doctor.status).toBe(200)
    expect(doctor.json.config).toBeTruthy()
  })

  it('do not echo any other origin', async () => {
    for (const route of PANEL_ROUTES) {
      const evil = await fetch(backend.base + route, {
        headers: { origin: 'http://evil.example' },
      })
      expect(evil.status, route).toBe(200)
      expect(evil.headers.get('access-control-allow-origin'), route).toBeNull()
    }
  })

  it('answer a request without an Origin exactly as before (no CORS headers at all)', async () => {
    for (const route of PANEL_ROUTES) {
      const terminal = await fetch(backend.base + route)
      expect(terminal.status, route).toBe(200)
      expect(terminal.headers.get('access-control-allow-origin'), route).toBeNull()
      expect(terminal.headers.get('access-control-allow-methods'), route).toBeNull()
    }
  })
})
