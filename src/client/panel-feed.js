'use strict'

var env = require('./env.js')
var panelModel = require('./panel-model.js')

var backend = env.backend
var serviceOf = env.serviceOf
var fetchJSON = env.fetchJSON
var PANEL_TAB_KIND = panelModel.PANEL_TAB_KIND
var PANEL_POLL_BUSY_MS = panelModel.PANEL_POLL_BUSY_MS
var PANEL_POLL_IDLE_MS = panelModel.PANEL_POLL_IDLE_MS
var PANEL_OPEN_KEY = panelModel.PANEL_OPEN_KEY
var PANEL_LEGACY_KEYS = panelModel.PANEL_LEGACY_KEYS

function panelUrl(sessionId) {
  return (
    backend() +
    '/lease?action=consent_panel&dshSessionId=' +
    encodeURIComponent(String(sessionId || ''))
  )
}

function decideUrl(handle, action) {
  return (
    backend() +
    '/lease?action=' +
    (action === 'deny' ? 'consent_deny' : 'consent_approve') +
    '&handle=' +
    encodeURIComponent(String(handle || '')) +
    '&source=panel'
  )
}

function policyUrl() {
  return backend() + '/lease'
}

/** 唯一的新写路径：POST /lease {action:consent_policy_set, mode}。 */
async function postPolicy(mode) {
  return fetchJSON(policyUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'consent_policy_set', mode: String(mode || '') }),
  })
}

/**
 * trace 开关的写路径：POST /lease {action:trace_set, scope, target?, level?, dir?, errorsOnly?}。
 *
 * 与 consent_policy_set 同一条门（只答回环来源、不认身份头），写入 ~/.dsh/dsh-blender.trace.json
 * 并立即热生效。
 */
async function postTrace(patch) {
  var body =
    patch && typeof patch === 'object'
      ? Object.assign({ action: 'trace_set' }, patch)
      : { action: 'trace_set', mode: String(patch || '') }
  return fetchJSON(policyUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

var FEEDS = {}
function feedOf(sessionId) {
  var key = String(sessionId || '')
  if (!FEEDS[key])
    FEEDS[key] = { payload: null, error: '', subscribers: [], timer: 0, started: false }
  return FEEDS[key]
}
function notifyFeed(feed) {
  for (var i = 0; i < feed.subscribers.length; i++) {
    try {
      feed.subscribers[i](feed)
    } catch (e) {
      /* 单个订阅者出错不影响别的面板位 */
    }
  }
}
function pollFeed(feed, sessionId) {
  if (!feed.started) return
  fetchJSON(panelUrl(sessionId), { cache: 'no-store' }).then(
    function (r) {
      if (!feed.started) return
      if (r && r.ok && r.body) {
        feed.payload = r.body
        feed.error = ''
      } else if (r && r.body && r.body.code === 'origin_not_allowed') {
        feed.error = '面板来源不被允许：请从 DSH 应用里打开'
      }
      notifyFeed(feed)
      var busy =
        !!(feed.payload && Array.isArray(feed.payload.requests)) &&
        feed.payload.requests.some(function (x) {
          return x && x.state === 'pending'
        })
      feed.timer = window.setTimeout(
        function () {
          pollFeed(feed, sessionId)
        },
        busy ? PANEL_POLL_BUSY_MS : PANEL_POLL_IDLE_MS,
      )
    },
    function () {
      if (!feed.started) return
      feed.timer = window.setTimeout(function () {
        pollFeed(feed, sessionId)
      }, PANEL_POLL_IDLE_MS)
    },
  )
}
function subscribeFeed(sessionId, listener) {
  var feed = feedOf(sessionId)
  feed.subscribers.push(listener)
  if (!feed.started) {
    feed.started = true
    pollFeed(feed, sessionId)
  }
  listener(feed)
  return function () {
    feed.subscribers = feed.subscribers.filter(function (x) {
      return x !== listener
    })
    if (feed.subscribers.length) return
    feed.started = false
    if (feed.timer) window.clearTimeout(feed.timer)
    feed.timer = 0
  }
}
async function refreshFeed(sessionId) {
  var feed = feedOf(sessionId)
  var r = await fetchJSON(panelUrl(sessionId), { cache: 'no-store' })
  if (r && r.ok && r.body) {
    feed.payload = r.body
    feed.error = ''
    notifyFeed(feed)
  }
  return feed
}

var OVERLAY = { open: false, sessionId: '', subscribers: [] }
function notifyOverlay() {
  for (var i = 0; i < OVERLAY.subscribers.length; i++) {
    try {
      OVERLAY.subscribers[i](OVERLAY)
    } catch (e) {
      /* ignore */
    }
  }
}
function subscribeOverlay(listener) {
  OVERLAY.subscribers.push(listener)
  listener(OVERLAY)
  return function () {
    OVERLAY.subscribers = OVERLAY.subscribers.filter(function (x) {
      return x !== listener
    })
  }
}
function openOverlay(sessionId) {
  OVERLAY.open = true
  OVERLAY.sessionId = String(sessionId || '')
  notifyOverlay()
}
function closeOverlay() {
  OVERLAY.open = false
  notifyOverlay()
}
/**
 * 打开面板：优先右侧栏 tab（会话视图的正式挂载点）；右侧栏服务不可用时落到抽屉。
 * 两个都是"同一份数据 + 同一套动作"，只是容器不同。
 */
function openPanel(ctx, sessionId) {
  try {
    var right = serviceOf(ctx, 'sidebarRight')
    if (right && typeof right.openTab === 'function') {
      right.openTab(PANEL_TAB_KIND)
      return 'sidebar'
    }
  } catch (e) {
    /* 右侧栏不可用 → 抽屉 */
  }
  openOverlay(sessionId)
  return 'overlay'
}

function readOpen() {
  try {
    for (var i = 0; i < PANEL_LEGACY_KEYS.length; i++)
      window.localStorage.removeItem(PANEL_LEGACY_KEYS[i])
    return window.localStorage.getItem(PANEL_OPEN_KEY) !== '0'
  } catch (e) {
    return true
  }
}

function writeOpen(v) {
  try {
    window.localStorage.setItem(PANEL_OPEN_KEY, v ? '1' : '0')
  } catch (e) {
    /* 隐私模式：只在本组件生命周期内记住 */
  }
}

module.exports = {
  panelUrl: panelUrl,
  decideUrl: decideUrl,
  policyUrl: policyUrl,
  postPolicy: postPolicy,
  postTrace: postTrace,
  feedOf: feedOf,
  notifyFeed: notifyFeed,
  pollFeed: pollFeed,
  subscribeFeed: subscribeFeed,
  refreshFeed: refreshFeed,
  OVERLAY: OVERLAY,
  notifyOverlay: notifyOverlay,
  subscribeOverlay: subscribeOverlay,
  openOverlay: openOverlay,
  closeOverlay: closeOverlay,
  openPanel: openPanel,
  readOpen: readOpen,
  writeOpen: writeOpen,
}
