import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { JSDOM, VirtualConsole } from 'jsdom'
import { PLUGIN_VERSION } from '../../lib/constants.js'
import { startFakeBackend } from '../../tests/helpers/fake-backend.mjs'
import { callPanelTool } from '../panel-tools.mjs'

const caller = {
  hostId: 'app-host',
  dshSessionId: 'app-session',
  agentId: 'antigravity',
  role: 'main',
  workspace: '/private/project',
}
const json = (body) => ({ body: JSON.stringify({ ok: true, ...body }) })

function consentBook() {
  const foreign = Object.keys(caller)
    .filter((key) => key !== 'workspace')
    .map((key) => ({ ...caller, [key]: caller[key] + '-foreign' }))
  return {
    ts: 1000,
    requests: [
      { caller, state: 'pending', handle: 'private', request_id: 'private', expires_at: 31000 },
      { caller, state: 'approved' },
      { state: 'pending' },
      ...foreign.map((who) => ({ caller: who, state: 'pending' })),
    ],
    sessions: [
      {
        owner: caller,
        instanceId: 'gui-1',
        kind: 'virtual-gui',
        status: 'ready',
        crew_text: '<worker> idle',
      },
      { owner: null, crew_text: 'private' },
      ...foreign.map((owner) => ({ owner, crew_text: 'private', panel_is_mine: true })),
    ],
    resources: { instances: 1, limit: 3, ready_instances: 2 },
    policy: { mode: 'manual', source: 'default', locked: true, file: 'private' },
    trace: {
      wired: true,
      context: { workspace: caller.workspace, session_id: caller.dshSessionId },
      effective: { level: 'diagnostic', source: 'workspace', errorsOnly: true, dir: 'private' },
      config: {
        workspace: { level: 'diagnostic', errorsOnly: true },
        global: { level: 'off', dir: 'private' },
      },
    },
  }
}

test('App state contains only attributed rows, aggregate counters and scoped trace levels', async (t) => {
  const gateway = await startFakeBackend()
  t.after(() => gateway.close())
  gateway.setHandler('GET /lease', () => json(consentBook()))
  gateway.setHandler('GET /health', () =>
    json({ backend: { pid: 42, rssMB: 240, uptimeMs: 90000 }, gateway: 'private' }),
  )
  gateway.setHandler('GET /host/jobs', () =>
    json({ running: 1, total: 2, jobs: [{ resultJson: 'private' }] }),
  )
  const state = await callPanelTool(
    gateway.port,
    'blender_panel_state',
    { includeFrame: true },
    caller,
  )
  const { panel, jobs, health } = state.structuredContent
  assert.equal(panel.requests.length, 1)
  assert.equal(panel.sessions.length, 1)
  assert.deepEqual(jobs, { running: 1, total: 2 })
  assert.equal(health.pid, 42)
  assert.equal(panel.trace.effective.source, 'workspace')
  assert.doesNotMatch(JSON.stringify(state), /private|foreign|app-session|app-host/)
  assert.ok(gateway.requests.every((r) => r.method === 'GET' && r.path !== '/frame.png'))
  const summary = await callPanelTool(gateway.port, 'blender_panel', {}, caller)
  assert.deepEqual(summary.structuredContent, { online: true, port: gateway.port, pendingCount: 1 })

  const { window, calls } = await openApp(t, state)
  assert.equal(calls[0].params.appInfo.version, PLUGIN_VERSION)
  assert.equal(calls[1].params.name, 'blender_panel_state')
  const text = window.document.body.textContent
  for (const label of [
    '待批准请求（1）',
    '实例 1/3',
    '就绪 2',
    'gui-1',
    'antigravity · main',
    '<worker> idle',
    'diagnostic (仅异常) · 来自本工作区',
    '已锁定',
    '1m 30s',
  ]) {
    assert.ok(text.includes(label), label)
  }
  assert.doesNotMatch(text, /\[object Object\]|undefined/)
  assert.equal(window.document.querySelector('worker'), null)
  assert.equal(window.document.querySelectorAll('button').length, 1)
})

test('offline and unreadable panel states do not claim zero pending or follow redirects', async (t) => {
  const gateway = await startFakeBackend()
  t.after(() => gateway.close())
  for (const response of [
    { status: 302, headers: { location: '/unexpected' } },
    json({ pending: [], claims: [] }),
    json({ ok: false, requests: [], sessions: [] }),
  ]) {
    gateway.setHandler('GET /lease', () => response)
    const summary = await callPanelTool(gateway.port, 'blender_panel', {}, caller)
    assert.equal(summary.structuredContent.pendingCount, null)
    assert.match(summary.content[0].text, /无法读取/)
  }
  assert.ok(!gateway.requests.some((r) => r.path === '/unexpected'))
  gateway.setHandler('GET /health', () => ({ status: 503 }))
  const state = await callPanelTool(gateway.port, 'blender_panel_state', {}, caller)
  assert.equal(state.structuredContent.online, false)
  const { window } = await openApp(t, state)
  assert.match(window.document.body.textContent, /待批准数量未知/)
})

test('private panel package and lock agree with loaded plugin version', () => {
  const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
  const lock = read('../package-lock.json')
  assert.equal(lock.version, PLUGIN_VERSION)
  assert.equal(lock.packages[''].version, PLUGIN_VERSION)
  assert.equal(read('../package.json').version, PLUGIN_VERSION)
})

async function openApp(t, state) {
  const html = readFileSync(new URL('../dist/panel.html', import.meta.url), 'utf8')
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  })
  t.after(() => dom.window.close())
  const { window } = dom
  window.ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  const calls = []
  window.postMessage = (message) => {
    const { id, method, params } = message
    if (id == null) return
    calls.push(message)
    const result =
      method === 'ui/initialize'
        ? {
            protocolVersion: params.protocolVersion,
            hostInfo: { name: 'test', version: '1' },
            hostCapabilities: { serverTools: {} },
            hostContext: {},
          }
        : params?.name === 'blender_panel_trace_configure'
          ? { content: [{ type: 'text', text: 'Trace 配置已更新。' }] }
          : state
    queueMicrotask(() =>
      window.dispatchEvent(
        new window.MessageEvent('message', {
          source: window,
          data: { jsonrpc: '2.0', id, result },
        }),
      ),
    )
  }
  const script = new Script(window.document.querySelector('script').textContent, {
    filename: 'panel.js',
  })
  script.runInContext(dom.getInternalVMContext())
  await new Promise((resolve) => setImmediate(resolve))
  return { window, calls }
}

test('editable App renders scoped selectors and sends only the selected field', async (t) => {
  const gateway = await startFakeBackend()
  t.after(() => gateway.close())
  gateway.setHandler('GET /lease', () => json(consentBook()))
  const state = await callPanelTool(gateway.port, 'blender_panel_state', {}, caller)
  state.structuredContent.desktopTrace = 'editable'
  const { window, calls } = await openApp(t, state)
  const select = window.document.querySelector('select[data-scope="session"][data-field="level"]')
  assert.equal(select.value, 'inherit')
  select.value = 'metrics'
  select.dispatchEvent(new window.Event('change', { bubbles: true }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(JSON.parse(JSON.stringify(calls[2].params)), {
    name: 'blender_panel_trace_configure',
    arguments: { scope: 'session', level: 'metrics' },
  })
  assert.match(window.document.body.textContent, /Trace 配置已更新/)
})
