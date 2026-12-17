import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import presenter from '../../src/client/panel-model.js'

const root = document.getElementById('root')
const app = new App({ name: 'Blender 会话', version: __PLUGIN_VERSION__ }, {})
let polling = false

function esc(value) {
  return String(value ?? '—')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function formatUptime(ms) {
  if (ms == null) return '—'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
}

function header(state) {
  const { online, port, health, jobs } = state
  return `<div class="card">
    <div class="row">
      <div class="title">
        <span class="dot ${online ? 'ok' : 'err'}"></span>
        Blender Gateway <span class="badge">${online ? '在线' : online === false ? '离线' : '未知'}</span>
      </div>
      <button id="btn-refresh">刷新</button>
    </div>
    ${
      online
        ? `<div class="muted">
      端口 ${esc(port)} · PID ${esc(health?.pid)} · 运行 ${esc(formatUptime(health?.uptimeMs))}
      · 内存 ${esc(health?.rssMB)} MB · 运行中作业 / 总计 ${esc(jobs?.running)} / ${esc(jobs?.total)}
    </div>`
        : ''
    }
  </div>`
}

function requests(view, policy) {
  const cards = view.pending
    .map(
      (card) => `
    <div class="req-card">
      <div class="row">
        <strong>${esc(card.action)}</strong>
        <span class="badge">剩余 ${esc(card.remainingLabel)}</span>
      </div>
      <div class="muted">${esc(card.who)}</div>
    </div>`,
    )
    .join('')
  return `
    ${view.autoBanner ? `<div class="banner-warn">${esc(view.autoBanner)}</div>` : ''}
    <div class="card">
      <div class="row">
        <div class="title">本会话待批准请求（${view.pendingCount}）</div>
        <span class="muted">策略：${policy ? esc(view.policyLabel) : '未知'}${view.policy.locked ? ' · 已锁定' : ''}</span>
      </div>
      ${cards}
      <div class="muted">在原生 DSH 会话面板或现有本地人工批准流程处理；Antigravity 此处只读。</div>
    </div>`
}

function sessions(view, resources) {
  const rows = view.rows
    .map(
      (row) => `
    <tr>
      <td><code>${esc(row.instanceId || row.id)}</code><br>${esc(row.kind)}</td>
      <td>${esc(row.ownerAgent)} · ${esc(row.ownerRole)}</td>
      <td>${esc(row.status)}</td>
    </tr>
    ${row.crewText ? `<tr><td colspan="3" class="muted">协作：${esc(row.crewText)}</td></tr>` : ''}
  `,
    )
    .join('')
  return `<div class="card">
    <div class="row">
      <div class="title">当前归属（${view.claimCount}）</div>
      <span class="muted">Gateway：${resources?.instances != null && resources.limit != null ? esc(view.resourceLabel) : '实例数未知'} · 就绪 ${esc(resources?.ready_instances)}</span>
    </div>
    ${
      rows
        ? `<table>
      <thead><tr><th>实例 / 类型</th><th>持有者</th><th>状态</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`
        : '<div class="muted">本会话未认领实例。</div>'
    }
  </div>`
}

function scopeLabel(scope) {
  const errors = scope?.errorsOnly
  return (
    esc(scope?.level || 'inherit') + (errors == null ? '' : errors ? ' · 仅异常' : ' · 不限异常')
  )
}

function traceSettings(view, trace) {
  if (!trace) return '<div class="card">Trace 状态不可用</div>'
  const { config, effectiveLabel, wired } = view.trace
  return `<div class="card">
    <div class="row">
      <div class="title">Trace · 只读</div>
      <span class="badge">${wired ? esc(effectiveLabel) : '控制器未接入'}</span>
    </div>
    <table>
      <tbody>
        <tr><th>本会话</th><td>${scopeLabel(config.session)}</td></tr>
        <tr><th>本工作区</th><td>${trace.hasWorkspace ? scopeLabel(config.workspace) : '未指定'}</td></tr>
        <tr><th>全局</th><td>${scopeLabel(config.global)}</td></tr>
      </tbody>
    </table>
  </div>`
}

function render(state) {
  const panel = state?.panel
  const view = panel?.ok && presenter.panelModel(panel)
  root.innerHTML =
    header(state || {}) +
    (view
      ? requests(view, panel.policy) +
        sessions(view, panel.resources) +
        traceSettings(view, panel.trace)
      : '<div class="banner-err">暂时无法读取会话状态，待批准数量未知。</div>')
  document.getElementById('btn-refresh').addEventListener('click', refreshState)
}

async function refreshState() {
  if (polling) return
  polling = true
  try {
    const result = await app.callServerTool({ name: 'blender_panel_state', arguments: {} })
    render(result?.isError ? null : result?.structuredContent)
  } catch {
    render(null)
  } finally {
    polling = false
  }
}

function applyContext(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}

app.ontoolresult = refreshState
app.onhostcontextchanged = applyContext

async function boot() {
  await app.connect()
  applyContext(app.getHostContext())
  void refreshState()
  setInterval(refreshState, 3000)
}

void boot().catch(() => render(null))
