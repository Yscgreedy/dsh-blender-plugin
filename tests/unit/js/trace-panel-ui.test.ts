import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { pkgPath } from '../../helpers/pkg'
import {
  readTraceConfig,
  tracePanelPayload,
  updateTraceConfig,
} from '../../../runtime/core/sessions/trace-policy.js'

const TMP_DIRS: string[] = []
afterEach(() => {
  while (TMP_DIRS.length) {
    fs.rmSync(TMP_DIRS.pop()!, { recursive: true, force: true })
  }
})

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
      traceTab: 'session',
      onDecide: () => {},
      onPolicy: () => {},
      onTrace: () => {},
      onTraceTab: () => {},
      onToggle: () => {},
      ...extra,
    }),
  }
}

describe('trace 3-tab switch in the panel (UI)', () => {
  it('renders 3 scope tabs and 4 levels + inherit for session tab', () => {
    const self = clientSelf()
    const payload = panelPayload({
      wired: true,
      writable: true,
      file: '~/.dsh/dsh-blender.trace.json',
      context: { session_id: 'sess-1', workspace: 'D:/works/a' },
      config: {
        global: { level: 'off', dir: 'C:/trace', errorsOnly: false },
        workspace: { level: 'metrics', dir: 'D:/works/a/.dsh-trace', errorsOnly: false },
        session: { level: 'diagnostic', errorsOnly: true },
      },
      effective: {
        level: 'diagnostic',
        errorsOnly: true,
        dir: 'D:/works/a/.dsh-trace',
        sessionDir: 'D:/works/a/.dsh-trace/sess-1',
        source: 'session',
        dirSource: 'workspace',
      },
    })

    const { model, tree } = renderTree(self, payload, { traceTab: 'session' })
    expect(model.trace.effective.level).toBe('diagnostic')
    expect(model.trace.effectiveLabel).toContain('diagnostic')

    const tabs: any[] = []
    const levels: any[] = []
    walk(tree, (n) => {
      if (n.type === 'button' && n.props['data-trace-tab']) tabs.push(n)
      if (n.type === 'button' && n.props['data-trace-level']) levels.push(n)
    })
    expect(tabs.map((b) => b.props['data-trace-tab'])).toEqual(['session', 'workspace', 'global'])
    expect(levels.map((b) => b.props['data-trace-level'])).toEqual([
      'inherit',
      'off',
      'metrics',
      'diagnostic',
      'full',
    ])
    const activeLvl = levels.filter((b) => b.props['aria-pressed'] === 'true')
    expect(activeLvl.map((b) => b.props['data-trace-level'])).toEqual(['diagnostic'])

    const calls: any[] = []
    const { tree: tree2 } = renderTree(self, payload, {
      traceTab: 'session',
      onTrace: (p: any) => calls.push(p),
    })
    let errBtn: any = null
    walk(tree2, (n) => {
      if (n.type === 'button' && n.props['data-trace-errors-only'] === 'session') errBtn = n
    })
    expect(errBtn).toBeTruthy()
    errBtn.props.onClick()
    expect(calls).toEqual([{ scope: 'session', errorsOnly: null }])
  })

  it('renders workspace dir input and disables workspace controls when workspace is missing', () => {
    const self = clientSelf()
    const base = {
      wired: true,
      writable: true,
      file: '~/.dsh/dsh-blender.trace.json',
      context: { session_id: 'sess-1', workspace: null },
      config: {
        global: { level: 'off', dir: 'C:/trace', errorsOnly: false },
        workspace: null,
        session: null,
      },
      effective: {
        level: 'off',
        errorsOnly: false,
        dir: 'C:/trace/_default',
        sessionDir: null,
        source: 'default',
        dirSource: 'global',
      },
    }
    const { tree } = renderTree(self, panelPayload(base), { traceTab: 'workspace' })
    expect(texts(tree).join(' ')).toContain('首次调用工具后自动识别工作区')
    const inputs: any[] = []
    walk(tree, (n) => {
      if (n.type === 'input' && n.props['data-trace-dir-input']) inputs.push(n)
    })
    expect(inputs.length).toBe(1)
    expect(inputs[0].props.disabled).toBe(true)
  })

  it('disables buttons when Gateway was assembled without trace controller (wired=false)', () => {
    const self = clientSelf()
    const { model, tree } = renderTree(
      self,
      panelPayload({
        wired: false,
        writable: false,
        effective: { level: 'off', errorsOnly: false, dir: 'C:/trace', source: 'default' },
      }),
      { traceTab: 'global' },
    )
    expect(model.trace.wired).toBe(false)
    expect(model.trace.writable).toBe(false)
    const levels: any[] = []
    walk(tree, (n) => {
      if (n.type === 'button' && n.props['data-trace-level']) levels.push(n)
    })
    expect(levels.map((b) => b.props['data-trace-level'])).toEqual([
      'off',
      'metrics',
      'diagnostic',
      'full',
    ])
    expect(levels.every((b) => b.props.disabled === true)).toBe(true)
  })

  it('round-trips real readTraceConfig() through tracePanelPayload() into panelModel/panelTree', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-trace-ui-'))
    TMP_DIRS.push(dir)
    const file = path.join(dir, 'dsh-blender.trace.json')
    const fallbackDir = path.join(dir, 'trace')
    updateTraceConfig({ scope: 'global', level: 'metrics' }, { file, fallbackDir })
    updateTraceConfig(
      { scope: 'workspace', target: 'D:/works/a', level: 'diagnostic' },
      { file, fallbackDir },
    )
    const self = clientSelf()

    const wire = tracePanelPayload(
      readTraceConfig(file, fallbackDir),
      { rootSessionId: 'sess-1', workspace: 'D:/works/a' },
      true,
      file,
    )
    const { model, tree } = renderTree(self, panelPayload(wire), { traceTab: 'workspace' })
    expect(model.trace.effective.level).toBe('diagnostic')
    expect(model.trace.effective.source).toBe('workspace')
    expect(model.trace.writable).toBe(true)
    expect(texts(tree).join(' ')).toContain(file)
  })
})
