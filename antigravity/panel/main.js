import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps'
import presenter from '../../src/client/panel-model.js'

const root = document.getElementById('root')
const app = new App({ name: 'Blender 会话', version: __PLUGIN_VERSION__ }, {})
let poll
let saving = false
let saveMessage = ''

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
      <div class="muted">在原生 DSH 会话面板或现有本地人工批准流程处理；Antigravity 不处理人工批准。</div>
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

function selectTrace(scope, field, current, values, label) {
  const options = Object.entries(values)
    .map(
      ([value, label]) =>
        `<option value="${value}" ${value === current ? 'selected' : ''}>${label}</option>`,
    )
    .join('')
  return `<select aria-label="${label}" data-scope="${scope}" data-field="${field}">${options}</select>`
}

function traceRow(scope, label, scopeConfig, editable, available) {
  let controls = available ? scopeLabel(scopeConfig) : '未指定'
  if (available && editable) {
    const levels = {
      ...(scope === 'global' ? {} : { inherit: '继承' }),
      off: 'off',
      metrics: 'metrics',
      diagnostic: 'diagnostic',
      full: 'full',
    }
    const filters = {
      ...(scope === 'global' ? {} : { inherit: '继承' }),
      false: '全部',
      true: '仅异常',
    }
    const errors = scopeConfig?.errorsOnly
    controls =
      selectTrace(scope, 'level', scopeConfig?.level || 'inherit', levels, label + ' Trace 级别') +
      selectTrace(
        scope,
        'errorsOnly',
        errors == null ? 'inherit' : String(errors),
        filters,
        label + ' Trace 过滤',
      )
  }
  return `<tr><th>${label}</th><td>${controls}</td></tr>`
}

function traceSettings(view, trace, desktopTrace) {
  if (!trace) return '<div class="card">Trace 状态不可用</div>'
  const { config, effectiveLabel, wired } = view.trace
  const editable = wired && desktopTrace === 'editable'
  return `<div class="card">
    <div class="row">
      <div class="title">Trace · ${editable ? '可编辑' : '只读'}</div>
      <span class="badge">${wired ? esc(effectiveLabel) : '控制器未接入'}</span>
    </div>
    <table><tbody>
      ${traceRow('session', '本会话', config.session, editable, true)}
      ${traceRow('workspace', '本工作区', config.workspace, editable, trace.hasWorkspace)}
      ${traceRow('global', '全局', config.global, editable, true)}
    </tbody></table>
    ${editable ? '<div class="muted">更改立即生效；全局设置影响此 Gateway。</div>' : ''}
    ${desktopTrace === 'other-gateway' ? '<div class="muted">当前 Gateway 未授权此 Desktop 进程编辑。</div>' : ''}
    <div class="muted" role="status">${esc(saveMessage)}</div>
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
        traceSettings(view, panel.trace, state.desktopTrace)
      : '<div class="banner-err">暂时无法读取会话状态，待批准数量未知。</div>')
  document.getElementById('btn-refresh').addEventListener('click', refreshState)
}

root.addEventListener('change', async (event) => {
  const control = event.target
  const { scope, field } = control.dataset || {}
  if (!scope || saving) return
  saving = true
  for (const select of root.querySelectorAll('select[data-scope]')) select.disabled = true
  try {
    const value =
      field === 'level'
        ? control.value
        : control.value === 'inherit'
          ? null
          : control.value === 'true'
    const result = await app.callServerTool({
      name: 'blender_panel_trace_configure',
      arguments: { scope, [field]: value },
    })
    saveMessage = result?.content?.[0]?.text || '没有收到 Trace 配置回执。'
  } catch {
    saveMessage = '未能确认 Trace 设置是否更新。'
  } finally {
    await poll
    saving = false
    void refreshState()
  }
})

function refreshState() {
  if (poll || saving) return
  poll = readState().finally(() => {
    poll = undefined
  })
}

async function readState() {
  try {
    const result = await app.callServerTool({ name: 'blender_panel_state', arguments: {} })
    if (!saving) render(result?.isError ? null : result?.structuredContent)
  } catch {
    if (!saving) render(null)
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
  setInterval(() => {
    if (!document.activeElement?.matches('select[data-scope]')) void refreshState()
  }, 3000)
}

void boot().catch(() => render(null))
