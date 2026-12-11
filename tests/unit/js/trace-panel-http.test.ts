import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dispatchSessionAction } from '../../../runtime/http/routes/session/api.js'
import { createLeaseHandler } from '../../../runtime/http/routes/session/close.js'
import { runWithCaller } from '../../../runtime/http/caller.js'
import {
  readTraceConfig,
  tracePanelPayload,
  updateTraceConfig,
} from '../../../runtime/core/sessions/trace-policy.js'
import type {
  TraceResolveContext,
  TraceScope,
} from '../../../runtime/core/sessions/trace-policy.js'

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

const registry = { consentPanel: () => ({ ok: true, requests: [], sessions: [] }) } as any

function control(dir: string, wired = true) {
  const file = path.join(dir, 'dsh-blender.trace.json')
  const fallbackDir = path.join(dir, 'trace')
  let cfg = readTraceConfig(file, fallbackDir)
  return {
    file,
    jobQueue: null,
    trace: wired
      ? {
          view: (ctx: TraceResolveContext = {}) => tracePanelPayload(cfg, ctx, true, file),
          set: (payload: Record<string, unknown>) => {
            const written = updateTraceConfig(
              {
                scope: payload.scope as TraceScope,
                target: typeof payload.target === 'string' ? payload.target : null,
                level: payload.level,
                dir:
                  typeof payload.dir === 'string' || payload.dir === null ? payload.dir : undefined,
                errorsOnly:
                  typeof payload.errorsOnly === 'boolean' || payload.errorsOnly === null
                    ? payload.errorsOnly
                    : undefined,
              },
              { file, fallbackDir },
            )
            if (!written.ok || !written.config) return { ...written, trace: null }
            cfg = written.config
            return {
              ok: true,
              effective: 'immediate',
              file: written.file,
              backup: written.backup,
              trace: tracePanelPayload(cfg, {}, true, file),
            }
          },
        }
      : null,
  } as any
}

describe('/lease trace actions', () => {
  it('reads 3-layer trace state for session + workspace context from loopback origin', async () => {
    const dir = tmpDir()
    const ctrl = control(dir)
    const res = await dispatchSessionAction(
      registry,
      'trace_panel',
      { dshSessionId: 'sess-1', workspace: 'D:/works/a' },
      ctrl,
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(200)
    expect(res.cors).toBe(true)
    const view = res.body.trace as Record<string, unknown>
    expect(view.writable).toBe(true)
    expect(view.locked).toBe(false)
    expect((view.effective as Record<string, unknown>).level).toBe('off')
  })

  it('writes global, workspace, and session layers via trace_set and supports legacy {mode}', async () => {
    const dir = tmpDir()
    const ctrl = control(dir)

    // legacy { mode } maps to global scope
    const legacy = await dispatchSessionAction(
      registry,
      'trace_set',
      { mode: 'verbose' },
      ctrl,
      'http://127.0.0.1:51822',
    )
    expect(legacy.status).toBe(200)
    expect(legacy.body.ok).toBe(true)
    expect(legacy.body.effective).toBe('immediate')
    expect(readTraceConfig(ctrl.file).global.level).toBe('diagnostic')

    // workspace layer
    const ws = await dispatchSessionAction(
      registry,
      'trace_set',
      { scope: 'workspace', target: 'D:/works/a', level: 'metrics', errorsOnly: true },
      ctrl,
      'http://127.0.0.1:51822',
    )
    expect(ws.status).toBe(200)

    // session layer
    const sess = await dispatchSessionAction(
      registry,
      'trace_set',
      { scope: 'session', target: 'sess-1', level: 'full' },
      ctrl,
      'http://127.0.0.1:51822',
    )
    expect(sess.status).toBe(200)

    const panel = await dispatchSessionAction(
      registry,
      'trace_panel',
      { dshSessionId: 'sess-1', workspace: 'D:/works/a' },
      ctrl,
      'http://127.0.0.1:51822',
    )
    const eff = (panel.body.trace as Record<string, any>).effective
    expect(eff.level).toBe('full')
    expect(eff.source).toBe('session')
    expect(eff.errorsOnly).toBe(true)
  })

  it('refuses a non-panel origin and says why', async () => {
    const dir = tmpDir()
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { scope: 'global', level: 'metrics' },
      control(dir),
      'https://evil.example',
    )
    expect(res.status).toBe(403)
    expect(String(res.body.code)).toContain('origin')
  })

  it('answers 503 trace_not_wired when the Gateway has no controller', async () => {
    const dir = tmpDir()
    const ctrl = control(dir, false)
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { scope: 'global', level: 'metrics' },
      ctrl,
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('trace_not_wired')
    const view = await dispatchSessionAction(registry, 'trace_panel', {}, ctrl, undefined)
    expect(view.status).toBe(200)
    expect(view.body.wired).toBe(false)
  })

  it('is served on GET so the panel can poll it without a body', async () => {
    const dir = tmpDir()
    const ctrl = control(dir)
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
      traceControl: ctrl.trace,
    }
    const handler = createLeaseHandler(E)
    const res: any = {}
    await handler(
      {
        method: 'GET',
        url: '/lease?action=trace_panel&dshSessionId=sess-1',
        headers: { origin: 'dsh-app://app' },
      } as any,
      res,
      new URL('http://127.0.0.1/lease?action=trace_panel&dshSessionId=sess-1'),
      '/lease',
    )
    expect(res.status).toBe(200)
    expect((res.body.trace as Record<string, unknown>).mode).toBe('off')
  })

  it('returns 409 with code and root_cause on invalid trace_set payload', async () => {
    const dir = tmpDir()
    const res = await dispatchSessionAction(
      registry,
      'trace_set',
      { scope: 'global', level: 'loud' },
      control(dir),
      'http://127.0.0.1:51822',
    )
    expect(res.status).toBe(409)
    expect(res.body.ok).toBe(false)
    expect(res.body.code).toBe('trace_write_failed')
    expect(String(res.body.root_cause)).toContain('off | metrics | diagnostic | full')
  })

  it('refuses an agent caller (DSH identity headers) trying to flip trace_set', async () => {
    const dir = tmpDir()
    const ctrl = control(dir)
    const res = await runWithCaller(
      { hostId: 'h1', dshSessionId: 's1', agentId: 'a1', role: 'main' },
      () =>
        dispatchSessionAction(
          registry,
          'trace_set',
          { scope: 'global', level: 'metrics' },
          ctrl,
          undefined,
        ),
    )
    expect(res.status).toBe(403)
    expect(res.body.ok).toBe(false)
    expect(res.body.code).toBe('consent_human_only')
  })
})
