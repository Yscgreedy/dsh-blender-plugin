#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { PLUGIN_VERSION } from '../lib/constants.js'
import { resolveHttpPort } from '../lib/host/backend/index.js'
import { createGatewayLifecycle } from '../lib/host/backend/watchdog.js'
import { callModelMcpTool, listModelMcpTools } from '../lib/host/mcp-bridge.js'
import { workspacePayload, workspaceRoots } from '../lib/host/workspace.js'

const [profile = '--profile=antigravity', ...extraArgs] = process.argv.slice(2)
if (extraArgs.length || !['--profile=antigravity', '--profile=generic'].includes(profile)) {
  console.error('Usage: node mcp-server.mjs [--profile=antigravity|--profile=generic]')
  process.exit(2)
}

const PORT = resolveHttpPort()
const panel = profile === '--profile=antigravity' ? await import('./panel-tools.mjs') : null
const workspace = workspacePayload(workspaceRoots(undefined)) ?? undefined
const principal =
  profile === '--profile=generic'
    ? {
        hostId: `plugin-pid-${process.pid}`,
        dshSessionId: `mcp-${randomUUID()}`,
        agentId: 'mcp',
        role: 'main',
      }
    : {
        hostId: `antigravity-pid-${process.pid}`,
        dshSessionId: process.env.ANTIGRAVITY_SESSION_ID || `antigravity-mcp-${process.pid}`,
        agentId: 'antigravity',
        role: 'main',
      }

const server = new Server(
  { name: 'dsh-blender-mcp', version: PLUGIN_VERSION },
  { capabilities: panel ? { tools: {}, resources: {} } : { tools: {} } },
)
panel?.registerPanelResources(server)
const tools = [...listModelMcpTools(), ...(panel?.PANEL_TOOLS ?? [])]
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const { name, arguments: args = {} } = params
  const caller = { ...principal, workspace, callId: randomUUID() }
  if (panel?.PANEL_TOOLS.some((tool) => tool.name === name)) {
    return panel.callPanelTool(PORT, name, args, caller)
  }
  return callModelMcpTool(name, args, { port: PORT, caller, cwd: workspace, signal })
})

const lifecycle =
  process.env.DSH_BLENDER_TEST_NO_SPAWN !== '1'
    ? createGatewayLifecycle({
        port: PORT,
        autoStart: true,
        refreshManifest: true,
        unrefTimer: true,
      })
    : null

function cleanup() {
  lifecycle?.stop()
}

process.on('SIGINT', () => {
  cleanup()
  process.exit(0)
})
process.on('SIGTERM', () => {
  cleanup()
  process.exit(0)
})
process.stdin.on('close', () => {
  cleanup()
})

const transport = new StdioServerTransport()
await server.connect(transport)
