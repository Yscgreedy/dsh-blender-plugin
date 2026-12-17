import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { base, ensureBackend } from '../lib/host/backend/index.js'
import { callerHeaders, EXEC_CTX } from '../lib/host/exec-context.js'

const PANEL_URI = 'ui://dsh-blender/panel.html'

export const PANEL_TOOLS = [
  {
    name: 'blender_panel',
    title: 'Blender 会话',
    description:
      '打开只读 Blender 会话面板，查看 Gateway、待批准请求、策略、会话归属、Trace、作业统计。',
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
      properties: {},
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
]

export function registerPanelResources(server) {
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
    const htmlPath =
      process.env.DSH_BLENDER_PANEL_HTML || path.join(import.meta.dirname, 'dist', 'panel.html')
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
}

async function readGateway(port, endpoint, headers) {
  try {
    const response = await fetch(base(port) + endpoint, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return null
    const body = await response.json()
    return body?.ok === true ? body : null
  } catch {
    return null
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function traceScope(scope) {
  if (!scope) return null
  const level = ['off', 'metrics', 'diagnostic', 'full', 'inherit'].includes(scope.level)
    ? scope.level
    : null
  return { level, errorsOnly: typeof scope.errorsOnly === 'boolean' ? scope.errorsOnly : null }
}

function traceSummary(trace, caller) {
  const effective = traceScope(trace?.effective)
  if (!effective?.level || !trace.config) return null
  const source = trace.effective.source
  return {
    wired: trace.wired === true,
    hasWorkspace: Boolean(caller.workspace && trace.context?.workspace),
    effective: {
      ...effective,
      source: ['session', 'workspace', 'global'].includes(source) ? source : 'default',
    },
    config: {
      session: traceScope(trace.config.session),
      workspace: caller.workspace ? traceScope(trace.config.workspace) : null,
      global: traceScope(trace.config.global),
    },
  }
}

function projectPanel(raw, caller) {
  if (!Array.isArray(raw?.requests) || !Array.isArray(raw.sessions)) return null
  // consent_panel uses the session for annotation, not filtering. Never send the full book to MCP.
  const mine = (who) =>
    who?.hostId === caller.hostId &&
    who.dshSessionId === caller.dshSessionId &&
    who.agentId === caller.agentId &&
    who.role === caller.role
  const identity = { agentId: caller.agentId, role: caller.role, dshSessionId: '当前' }
  const { policy, resources } = raw
  return {
    ok: true,
    ts: count(raw.ts),
    policy: policy?.mode && {
      mode: policy.mode,
      source: policy.source,
      auto: policy.auto === true,
      locked: policy.locked === true,
    },
    resources: resources && {
      instances: count(resources.instances),
      limit: count(resources.limit),
      ready_instances: count(resources.ready_instances),
      low_resource: resources.low_resource === true,
    },
    requests: raw.requests
      .filter((row) => row?.state === 'pending' && mine(row.caller))
      .map((row) => ({
        state: row.state,
        caller: identity,
        expires_at: count(row.expires_at),
        expires_in_ms: count(row.expires_in_ms),
      })),
    sessions: raw.sessions
      .filter((row) => mine(row?.owner))
      .map(({ id, kind, instanceId, status, crew_text }) => ({
        id,
        kind,
        instanceId,
        status,
        crew_text,
        owner: identity,
        is_mine: true,
      })),
    trace: traceSummary(raw.trace, caller),
  }
}

async function readState(port, caller, detailed) {
  const headers = EXEC_CTX.run({ caller }, callerHeaders)
  const health = await readGateway(port, '/health', headers)
  if (!health) return { online: false, port, panel: null }
  // The existing browser read endpoint has no agent route. Only this fixed GET may use it.
  const query = new URLSearchParams({ action: 'consent_panel', dshSessionId: caller.dshSessionId })
  if (caller.workspace) query.set('workspace', caller.workspace)
  const [raw, jobs] = await Promise.all([
    readGateway(port, '/lease?' + query),
    detailed ? readGateway(port, '/host/jobs?limit=1', headers) : null,
  ])
  const backend = health.backend
  return {
    online: true,
    port,
    health: {
      pid: count(backend?.pid),
      uptimeMs: count(backend?.uptimeMs),
      rssMB: count(backend?.rssMB),
    },
    panel: projectPanel(raw, caller),
    jobs: { running: count(jobs?.running), total: count(jobs?.total) },
  }
}

export async function callPanelTool(port, name, _args, caller) {
  if (!PANEL_TOOLS.some((tool) => tool.name === name))
    throw new Error('Unknown panel tool: ' + name)
  if (!caller?.hostId || !caller.dshSessionId || !caller.agentId || !caller.role) {
    throw new Error('Missing panel caller')
  }
  const detailed = name === 'blender_panel_state'
  if (!detailed) await ensureBackend(port).catch(() => false)
  const state = await readState(port, caller, detailed)
  const pendingCount = state.panel?.requests.length ?? null
  const text = !state.online
    ? 'Blender Gateway 离线。'
    : pendingCount === null
      ? 'Blender Gateway 在线，无法读取会话面板。'
      : 'Blender Gateway 在线，本会话待批准请求 ' + pendingCount + ' 条。'
  return {
    content: [{ type: 'text', text }],
    structuredContent: detailed ? state : { online: state.online, port, pendingCount },
  }
}
