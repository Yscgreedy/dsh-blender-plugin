'use strict'

/**
 * dsh-blender-plugin —— 客户端半边入口（由 scripts/build-client.mjs 组装为 lib/client.js）。
 *
 * 零外部打包器、零新增 npm 依赖（契约 §0 / §2.2）。
 * 各子模块（≤600 行）按职责拆分在 src/client/*.js：
 *   env.js / ui-kit.js / selection-bridge.js / mentions.js /
 *   panel-model.js / panel-feed.js / ops-feed.js / ops-model.js /
 *   ops-tree.js / panel-tree.js / components.js
 */
var env = require('./env.js')
var selectionBridge = require('./selection-bridge.js')
var mentions = require('./mentions.js')
var panelModelMod = require('./panel-model.js')
var panelFeedMod = require('./panel-feed.js')
var opsFeedMod = require('./ops-feed.js')
var opsModelMod = require('./ops-model.js')
var opsTreeMod = require('./ops-tree.js')
var panelTreeMod = require('./panel-tree.js')
var components = require('./components.js')

/** 幂等守卫：cordis 同一 fiber 只 apply 一次；卸载时复位（见 apply 里的 effect）。 */
var started = false

/**
 * 备用通道：由框架解析出的 `sessionId` 反查会话作用域 ctx，
 * 再取该会话的 `SessionInput`（有 `setDraft`/`addAttachments`/`notify`）。
 *
 * 出处（本机运行时）：`dsh-client-ui-conversation/lib/client.js:20515-20522`
 * 的 QueueDock 同款写法 —— `const actx = ctx.sessions.scope(sessionId)` →
 * `actx.get("conversation")` → `conversation.input.for(actx)`。
 * `ctx.sessions.scope(id)` 签名见
 * `dsh-api-session-controller/lib/types/client/sessions/service.d.ts:212`。
 */
function sessionFallback(ctx, sessionId) {
  var out = { blenderSessionId: sessionId, blenderInput: null }
  try {
    var sessions = env.serviceOf(ctx, 'sessions')
    var actx =
      sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
    if (actx && typeof actx.get === 'function') {
      var conversation = actx.get('conversation')
      if (conversation && conversation.input && typeof conversation.input.for === 'function') {
        out.blenderInput = conversation.input.for(actx)
      }
    }
  } catch (e) {
    out.blenderInput = null
  }
  return out
}

/**
 * cordis 插件入口。只 inject `slots`；`inputTriggers` 用 `ctx.inject([...])` 懒等，
 * 避免"输入触发器没挂载 ⇒ 连原生选中桥也一起消失"。
 * v2.3：DSH 侧视口面板与 blender_rt_pick 已删除；这里只留 @ 提及源 + 原生选中桥。
 */
function apply(ctx) {
  if (started) return
  started = true
  env.setConfiguredBackend(env.resolveConfiguredBackend(ctx))

  var SelectionBridge = selectionBridge.makeSelectionBridge()
  var SessionPanel = components.makeSessionPanel()
  var PanelTitle = components.makePanelTitle()
  var HeaderAction = components.makeHeaderAction(ctx)
  var SessionChip = components.makeSessionChip(ctx)
  var OverlayDrawer = components.makeOverlayDrawer(SessionPanel)

  // ① @ 提及源（契约 §2.5）。inputTriggers 服务名见
  //    dsh-client-ui-input-trigger/lib/client.js:1526
  ctx.inject(['inputTriggers'], function (scope) {
    var triggers = typeof scope.get === 'function' ? scope.get('inputTriggers') : undefined
    if (!triggers || typeof triggers.registerSource !== 'function') return
    scope.effect(function () {
      return triggers.registerSource({
        trigger: '@',
        name: 'blender',
        candidates: function (session, req) {
          return mentions.sceneItemCandidates(req)
        },
        onPick: mentions.onPickItem,
        codec: mentions.blenderCodec,
      })
    }, 'dsh-blender-plugin: @ blender scene items')
  })

  // ② v2.3：Blender 原生选中 → 当前会话草稿（无头 dock；不渲染任何 UI）
  ctx.slots.inject('conversation.input.dock', function () {
    return ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'blender-selection-bridge',
        order: 90,
        inject: function (sessionId) {
          return sessionFallback(ctx, sessionId)
        },
      },
      SelectionBridge,
    )
  })

  // ③ v3.4：主体进**会话视图右侧栏 tab**（会话视图的正式挂载点），输入框上方只留一行状态。
  //    tab 类型与 body/title 是两个阶段：先注册类型（`sidebarRightTabs`），再用类型的 id 注册
  //    两个 keyed 槽位（body 与 title 各自独立，不能只注册 body）。
  ctx.inject(['sidebarRightTabs'], function () {
    var tabs = env.serviceOf(ctx, 'sidebarRightTabs')
    if (!tabs || typeof tabs.register !== 'function') return
    ctx.effect(function () {
      return tabs.register({
        id: panelModelMod.PANEL_TAB_ID,
        kind: panelModelMod.PANEL_TAB_KIND,
        priority: 'extension',
        title: function () {
          return panelModelMod.PANEL_TITLE
        },
      })
    }, 'dsh-blender-plugin: blender-session tab type')
    ctx.slots.inject('sidebar.right.pane.tab', function () {
      return ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab',
          key: panelModelMod.PANEL_TAB_ID,
          inject: function (sessionId) {
            return sessionFallback(ctx, sessionId)
          },
        },
        SessionPanel,
      )
    })
    ctx.slots.inject('sidebar.right.pane.tab.title', function () {
      return ctx.slots.register(
        {
          name: 'sidebar.right.pane.tab.title',
          key: panelModelMod.PANEL_TAB_ID,
          inject: function (sessionId) {
            return sessionFallback(ctx, sessionId)
          },
        },
        PanelTitle,
      )
    })
  })

  // ④ 会话头部入口（有 pending 时带徽标数）；点它 openTab('blender-session')，
  //    右侧栏服务不可用时落 `shell.overlay` 抽屉。
  ctx.slots.inject('conversation.session.header.actions', function () {
    return ctx.slots.register(
      {
        name: 'conversation.session.header.actions',
        id: 'blender-session-open',
        order: 20,
        inject: function (sessionId) {
          return sessionFallback(ctx, sessionId)
        },
      },
      HeaderAction,
    )
  })

  // ⑤ 输入框上方：一行极简状态（点它开面板）。卡片/认领表/策略都不在这里。
  ctx.slots.inject('conversation.input.dock', function () {
    return ctx.slots.register(
      {
        name: 'conversation.input.dock',
        id: 'blender-session-chip',
        order: 80,
        inject: function (sessionId) {
          return sessionFallback(ctx, sessionId)
        },
      },
      SessionChip,
    )
  })

  // ⑥ 抽屉兜底（右侧栏不可用时才有内容；列表槽位，空白时不渲染）
  ctx.slots.inject('shell.overlay', function () {
    return ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'blender-session-drawer',
        order: 40,
      },
      OverlayDrawer,
    )
  })

  // ④ 卸载时复位守卫（便于热重载 / 重新 apply）
  ctx.effect(function () {
    return function () {
      started = false
    }
  }, 'dsh-blender-plugin: reset apply guard')
}

var inject = ['slots']

// 仅供离线自检/探针断言纯函数（DSH 只读 apply/inject，未知导出无副作用）
var __selftest = {
  DEFAULT_BACKEND: env.DEFAULT_BACKEND,
  LS_BACKEND_KEY: env.LS_BACKEND_KEY,
  splitRef: mentions.splitRef,
  onPickItem: mentions.onPickItem,
  blenderCodec: mentions.blenderCodec,
  sceneItemCandidates: mentions.sceneItemCandidates,
  stripTrailingSlashes: env.stripTrailingSlashes,
  // v2.3（Blender 原生选中 → DSH）
  SELECTION_POLL_MS: env.SELECTION_POLL_MS,
  SELECTION_DRAFT_NAME_LIMIT: env.SELECTION_DRAFT_NAME_LIMIT,
  SUB_DRAFT_INDEX_LIMIT: env.SUB_DRAFT_INDEX_LIMIT,
  selectionMessageText: selectionBridge.selectionMessageText,
  subSelectionText: selectionBridge.subSelectionText,
  applySelectionToDraft: selectionBridge.applySelectionToDraft,
  notifyError: env.notifyError,
  makeSelectionBridge: selectionBridge.makeSelectionBridge,
  // v3.3.1（Blender 会话面板）
  PANEL_POLL_BUSY_MS: panelModelMod.PANEL_POLL_BUSY_MS,
  PANEL_POLL_IDLE_MS: panelModelMod.PANEL_POLL_IDLE_MS,
  panelModel: panelModelMod.panelModel,
  traceView: panelModelMod.traceView,
  postTrace: panelFeedMod.postTrace,
  panelCard: panelModelMod.panelCard,
  panelRow: panelModelMod.panelRow,
  panelUrl: panelFeedMod.panelUrl,
  decideUrl: panelFeedMod.decideUrl,
  msLabel: env.msLabel,
  makeSessionPanel: components.makeSessionPanel,
  makePanelTitle: components.makePanelTitle,
  makeHeaderAction: components.makeHeaderAction,
  makeSessionChip: components.makeSessionChip,
  makeOverlayDrawer: components.makeOverlayDrawer,
  panelTree: panelTreeMod.panelTree,
  policyView: panelModelMod.policyView,
  policyUrl: panelFeedMod.policyUrl,
  openPanel: panelFeedMod.openPanel,
  OVERLAY: panelFeedMod.OVERLAY,
  PANEL_TAB_ID: panelModelMod.PANEL_TAB_ID,
  PANEL_TAB_KIND: panelModelMod.PANEL_TAB_KIND,
  PANEL_OPEN_KEY: panelModelMod.PANEL_OPEN_KEY,
  // v3.5（面板运维面：连接 / 通道 · 作业 · 诊断 · 设置）
  panelOpsModel: opsModelMod.panelOpsModel,
  opsTree: opsTreeMod.opsTree,
  fetchFailureText: opsFeedMod.fetchFailureText,
  jobTone: opsModelMod.jobTone,
  connectionTone: opsModelMod.connectionTone,
  jobRowTree: opsTreeMod.jobRowTree,
  jobLogTree: opsTreeMod.jobLogTree,
  diagnosticsTree: opsTreeMod.diagnosticsTree,
  fetchOpsSnapshot: opsFeedMod.fetchOpsSnapshot,
  fetchDiagnostics: opsFeedMod.fetchDiagnostics,
  fetchJobLog: opsFeedMod.fetchJobLog,
  opsUrlState: opsFeedMod.opsUrlState,
  opsUrlHealth: opsFeedMod.opsUrlHealth,
  opsUrlJobs: opsFeedMod.opsUrlJobs,
  opsUrlJobLog: opsFeedMod.opsUrlJobLog,
  opsUrlStatus: opsFeedMod.opsUrlStatus,
  opsUrlDoctor: opsFeedMod.opsUrlDoctor,
  normalizeBackendOverride: opsFeedMod.normalizeBackendOverride,
  backendSource: opsFeedMod.backendSource,
  shortId: opsFeedMod.shortId,
  jobStatusLabel: opsFeedMod.jobStatusLabel,
  channelLabel: opsFeedMod.channelLabel,
  leaseLabel: opsFeedMod.leaseLabel,
  renderLabel: opsFeedMod.renderLabel,
  scopeLabel: opsFeedMod.scopeLabel,
  OPS_POLL_BUSY_MS: opsFeedMod.OPS_POLL_BUSY_MS,
  OPS_POLL_IDLE_MS: opsFeedMod.OPS_POLL_IDLE_MS,
  OPS_JOB_LIMIT: opsFeedMod.OPS_JOB_LIMIT,
  OPS_FEED: opsFeedMod.OPS_FEED,
  LS_OPS_POLL_KEY: opsFeedMod.LS_OPS_POLL_KEY,
}

module.exports = {
  apply: apply,
  inject: inject,
  __selftest: __selftest,
}
