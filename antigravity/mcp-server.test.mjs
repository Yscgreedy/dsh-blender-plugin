import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { PLUGIN_VERSION } from '../lib/constants.js'
import { listModelMcpTools } from '../lib/host/mcp-bridge.js'
import { startFakeBackend } from '../tests/helpers/fake-backend.mjs'

const entry = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
const panelUri = 'ui://dsh-blender/panel.html'
const appCapabilities = {
  extensions: {
    'io.modelcontextprotocol/ui': {},
    'com.google.antigravity/ui': { entrypoints: ['aux_pane', 'global'] },
  },
}

async function connect(t, args, capabilities) {
  const gateway = await startFakeBackend()
  t.after(() => gateway.close())
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    env: {
      DSH_BLENDER_TEST_NO_SPAWN: '1',
      DSH_BLENDER_GATEWAY_PORT: String(gateway.port),
      ANTIGRAVITY_SESSION_ID: 'app-session',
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

async function readSession(client, gateway) {
  let caller
  gateway.setHandler('POST /lease', (_, req) => {
    caller = req.headers
    return { body: JSON.stringify({ ok: true, sessions: [] }) }
  })
  const result = await client.callTool({
    name: 'blender_session',
    arguments: { action: 'list', hostId: 'not-the-host', agentId: 'not-the-agent' },
  })
  assert.equal(result.isError, false)
  assert.ok(result.content.some((block) => block.text?.includes('SESSION list')))
  return caller
}

test('the Antigravity entry still serves its built panel and the shared tools', async (t) => {
  const { client, gateway, pid } = await connect(t, [], appCapabilities)
  const { tools } = await client.listTools()
  const core = listModelMcpTools()
  assert.deepEqual(tools.slice(0, core.length), core)
  assert.deepEqual(
    tools.slice(core.length).map((tool) => tool.name),
    ['blender_panel', 'blender_panel_state', 'blender_panel_decide', 'blender_panel_policy'],
  )
  assert.equal((await client.listResources()).resources[0].uri, panelUri)
  const state = await client.callTool({ name: 'blender_panel_state', arguments: {} })
  assert.equal(state.structuredContent.online, true)
  assert.equal(state.structuredContent.port, gateway.port)
  const caller = await readSession(client, gateway)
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
    const { client, gateway, pid } = await connect(t, ['--profile=generic'], capabilities)
    const { tools } = await client.listTools()
    assert.equal(tools.length, 7)
    assert.deepEqual(tools, listModelMcpTools())
    assert.equal(client.getServerCapabilities().resources, undefined)
    await assert.rejects(client.listResources(), { code: -32601 })
    await assert.rejects(client.readResource({ uri: panelUri }), { code: -32601 })
    for (const [name, args] of [
      ['blender_panel', {}],
      ['blender_panel_state', {}],
      ['blender_panel_decide', { action: 'consent_deny', requestId: 'fixture' }],
      ['blender_panel_policy', { mode: 'deny' }],
    ]) {
      const reply = await client.callTool({ name, arguments: args })
      assert.equal(reply.isError, true)
      assert.match(reply.content[0].text, /Unknown tool/)
    }
    assert.equal(gateway.requests.length, 0)

    const caller = await readSession(client, gateway)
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
