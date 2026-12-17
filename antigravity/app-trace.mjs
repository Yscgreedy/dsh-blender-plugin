import { base } from '../lib/host/backend/index.js'
import { EXEC_CTX, callerHeaders } from '../lib/host/exec-context.js'

export const APP_TRACE_TOOL = {
  name: 'blender_panel_trace_configure',
  description: 'App-only: change Trace settings for this session, configured workspace or Gateway.',
  inputSchema: {
    type: 'object',
    required: ['scope'],
    additionalProperties: false,
    properties: {
      scope: { type: 'string', enum: ['session', 'workspace', 'global'] },
      level: { type: 'string', enum: ['inherit', 'off', 'metrics', 'diagnostic', 'full'] },
      errorsOnly: { type: ['boolean', 'null'] },
    },
  },
  _meta: { ui: { visibility: ['app'] } },
}

export function desktopAppCapabilities(capabilities) {
  const extensions = capabilities?.extensions
  const apps = extensions?.['io.modelcontextprotocol/ui']
  const entrypoints = extensions?.['com.google.antigravity/ui']?.entrypoints
  return (
    apps != null &&
    typeof apps === 'object' &&
    !Array.isArray(apps) &&
    Array.isArray(entrypoints) &&
    entrypoints.includes('aux_pane') &&
    entrypoints.includes('global')
  )
}

export function appTraceClient(port, key) {
  async function request(caller, patch, signal) {
    const headers = EXEC_CTX.run({ caller }, callerHeaders)
    const timeout = AbortSignal.timeout(5000)
    try {
      const result = await fetch(
        base(port) + (patch ? '/lease' : '/lease?action=mcp_app_trace_status'),
        {
          method: patch ? 'POST' : 'GET',
          headers: { ...headers, 'x-dsh-app-trace-key': key, 'content-type': 'application/json' },
          body: patch ? JSON.stringify({ ...patch, action: 'mcp_app_trace_set' }) : undefined,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          redirect: 'error',
        },
      )
      return result.ok && (await result.json()).ok === true
        ? 200
        : result.status === 200
          ? 502
          : result.status
    } catch {
      return 502
    }
  }
  return {
    async available(caller, signal) {
      return (await request(caller, null, signal)) === 200
    },
    async configure(caller, patch, signal) {
      if (
        Object.keys(patch).some(
          (name) => !Object.hasOwn(APP_TRACE_TOOL.inputSchema.properties, name),
        )
      ) {
        return { isError: true, content: [{ type: 'text', text: '不支持的 Trace 配置字段。' }] }
      }
      const status = await request(caller, patch, signal)
      const text =
        status === 200
          ? 'Trace 配置已更新。'
          : status === 403
            ? '当前 Gateway 不属于这个 Desktop 配置进程。'
            : status === 400
              ? 'Trace 范围或级别无效。'
              : '无法更新 Trace 配置。'
      return { isError: status !== 200, content: [{ type: 'text', text }] }
    },
  }
}
