#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

import { PLUGIN_VERSION } from '../lib/constants.js'
import { base, ensureBackend, probe, resolveHttpPort } from '../lib/host/backend/index.js'
import { createGatewayLifecycle } from '../lib/host/backend/watchdog.js'
import { callModelMcpTool, listModelMcpTools } from '../lib/host/mcp-bridge.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PANEL_URI = 'ui://dsh-blender/panel.html'
const PORT = resolveHttpPort()

const CALLER = {
  hostId: `antigravity-pid-${process.pid}`,
  dshSessionId: process.env.ANTIGRAVITY_SESSION_ID || `antigravity-mcp-${process.pid}`,
  agentId: 'antigravity',
  role: 'main',
}

async function fetchJsonNoIdentity(urlPath, init) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 8000)
  try {
    const res = await fetch(base(PORT) + urlPath, { ...(init || {}), signal: ac.signal })
    const text = await res.text()
    try {
      return { status: res.status, ok: res.ok, body: JSON.parse(text) }
    } catch {
      return { status: res.status, ok: res.ok, body: { raw: text.slice(0, 500) } }
    }
  } finally {
    clearTimeout(timer)
  }
}

async function collectPanelState(includeFrame = false) {
  const online = await probe(PORT)
  if (!online) {
    return {
      online: false,
      port: PORT,
      health: {},
      hostState: {},
      panel: {
        policy: { mode: 'manual', source: 'default', locked: false },
        pending: [],
        claims: [],
      },
      jobs: [],
      frameBase64: null,
    }
  }

  const [healthRes, hostStateRes, panelRes, jobsRes] = await Promise.all([
    fetchJsonNoIdentity('/health').catch(() => ({ body: {} })),
    fetchJsonNoIdentity('/host/state').catch(() => ({ body: {} })),
    fetchJsonNoIdentity('/lease?action=consent_panel').catch(() => ({ body: {} })),
    fetchJsonNoIdentity('/host/jobs?limit=20').catch(() => ({ body: {} })),
  ])

  let frameBase64 = null
  if (includeFrame) {
    try {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 5000)
      const r = await fetch(base(PORT) + '/frame.png?size=480', { signal: ac.signal })
      clearTimeout(timer)
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer())
        if (buf.length > 0 && buf.length < 700 * 1024) {
          frameBase64 = buf.toString('base64')
        }
      }
    } catch {
      frameBase64 = null
    }
  }

  const jobsBody = jobsRes.body && typeof jobsRes.body === 'object' ? jobsRes.body : {}
  const jobs = Array.isArray(jobsBody.jobs) ? jobsBody.jobs : []

  return {
    online: true,
    port: PORT,
    health: healthRes.body || {},
    hostState: hostStateRes.body || {},
    panel: panelRes.body || {},
    jobs,
    frameBase64,
  }
}

const PANEL_TOOLS = [
  {
    name: 'blender_panel',
    title: 'Blender 会话',
    description:
      '打开 Blender 会话监控与审批面板（查看 Gateway 状态、virtual-gui 审批请求、策略切换、会话占用、作业与视口预览）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: { resourceUri: PANEL_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Blender 会话' },
          { type: 'global', title: 'Blender 会话' },
        ],
      },
    },
  },
  {
    name: 'blender_panel_state',
    description: 'App-only: read live Blender Gateway health, consent panel, and job state.',
    inputSchema: {
      type: 'object',
      properties: {
        includeFrame: { type: 'boolean' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'blender_panel_decide',
    description: 'App-only: approve or deny a pending virtual-gui consent request.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['consent_approve', 'consent_deny'] },
        requestId: { type: 'string' },
      },
      required: ['action', 'requestId'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'blender_panel_policy',
    description: 'App-only: update virtual-gui consent policy (manual | auto | deny).',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['manual', 'auto', 'deny'] },
      },
      required: ['mode'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
]

const TOOLS = [...listModelMcpTools(), ...PANEL_TOOLS]

const server = new Server(
  { name: 'dsh-blender-mcp', version: PLUGIN_VERSION },
  { capabilities: { tools: {}, resources: {} } },
)

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: PANEL_URI,
      name: 'Blender 会话面板',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}))

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== PANEL_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`)
  }
  const htmlPath = process.env.DSH_BLENDER_PANEL_HTML || path.join(HERE, 'dist', 'panel.html')
  const html = readFileSync(htmlPath, 'utf8')
  return {
    contents: [
      {
        uri: PANEL_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  }
})

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name
  const args =
    request.params.arguments && typeof request.params.arguments === 'object'
      ? request.params.arguments
      : {}

  if (name === 'blender_panel') {
    await ensureBackend(PORT).catch(() => false)
    const state = await collectPanelState(false)
    return {
      content: [
        {
          type: 'text',
          text: state.online
            ? `Blender Gateway 在线（127.0.0.1:${PORT}），待批准请求 ${Array.isArray(state.panel?.pending) ? state.panel.pending.length : 0} 条。`
            : `Blender Gateway 离线（127.0.0.1:${PORT}）。`,
        },
      ],
      structuredContent: state,
    }
  }

  if (name === 'blender_panel_state') {
    const state = await collectPanelState(Boolean(args.includeFrame))
    return {
      content: [{ type: 'text', text: state.online ? 'ok' : 'offline' }],
      structuredContent: state,
    }
  }

  if (name === 'blender_panel_decide') {
    const action = String(args.action || '')
    const requestId = String(args.requestId || '')
    if (!['consent_approve', 'consent_deny'].includes(action) || !requestId) {
      return { isError: true, content: [{ type: 'text', text: 'invalid decide params' }] }
    }
    const res = await fetchJsonNoIdentity('/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, requestId, source: 'antigravity-panel' }),
    })
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(res.body) }],
      structuredContent: res.body,
    }
  }

  if (name === 'blender_panel_policy') {
    const mode = String(args.mode || '')
    if (!['manual', 'auto', 'deny'].includes(mode)) {
      return { isError: true, content: [{ type: 'text', text: 'invalid policy mode' }] }
    }
    const res = await fetchJsonNoIdentity('/lease', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'consent_policy_set', mode }),
    })
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: JSON.stringify(res.body) }],
      structuredContent: res.body,
    }
  }

  return callModelMcpTool(name, args, { port: PORT, caller: CALLER, cwd: process.cwd() })
})

const lifecycle =
  process.env.DSH_BLENDER_TEST_NO_SPAWN !== '1'
    ? createGatewayLifecycle({ port: PORT, autoStart: true, refreshManifest: true, unrefTimer: true })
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
