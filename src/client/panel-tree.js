'use strict'

var env = require('./env.js')
var panelModel = require('./panel-model.js')
var uiKit = require('./ui-kit.js')
var opsTreeMod = require('./ops-tree.js')

var msLabel = env.msLabel
var PANEL_TITLE = panelModel.PANEL_TITLE
var PANEL_STYLE = uiKit.PANEL_STYLE
var caller = uiKit.caller
var buttonMaker = uiKit.buttonMaker
var segButton = uiKit.segButton
var opsTree = opsTreeMod.opsTree

var TAB_LABELS = { session: '本会话', workspace: '本工作区', global: '全局' }
var LEVEL_LABELS = {
  inherit: '跟随上级',
  off: 'off',
  metrics: 'metrics',
  diagnostic: 'diagnostic',
  full: 'full',
}

function renderTraceLevelRow(h, trace, scope, currentLevel, disabled, onTrace) {
  var levels = scope === 'global' ? trace.globalLevels : trace.scopeLevels
  var btns = []
  for (var i = 0; i < levels.length; i++) {
    var lvl = levels[i]
    btns.push(
      segButton(
        h,
        'trace-level',
        lvl,
        currentLevel === lvl,
        disabled,
        function (picked) {
          onTrace({ scope: scope, level: picked })
        },
        (currentLevel === lvl ? '● ' : '○ ') + (LEVEL_LABELS[lvl] || lvl),
      ),
    )
  }
  return btns
}

function renderTraceDirRow(h, scope, draftVal, disabled, onDraft, onSave) {
  return h(
    'div',
    {
      key: 'trace-dir',
      style: { display: 'flex', gap: '4px', alignItems: 'center', marginTop: '4px' },
    },
    h('input', {
      type: 'text',
      value: draftVal,
      disabled: disabled,
      placeholder: scope === 'workspace' ? '留空回落全局目录，或填自定义路径' : '全局默认根目录',
      'data-trace-dir-input': scope,
      onChange: function (e) {
        if (onDraft) onDraft(e && e.target ? e.target.value : '')
      },
      style: { flex: '1', minWidth: '0', fontSize: '11px', padding: '2px 4px' },
    }),
    h(
      'button',
      {
        type: 'button',
        disabled: disabled,
        'data-trace-dir-save': scope,
        onClick: onSave,
        style: PANEL_STYLE.smallBtn || PANEL_STYLE.btn,
      },
      '保存路径',
    ),
  )
}

function renderTraceSection(h, trace, view) {
  var busy = view.busy
  var onTrace = view.onTrace
  var tab = view.traceTab || 'session'
  var onTab = view.onTraceTab || function () {}
  var tabBtns = []
  for (var i = 0; i < trace.tabs.length; i++) {
    var tk = trace.tabs[i]
    tabBtns.push(segButton(h, 'trace-tab', tk, tab === tk, false, onTab, TAB_LABELS[tk] || tk))
  }
  var cfg = trace.config
  var hasWs = Boolean(trace.context && trace.context.workspace)
  var scopeDisabled = !trace.writable || busy !== '' || (tab === 'workspace' && !hasWs)
  var curLevel =
    tab === 'global'
      ? cfg.global.level
      : tab === 'workspace'
        ? cfg.workspace
          ? cfg.workspace.level
          : 'inherit'
        : cfg.session
          ? cfg.session.level
          : 'inherit'
  var curErr =
    tab === 'global'
      ? cfg.global.errorsOnly
      : tab === 'workspace'
        ? cfg.workspace && cfg.workspace.errorsOnly === true
        : cfg.session && cfg.session.errorsOnly === true
  var bodyRows = [
    h(
      'div',
      {
        key: 'trace-head',
        style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' },
      },
      h('span', { style: PANEL_STYLE.policyLabel }, '调用统计'),
      h('span', { style: PANEL_STYLE.meta }, trace.effectiveLabel),
      h('span', { style: PANEL_STYLE.meta }, trace.dirLabel),
    ),
    h('div', { key: 'trace-tabs', style: PANEL_STYLE.radios }, tabBtns),
  ]
  if (tab === 'workspace' && !hasWs) {
    bodyRows.push(
      h('div', { key: 'trace-no-ws', style: PANEL_STYLE.meta }, '首次调用工具后自动识别工作区'),
    )
  }
  bodyRows.push(
    h(
      'div',
      { key: 'trace-levels', style: PANEL_STYLE.radios },
      renderTraceLevelRow(h, trace, tab, curLevel, scopeDisabled, onTrace),
      h(
        'button',
        {
          type: 'button',
          disabled: scopeDisabled,
          'data-trace-errors-only': tab,
          'aria-pressed': curErr ? 'true' : 'false',
          onClick: function () {
            var nextErr = tab === 'global' ? !curErr : curErr ? null : true
            onTrace({ scope: tab, errorsOnly: nextErr })
          },
          style: curErr ? PANEL_STYLE.activeBtn || PANEL_STYLE.btn : PANEL_STYLE.btn,
        },
        (curErr ? '● ' : '○ ') + '仅记异常',
      ),
    ),
  )
  if (tab === 'workspace' || tab === 'global') {
    var fallbackDir = tab === 'global' ? cfg.global.dir : cfg.workspace ? cfg.workspace.dir : ''
    var draftVal =
      view.traceDirDraft !== undefined && view.traceDirDraft !== null
        ? String(view.traceDirDraft)
        : String(fallbackDir || '')
    bodyRows.push(
      renderTraceDirRow(h, tab, draftVal, scopeDisabled, view.onTraceDirDraft, function () {
        onTrace({ scope: tab, dir: draftVal })
      }),
    )
  }
  bodyRows.push(h('div', { key: 'trace-note', style: PANEL_STYLE.meta }, trace.note))
  return h('div', { key: 'trace', style: PANEL_STYLE.policy }, bodyRows)
}

/**
 * 面板主体：计数行 → auto 常显 → 策略区（三态 + 来源 + 立即生效）→ 待批准卡片 → 认领表。
 * auto 的「自动批准已开」在收起状态下也渲染 —— 那是硬要求。
 */
function panelTree(h, view) {
  var model = view.model
  var error = view.error
  var busy = view.busy
  var collapsed = view.collapsed
  var confirmAuto = view.confirmAuto
  var decide = view.onDecide
  var onPolicy = view.onPolicy
  var toggle = view.onToggle
  var policy = model.policy
  var children = []
  children.push(
    h(
      'div',
      { key: 'head', style: PANEL_STYLE.head, onClick: toggle },
      // 标题不带待批准数：旁边那行状态已经写了「待批准 N」，不重复。
      h('span', { style: PANEL_STYLE.title }, PANEL_TITLE),
      h('span', { style: PANEL_STYLE.meta }, model.countsLabel),
      h('span', { style: PANEL_STYLE.meta }, model.instanceLabel),
      h('span', { style: PANEL_STYLE.toggle }, collapsed ? '展开' : '收起'),
    ),
  )
  if (model.autoBanner)
    children.push(h('div', { key: 'auto', style: PANEL_STYLE.auto }, '● ' + model.autoBanner))
  if (error) children.push(h('div', { key: 'err', style: PANEL_STYLE.err }, error))
  if (!model.ok && view.ops)
    children.push(
      h(
        'div',
        { key: 'no-feed', style: PANEL_STYLE.err },
        '会话面板取不到：待批准与认领表暂不可用（检查 Gateway 端口 / addon 是否已连接）',
      ),
    )
  if (!collapsed) {
    // 策略区：manual / auto / deny
    var radios = []
    var modes = ['manual', 'auto', 'deny']
    for (var r = 0; r < modes.length; r++) {
      var mode = modes[r]
      var isCurrent = policy.mode === mode
      var confirming = confirmAuto === 'auto' && mode === 'auto'
      radios.push(
        segButton(
          h,
          'mode',
          mode,
          isCurrent,
          !policy.writable || busy !== '',
          onPolicy,
          (isCurrent ? '● ' : '○ ') +
            (confirming ? '确认自动批准' : mode) +
            (mode === 'auto' && confirming ? '（以后每次 start 都直接放行、不再询问）' : ''),
        ),
      )
    }
    children.push(
      h(
        'div',
        { key: 'policy', style: PANEL_STYLE.policy },
        h('span', { style: PANEL_STYLE.policyLabel }, '策略'),
        h('span', { style: PANEL_STYLE.radios }, radios),
        h('span', { style: PANEL_STYLE.meta }, '当前 ' + policy.sourceLabel),
        h(
          'span',
          { key: 'policy-note', style: policy.locked ? PANEL_STYLE.locked : PANEL_STYLE.meta },
          policy.note,
        ),
      ),
    )
    if (policy.target)
      children.push(
        h('div', { key: 'policy-file', style: PANEL_STYLE.meta }, '写入 ' + policy.target),
      )
    if (confirmAuto === 'auto')
      children.push(
        h(
          'div',
          { key: 'confirm', style: PANEL_STYLE.confirm },
          '再点一次「确认自动批准」：开启后 virtual-gui 的每次 start 都直接放行，不再询问（人只在面板里能看到它开着）。',
        ),
      )
    // trace（调用统计）：三层作用域 Tab（本会话 / 本工作区 / 全局）。
    children.push(renderTraceSection(h, model.trace, view))
    for (var i = 0; i < model.pendingShown.length; i++) {
      var c = model.pendingShown[i]
      children.push(
        h(
          'div',
          { key: 'card-' + c.handle, style: PANEL_STYLE.card },
          h('div', { style: PANEL_STYLE.cardTitle }, '待批准 · ' + c.action),
          h('div', { style: PANEL_STYLE.meta }, '请求方 ' + c.who),
          h(
            'div',
            { style: PANEL_STYLE.meta },
            '影响：再起一个 Blender 进程 · ' + model.instanceLabel,
          ),
          h('div', { style: PANEL_STYLE.meta }, '有效期剩余 ' + c.remainingLabel),
          h(
            'div',
            { style: PANEL_STYLE.actions },
            h(
              'button',
              {
                type: 'button',
                'data-request': c.handle,
                disabled: busy !== '',
                style: PANEL_STYLE.approve,
                onClick: (function (handle) {
                  return function () {
                    decide(handle, 'approve')
                  }
                })(c.handle),
              },
              busy === c.handle + ':approve' ? '批准中…' : '批准',
            ),
            h(
              'button',
              {
                type: 'button',
                'data-request': c.handle,
                disabled: busy !== '',
                style: PANEL_STYLE.deny,
                onClick: (function (handle) {
                  return function () {
                    decide(handle, 'deny')
                  }
                })(c.handle),
              },
              busy === c.handle + ':deny' ? '拒绝中…' : '拒绝',
            ),
          ),
        ),
      )
    }
    if (model.pending.length > model.pendingShown.length)
      children.push(
        h(
          'div',
          { key: 'more-pending', style: PANEL_STYLE.meta },
          '另有 ' + (model.pending.length - model.pendingShown.length) + ' 条待批准',
        ),
      )
    if (!model.pending.length && !model.rows.length)
      children.push(
        h(
          'div',
          { key: 'empty', style: PANEL_STYLE.meta },
          model.readyInstances > 0
            ? '0 待批准 · 0 已认领（' + model.readyInstances + ' 个 Blender 就绪，待 attach）'
            : '0 待批准 · 0 实例',
        ),
      )
    for (var k = 0; k < model.rows.length; k++) {
      var row = model.rows[k]
      var inst = row.instanceId || row.id
      // 认领表的一行：实例名 + 一串事实（kind · status / owner / is_mine / …）+ 复制 attach。
      var facts = [
        String(row.kind || '') + (row.status ? ' · ' + row.status : ''),
        row.ownerSession
          ? row.ownerSession + '/' + (row.ownerAgent || '?')
          : '（无主，可 attach 认领）',
        row.isMine ? 'is_mine ✓' : 'is_mine ✗',
        row.viewer ? 'viewer' : '',
        row.borrowed ? 'borrowed' : '',
        row.heartbeatAgeMs === null ? '心跳 -' : '心跳 ' + msLabel(row.heartbeatAgeMs),
        row.expiresInMs === null ? '归属 -' : '归属剩 ' + msLabel(row.expiresInMs),
        row.grantCount ? 'grant ×' + row.grantCount : '无 grant',
      ]
      children.push(
        h(
          'div',
          { key: 'row-' + row.id, style: PANEL_STYLE.row },
          h('span', { style: PANEL_STYLE.cellStrong }, row.instanceId || row.id),
          facts.filter(Boolean).map(function (text) {
            return h('span', { style: PANEL_STYLE.cell }, text)
          }),
          buttonMaker(h)(
            null,
            caller(view.onCopy, 'blender_session action=attach instance_id=' + inst),
            '复制 attach',
            '',
            { key: 'copy-' + row.id, 'data-copy': inst },
          ),
          row.crewText ? h('span', { style: PANEL_STYLE.meta }, 'crew · ' + row.crewText) : null,
        ),
      )
    }
    var opsBlocks = opsTree(h, view, view.ops)
    for (var b = 0; b < opsBlocks.length; b++) children.push(opsBlocks[b])
  }
  return h('div', { style: PANEL_STYLE.root }, children)
}

module.exports = {
  panelTree: panelTree,
}
