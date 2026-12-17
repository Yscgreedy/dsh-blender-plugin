import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PLUGIN_VERSION } from '../lib/constants.js'
import { listModelMcpTools } from '../lib/host/mcp-bridge.js'
import { startFakeBackend } from '../tests/helpers/fake-backend.mjs'
import './panel/panel.test.mjs'

const entry = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const traceTool = 'blender_panel_trace_configure'
const desktopConfig = '--profile=antigravity-desktop-config'
const panelUri = 'ui://dsh-blender/panel.html'
const appCapabilities = {
  extensions: {
    'io.modelcontextprotocol/ui': {},
    'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
  },
}

async function connect(t, args, capabilities, env = {}) {
  const gateway = await startFakeBackend()
  t.after(() => gateway.close())
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    env: {
      DSH_BLENDER_TEST_NO_SPAWN: '1',
      DSH_BLENDER_GATEWAY_PORT: String(gateway.port),
      ANTIGRAVITY_SESSION_ID: 'app-session',
      ...env,
    },
  })
  const client = new Client({ name: 'stdio-test', version: '1' }, { capabilities })
  t.after(() => client.close())
  await client.connect(transport)
  assert.equal(client.getServerVersion().version, PLUGIN_VERSION)
  for (const args of [{ options: { action: 'reload' } }, { action: 'shutdown' }]) {
    const result = await client.callTool({ name: 'blender_session', arguments: args })
    assert.equal(result.isError, true)
    assert.equal(JSON.parse(result.content[0].text).error.code, 'unsupported_host_action')
  }
  assert.equal(gateway.requests.length, 0)
  return { client, gateway, pid: transport.pid }
}

async function verifyReadOnlyPanelBoundary(client, gateway, editTrace = false) {
  for (const [name, args] of [
    ['blender_panel_decide', { action: 'consent_deny', requestId: 'fixture' }],
    ['blender_panel_policy', { mode: 'deny' }],
    ['blender_panel_trace', { level: 'off', scope: 'session' }],
    ...(!editTrace ? [[traceTool, { scope: 'session', level: 'off' }]] : []),
    ['blender_panel_lock', { scopes: 'exclusive' }],
    ['blender_panel_unlock', { scopes: 'exclusive' }],
  ]) {
    const reply = await client.callTool({ name, arguments: args })
    assert.equal(reply.isError, true)
    assert.match(reply.content[0].text, /Unknown tool/)
  }
  assert.equal(gateway.requests.length, 0)
}

function temporaryWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'mcp 工作区 +&%-'))
  t.after(() => rmdirSync(workspace))
  return workspace
}

async function readSessions(client, gateway, workspace) {
  const leases = []
  const statuses = []
  for (const [path, target] of [
    ['POST /lease', leases],
    ['GET /status', statuses],
  ]) {
    gateway.setHandler(path, (_, req) => {
      target.push(req.headers)
      return { body: JSON.stringify({ ok: true, sessions: [] }) }
    })
  }
  const untrusted = {
    hostId: 'not-the-host',
    dshSessionId: 'not-the-session',
    agentId: 'not-the-agent',
    workspace: 'not-the-workspace',
    callId: 'not-the-call',
    parentAgentId: 'not-the-parent',
    parentSessionId: 'not-the-parent-session',
    rootSessionId: 'not-the-root-session',
    turnId: 'not-the-turn',
    role: 'subagent',
  }
  const list = () =>
    client.callTool({
      name: 'blender_session',
      arguments: { action: 'list', ...untrusted },
      _meta: untrusted,
    })
  for (const result of await Promise.all([list(), list()])) {
    assert.equal(result.isError, false)
    assert.ok(result.content.some((block) => block.text?.includes('SESSION list')))
  }
  assert.equal(leases.length, 2)
  const callIds = leases.map((headers) => headers['x-dsh-call-id'])
  assert.equal(new Set(callIds).size, 2)
  assert.deepEqual(statuses.map((headers) => headers['x-dsh-call-id']).sort(), [...callIds].sort())
  for (const headers of [...leases, ...statuses]) {
    assert.match(headers['x-dsh-call-id'], /^[0-9a-f-]{36}$/)
    assert.equal(headers['x-dsh-session-id'], leases[0]['x-dsh-session-id'])
    assert.equal(headers['x-dsh-agent-role'], 'main')
    assert.equal(headers['x-dsh-parent-agent-id'], undefined)
    assert.equal(headers['x-dsh-parent-session-id'], undefined)
    assert.equal(headers['x-dsh-root-session-id'], undefined)
    assert.equal(headers['x-dsh-turn-id'], undefined)
    assert.equal(headers['x-dsh-workspace'], workspace && encodeURIComponent(workspace))
  }
  return leases[0]
}

test('Antigravity reads live consent state within the launched workspace and session', async (t) => {
  const workspace = temporaryWorkspace(t)
  const { client, gateway, pid } = await connect(t, [], appCapabilities, {
    DSH_BLENDER_WORKSPACE: workspace,
  })
  const { tools } = await client.listTools()
  const core = listModelMcpTools()
  assert.deepEqual(tools.slice(0, core.length), core)
  assert.deepEqual(
    tools.slice(core.length).map((tool) => tool.name),
    ['blender_panel', 'blender_panel_state'],
  )
  await verifyReadOnlyPanelBoundary(client, gateway)
  assert.equal((await client.listResources()).resources[0].uri, panelUri)
  const callerIdentity = {
    hostId: `antigravity-pid-${pid}`,
    dshSessionId: 'app-session',
    agentId: 'antigravity',
    role: 'main',
    workspace,
  }
  const queries = []
  gateway.setHandler('GET /lease', (_, req) => {
    queries.push(new URL(req.url, 'http://localhost').searchParams)
    return {
      body: JSON.stringify({
        ok: true,
        requests: [
          { state: 'pending', handle: 'private-request', caller: callerIdentity },
          { state: 'approved', caller: callerIdentity },
          { state: 'pending', caller: { ...callerIdentity, dshSessionId: 'foreign' } },
        ],
        sessions: [{ id: 'test-session', crew_text: 'mesh worker', owner: callerIdentity }],
        resources: { instances: 1, limit: 2 },
        trace: {
          wired: true,
          context: { workspace, session_id: 'app-session' },
          effective: { source: 'workspace', level: 'metrics', errorsOnly: true },
          config: { workspace: { level: 'metrics', errorsOnly: true } },
          trace_dir: workspace,
        },
      }),
    }
  })
  const args = { dshSessionId: 'not-the-session', workspace: 'not-the-workspace' }
  const state = await client.callTool({ name: 'blender_panel_state', arguments: args })
  assert.equal(state.structuredContent.online, true)
  assert.equal(state.structuredContent.port, gateway.port)
  const projected = state.structuredContent.panel
  assert.equal(projected.requests.length, 1)
  assert.equal(projected.sessions[0].crew_text, 'mesh worker')
  assert.equal(projected.resources.instances, 1)
  assert.equal(projected.trace.effective.source, 'workspace')
  assert.equal(projected.trace.config.workspace.errorsOnly, true)
  assert.ok(!JSON.stringify(state).includes('private-request'))
  assert.ok(!JSON.stringify(state).includes('mcp 工作区'))
  const summary = await client.callTool({ name: 'blender_panel', arguments: args })
  assert.match(summary.content[0].text, /待批准请求 1 条/)
  assert.ok(!JSON.stringify(summary).includes(workspace))
  assert.ok(!JSON.stringify(summary).includes('private-request'))
  assert.equal(queries.length, 2)
  for (const query of queries) {
    assert.equal(query.get('action'), 'consent_panel')
    assert.equal(query.get('dshSessionId'), 'app-session')
    assert.equal(query.get('workspace'), workspace)
  }
  const caller = await readSessions(client, gateway, workspace)
  assert.equal(caller['x-dsh-host-id'], `antigravity-pid-${pid}`)
  assert.equal(caller['x-dsh-session-id'], 'app-session')
  assert.equal(caller['x-dsh-agent-id'], 'antigravity')
  const panel = await client.readResource({ uri: panelUri })
  assert.equal(
    panel.contents[0].text,
    readFileSync(new URL('./dist/panel.html', import.meta.url), 'utf8'),
  )
})

for (const [label, capabilities] of [
  ['plain', {}],
  ['UI-capable', appCapabilities],
]) {
  test(`generic mode serves the same tools but no panel for a ${label} client`, async (t) => {
    const workspace = label === 'plain' ? temporaryWorkspace(t) : undefined
    const { client, gateway, pid } = await connect(t, ['--profile=generic'], capabilities, {
      DSH_BLENDER_WORKSPACE: workspace ?? 'relative-workspace',
    })
    const { tools } = await client.listTools()
    assert.equal(tools.length, 7)
    assert.deepEqual(tools, listModelMcpTools())
    assert.equal(client.getServerCapabilities().resources, undefined)
    await assert.rejects(client.listResources(), { code: -32601 })
    await assert.rejects(client.readResource({ uri: panelUri }), { code: -32601 })
    for (const [name, args] of [
      ['blender_panel', {}],
      ['blender_panel_state', {}],
    ]) {
      const reply = await client.callTool({ name, arguments: args })
      assert.equal(reply.isError, true)
      assert.match(reply.content[0].text, /Unknown tool/)
    }
    assert.equal(gateway.requests.length, 0)

    await verifyReadOnlyPanelBoundary(client, gateway)
    const caller = await readSessions(client, gateway, workspace)
    assert.equal(caller['x-dsh-host-id'], `plugin-pid-${pid}`)
    assert.match(caller['x-dsh-session-id'], /^mcp-/)
    assert.equal(caller['x-dsh-agent-id'], 'mcp')
  })
}

test('an unknown profile never falls back to the panel', () => {
  const child = spawnSync(process.execPath, [entry, '--profile=typo'], {
    env: { DSH_BLENDER_TEST_NO_SPAWN: '1' },
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(child.status, 2)
  assert.match(child.stderr, /profile/)
})

test('Desktop opt-in without the actual Apps negotiation cannot edit Trace', async (t) => {
  const { client, gateway } = await connect(t, [desktopConfig], {
    extensions: { 'io.modelcontextprotocol/ui': {} },
  })
  await verifyReadOnlyPanelBoundary(client, gateway)
  assert.ok(!(await client.listTools()).tools.some(({ name }) => name === traceTool))
})

test('negotiated Desktop opt-in offers only Trace controls and trusts the owned Gateway', async (t) => {
  const { client, gateway } = await connect(t, [desktopConfig], appCapabilities)
  await verifyReadOnlyPanelBoundary(client, gateway, true)
  const tool = (await client.listTools()).tools.find(({ name }) => name === traceTool)
  assert.deepEqual(tool._meta.ui.visibility, ['app'])
  const callTrace = (args) => client.callTool({ name: traceTool, arguments: args })
  for (const target of ['target', 'dir', 'action', 'workspace', 'mode']) {
    assert.equal(
      (await callTrace({ scope: 'session', level: 'metrics', [target]: 'untrusted' })).isError,
      true,
    )
  }
  assert.equal(gateway.requests.length, 0)

  gateway.setHandler('POST /lease', (_, req) => {
    assert.match(req.headers['x-dsh-app-trace-key'], /^[a-f0-9]{64}$/)
    assert.equal(req.headers['x-dsh-session-id'], 'app-session')
    return { status: 403, body: JSON.stringify({ ok: false }) }
  })
  const result = await callTrace({ scope: 'session', level: 'metrics' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /当前 Gateway 不属于/)
  assert.deepEqual(gateway.requests[0].body, {
    action: 'mcp_app_trace_set',
    scope: 'session',
    level: 'metrics',
  })
})
