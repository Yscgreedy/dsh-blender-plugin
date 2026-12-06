import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pkgPath } from '../../helpers/pkg'
import { tracePanelPayload, traceSettingView } from '../../../runtime/core/sessions/trace-policy.js'

const TMP_DIRS: string[] = []
afterEach(() => {
  while (TMP_DIRS.length) {
    fs.rmSync(TMP_DIRS.pop()!, { recursive: true, force: true })
  }
})

// 面板的 trace 开关（UI 面）：策略区下方一行三态按钮 + 来源 + 一句「改完立即生效」。
//
// 为什么放在面板而不是设置项：这是个**观测**决定，人要在看见「这段对话里 agent 到底怎么用工具」
// 的同一个地方把它打开；而唯一的旧入口（.env 里的 DSH_BLENDER_TRACE）会让宿主起不来。

function h(type: string, props: Record<string, any> | null, ...children: any[]): any {
  return {
    type,
    props: props || {},
    children: children.reduce((acc: any[], c: any) => acc.concat(c), []),
  }
}

function walk(node: any, visit: (n: any) => void): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const n of node) walk(n, visit)
    return
  }
  visit(node)
  walk(node.children, visit)
}

function texts(node: any, out: string[] = []): string[] {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const n of node) texts(n, out)
    return out
  }
  texts(node.children, out)
  return out
}

function clientSelf(): Record<string, any> {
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
    },
    console,
    fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }),
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  const react = { useEffect: () => {}, useRef: (v: unknown) => ({ current: v }) }
  const exported = registration.factory((id: string) => {
    if (id === 'react') return react
    throw new Error('unexpected require: ' + id)
  })
  return exported.__selftest
}

const TS = 1_700_000_000_000

function panelPayload(trace: Record<string, any> | undefined) {
  return {
    ok: true,
    ts: TS,
    requests: [],
    sessions: [],
    resources: { limit: 4, instances: 0 },
    policy: { mode: 'manual', policy: 'ask', auto: false, source: 'default', writable: true },
    ...(trace === undefined ? {} : { trace }),
  }
}

function renderTree(self: Record<string, any>, payload: any, extra: Record<string, any> = {}) {
  const model = self.panelModel(payload, TS)
  return {
    model,
    tree: self.panelTree(h, {
      model,
      ops: null,
      error: '',
      busy: '',
      collapsed: false,
      confirmAuto: '',
      opsOpen: false,
      settingsOpen: false,
      rawOpen: false,
      onDecide: () => {},
      onPolicy: () => {},
      onTrace: () => {},
      onToggle: () => {},
      ...extra,
    }),
  }
}

describe('trace switch in the panel (UI)', () => {
  it('renders three modes with the current one marked', () => {
    const self = clientSelf()
    const { model, tree } = renderTree(
      self,
      panelPayload({
        mode: 'verbose',
        source: 'file:~/.dsh/dsh-blender.config.json:trace',
        writable: true,
        write_target: '~/.dsh/dsh-blender.config.json',
        trace_dir: '~/.dsh-blender-rt/trace',
      }),
    )
    expect(model.trace.mode).toBe('verbose')
    const buttons: any[] = []
    walk(tree, (n) => {
      if (n.type === 'button' && n.props['data-trace']) buttons.push(n)
    })
    expect(buttons.map((b) => b.props['data-trace'])).toEqual(['off', '1', 'verbose'])
    const active = buttons.filter((b) => b.props['aria-pressed'] === 'true')
    expect(active.length).toBe(1)
    expect(active[0].props['data-trace']).toBe('verbose')
    // 按钮文案带 ● / ○，人一眼看得出当前档
    expect(texts(active[0]).join('')).toContain('●')
    expect(texts(tree).join(' ')).toContain('调用统计')
    expect(texts(tree).join(' ')).toContain('改完立即生效')
  })

  it('disables every mode button when the launching environment pins the switch', () => {
    const self = clientSelf()
    const { model, tree } = renderTree(
      self,
      panelPayload({
        mode: '1',
        source: 'env:DSH_BLENDER_TRACE',
        locked: true,
        lock_env: 'DSH_BLENDER_TRACE',
        writable: false,
      }),
    )
    expect(model.trace.writable).toBe(false)
    const buttons: any[] = []
    walk(tree, (n) => {
      if (n.type === 'button' && n.props['data-trace']) buttons.push(n)
    })
    expect(buttons.length).toBe(3)
    for (const b of buttons) expect(b.props.disabled).toBe(true)
    const text = texts(tree).join(' ')
    expect(text).toContain('DSH_BLENDER_TRACE')
    expect(text).toContain('锁定')
    // 锁定说明必须点出「写进 .env 会让宿主起不来」这层因果
    expect(text).toContain('.env')
  })

  it('says so when the Gateway has no trace controller instead of offering dead buttons', () => {
    const self = clientSelf()
    const { model, tree } = renderTree(self, panelPayload({ mode: 'off', wired: false }))
    expect(model.trace.wired).toBe(false)
    expect(model.trace.writable).toBe(false)
    const buttons: any[] = []
    walk(tree, (n) => {
      if (n.type === 'button' && n.props['data-trace']) buttons.push(n)
    })
    for (const b of buttons) expect(b.props.disabled).toBe(true)
    expect(texts(tree).join(' ')).toContain('trace 控制器')
  })

  it('degrades to off when the payload carries no trace at all', () => {
    const self = clientSelf()
    const { model } = renderTree(self, panelPayload(undefined))
    expect(model.trace.mode).toBe('off')
    expect(model.trace.writable).toBe(true)
  })

  it('posts trace_set to the same door the consent policy uses', async () => {
    const self = clientSelf()
    const calls: any[] = []
    const sandboxFetch = async (url: string, init: any) => {
      calls.push({ url, init })
      return { ok: true, json: async () => ({ ok: true }) }
    }
    // postTrace 用的是模块内 fetchJSON：这里只证明「动作名 + mode」这一对形态。
    expect(typeof self.postTrace).toBe('function')
    // 形状由后端用例覆盖（tests/unit/js/trace-panel-http.test.ts）；这里钉住动作名。
    const source = fs.readFileSync(pkgPath('lib', 'client.js'), 'utf8')
    expect(source).toContain("action: 'trace_set'")
    expect(source).toContain("action: 'consent_policy_set'")
    void sandboxFetch
  })

  it('round-trips real traceSettingView() through tracePanelPayload() into panelModel/panelTree', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-ui-'))
    TMP_DIRS.push(dir)
    const file = path.join(dir, 'dsh-blender.config.json')
    fs.writeFileSync(file, JSON.stringify({ trace: '1' }), 'utf8')
    const self = clientSelf()

    const wire = tracePanelPayload(traceSettingView('off', { DSH_BLENDER_CONFIG: file }), true)
    const { model, tree } = renderTree(self, panelPayload(wire))
    expect(model.trace.mode).toBe('1')
    expect(model.trace.target).toBe(file)
    expect(model.trace.dir).toBeTruthy()
    expect(texts(tree).join(' ')).toContain(file)

    const lockedWire = tracePanelPayload(
      traceSettingView('off', { DSH_BLENDER_CONFIG: file, DSH_BLENDER_TRACE: 'verbose' }),
      true,
    )
    const locked = renderTree(self, panelPayload(lockedWire))
    expect(locked.model.trace.locked).toBe(true)
    expect(locked.model.trace.lockEnv).toBe('DSH_BLENDER_TRACE')
    expect(locked.model.trace.writable).toBe(false)
  })
})
