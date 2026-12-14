/**
 * Case 08（#31 PR1）：没有 GUI、但有活跃热无头 worker 时，只读子代理的失败回执必须
 * 带 available_workers 与可直接复制的 target="worker:<name>"，而不是只剩一句
 * 「没有 Blender addon 连接到 Gateway」把人逼回 blender -b。
 *
 * 现场（#31 comment 7616795048）：主代理 target="worker" 建模完成后派只读子代理巡检，
 * blender_op(audit_mesh) 回 backend_error、blender_inspect 回 addon_unreachable，
 * 两次回执都没有 worker 句柄，子代理只能自己起无头进程校验文件。
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as plugin from '../../../src/index'
import {
  activeWorkerSessions,
  workerReceiptLines,
} from '../../../runtime/core/sessions/worker-catalog'
import { startBackend } from '../../helpers/backend'
import { createFakeContext } from '../../helpers/fake-context'
import { startFakeBackend } from '../../helpers/fake-backend.mjs'

const EXEC = { agent: { id: 'main', session: { id: 'it-session' } } }

/** 一个活着的热无头 worker：形状就是 engine.worker.list() 的快照行。 */
const ACTIVE_WORKER = {
  name: 'audit-w1',
  alive: true,
  ready: true,
  pid: 4321,
  port: 9879,
  file: 'D:/scenes/plinth.blend',
  objects: 12,
  lastError: null,
}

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

function json(body: unknown, status = 200) {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)),
  }
}

/** 与产品同样的路径：注册 → 取工具 → 执行（caller headers 由 fake ctx 提供）。 */
async function runTool(
  port: number,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, any>> {
  const fake = createFakeContext()
  plugin.apply(fake.ctx, { autoStart: false, tui: false, port })
  try {
    const tool = fake.tools.find((t) => t.name === name)
    if (!tool) throw new Error('tool not registered: ' + name)
    return (await (tool.execute as any)(args, EXEC)) as Record<string, any>
  } finally {
    fake.dispose()
  }
}

/**
 * 无 GUI 的 Gateway：没有 ready 会话、没有 addon，worker 池由参数决定。
 * /plan 的失败体照抄 Gateway 的真实形状（ok=false + error + diagnosis.kind）。
 */
async function startGuiLessBackend(workers: unknown[]) {
  const backend = await startFakeBackend()
  closers.push(() => backend.close())
  backend.setHandler('POST /lease', () => json({ ok: true, sessions: [] }))
  backend.setHandler('POST /worker', (body: any) =>
    json({ ok: true, op: body && body.op, result: { ok: true, workers } }),
  )
  backend.setHandler('POST /plan', () =>
    json({
      ok: false,
      op: 'audit_mesh',
      error: '没有 Blender addon 连接到 Gateway',
      diagnosis: { kind: 'addon-unreachable', stage: 'transport', connected: false },
    }),
  )
  return backend
}

describe('无 GUI + 活跃 worker 时，只读子代理拿到显式 target 引导', () => {
  it('blender_op 的 addon 回执带 available_workers 与可复制的 target', async () => {
    const backend = await startGuiLessBackend([ACTIVE_WORKER])

    const out = await runTool(backend.port, 'blender_op', {
      op: 'audit_mesh',
      args: { objects: ['Plinth_Main'] },
    })

    // 失败口径不变：还是没有 addon 的那个错误码。
    expect(out.envelope.error.code).toBe('backend_error')
    // 新增面：名单够子代理直接切 target，不必退回 blender -b。
    const rows = out.envelope.available_workers
    expect(Array.isArray(rows)).toBe(true)
    expect(rows[0]).toMatchObject({ name: 'audit-w1', state: 'ready', target: 'worker:audit-w1' })
    expect(rows[0].file).toBe('D:/scenes/plinth.blend')
    expect(rows[0].objects).toBe(12)
    expect(out.envelope.evidence.available_workers[0].name).toBe('audit-w1')
    expect(out.envelope.evidence.worker_targets).toEqual(['worker:audit-w1'])
    expect(out.text).toContain('available_workers: 1')
    expect(out.text).toContain('target="worker:audit-w1"')
    expect(out.text).toContain('audit_mesh')
  })

  it('需要 GUI 会话的写入 op 回 session_required 时同样带 worker 名单', async () => {
    const backend = await startGuiLessBackend([ACTIVE_WORKER])

    const out = await runTool(backend.port, 'blender_op', { op: 'boolean', args: {} })

    expect(out.envelope.error.code).toBe('session_required')
    expect(out.envelope.available_workers[0].target).toBe('worker:audit-w1')
    expect(out.text).toContain('target="worker:audit-w1"')
  })

  it('blender_inspect 的 addon_unreachable 回执也带同一份名单', async () => {
    const backend = await startGuiLessBackend([ACTIVE_WORKER])
    backend.setHandler('GET /commands', () =>
      json({ ok: false, error: '没有 Blender addon 连接到 Gateway' }),
    )

    const out = await runTool(backend.port, 'blender_inspect', { command: 'get_scene_info' })

    expect(out.envelope.error.code).toBe('addon_unreachable')
    expect(out.envelope.available_workers[0]).toMatchObject({
      name: 'audit-w1',
      target: 'worker:audit-w1',
    })
    expect(out.text).toContain('target="worker:audit-w1"')
  })

  it('没有活跃 worker 时不凭空造名单：回执一个字都不加', async () => {
    const backend = await startGuiLessBackend([])

    const out = await runTool(backend.port, 'blender_op', {
      op: 'audit_mesh',
      args: { objects: ['Plinth_Main'] },
    })

    expect(out.envelope.error.code).toBe('backend_error')
    expect(out.envelope.available_workers).toBeUndefined()
    expect(out.envelope.evidence.available_workers).toBeUndefined()
    expect(out.text).not.toContain('target="worker:')
  })
})

describe('真实 Gateway：没有任何 worker 时不伪造名单', () => {
  it('Gateway 在、addon 不在、worker 池为空 —— 回执保持原样且名单查询是只读的', async () => {
    const backend = await startBackend()
    closers.push(() => backend.stop())

    // 只读名单本身走 /worker op=list（READ_ONLY_OPS 里有 list，不需要租约）。
    const list = await backend.post('/worker', { op: 'list', name: 'default', isolated: true })
    expect(list.status).toBe(200)
    expect(list.json.ok).toBe(true)
    expect(list.json.result.workers).toEqual([])

    const out = await runTool(backend.port, 'blender_op', {
      op: 'audit_mesh',
      args: { objects: ['Plinth_Main'] },
    })

    expect(String(out.text)).toContain('没有 Blender addon 连接到 Gateway')
    expect(out.envelope.available_workers).toBeUndefined()
    expect(out.text).not.toContain('target="worker:')
  }, 60000)
})

describe('worker 会话投影（name/state/target）', () => {
  it('只列活着的 worker、同名保留 ready，状态与 target 都是可直接复制的', () => {
    const rows = activeWorkerSessions([
      { name: 'audit-w1', alive: true, ready: false, pid: 1, port: 9 },
      {
        name: 'audit-w1',
        alive: true,
        ready: true,
        pid: 4321,
        port: 9879,
        file: 'D:/a.blend',
        objects: 12,
      },
      { name: 'dead', alive: false, ready: true, pid: null, port: 9880 },
      { name: 'booting', alive: true, ready: false, pid: 55, port: 9881 },
      { name: '', alive: true, ready: true },
      null,
    ])
    expect(rows.map((row) => row.name)).toEqual(['audit-w1', 'booting'])
    expect(rows[0]).toMatchObject({
      state: 'ready',
      target: 'worker:audit-w1',
      file: 'D:/a.blend',
      objects: 12,
      pid: 4321,
    })
    expect(rows[1].state).toBe('starting')

    const lines = workerReceiptLines(rows)
    expect(lines[0]).toContain('available_workers: 2')
    expect(lines.join(String.fromCharCode(10))).toContain('target="worker:audit-w1"')
    expect(lines.join(String.fromCharCode(10))).toContain('audit_mesh')
  })
})
