'use strict'

var env = require('./env.js')
var shortPath = env.shortPath
var msLabel = env.msLabel

/**
 * 面板的容器改了（用户实拍：贴在输入框上方、跟对话流无关）：
 *   · 主体 → 会话视图右侧栏 tab（`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`，
 *     先注册 tab 类型 `blender-session`，再用它的 id 注册 body/title 两个 keyed 槽）；
 *   · 入口 → 会话头部按钮（`conversation.session.header.actions`）+ `shell.overlay` 抽屉兜底；
 *   · 输入框上方只留一行极简状态（`Blender · N 待批准`），点它打开面板。
 * 面板只做三件事：待批准卡片（批准/拒绝）、认领表、策略切换（manual/auto/deny）。
 * 写路径只有两条：`consent_approve|deny` 与 `consent_policy_set`，都只答回环来源、都拒带身份头的调用。
 */
var PANEL_TAB_KIND = 'blender-session'
var PANEL_TAB_ID = 'dsh-blender-plugin/session-panel'
var PANEL_TITLE = 'Blender 会话'
/** pending 时快一点（人点完立刻消失），空闲时慢一点。 */
var PANEL_POLL_BUSY_MS = 500
var PANEL_POLL_IDLE_MS = 2000
/** 卡片/表格里最多显示多少条（其它折叠成 +N）。 */
var PANEL_CARD_LIMIT = 3
/** 新容器的展开状态键（旧 key 不再沿用，避免状态错位）。 */
var PANEL_OPEN_KEY = 'dsh-blender-plugin:panel:tab-open'
var PANEL_LEGACY_KEYS = ['dsh-blender-plugin:panel:collapsed']

/** 一张待批准卡片：人不需要看见 request_id，按钮自带 handle。 */
function panelCard(row, now) {
  var r = row && typeof row === 'object' ? row : {}
  var caller = r.caller && typeof r.caller === 'object' ? r.caller : {}
  var expiresAt = Number(r.expires_at) || 0
  var remaining = expiresAt ? Math.max(0, expiresAt - now) : Number(r.expires_in_ms) || 0
  var state = String(r.state || 'pending')
  return {
    handle: String(r.handle || ''),
    state: state,
    who:
      String(caller.agentId || '?') +
      ' · 会话 ' +
      String(caller.dshSessionId || '?') +
      ' · ' +
      String(caller.role || 'subagent'),
    action: '启动一个可见的 virtual-gui Blender 窗口',
    reason: String(r.reason || 'start_virtual_gui'),
    expiresAt: expiresAt,
    remainingMs: remaining,
    remainingLabel: msLabel(remaining),
    singleWindow: state === 'pending' || state === 'approved',
  }
}

/** 认领表一行：与 blender_session status 同源字段（owner / is_mine / expiresInMs / grants）。 */
function panelRow(row) {
  var r = row && typeof row === 'object' ? row : {}
  var owner = r.owner && typeof r.owner === 'object' ? r.owner : null
  var grants = Array.isArray(r.grants) ? r.grants : []
  var grantText = grants
    .map(function (g) {
      var scopes = Array.isArray(g && g.scopes) ? g.scopes : []
      return scopes
        .map(function (s) {
          return String((s && s.kind) || '') + (s && s.value ? ':' + String(s.value) : '')
        })
        .join(',')
    })
    .filter(Boolean)
  return {
    id: String(r.id || ''),
    kind: String(r.kind || ''),
    instanceId: String(r.instanceId || ''),
    status: String(r.status || ''),
    ownerSession: owner ? String(owner.dshSessionId || '') : null,
    ownerAgent: owner ? String(owner.agentId || '') : null,
    ownerRole: owner ? String(owner.role || '') : null,
    isMine: r.is_mine === true,
    viewer: r.viewer === true,
    borrowed: r.borrowed === true,
    heartbeatAgeMs: owner ? Number(owner.heartbeat_age_ms) || 0 : null,
    expiresInMs: owner ? Number(owner.expiresInMs) || 0 : null,
    grants: grantText,
    grantCount: grants.length,
    crewText: String(r.crew_text || ''),
  }
}

/** 策略：当前值 + 来源 + 是否被环境变量钉住 + 写入目标文件。 */
function policyView(policy) {
  var p = policy && typeof policy === 'object' ? policy : {}
  var locked = p.locked === true
  return {
    mode: String(p.mode || 'manual'),
    auto: p.auto === true,
    source: String(p.source || 'default'),
    sourceLabel:
      String(p.mode || 'manual') +
      ' · ' +
      String(p.source || 'default') +
      (p.file ? ' · ' + shortPath(String(p.file)) : ''),
    locked: locked,
    lockEnv: locked ? String(p.lock_env || 'DSH_BLENDER_VIRTUAL_GUI_CONSENT') : null,
    lockValue: locked ? String(p.lock_value || '') : null,
    writable: !locked && p.writable !== false,
    target: p.write_target ? String(p.write_target) : null,
    note: locked
      ? '被环境变量 ' +
        String(p.lock_env || '') +
        '=' +
        String(p.lock_value || '') +
        ' 锁定：改了也会被覆盖，先取消该变量'
      : '改完立即生效，无需重启',
  }
}

/**
 * trace（调用统计）三层作用域投影（#81）：本会话 / 本工作区 / 全局。
 *
 * 彻底移除环境变量锁定分支；改完立即落盘 ~/.dsh/dsh-blender.trace.json 并热生效。
 */
function traceView(trace) {
  var t = trace && typeof trace === 'object' ? trace : {}
  var cfg = t.config && typeof t.config === 'object' ? t.config : {}
  var eff = t.effective && typeof t.effective === 'object' ? t.effective : {}
  var ctx = t.context && typeof t.context === 'object' ? t.context : {}
  var wired = t.wired !== false
  var writable = t.writable !== false && wired
  var effLevel = String(eff.level || 'off')
  var effErrorsOnly = eff.errorsOnly === true
  var effSource = String(eff.source || 'default')
  var effDir = eff.dir ? String(eff.dir) : t.trace_dir ? String(t.trace_dir) : ''
  var sessionDir = eff.sessionDir ? String(eff.sessionDir) : ''
  var file = t.file ? String(t.file) : t.write_target ? String(t.write_target) : ''
  var gCfg = cfg.global && typeof cfg.global === 'object' ? cfg.global : {}
  var wCfg = cfg.workspace && typeof cfg.workspace === 'object' ? cfg.workspace : null
  var sCfg = cfg.session && typeof cfg.session === 'object' ? cfg.session : null
  var srcLabel =
    effSource === 'session'
      ? '本会话'
      : effSource === 'workspace'
        ? '本工作区'
        : effSource === 'global'
          ? '全局'
          : '默认'
  return {
    wired: wired,
    writable: writable,
    file: file || null,
    context: {
      sessionId: ctx.session_id ? String(ctx.session_id) : null,
      workspace: ctx.workspace ? String(ctx.workspace) : null,
    },
    effective: {
      level: effLevel,
      errorsOnly: effErrorsOnly,
      dir: effDir || null,
      sessionDir: sessionDir || null,
      source: effSource,
      dirSource: String(eff.dirSource || 'global'),
    },
    config: {
      global: {
        level: String(gCfg.level || 'off'),
        dir: gCfg.dir ? String(gCfg.dir) : '',
        errorsOnly: gCfg.errorsOnly === true,
      },
      workspace: wCfg
        ? {
            level: String(wCfg.level || 'inherit'),
            dir: wCfg.dir ? String(wCfg.dir) : '',
            errorsOnly: typeof wCfg.errorsOnly === 'boolean' ? wCfg.errorsOnly : null,
          }
        : null,
      session: sCfg
        ? {
            level: String(sCfg.level || 'inherit'),
            errorsOnly: typeof sCfg.errorsOnly === 'boolean' ? sCfg.errorsOnly : null,
          }
        : null,
    },
    tabs: ['session', 'workspace', 'global'],
    scopeLevels: ['inherit', 'off', 'metrics', 'diagnostic', 'full'],
    globalLevels: ['off', 'metrics', 'diagnostic', 'full'],
    effectiveLabel: effLevel + (effErrorsOnly ? ' (仅异常)' : '') + ' · 来自' + srcLabel,
    dirLabel: sessionDir ? shortPath(sessionDir) : effDir ? shortPath(effDir) : '未配置目录',
    note: !wired
      ? '这个 Gateway 装配时没有接上 trace 控制器：重启后端后再切'
      : '写入 ' + (file || '~/.dsh/dsh-blender.trace.json') + '，改完立即热生效',
  }
}

/** 面板的纯投影（测试直接对拍；不碰 DOM、不抛）。 */
function panelModel(payload, now) {
  var p = payload && typeof payload === 'object' ? payload : {}
  var res = p.resources && typeof p.resources === 'object' ? p.resources : {}
  var requests = Array.isArray(p.requests) ? p.requests : []
  var sessions = Array.isArray(p.sessions) ? p.sessions : []
  var ts = Number(p.ts) || now || Date.now()
  var pending = []
  var decided = []
  for (var i = 0; i < requests.length; i++) {
    var card = panelCard(requests[i], ts)
    if (card.state === 'pending') pending.push(card)
    else decided.push(card)
  }
  var rows = []
  for (var j = 0; j < sessions.length; j++) rows.push(panelRow(sessions[j]))
  var auto = p.policy && p.policy.auto === true
  var limit = Number(res.limit) || 0
  var instances = Number(res.instances) || 0
  var claimM = rows.length
  var instanceText =
    '实例 ' +
    instances +
    '/' +
    limit +
    (res.low_resource === true ? '（低内存，已降到 ' + limit + '）' : '')
  return {
    ok: p.ok === true,
    ts: ts,
    auto: auto,
    autoBanner: auto
      ? '自动批准已开：virtual-gui 的每次 start 都直接放行（consent_source=policy:allow），不再弹卡片'
      : null,
    policy: policyView(p.policy),
    trace: traceView(p.trace),
    policyLabel:
      String((p.policy && p.policy.mode) || 'manual') +
      ' · ' +
      String((p.policy && p.policy.source) || 'default') +
      (p.policy && p.policy.file ? ' · ' + shortPath(String(p.policy.file)) : ''),
    pending: pending,
    pendingCount: pending.length,
    pendingShown: pending.slice(0, PANEL_CARD_LIMIT),
    decidedShown: decided.slice(0, PANEL_CARD_LIMIT),
    decidedCount: decided.length,
    rows: rows,
    claimCount: claimM,
    readyInstances: Number(res.ready_instances) || 0,
    instanceLabel: instanceText,
    resourceLabel: instanceText,
    countsLabel: '待批准 ' + pending.length + ' ｜ 认领 ' + claimM,
    chipLabel: 'Blender · ' + pending.length + ' 待批准',
    chipActive: pending.length > 0,
  }
}

module.exports = {
  PANEL_TAB_KIND: PANEL_TAB_KIND,
  PANEL_TAB_ID: PANEL_TAB_ID,
  PANEL_TITLE: PANEL_TITLE,
  PANEL_POLL_BUSY_MS: PANEL_POLL_BUSY_MS,
  PANEL_POLL_IDLE_MS: PANEL_POLL_IDLE_MS,
  PANEL_CARD_LIMIT: PANEL_CARD_LIMIT,
  PANEL_OPEN_KEY: PANEL_OPEN_KEY,
  PANEL_LEGACY_KEYS: PANEL_LEGACY_KEYS,
  panelCard: panelCard,
  panelRow: panelRow,
  policyView: policyView,
  traceView: traceView,
  panelModel: panelModel,
}
