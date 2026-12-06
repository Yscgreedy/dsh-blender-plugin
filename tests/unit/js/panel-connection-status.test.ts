import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import vm from 'node:vm'
import { pkgPath } from '../../helpers/pkg'

/**
 * 面板「连接 / 通道」的失败面（2026-12-05 现场）：/health 没带跨源头时，浏览器把响应拦掉，
 * fetch 抛的是 TypeError「Failed to fetch」—— 面板原样把它拼成了 `health：Failed to fetch`。
 *
 * 这里钉住三件事：
 *   ① 取不到时给人一句读得懂、带修法的话，浏览器原话不上面板；
 *   ② 「Gateway 在、只有这一条读不到」与「Gateway 整个没响应」必须分得开（修法不同）；
 *   ③ 连接区用状态胶囊表达三态，作业状态用台账真实返回的词（done / canceled）翻成中文。
 */

function h(type: string, props: Record<string, any> | null, ...children: any[]): any {
  return {
    type,
    props: props || {},
    children: children.reduce((acc: any[], c: any) => acc.concat(c), []),
  }
}

function treeText(node: any): string {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(treeText).join(' | ')
  return treeText(node.children)
}

function findByType(node: any, type: string, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const n of node) findByType(n, type, out)
    return out
  }
  if (node.type === type) out.push(node)
  findByType(node.children, type, out)
  return out
}

/** 按路径分发 fetch：没登记的路径一律拒绝（等价于浏览器拦掉响应）。 */
function clientWith(routes: Record<string, () => Promise<any>>): Record<string, any> {
  const source = fs.readFileSync(pkgPath('lib', 'client.js'), 'utf8')
  let registration: any = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load: (def: any) => {
          registration = def
        },
      },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: async (url: string) => {
        const path = url.split('?')[0]
        const hit = Object.keys(routes).find((p) => path.endsWith(p))
        if (!hit) throw new TypeError('Failed to fetch')
        return routes[hit]()
      },
    },
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  const react = { useEffect: () => {}, useRef: (v: unknown) => ({ current: v }) }
  const exported = registration.factory((id: string) => {
    if (id === 'react') return react
    throw new Error('unexpected require: ' + id)
  })
  return exported.__selftest
}

const okJson = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body })

const STATE = { ok: true, channel: { lastOkAgeMs: 1000 }, backend: { pid: 4242 } }
const JOBS = { ok: true, running: 0, total: 0, jobs: [] }
const HEALTH = { ok: true, backend: { rssMB: 120 }, provenance: { verdict: 'current' } }

const view = (over: Record<string, any> = {}) => ({
  model: null,
  ops: null,
  error: '',
  busy: '',
  collapsed: false,
  confirmAuto: '',
  opsOpen: true,
  settingsOpen: false,
  rawOpen: false,
  backendDraft: '',
  onDecide: () => {},
  onPolicy: () => {},
  onTrace: () => {},
  onToggle: () => {},
  onToggleOps: () => {},
  onToggleSettings: () => {},
  onRefresh: () => {},
  onDiagnose: () => {},
  onJobLog: () => {},
  onJobLogClose: () => {},
  onBackendDraft: () => {},
  onBackendSave: () => {},
  onBackendReset: () => {},
  onPollSlow: () => {},
  onPollFast: () => {},
  onRawToggle: () => {},
  onCopy: () => {},
  ...over,
})

describe('panel fetch failures say what happened and what to do', () => {
  it('现场：/host/state 与 /host/jobs 读得到、只有 /health 被拦 → 指向 Gateway 版本过旧', async () => {
    const self = clientWith({ '/host/state': okJson(STATE), '/host/jobs': okJson(JOBS) })
    const snap = await self.fetchOpsSnapshot()
    expect(snap.state).toBeTruthy()
    expect(snap.jobs).toBeTruthy()
    expect(snap.health).toBe(null)
    expect(snap.errors).toHaveLength(1)
    expect(snap.errors[0]).toContain('health：')
    expect(snap.errors[0]).not.toContain('Failed to fetch')
    expect(snap.errors[0]).toContain('重启 Gateway')
    const model = self.panelOpsModel(snap, 1_700_000_000_000)
    // 其余两块照常：Gateway 进程信息来自 /host/state，不因 /health 缺席整块消失
    expect(model.ready).toBe(true)
    expect(model.connection.gatewayPid).toBe(4242)
    expect(model.connection.tone).toBe('warn')
    expect(model.connection.toneLabel).toBe('部分取不到')
  })

  it('三条都读不到、原因相同 → 合成一句 Gateway 未响应（不是「版本过旧」）', async () => {
    const self = clientWith({})
    const snap = await self.fetchOpsSnapshot()
    // 不按 state / health / jobs 各重复一遍：同一个原因只说一次
    expect(snap.errors).toHaveLength(1)
    expect(snap.errors[0]).toContain('Gateway 未响应')
    expect(snap.errors[0]).not.toContain('重启 Gateway')
    expect(snap.errors[0]).not.toContain('Failed to fetch')
    const model = self.panelOpsModel(snap, 1_700_000_000_000)
    expect(model.ready).toBe(false)
    expect(model.connection.tone).toBe('err')
    expect(model.connection.toneLabel).toBe('未连接')
  })

  it('HTTP 级失败照实报状态码；少见的浏览器报错原文留在括号里', async () => {
    const http403 = async () => ({ ok: false, status: 403, json: async () => ({}) })
    const self = clientWith({
      '/host/state': okJson(STATE),
      '/host/jobs': okJson(JOBS),
      '/health': http403,
    })
    const snap = await self.fetchOpsSnapshot()
    expect(snap.errors[0]).toBe('health：HTTP 403')

    const odd = clientWith({
      '/host/state': okJson(STATE),
      '/host/jobs': okJson(JOBS),
      '/health': async () => {
        throw new TypeError('The operation was aborted.')
      },
    })
    const oddSnap = await odd.fetchOpsSnapshot()
    expect(oddSnap.errors[0]).toContain('重启 Gateway')
    expect(oddSnap.errors[0]).toContain('The operation was aborted.')
  })

  it('诊断与作业日志走同一套文案', async () => {
    const allDown = clientWith({})
    const diag = await allDown.fetchDiagnostics()
    expect(diag.error).toContain('诊断取不到')
    expect(diag.error).toContain('Gateway 未响应')
    expect(diag.error).not.toContain('Failed to fetch')
    const log = await allDown.fetchJobLog('job-1')
    expect(log.error).toContain('日志取不到')
    expect(log.error).not.toContain('Failed to fetch')

    // /status 读得到、/doctor 被拦：同样是「Gateway 在、这一条读不到」
    const half = clientWith({ '/status': okJson({ ok: true }) })
    const halfDiag = await half.fetchDiagnostics()
    expect(halfDiag.error).toContain('重启 Gateway')
  })
})

describe('connection status pill and job status wording', () => {
  const baseModel = (self: Record<string, any>) =>
    self.panelModel({ ok: true, policy: { mode: 'manual' }, requests: [], sessions: [] }, 0)

  function connectionPill(tree: any): any {
    const section = findByType(tree, 'div').find((d: any) => d.props.key === 'ops-conn')
    return findByType(section, 'span').find((s: any) => s.props['data-tone'])
  }
  /** 胶囊 = [圆点, 文字]：取文字那一半。 */
  const pillText = (pill: any) => treeText(pill.children[1])

  it('三份都在 → 绿色「已连接」；还没有任何快照 → 中性「连接中…」', () => {
    const self = clientWith({})
    const full = self.panelOpsModel(
      { ts: 1, state: STATE, health: HEALTH, jobs: JOBS, errors: [] },
      1_700_000_000_000,
    )
    expect(full.connection.tone).toBe('ok')
    expect(full.connection.toneLabel).toBe('已连接')
    const tree = self.panelTree(h, view({ model: baseModel(self), ops: full }))
    expect(pillText(connectionPill(tree))).toBe('已连接')
    expect(connectionPill(tree).props['data-tone']).toBe('ok')

    const fresh = self.panelOpsModel(null, 1_700_000_000_000)
    expect(fresh.connection.tone).toBe('idle')
    expect(fresh.connection.toneLabel).toBe('连接中…')
  })

  it('连接事实按「标签 · 值」分行，不再挤成一行', () => {
    const self = clientWith({})
    const model = self.panelOpsModel(
      { ts: 1, state: STATE, health: HEALTH, jobs: JOBS, errors: [] },
      1_700_000_000_000,
    )
    const tree = self.panelTree(h, view({ model: baseModel(self), ops: model }))
    const section = findByType(tree, 'div').find((d: any) => d.props.key === 'ops-conn')
    const keys = findByType(section, 'div')
      .map((d: any) => String(d.props.key || ''))
      .filter((k: string) => k.startsWith('ops-fact-'))
    expect(keys).toEqual(
      expect.arrayContaining(['ops-fact-backend', 'ops-fact-source', 'ops-fact-gateway']),
    )
    expect(treeText(section)).toContain('pid 4242')
    expect(treeText(section)).toContain('120 MB')
  })

  it('未连接时不渲染空的字段行，只留状态与问题提示', () => {
    const self = clientWith({})
    const model = self.panelOpsModel(
      { ts: 1, state: null, health: null, jobs: null, errors: ['state：Gateway 未响应'] },
      1_700_000_000_000,
    )
    const tree = self.panelTree(h, view({ model: baseModel(self), ops: model }))
    const section = findByType(tree, 'div').find((d: any) => d.props.key === 'ops-conn')
    expect(findByType(section, 'div').some((d: any) => d.props.key === 'ops-fact-backend')).toBe(
      false,
    )
    const alerts = findByType(tree, 'div').filter((d: any) => d.props['data-alert'])
    expect(alerts.map((a: any) => treeText(a))).toContain('state：Gateway 未响应')
  })

  it('作业状态认台账真实的词：done / canceled / assigned 都有中文', () => {
    const self = clientWith({})
    expect(self.jobStatusLabel({ status: 'done' })).toBe('完成')
    expect(self.jobStatusLabel({ status: 'canceled' })).toBe('已取消')
    expect(self.jobStatusLabel({ status: 'assigned' })).toBe('已分配')
    expect(self.jobStatusLabel({ status: 'running', stageName: 'cycles' })).toBe('运行中 · cycles')
    const model = self.panelOpsModel(
      {
        ts: 1,
        state: STATE,
        health: HEALTH,
        jobs: {
          ok: true,
          running: 0,
          total: 2,
          jobs: [
            { id: 'run-a1', kind: 'headless', status: 'done', ms: 40217 },
            { id: 'run-b2', kind: 'render', status: 'failed', ms: 800 },
          ],
        },
        errors: [],
      },
      1_700_000_000_000,
    )
    expect(model.jobs.rows[0].statusLabel).toBe('完成')
    const tree = self.panelTree(h, view({ model: baseModel(self), ops: model }))
    const tones = findByType(tree, 'span')
      .filter((s: any) => s.props['data-tone'])
      .map((s: any) => s.props['data-tone'] + ':' + pillText(s))
    expect(tones).toContain('ok:完成')
    expect(tones).toContain('err:失败')
  })
})
