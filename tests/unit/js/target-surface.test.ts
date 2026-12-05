import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as plugin from '../../../src/index'
import { JOB_SPEC } from '../../../src/tools/job/index.js'
import { legacyToolHint } from '../../../src/tools/migration.js'
import { parseTarget } from '../../../src/tools/shared/target.js'
import { startFakeBackend } from '../../helpers/fake-backend.mjs'
import { createFakeContext, type CapturedTool } from '../../helpers/fake-context'

type Backend = Awaited<ReturnType<typeof startFakeBackend>>

let backend: Backend
let fake: ReturnType<typeof createFakeContext>
let tools: CapturedTool[]

function tool(name: string): CapturedTool {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error('missing tool ' + name)
  return t
}

async function run(name: string, args: unknown): Promise<any> {
  return await (tool(name).execute as any)(args, {})
}

beforeAll(async () => {
  backend = await startFakeBackend()
  fake = createFakeContext()
  plugin.apply(fake.ctx, { autoStart: false, tui: false, port: backend.port })
  tools = fake.tools
})

afterAll(async () => {
  fake.dispose()
  await backend.close()
})

describe('R1 target abstraction & unified tool surface (#50)', () => {
  it('parses gui, gui:<id>, worker, worker:<name>, file:<path>, and rejects invalid targets', () => {
    expect(parseTarget(undefined)).toEqual({ ok: true, target: { kind: 'gui', raw: 'gui' } })
    expect(parseTarget('gui:inst-2')).toEqual({
      ok: true,
      target: { kind: 'gui', instanceId: 'inst-2', raw: 'gui:inst-2' },
    })
    expect(parseTarget('worker')).toEqual({
      ok: true,
      target: { kind: 'worker', session: 'default', raw: 'worker' },
    })
    expect(parseTarget('worker:render_a')).toEqual({
      ok: true,
      target: { kind: 'worker', session: 'render_a', raw: 'worker:render_a' },
    })
    expect(parseTarget('file:/tmp/demo.blend', ['gui', 'file'])).toEqual({
      ok: true,
      target: { kind: 'file', path: '/tmp/demo.blend', raw: 'file:/tmp/demo.blend' },
    })

    for (const bad of ['gui:', 'worker:', 'file:', 'unknown:x']) {
      const res = parseTarget(bad, ['gui', 'worker', 'file'])
      expect(res.ok, bad).toBe(false)
    }
    const disallowed = parseTarget('file:/tmp/a.blend', ['gui', 'worker'])
    expect(disallowed.ok).toBe(false)
  })

  it('marks blender_tx as non-concurrency-safe and routes GUI vs Worker cleanly', async () => {
    const txTool = tool('blender_tx')
    const isSafe =
      typeof txTool.isConcurrencySafe === 'function'
        ? txTool.isConcurrencySafe()
        : txTool.isConcurrencySafe
    expect(isSafe).toBe(false)

    const markGui = backend.requests.length
    const guiRes = await run('blender_tx', {
      op: 'checkpoint',
      label: 'cp1',
      scope: 'collection:Body',
    })
    expect(guiRes.text).toContain('TXN snapshot ok')
    const txnReq = backend.requests.slice(markGui).find((r: any) => r.path === '/txn')
    expect(txnReq?.body).toMatchObject({
      op: 'snapshot',
      args: { label: 'cp1', scope: 'collection:Body' },
    })

    const markWorker = backend.requests.length
    const workerRes = await run('blender_tx', {
      op: 'rollback',
      target: 'worker:w1',
      label: 'last',
    })
    expect(workerRes.text).toContain('WORKER revert')
    const workerReq = backend.requests.slice(markWorker).find((r: any) => r.path === '/worker')
    expect(workerReq?.body).toMatchObject({
      op: 'revert',
      name: 'w1',
      spec: { label: 'last' },
    })

    const badOp = await run('blender_tx', { op: 'mark', target: 'worker:w1', label: 'm1' })
    expect(badOp.envelope.error.code).toBe('invalid_params')
  })

  it('strips txn from blender_session and routes worker lifecycle via target', async () => {
    const txnBlocked = await run('blender_session', { action: 'txn', op: 'list' })
    expect(txnBlocked.envelope.error.code).toBe('invalid_params')
    expect(txnBlocked.text).toContain('blender_tx')

    const mark = backend.requests.length
    const wStatus = await run('blender_session', { action: 'status', target: 'worker:w2' })
    expect(wStatus.text).toContain('WORKER status')
    const req = backend.requests.slice(mark).find((r: any) => r.path === '/worker')
    expect(req?.body).toMatchObject({ op: 'status', name: 'w2' })

    const guiOnlyReject = await run('blender_session', { action: 'restart' })
    expect(guiOnlyReject.envelope.error.code).toBe('invalid_params')
    expect(guiOnlyReject.text).toContain('target="worker"')
  })

  it('unifies blender_see across gui:<id> and worker:<name> (frame & sequence)', async () => {
    const mark = backend.requests.length
    const res = await run('blender_see', {
      target: 'worker:w3',
      mode: 'sequence',
      fit: 'Cube',
      fit_margin: 1.5,
      shading: 'SOLID',
      seconds: 1,
      fps: 4,
    })
    expect(res.text).toContain('WORKER watch')
    const req = backend.requests.slice(mark).find((r: any) => r.path === '/worker')
    expect(req?.body).toMatchObject({
      op: 'watch',
      name: 'w3',
      spec: { fit: 'Cube', fit_margin: 1.5, shading: 'SOLID', seconds: 1, fps: 4 },
    })
  })

  it('unifies blender_py across worker code, .py file, and standalone digest', async () => {
    const pyFile = path.join(os.tmpdir(), 'dsh-r1-worker-' + String(Date.now()) + '.py')
    fs.writeFileSync(pyFile, 'print("from file")', 'utf8')
    try {
      const mark = backend.requests.length
      const fromFile = await run('blender_py', {
        target: 'worker:w4',
        file: pyFile,
        digest: true,
      })
      expect(fromFile.text).toContain('WORKER exec')
      const req = backend.requests.slice(mark).find((r: any) => r.path === '/worker')
      expect(req?.body).toMatchObject({
        op: 'exec',
        name: 'w4',
        code: 'print("from file")',
        digest: true,
      })
    } finally {
      fs.rmSync(pyFile, { force: true })
    }

    const markDigest = backend.requests.length
    await run('blender_py', { target: 'worker:w4', digest: true })
    const digestReq = backend.requests.slice(markDigest).find((r: any) => r.path === '/worker')
    expect(digestReq?.body).toMatchObject({ op: 'digest', name: 'w4' })

    const scriptRejected = await run('blender_py', { target: 'worker:w4', script: 'print(1)' })
    expect(scriptRejected.envelope.error.code).toBe('invalid_params')
  })

  it('slims blender_job by >=40% vs 40 params, rejects worker, and preserves legacy hint', async () => {
    const paramCount = Object.keys(JOB_SPEC.parameters).length
    expect(paramCount).toBeLessThanOrEqual(24)

    const workerRejected = await run('blender_job', { action: 'worker', op: 'status' })
    expect(workerRejected.envelope.error.code).toBe('invalid_params')
    expect(workerRejected.text).toContain('target="worker')

    expect(legacyToolHint('blender_run')).toContain('blender_job')
  })
})
