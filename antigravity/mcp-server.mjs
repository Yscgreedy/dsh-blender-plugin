#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { PLUGIN_VERSION } from '../lib/constants.js'
import { resolveHttpPort } from '../lib/host/backend/index.js'
import { setGatewayAppTraceKey } from '../lib/host/backend/spawn.js'
import { createGatewayLifecycle } from '../lib/host/backend/watchdog.js'
import { callModelMcpTool, listModelMcpTools } from '../lib/host/mcp-bridge.js'
import { workspacePayload, workspaceRoots } from '../lib/host/workspace.js'

import { APP_TRACE_TOOL, appTraceClient, desktopAppCapabilities } from './app-trace.mjs'

const [profile = '--profile=antigravity', ...extraArgs] = process.argv.slice(2)
const desktopConfig = profile === '--profile=antigravity-desktop-config'
const generic = profile === '--profile=generic'
if (extraArgs.length || (!desktopConfig && !generic && profile !== '--profile=antigravity')) {
  console.error(
    'Usage: node mcp-server.mjs [--profile=antigravity|--profile=generic|--profile=antigravity-desktop-config]',
  )
  process.exit(2)
}

const PORT = resolveHttpPort()
const panel = generic ? null : await import('./panel-tools.mjs')
const appTrace = desktopConfig
  ? (() => {
      const key = randomBytes(32).toString('hex')
      setGatewayAppTraceKey(key)
      return appTraceClient(PORT, key)
    })()
  : null
const workspace = workspacePayload(workspaceRoots(undefined)) ?? undefined
const principal = generic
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
let initializedForDesktop
server.oninitialized = () => {
  initializedForDesktop ??= desktopConfig && desktopAppCapabilities(server.getClientCapabilities())
}
panel?.registerPanelResources(server)
const tools = [...listModelMcpTools(), ...(panel?.PANEL_TOOLS ?? [])]
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: initializedForDesktop ? [...tools, APP_TRACE_TOOL] : tools,
}))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
  const { name, arguments: args = {} } = params
  const caller = { ...principal, workspace, callId: randomUUID() }
  if (initializedForDesktop && name === APP_TRACE_TOOL.name) {
    return appTrace.configure(caller, args, signal)
  }
  if (panel?.PANEL_TOOLS.some((tool) => tool.name === name)) {
    const result = await panel.callPanelTool(PORT, name, args, caller)
    if (
      name === 'blender_panel_state' &&
      initializedForDesktop &&
      result.structuredContent.online
    ) {
      result.structuredContent.desktopTrace = (await appTrace.available(caller, signal))
        ? 'editable'
        : 'other-gateway'
    }
    return result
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
        ownChildOnly: desktopConfig,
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
