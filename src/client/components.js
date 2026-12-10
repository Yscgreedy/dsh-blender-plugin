'use strict'

var React = require('react')
var env = require('./env.js')
var modelMod = require('./panel-model.js')
var feedMod = require('./panel-feed.js')
var opsFeedMod = require('./ops-feed.js')
var opsModelMod = require('./ops-model.js')
var uiKit = require('./ui-kit.js')
var panelTreeMod = require('./panel-tree.js')

var backend = env.backend
var errText = env.errText
var fetchJSON = env.fetchJSON
var PANEL_TITLE = modelMod.PANEL_TITLE
var panelModel = modelMod.panelModel
var decideUrl = feedMod.decideUrl
var postPolicy = feedMod.postPolicy
var postTrace = feedMod.postTrace
var feedOf = feedMod.feedOf
var subscribeFeed = feedMod.subscribeFeed
var refreshFeed = feedMod.refreshFeed
var OVERLAY = feedMod.OVERLAY
var subscribeOverlay = feedMod.subscribeOverlay
var closeOverlay = feedMod.closeOverlay
var openPanel = feedMod.openPanel
var readOpen = feedMod.readOpen
var writeOpen = feedMod.writeOpen
var OPS_FEED = opsFeedMod.OPS_FEED
var LS_OPS_OPEN_KEY = opsFeedMod.LS_OPS_OPEN_KEY
var LS_SETTINGS_OPEN_KEY = opsFeedMod.LS_SETTINGS_OPEN_KEY
var LS_RAW_KEY = opsFeedMod.LS_RAW_KEY
var readStoredFlag = opsFeedMod.readStoredFlag
var storeFlag = opsFeedMod.storeFlag
var opsPollMs = opsFeedMod.opsPollMs
var storeOpsPollMs = opsFeedMod.storeOpsPollMs
var normalizeBackendOverride = opsFeedMod.normalizeBackendOverride
var setBackendOverride = opsFeedMod.setBackendOverride
var copyText = opsFeedMod.copyText
var subscribeOps = opsFeedMod.subscribeOps
var refreshOpsFeed = opsFeedMod.refreshOpsFeed
var refreshOpsDiagnostics = opsFeedMod.refreshOpsDiagnostics
var openOpsJobLog = opsFeedMod.openOpsJobLog
var closeOpsJobLog = opsFeedMod.closeOpsJobLog
var panelOpsModel = opsModelMod.panelOpsModel
var PANEL_STYLE = uiKit.PANEL_STYLE
var panelTree = panelTreeMod.panelTree

function sessionIdOf(props) {
  var p = props || {}
  if (p.sessionId !== undefined && p.sessionId !== null) return p.sessionId
  if (p.blenderSessionId !== undefined && p.blenderSessionId !== null) return p.blenderSessionId
  var s = p.session
  if (s && typeof s === 'object') {
    if (s.sessionId) return s.sessionId
    if (s.key) return s.key
    if (s.id) return s.id
  }
  return ''
}

/** 面板主体（右侧栏 tab 与抽屉共用）。 */
function makeSessionPanel() {
  function BlenderSessionPanel(props) {
    var sessionId = sessionIdOf(props)
    var feedTuple = React.useState(feedOf(sessionId).payload)
    var payload = feedTuple[0]
    var setPayload = feedTuple[1]
    var errTuple = React.useState('')
    var error = errTuple[0]
    var setError = errTuple[1]
    var tickTuple = React.useState(Date.now())
    var nowTs = tickTuple[0]
    var setNow = tickTuple[1]
    var collapseTuple = React.useState(readOpen)
    var collapsed = collapseTuple[0]
    var setCollapsed = collapseTuple[1]
    var busyTuple = React.useState('')
    var busy = busyTuple[0]
    var setBusy = busyTuple[1]
    var confirmTuple = React.useState('')
    var confirmAuto = confirmTuple[0]
    var setConfirmAuto = confirmTuple[1]
    var opsTuple = React.useState(OPS_FEED.payload)
    var ops = opsTuple[0]
    var setOps = opsTuple[1]
    var opsErrTuple = React.useState(OPS_FEED.error)
    var opsError = opsErrTuple[0]
    var setOpsError = opsErrTuple[1]
    var opsOpenTuple = React.useState(readStoredFlag(LS_OPS_OPEN_KEY, false))
    var opsOpen = opsOpenTuple[0]
    var setOpsOpen = opsOpenTuple[1]
    var settingsOpenTuple = React.useState(readStoredFlag(LS_SETTINGS_OPEN_KEY, false))
    var settingsOpen = settingsOpenTuple[0]
    var setSettingsOpen = settingsOpenTuple[1]
    var rawOpenTuple = React.useState(readStoredFlag(LS_RAW_KEY, false))
    var rawOpen = rawOpenTuple[0]
    var setRawOpen = rawOpenTuple[1]
    var draftTuple = React.useState(backend())
    var draft = draftTuple[0]
    var setDraft = draftTuple[1]
    var pollTuple = React.useState(0)
    var pollTick = pollTuple[0]
    var setPollTick = pollTuple[1]
    var traceTabTuple = React.useState('session')
    var traceTab = traceTabTuple[0]
    var setTraceTab = traceTabTuple[1]
    var traceDirTuple = React.useState(undefined)
    var traceDirDraft = traceDirTuple[0]
    var setTraceDirDraft = traceDirTuple[1]

    var model = React.useMemo
      ? React.useMemo(
          function () {
            return panelModel(payload, nowTs)
          },
          [payload, nowTs],
        )
      : panelModel(payload, nowTs)

    var opsModel = React.useMemo
      ? React.useMemo(
          function () {
            return panelOpsModel(ops, nowTs)
          },
          [ops, nowTs, pollTick],
        )
      : panelOpsModel(ops, nowTs)

    React.useEffect(
      function () {
        if (!sessionId) return undefined
        return subscribeFeed(sessionId, function (feed) {
          setPayload(feed.payload)
          setError(feed.error || '')
        })
      },
      [sessionId],
    )

    // 运维面只有一条轮询（多面板位共享），与 sessionId 无关。
    React.useEffect(function () {
      return subscribeOps(function (feed) {
        setOps(feed.payload)
        setOpsError(feed.error || '')
      })
    }, [])

    React.useEffect(function () {
      var t = window.setInterval(function () {
        setNow(Date.now())
      }, 500)
      return function () {
        window.clearInterval(t)
      }
    }, [])

    async function decide(handle, action) {
      if (!handle || busy) return
      setBusy(handle + ':' + action)
      try {
        var r = await fetchJSON(decideUrl(handle, action), { cache: 'no-store' })
        var body = r && r.body ? r.body : {}
        if (!r.ok || body.ok !== true)
          setError(String(body.root_cause || body.code || '决定未生效'))
        else setError('')
        await refreshFeed(sessionId)
      } catch (e) {
        setError('决定未生效：' + errText(e))
      }
      setBusy('')
    }

    function onTraceTab(tab) {
      setTraceTab(String(tab || 'session'))
      setTraceDirDraft(undefined)
    }

    async function onTraceUpdate(patch) {
      if (!model.trace.writable || busy) return
      var p = Object.assign({}, patch || {})
      var ctxWs = model.trace.context && model.trace.context.workspace
      if (p.scope === 'session' && !p.target) p.target = sessionId
      if (p.scope === 'workspace' && !p.target) p.target = ctxWs
      if (sessionId && !p.dshSessionId) p.dshSessionId = sessionId
      if (ctxWs && !p.workspace) p.workspace = ctxWs
      setBusy('trace:' + String(p.scope || ''))
      try {
        var r = await postTrace(p)
        var body = r && r.body ? r.body : {}
        if (!r.ok || body.ok !== true)
          setError(String(body.root_cause || body.error || body.code || '调用统计没有改成功'))
        else setError('')
        await refreshFeed(sessionId)
      } catch (e) {
        setError('调用统计没有改成功：' + errText(e))
      }
      setBusy('')
    }

    async function onPolicy(mode) {
      if (!model.policy.writable || busy) return
      if (String(mode) === 'auto' && confirmAuto !== 'auto') {
        setConfirmAuto('auto')
        return
      }
      setConfirmAuto('')
      setBusy('policy:' + mode)
      try {
        var r = await postPolicy(mode)
        var body = r && r.body ? r.body : {}
        if (!r.ok || body.ok !== true)
          setError(String(body.root_cause || body.code || '策略没有改成功'))
        else setError('')
        await refreshFeed(sessionId)
      } catch (e) {
        setError('策略没有改成功：' + errText(e))
      }
      setBusy('')
    }

    function toggle() {
      var next = !collapsed
      setCollapsed(next)
      writeOpen(next)
    }

    async function refreshOps() {
      if (busy) return
      setBusy('ops')
      try {
        await refreshOpsFeed()
        setOpsError('')
      } catch (e) {
        setOpsError('刷新失败：' + errText(e))
      }
      setBusy('')
    }

    async function runDiagnose() {
      if (busy) return
      setBusy('diagnose')
      if (!opsOpen) {
        setOpsOpen(true)
        storeFlag(LS_OPS_OPEN_KEY, true)
      }
      try {
        var d = await refreshOpsDiagnostics()
        setOpsError(d && d.error ? d.error : '')
      } catch (e) {
        setOpsError('诊断失败：' + errText(e))
      }
      setBusy('')
    }

    async function showJobLog(id) {
      if (busy) return
      setBusy('log')
      try {
        var log = await openOpsJobLog(id)
        setOpsError(log && log.error ? log.error : '')
      } catch (e) {
        setOpsError('日志取不到：' + errText(e))
      }
      setBusy('')
    }

    function closeJobLog() {
      closeOpsJobLog()
    }

    function toggleOps() {
      var next = !opsOpen
      setOpsOpen(next)
      storeFlag(LS_OPS_OPEN_KEY, next)
    }

    function toggleSettings() {
      var next = !settingsOpen
      setSettingsOpen(next)
      storeFlag(LS_SETTINGS_OPEN_KEY, next)
    }

    function toggleRaw() {
      var next = !rawOpen
      setRawOpen(next)
      storeFlag(LS_RAW_KEY, next)
    }

    function draftChanged(value) {
      setDraft(String(value === null || value === undefined ? '' : value))
    }

    function saveBackend() {
      var raw = String(draft || '').trim()
      var v = normalizeBackendOverride(raw)
      if (raw && !v) {
        setOpsError('后端地址要以 http:// 或 https:// 开头')
        return
      }
      if (!setBackendOverride(v)) {
        setOpsError('浏览器拒绝写入 localStorage')
        return
      }
      setDraft(v || '')
      setOpsError('')
      refreshOpsFeed()
    }

    function resetBackend() {
      if (!setBackendOverride('')) {
        setOpsError('浏览器拒绝写入 localStorage')
        return
      }
      setDraft('')
      setOpsError('')
      refreshOpsFeed()
    }

    function pollSlower() {
      storeOpsPollMs(opsPollMs() * 2)
      setPollTick(Date.now())
    }

    function pollFaster() {
      storeOpsPollMs(opsPollMs() / 2)
      setPollTick(Date.now())
    }

    function copySomething(text) {
      if (!copyText(text)) setOpsError('复制失败：浏览器不允许访问剪贴板')
    }

    if (!sessionId && !model.ok && !error && !opsError) return null
    return panelTree(React.createElement, {
      model: model,
      ops: opsModel,
      error: error || opsError,
      busy: busy,
      collapsed: collapsed,
      confirmAuto: confirmAuto,
      opsOpen: opsOpen,
      settingsOpen: settingsOpen,
      rawOpen: rawOpen,
      backendDraft: draft,
      onDecide: decide,
      onPolicy: onPolicy,
      onTrace: onTraceUpdate,
      traceTab: traceTab,
      onTraceTab: onTraceTab,
      traceDirDraft: traceDirDraft,
      onTraceDirDraft: setTraceDirDraft,
      onToggle: toggle,
      onToggleOps: toggleOps,
      onToggleSettings: toggleSettings,
      onRefresh: refreshOps,
      onDiagnose: runDiagnose,
      onJobLog: showJobLog,
      onJobLogClose: closeJobLog,
      onBackendDraft: draftChanged,
      onBackendSave: saveBackend,
      onBackendReset: resetBackend,
      onPollSlow: pollSlower,
      onPollFast: pollFaster,
      onRawToggle: toggleRaw,
      onCopy: copySomething,
    })
  }
  return BlenderSessionPanel
}

/** 右侧栏 tab 的标题（独立槽位，必须单独注册）。 */
function makePanelTitle() {
  function BlenderSessionTitle(props) {
    var sessionId = sessionIdOf(props)
    var feedTuple = React.useState(feedOf(sessionId).payload)
    var payload = feedTuple[0]
    var setPayload = feedTuple[1]
    React.useEffect(
      function () {
        if (!sessionId) return undefined
        return subscribeFeed(sessionId, function (feed) {
          setPayload(feed.payload)
        })
      },
      [sessionId],
    )
    var model = panelModel(payload, Date.now())
    return React.createElement(
      'span',
      null,
      PANEL_TITLE + (model.pendingCount ? ' · ' + model.pendingCount : ''),
    )
  }
  return BlenderSessionTitle
}

/** 会话头部入口按钮：有 pending 时带徽标数，点开右侧栏 tab（不可用则抽屉）。 */
function makeHeaderAction(ctx) {
  function BlenderHeaderAction(props) {
    var sessionId = sessionIdOf(props)
    var feedTuple = React.useState(feedOf(sessionId).payload)
    var payload = feedTuple[0]
    var setPayload = feedTuple[1]
    React.useEffect(
      function () {
        if (!sessionId) return undefined
        return subscribeFeed(sessionId, function (feed) {
          setPayload(feed.payload)
        })
      },
      [sessionId],
    )
    var model = panelModel(payload, Date.now())
    return React.createElement(
      'button',
      {
        type: 'button',
        'data-blender-panel': 'open',
        title: 'Blender 会话：' + model.countsLabel,
        style: PANEL_STYLE.headerButton,
        onClick: function () {
          openPanel(ctx, sessionId)
        },
      },
      'Blender 会话' + (model.pendingCount ? ' · ' + model.pendingCount : ''),
    )
  }
  return BlenderHeaderAction
}

/** 输入框上方的极简状态：一行，点它打开面板；没有 pending 时灰显。 */
function makeSessionChip(ctx) {
  function BlenderSessionChip(props) {
    var sessionId = sessionIdOf(props)
    var feedTuple = React.useState(feedOf(sessionId).payload)
    var payload = feedTuple[0]
    var setPayload = feedTuple[1]
    React.useEffect(
      function () {
        if (!sessionId) return undefined
        return subscribeFeed(sessionId, function (feed) {
          setPayload(feed.payload)
        })
      },
      [sessionId],
    )
    var model = panelModel(payload, Date.now())
    if (!model.ok) return null
    // 无 pending 且无会话：留一条灰字，入口仍可达（不占视觉重量）
    var dim = model.pendingCount === 0
    return React.createElement(
      'button',
      {
        type: 'button',
        'data-blender-chip': model.chipActive ? 'active' : 'idle',
        style: dim ? PANEL_STYLE.chipDim : PANEL_STYLE.chip,
        title: '打开 Blender 会话面板（' + model.countsLabel + '）',
        onClick: function () {
          openPanel(ctx, sessionId)
        },
      },
      model.chipLabel,
    )
  }
  return BlenderSessionChip
}

/** 抽屉兜底（右侧栏服务不存在时）。 */
function makeOverlayDrawer(PanelComponent) {
  var Panel = PanelComponent || makeSessionPanel()
  function BlenderOverlayDrawer() {
    var stateTuple = React.useState(OVERLAY)
    var state = stateTuple[0]
    var setState = stateTuple[1]
    React.useEffect(function () {
      return subscribeOverlay(function () {
        setState({ open: OVERLAY.open, sessionId: OVERLAY.sessionId })
      })
    }, [])
    if (!state.open) return null
    var h = React.createElement
    return h(
      'div',
      { style: PANEL_STYLE.drawer },
      h(
        'div',
        { style: PANEL_STYLE.drawerHead },
        h('span', { style: PANEL_STYLE.title }, PANEL_TITLE),
        h('button', { type: 'button', style: PANEL_STYLE.close, onClick: closeOverlay }, '关闭'),
      ),
      h(Panel, { sessionId: state.sessionId }),
    )
  }
  return BlenderOverlayDrawer
}

module.exports = {
  makeSessionPanel: makeSessionPanel,
  makePanelTitle: makePanelTitle,
  makeHeaderAction: makeHeaderAction,
  makeSessionChip: makeSessionChip,
  makeOverlayDrawer: makeOverlayDrawer,
}
