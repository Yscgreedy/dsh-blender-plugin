import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dispatchSessionAction } from '../../../runtime/http/routes/session/api.js'
import { createLeaseHandler } from '../../../runtime/http/routes/session/close.js'
import { runWithCaller } from '../../../runtime/http/caller.js'
import { setTraceMode, traceSettingView } from '../../../runtime/core/sessions/trace-policy.js'

// 面板 trace 开关的**传输面**：GET /lease?action=trace_panel 读状态，
// POST /lease {action:trace_set} 换模式。两条都只答回环来源、都不认 DSH 身份头。
//
// 为什么这两条必须是「人」的通道：调用统计会被用来判断 agent 的行为（谁在写长脚本、
// 谁会绕路），让模型自己开关它等于让它决定自己被怎样观测。

const TMP: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-http-'))
  TMP.push(dir)
  return dir
}

afterEach(() => {
  while (TMP.length) {
    const dir = TMP.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
})

/** A minimal registry stand-in: the trace actions never touch sessions. */
const registry = { consentPanel: () => ({ ok: true, requests: [], sessions: [] }) } as any

function control(file: string, wired = true) {
  let mode = 'off' as 'off' | '1' | 'verbose'
  return {
    jobQueue: null,
    trace: wired
      ? {
          view: () => traceSettingView(mode, { DSH_BLENDER_CONFIG: file }),
          set: (next: unknown) => {
            const written = setTraceMode(next, { DSH_BLENDER_CONFIG: file })
            if (written.ok && written.mode) mode = written.mode
            return { ...written } as Record<string, unknown>
          },
        }
      : null,
  } as any
}

describe('/lease trace actions', () => {
  it('reads the switch state from the loopback panel origin', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    fs.writeFileSync(file, JSON.stringify({ trace: '1' }), 'utf8')
    const res = await dispatchSessionAction(
      registry,
      'trace_panel',
      {},
      control(file),
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(200)
    expect(res.cors).toBe(true)
    const view = res.body.trace as Record<string, unknown>
    expect(view.mode).toBe('1')
    expect(view.writable).toBe(true)
    expect(view.source).toBe('file:' + file + ':trace')
  })

  it('switches the mode and answers where it was written', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    fs.writeFileSync(file, JSON.stringify({ virtualGuiConsent: 'auto' }), 'utf8')
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { mode: 'verbose' },
      control(file),
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.mode).toBe('verbose')
    expect(res.body.effective).toBe('immediate')
    const written = JSON.parse(fs.readFileSync(file, 'utf8'))
    // 其余键原样保留（consent 面板写同一个文件，互相不能覆盖）
    expect(written).toEqual({ virtualGuiConsent: 'auto', trace: 'verbose' })
  })

  it('refuses a non-panel origin and says why', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { mode: '1' },
      control(file),
      'https://evil.example',
    )
    expect(res.status).toBe(403)
    expect(String(res.body.code)).toContain('origin')
  })

  it('answers 503 trace_not_wired when the Gateway has no controller', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { mode: '1' },
      control(file, false),
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('trace_not_wired')
    // 读路径仍给配置文件的结论，面板不至于整块空白
    const view = await dispatchSessionAction(
      registry,
      'trace_panel',
      {},
      control(file, false),
      undefined,
    )
    expect(view.status).toBe(200)
    expect(view.body.wired).toBe(false)
  })

  it('is served on GET so the panel can poll it without a body', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    fs.writeFileSync(file, JSON.stringify({ trace: 'off' }), 'utf8')
    const E: any = {
      json: (res: any, status: number, body: unknown) => {
        res.status = status
        res.body = body
      },
      hostJson: (res: any, status: number, body: unknown) => {
        res.status = status
        res.body = body
      },
      readBody: async () => '',
      sessionRegistry: registry,
      jobQueue: null,
      HOST: '127.0.0.1',
      PORT: 51822,
      LEASE: {},
      leaseView: () => ({}),
      leaseAcquire: () => ({}),
      releaseStaleLease: () => null,
      traceControl: control(file).trace,
    }
    const handler = createLeaseHandler(E)
    const res: any = {}
    await handler(
      {
        method: 'GET',
        url: '/lease?action=trace_panel',
        headers: { origin: 'dsh-app://app' },
      } as any,
      res,
      new URL('http://127.0.0.1/lease?action=trace_panel'),
      '/lease',
    )
    expect(res.status).toBe(200)
    expect((res.body.trace as Record<string, unknown>).mode).toBe('off')
  })

  it('returns 409 with code and root_cause on invalid trace_set mode', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { mode: 'loud' },
      control(file),
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(409)
    expect(res.body.ok).toBe(false)
    expect(res.body.code).toBe('trace_write_failed')
    expect(String(res.body.root_cause)).toContain('off | 1 | verbose')
  })

  it('refuses an agent caller (DSH identity headers) trying to flip trace_set', async () => {
    const file = path.join(tmpDir(), 'cfg.json')
    fs.writeFileSync(file, JSON.stringify({ trace: '1' }), 'utf8')
    const res = await runWithCaller(
      { hostId: 'h1', dshSessionId: 's1', agentId: 'a1', role: 'main' },
      () => dispatchSessionAction(registry, 'trace_set', { mode: 'off' }, control(file), undefined),
    )
    expect(res.status).toBe(403)
    expect(res.body.ok).toBe(false)
    expect(res.body.code).toBe('consent_human_only')
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).trace).toBe('1')
  })
})
