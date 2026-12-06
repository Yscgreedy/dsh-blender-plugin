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
  var onTrace = view.onTrace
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
    // trace（调用统计）：人的观测开关。env 在时只读 —— 写了也会被盖掉。
    var trace = model.trace
    var traceBtns = []
    for (var tv = 0; tv < trace.modes.length; tv++) {
      var tmode = trace.modes[tv]
      traceBtns.push(
        segButton(
          h,
          'trace',
          tmode,
          trace.mode === tmode,
          !trace.writable || busy !== '',
          onTrace,
          (trace.mode === tmode ? '● ' : '○ ') +
            (tmode === '1' ? '1' : tmode === 'verbose' ? 'verbose' : 'off'),
        ),
      )
    }
    children.push(
      h(
        'div',
        { key: 'trace', style: PANEL_STYLE.policy },
        h('span', { style: PANEL_STYLE.policyLabel }, '调用统计'),
        h('span', { style: PANEL_STYLE.radios }, traceBtns),
        h('span', { style: trace.locked ? PANEL_STYLE.locked : PANEL_STYLE.meta }, trace.note),
      ),
    )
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
      children.push(h('div', { key: 'empty', style: PANEL_STYLE.meta }, '0 待批准 · 0 实例'))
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
