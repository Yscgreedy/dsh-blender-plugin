'use strict'

var env = require('./env.js')
var opsModel = require('./ops-model.js')
var uiKit = require('./ui-kit.js')

var DEFAULT_BACKEND = env.DEFAULT_BACKEND
var jobTone = opsModel.jobTone
var gatewayLine = opsModel.gatewayLine
var panelOpsModel = opsModel.panelOpsModel
var PANEL_STYLE = uiKit.PANEL_STYLE
var pill = uiKit.pill
var alertBox = uiKit.alertBox
var kvRow = uiKit.kvRow
var caller = uiKit.caller
var buttonMaker = uiKit.buttonMaker

/** 一条作业行：短 id · kind · 状态胶囊 · 耗时 · 日志按钮。 */
function jobRowTree(h, view, row) {
  var r = row && typeof row === 'object' ? row : {}
  var id = String(r.id || '')
  return h(
    'div',
    { key: 'job-' + (id || r.short), style: PANEL_STYLE.row },
    h('span', { style: PANEL_STYLE.cellStrong }, r.short),
    h('span', { style: PANEL_STYLE.meta }, r.kind),
    pill(h, jobTone(r.status), r.statusLabel, 'job-status'),
    h('span', { style: PANEL_STYLE.meta }, r.msLabel),
    buttonMaker(h)(null, caller(view.onJobLog, id), '日志', '', { 'data-job': id }),
  )
}

/** 作业日志尾部（stdout + stderr）。 */
function jobLogTree(h, view, log) {
  var l = log && typeof log === 'object' ? log : {}
  var kids = [
    h(
      'div',
      { key: 'job-log-title', style: PANEL_STYLE.cardTitle },
      '作业日志 ' + String(l.short || l.id || ''),
    ),
  ]
  if (l.error) kids.push(alertBox(h, 'err', l.error, 'job-log-err'))
  kids.push(h('pre', { key: 'job-log-pre', style: PANEL_STYLE.pre }, String(l.text || '')))
  kids.push(buttonMaker(h)('job-log-close', view.onJobLogClose, '关闭日志'))
  return h('div', { key: 'job-log', style: PANEL_STYLE.card }, kids)
}

/** 诊断结果：版本 / addon / Blender / 修法 / 下一步 / 配置摘要（文案在 panelOpsModel 里拼好）。 */
function diagnosticsTree(h, view, om) {
  var dg = om.diagnostics
  if (!dg)
    return [
      h(
        'div',
        { key: 'diag-hint', style: PANEL_STYLE.meta },
        '点「运行诊断」取 /status + /doctor：版本自证、addon 就绪、缺失前提、配置与修法（只读，不 spawn 任何进程）',
      ),
    ]
  var kids = [kvRow(h, '插件', dg.headLine, 'diag-line')]
  if (dg.blenderLine) kids.push(kvRow(h, 'Blender', dg.blenderLine, 'diag-blender'))
  if (dg.error) kids.push(alertBox(h, 'err', dg.error, 'diag-err'))
  if (dg.summary) kids.push(alertBox(h, 'warn', dg.summary, 'diag-summary'))
  if (dg.fix) kids.push(kvRow(h, '修法', dg.fix, 'diag-fix'))
  for (var i = 0; i < dg.nextActions.length; i++)
    kids.push(
      kvRow(
        h,
        '下一步 ' + (i + 1),
        String(dg.nextActions[i]).slice(0, 160),
        'diag-next-' + i,
        PANEL_STYLE.mono,
      ),
    )
  for (var k = 0; k < dg.configRows.length; k++)
    kids.push(
      kvRow(h, dg.configRows[k].label, dg.configRows[k].value, 'diag-cfg-' + k, PANEL_STYLE.mono),
    )
  return kids
}

/**
 * 运维区（连接 / 通道 · 作业 · 诊断 · 设置）。只读，动作只有：刷新、看日志、跑诊断、
 * 改本机后端地址/轮询间隔。没有 attach / release / grant 这类会动会话所有权的按钮。
 * 每块都是「标题行（标题 + 状态胶囊 + 动作）→ 正文」：先看状态，再看细节。
 */
function opsTree(h, view, opsData) {
  var om = opsData && typeof opsData === 'object' ? opsData : panelOpsModel(null, Date.now())
  var busy = view.busy || ''
  var conn = om.connection || {}
  var btn = buttonMaker(h)
  var out = []
  /** 字段行：没有值就不占一行（读不到的那份快照不该留下一排空白）。 */
  var fact = function (label, value, key, valueStyle) {
    return value ? kvRow(h, label, value, 'ops-fact-' + key, valueStyle) : null
  }
  var toggle = function (action, onClick, open) {
    return btn(action, onClick, open ? '收起' : '展开')
  }
  var head = function (key, title, tone, label, button) {
    return h(
      'div',
      { key: key, style: PANEL_STYLE.sectionHead },
      h('span', { style: PANEL_STYLE.sectionTitle }, title),
      pill(h, tone, label, key + '-tone'),
      button,
    )
  }

  var connKids = [
    head(
      'ops-conn',
      '连接 / 通道',
      conn.tone,
      conn.toneLabel,
      btn('ops-refresh', view.onRefresh, '刷新', busy === 'ops' ? '刷新中…' : ''),
    ),
  ]
  // 状态胶囊 + 字段行只在读到过快照时出现：没连上时一排空值只会让人以为面板坏了。
  if (om.ready) {
    connKids.push(
      h(
        'div',
        { key: 'ops-states', style: PANEL_STYLE.states },
        (conn.states || []).map(function (s) {
          return pill(h, s.tone, s.text, s.key)
        }),
      ),
      fact('后端', conn.backendLabel, 'backend', PANEL_STYLE.mono),
      fact('来源', conn.backendSourceLabel, 'source'),
      fact('Gateway', gatewayLine(conn), 'gateway'),
      fact('插件', [conn.pluginVersion, conn.provenance].filter(Boolean).join(' · '), 'plugin'),
      fact('最后命令', conn.lastCmd, 'last-cmd', PANEL_STYLE.mono),
      fact('租约', conn.leaseLabel, 'lease'),
      fact('渲染', conn.renderBusy ? conn.renderLabel : '', 'render'),
    )
  }
  for (var p = 0; p < (om.problems || []).length; p++)
    connKids.push(alertBox(h, 'err', om.problems[p], 'ops-prob-' + p))
  out.push(h('div', { key: 'ops-conn', style: PANEL_STYLE.section }, connKids))

  var diag = om.diagnostics
  var jobKids = [
    head(
      'ops-jobs',
      '作业',
      om.jobs.running > 0 ? 'info' : 'idle',
      om.jobs.label,
      toggle('ops-jobs-toggle', view.onToggleOps, view.opsOpen),
    ),
  ]
  if (view.opsOpen) {
    var rows = (om.jobs && om.jobs.rows) || []
    if (!rows.length)
      jobKids.push(
        h(
          'div',
          { key: 'ops-jobs-empty', style: PANEL_STYLE.meta },
          '还没有作业（blender_job 提交后出现在这里）',
        ),
      )
    for (var i = 0; i < rows.length; i++) jobKids.push(jobRowTree(h, view, rows[i]))
    if (om.jobs && om.jobs.log) jobKids.push(jobLogTree(h, view, om.jobs.log))
  }
  out.push(h('div', { key: 'ops-jobs', style: PANEL_STYLE.section }, jobKids))

  var diagKids = [
    head(
      'ops-diag',
      '诊断',
      !diag ? 'idle' : diag.ok ? 'ok' : 'warn',
      !diag ? '未诊断' : diag.ok ? 'verdict ' + diag.verdict : '有缺口 · ' + diag.verdict,
      btn('ops-diagnose', view.onDiagnose, '运行诊断', busy === 'diagnose' ? '诊断中…' : ''),
    ),
  ]
  if (view.opsOpen) diagKids = diagKids.concat(diagnosticsTree(h, view, om))
  out.push(h('div', { key: 'ops-diag', style: PANEL_STYLE.section }, diagKids))

  var pollMs = String(om.settings && om.settings.pollMs)
  var setKids = [
    head(
      'ops-set',
      '设置（本机）',
      'idle',
      '前端缓存 ' + pollMs + 'ms',
      toggle('settings-toggle', view.onToggleSettings, view.settingsOpen),
    ),
  ]
  if (view.settingsOpen) {
    setKids.push(
      h(
        'div',
        { key: 'ops-set-backend', style: PANEL_STYLE.inputRow },
        h('span', { style: PANEL_STYLE.meta }, '后端地址'),
        h('input', {
          key: 'ops-set-backend-input',
          type: 'text',
          spellCheck: false,
          value:
            view.backendDraft === undefined ? String(conn.backendLabel || '') : view.backendDraft,
          placeholder: DEFAULT_BACKEND,
          style: PANEL_STYLE.input,
          onChange: function (ev) {
            if (view.onBackendDraft) view.onBackendDraft(ev && ev.target ? ev.target.value : '')
          },
        }),
        btn('backend-save', view.onBackendSave, '保存'),
        btn('backend-reset', view.onBackendReset, '恢复默认'),
      ),
      kvRow(
        h,
        '当前',
        String(conn.backendLabel || '') +
          ' · 来源 ' +
          String(conn.backendSourceLabel || '') +
          '（只写本机 localStorage）',
        'ops-set-note',
      ),
      h(
        'div',
        { key: 'ops-set-poll', style: PANEL_STYLE.inputRow },
        h('span', { style: PANEL_STYLE.meta }, '轮询间隔 ' + pollMs + 'ms'),
        btn('poll-slow', view.onPollSlow, '慢一点'),
        btn('poll-fast', view.onPollFast, '快一点'),
      ),
      h(
        'div',
        { key: 'ops-set-raw', style: PANEL_STYLE.inputRow },
        h('span', { style: PANEL_STYLE.meta }, '原始快照（排错用）'),
        btn('raw-toggle', view.onRawToggle, view.rawOpen ? '隐藏' : '显示'),
      ),
    )
    if (view.rawOpen)
      setKids.push(
        h('pre', { key: 'ops-set-raw-pre', style: PANEL_STYLE.pre }, String(om.rawText || '')),
      )
  }
  out.push(h('div', { key: 'ops-set', style: PANEL_STYLE.section }, setKids))
  return out
}

module.exports = {
  jobRowTree: jobRowTree,
  jobLogTree: jobLogTree,
  diagnosticsTree: diagnosticsTree,
  opsTree: opsTree,
}
